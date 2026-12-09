import { useState } from 'react';
import { CloudUpload, ExternalLink, Loader2 } from 'lucide-react';
import { tr } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n/react';
import { buildCharacterExportSnapshot, CharacterWorldbookChoiceRequired } from '@/lib/character-export-snapshot';
import { useToast } from '@/hooks/use-toast';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { ArchiveCharacter } from '@/types/archive';
import type { NormalizedPreset } from '@/types/preset';
import type { WorldBook } from '@/types/worldbook';
import {
  assertCompanionSafeForPush,
  canUseCloudTavern,
  isCloudSourcePath,
  isSTCloudException,
  openCloudCompanionWindow,
  openTargetInCloudCompanion,
  parseCloudSourcePath,
  refreshCloudCompanionAssets,
  reloadCloudCompanionIfOpen,
  resolveCloudClient,
} from '@/lib/st-cloud';

interface CloudCharacterActionsProps {
  character: ArchiveCharacter;
  onBeforePush?: () => Promise<ArchiveCharacter | null>;
}

export function CloudCharacterActions({ character, onBeforePush }: CloudCharacterActionsProps) {
  useI18n();
  const { toast } = useToast();
  const supported = canUseCloudTavern();
  const [busy, setBusy] = useState<'open' | 'push' | null>(null);
  const [worldbookChoice, setWorldbookChoice] = useState<{ characterId: string; choices: { id: string; title: string }[] } | null>(null);

  if (!supported || !isCloudSourcePath(character.sourcePath)) return null;
  const locator = parseCloudSourcePath(character.sourcePath);
  if (!locator || locator.kind !== 'character' || !locator.avatar) return null;

  const handleOpenInCloud = async () => {
    if (!locator.avatar) return;
    setBusy('open');
    try {
      const { connection } = await resolveCloudClient(locator.connectionId);
      const { readyAndSwitched } = await openTargetInCloudCompanion(connection, { avatar: locator.avatar });
      toast({
        title: readyAndSwitched
          ? tr("已在云酒馆窗口切换到「{{name}}」", { name: character.name })
          : tr("已打开云酒馆实机窗口"),
        description: readyAndSwitched
          ? tr("可以直接在窗口里发消息或测试最新人设与开场白。")
          : tr("若页面正在加载或需点验证框，完成后再点一次即可自动定位到该角色。"),
      });
    } catch (error) {
      toast({
        title: tr("在云酒馆打开失败"),
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    } finally {
      setBusy(null);
    }
  };

  const handlePushCard = async (worldbookId?: string) => {
    if (!locator.avatar) return;
    setBusy('push');
    let prepared = false;
    try {
      const latest = onBeforePush ? await onBeforePush() : character;
      if (!latest) return;
      const snapshot = await buildCharacterExportSnapshot(latest.id, worldbookId);
      prepared = true;
      const { connection, client, companion } = await resolveCloudClient(locator.connectionId);
      assertCompanionSafeForPush(connection, companion);

      await client.pushCharacterCard(locator.avatar, snapshot.card);
      let reloaded = false;
      let warning: string | undefined;
      try {
        reloaded = await reloadCloudCompanionIfOpen(connection.id, {
          avatar: locator.avatar,
          refreshCharacters: true,
        });
      } catch {
        warning = tr("角色卡已推回云端，实机窗口刷新失败。请在窗口里重新打开该角色，卡面图片保持云端原样。");
      }
      toast({
        title: tr("已推回云酒馆「{{name}}」", { name: connection.name }),
        description: warning ?? (reloaded
          ? tr("已同步人设、开场白与内置设定并刷新实机窗口（卡面图片保持云端原样）。")
          : tr("已同步人设、开场白与内置设定（卡面图片保持云端原样）；若网页已打开该角色，刷新即可看到最新内容。")),
      });
    } catch (error) {
      if (error instanceof CharacterWorldbookChoiceRequired) {
        setWorldbookChoice({ characterId: character.id, choices: error.choices });
        return;
      }
      if (isSTCloudException(error) && error.needsCompanionWindow) {
        try {
          const { connection } = await resolveCloudClient(locator.connectionId);
          await openCloudCompanionWindow(connection);
          toast({
            title: tr("已打开云酒馆窗口，请先完成验证"),
            description: error.message,
            variant: 'destructive',
          });
          return;
        } catch {
          // 打开伴侣窗口也失败时继续落入下方常规错误提示
        }
      }
      toast({
        title: tr("推回角色卡到云酒馆失败"),
        description: prepared ? (error instanceof Error ? error.message : String(error))
          : tr("角色卡内容尚未准备好，未推回云端。请在「关联资产」检查世界书和正则，再重试。{{detail}}", {
            detail: error instanceof Error ? ` ${error.message}` : '',
          }),
        variant: 'destructive',
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <Button variant="outline" size="sm" onClick={() => void handleOpenInCloud()} disabled={busy !== null}>
        {busy === 'open' ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <ExternalLink className="mr-1 h-3.5 w-3.5" />}
        {tr("在云酒馆打开")}
      </Button>
      <Button variant="outline" size="sm" onClick={() => void handlePushCard()} disabled={busy !== null}>
        {busy === 'push' ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <CloudUpload className="mr-1 h-3.5 w-3.5" />}
        {tr("推回云端实测")}
      </Button>
      <Dialog open={worldbookChoice?.characterId === character.id} onOpenChange={open => { if (!open) setWorldbookChoice(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{tr("选择本次推回的世界书")}</DialogTitle>
            <DialogDescription>{tr("当前角色有多个同级绑定。仅将所选世界书装入这次角色卡，不改变库内关联。")}</DialogDescription>
          </DialogHeader>
          {worldbookChoice?.choices.map(choice => (
            <Button key={choice.id} variant="outline" disabled={busy !== null} onClick={() => {
              setWorldbookChoice(null);
              void handlePushCard(choice.id);
            }}>{choice.title}</Button>
          ))}
        </DialogContent>
      </Dialog>
    </>
  );
}

interface CloudBoundAssetPushButtonProps {
  sourcePath?: string;
  kind: 'worldbook' | 'preset';
  worldbook?: WorldBook | null;
  preset?: NormalizedPreset | null;
  fallbackName: string;
  onBeforePush?: () => Promise<boolean | void> | boolean | void;
}

export function CloudBoundAssetPushButton({
  sourcePath,
  kind,
  worldbook,
  preset,
  fallbackName,
  onBeforePush,
}: CloudBoundAssetPushButtonProps) {
  useI18n();
  const { toast } = useToast();
  const supported = canUseCloudTavern();
  const [pushing, setPushing] = useState(false);

  if (!supported || !isCloudSourcePath(sourcePath)) return null;
  const locator = parseCloudSourcePath(sourcePath);
  if (!locator || locator.kind !== kind) return null;

  const handlePush = async () => {
    setPushing(true);
    try {
      if (onBeforePush) {
        const ready = await onBeforePush();
        if (ready === false) return;
      }
      const { connection, client, companion } = await resolveCloudClient(locator.connectionId);
      assertCompanionSafeForPush(connection, companion);

      if (kind === 'worldbook') {
        if (!worldbook) return;
        const targetName = locator.worldName || fallbackName;
        await client.pushWorldbook(targetName, worldbook);
      } else {
        if (!preset) return;
        const targetName = locator.presetName || fallbackName;
        await client.pushPreset(targetName, preset);
      }
      let refreshed = false;
      let warning: string | undefined;
      try {
        refreshed = await refreshCloudCompanionAssets(connection.id, kind);
      } catch {
        warning = tr("最新内容已推回云端，实机窗口刷新失败。请在窗口里重新选择这份世界书或预设，或刷新页面。");
      }
      toast({
        title: kind === 'worldbook'
          ? tr("世界书已推回云酒馆「{{name}}」", { name: connection.name })
          : tr("预设已推回云酒馆「{{name}}」", { name: connection.name }),
        description: warning ?? (refreshed
          ? tr("最新内容已同步并刷新云酒馆实机窗口，可直接发消息实测手感。")
          : tr("最新内容已同步到云端；若实机窗口正打开对话，重选一次该资产或刷新页面即可生效。")),
      });
    } catch (error) {
      if (isSTCloudException(error) && error.needsCompanionWindow) {
        try {
          const { connection } = await resolveCloudClient(locator.connectionId);
          await openCloudCompanionWindow(connection);
        } catch {
          // 忽略自动开窗失败，走下方统一报错提示
        }
      }
      toast({
        title: tr("推回云酒馆失败"),
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    } finally {
      setPushing(false);
    }
  };

  return (
    <Button type="button" variant="outline" size="sm" onClick={() => void handlePush()} disabled={pushing}>
      {pushing ? <Loader2 className="w-4 h-4 mr-1 animate-spin" /> : <CloudUpload className="w-4 h-4 mr-1" />}
      {tr("推回云端")}
    </Button>
  );
}
