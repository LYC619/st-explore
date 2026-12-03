import { getLocale, tr } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n/react';
import { useState } from 'react';
import { ExternalLink, FileUp, History, Undo2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { useToast } from '@/hooks/use-toast';
import { isTauri as isDesktopTauri } from '@/lib/runtime';
import { getActiveVault } from '@/lib/vault/active';
import type { VaultFs } from '@/lib/vault/fs';
import { createTauriFs, getVaultRoot, readAbsText, writeAbsText } from '@/lib/vault/tauri-fs';
import { mergeSTText } from '@/lib/vault/st-update';
import {
  applyRestoreOutcome,
  performWriteback,
  restoreBackup,
  RESTORE_KEEP,
  WRITEBACK_KEEP,
  type AbsIO,
} from '@/lib/vault/st-writeback';
import {
  assertCompanionSafeForPush,
  createCloudWritebackIO,
  formatSTSourcePath,
  getCachedCloudConnections,
  getCloudCompanionStatus,
  isCloudSourcePath,
  isSTCloudException,
  openCloudCompanionWindow,
  openTargetInCloudCompanion,
  parseCloudSourcePath,
  reloadCloudCompanionIfOpen,
  resolveCloudClient,
} from '@/lib/st-cloud';
import type { ArchiveStory } from '@/types/archive';

interface Props {
  story: ArchiveStory;
  onStoryUpdate: (fn: (cur: ArchiveStory) => ArchiveStory) => void;
  lockedByRoleplay?: boolean;
}

type Pending =
  | { kind: 'write'; allowOverwriteRemoteAhead?: boolean }
  | { kind: 'restore'; backupFile: string }
  | null;

const fmtTime = (t: number) => new Date(t).toLocaleString(getLocale(), { hour12: false });

export function WritebackSection({ story, onStoryUpdate, lockedByRoleplay = false }: Props) {
  useI18n();
  const { toast } = useToast();
  const desktop = isDesktopTauri();
  const [pending, setPending] = useState<Pending>(null);
  const [remoteAheadConflict, setRemoteAheadConflict] = useState<{ remoteFloors: number; localFloors: number } | null>(null);
  const [busy, setBusy] = useState(false);

  if (!story.sourcePath || story.sourcePath.startsWith('st-backup://')) return null;
  const isCloud = isCloudSourcePath(story.sourcePath);
  const displayTarget = formatSTSourcePath(story.sourcePath, getCachedCloudConnections());

  const resolveVaultFs = async (): Promise<VaultFs> => {
    const activeVault = getActiveVault();
    if (activeVault) return activeVault.fs;
    if (desktop) {
      const root = await getVaultRoot();
      if (root) return createTauriFs(root);
    }
    throw new Error(tr("请先在设置或侧边栏选择本地文件库文件夹，以便安全保存写回前的聊天备份"));
  };

  const executePending = async (action: NonNullable<Pending>) => {
    if (lockedByRoleplay) return;
    setBusy(true);
    try {
      const vaultFs = await resolveVaultFs();
      let abs: AbsIO;
      let reloadedInCompanion = false;
      let companionRefreshFailed = false;

      if (isCloud) {
        const locator = parseCloudSourcePath(story.sourcePath);
        if (!locator || locator.kind !== 'chat' || !locator.avatar || !locator.chatFile) {
          throw new Error(tr("云酒馆聊天定位信息不完整"));
        }
        const { connection, client, companion } = await resolveCloudClient(locator.connectionId);
        assertCompanionSafeForPush(connection, companion);

        abs = createCloudWritebackIO(client, {
          characterName: story.session.character?.name || locator.characterDir || 'Character',
          localKnownFloors: story.session.messages.length,
          allowOverwriteRemoteAhead: action.kind === 'restore' || Boolean(action.allowOverwriteRemoteAhead),
          isCompanionGenerating: async () => {
            const st = await getCloudCompanionStatus();
            return st.open && st.connectionId === connection.id && st.generating;
          },
          onAfterWrite: async (avatar, chatFile) => {
            try {
              reloadedInCompanion = await reloadCloudCompanionIfOpen(connection.id, { avatar, chatFile });
            } catch (error) {
              companionRefreshFailed = true;
              throw error;
            }
          },
        });
      } else {
        abs = { readText: readAbsText, writeText: writeAbsText };
      }

      if (action.kind === 'write') {
        const { story: updated, backedUp, warning } = await performWriteback(vaultFs, abs, story);
        onStoryUpdate((cur) => ({ ...cur, writebacks: updated.writebacks }));
        toast({
          title: isCloud ? tr("已推回云酒馆") : tr("已写回 ST"),
          description: [
            backedUp
              ? tr("原文件已备份到库内 .ste/，可从写回历史恢复")
              : tr("源文件当时不存在，已直接写出（无备份）"),
            isCloud && !companionRefreshFailed
              ? (reloadedInCompanion
                ? tr("实机窗口已实时刷新当前对话，可直接发消息测试")
                : tr("若实机窗口或浏览器正打开这篇对话且留有未发草稿，发送或刷新后即可看到最新内容"))
              : undefined,
            warning,
          ].filter(Boolean).join('；'),
        });
      } else {
        const outcome = await restoreBackup(vaultFs, abs, story, action.backupFile);
        onStoryUpdate((cur) => applyRestoreOutcome(cur, outcome));
        toast({
          title: tr("已恢复该版备份到 ST"),
          description: [
            outcome.protection
              ? tr("恢复前的当前 ST 内容已另存保护备份（保留最近 {{v0}} 版）", { v0: RESTORE_KEEP })
              : tr("恢复前没有可读取的当前 ST 文件"),
            tr("STE 库内数据未变动；需要时可再次写回覆盖"),
            outcome.warning,
          ].filter(Boolean).join('；'),
        });
      }
      setPending(null);
    } catch (err) {
      if (isSTCloudException(err) && err.code === 'remote-ahead') {
        setPending(null);
        setRemoteAheadConflict({
          remoteFloors: err.remoteFloors ?? 0,
          localFloors: err.localFloors ?? story.session.messages.length,
        });
        return;
      }
      if (desktop && isCloud && isSTCloudException(err) && err.needsCompanionWindow) {
        const locator = parseCloudSourcePath(story.sourcePath);
        if (locator) {
          try {
            const { connection } = await resolveCloudClient(locator.connectionId);
            await openCloudCompanionWindow(connection);
          } catch {
            // 忽略自动开窗失败，走下方统一报错提示
          }
        }
      }
      toast({
        title: tr("操作失败"),
        description: err instanceof Error ? err.message : String(err),
        variant: 'destructive',
      });
    } finally {
      setBusy(false);
    }
  };

  const handlePullBeforeWriteback = async () => {
    if (lockedByRoleplay) return;
    const locator = parseCloudSourcePath(story.sourcePath);
    if (!locator || !locator.avatar || !locator.chatFile) return;
    setBusy(true);
    try {
      const { client } = await resolveCloudClient(locator.connectionId);
      const remoteJsonl = await client.fetchChatJsonl(locator.avatar, locator.chatFile);
      let summary = '';
      onStoryUpdate((cur) => {
        const merged = mergeSTText(remoteJsonl, cur);
        summary = merged.result.summary;
        return merged.result.changed ? merged.story : cur;
      });
      setRemoteAheadConflict(null);
      toast({
        title: tr("已先拉取并合并云端新楼层"),
        description: summary || tr("合并完成，确认主线内容无误后可再次点推回"),
      });
    } catch (error) {
      toast({
        title: tr("拉取云端新楼层失败"),
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleOpenInCompanion = async () => {
    const locator = parseCloudSourcePath(story.sourcePath);
    if (!desktop || !locator || !locator.avatar) return;
    setBusy(true);
    try {
      const { connection } = await resolveCloudClient(locator.connectionId);
      const { readyAndSwitched } = await openTargetInCloudCompanion(connection, {
        avatar: locator.avatar,
        chatFile: locator.chatFile,
      });
      toast({
        title: readyAndSwitched ? tr("已在云酒馆窗口打开这篇对话") : tr("已打开云酒馆实机窗口"),
        description: readyAndSwitched
          ? tr("可在实机窗口继续聊，或点右下角「拾忆」小胶囊随时把新楼层收回来。")
          : tr("等酒馆页面加载完成后，再点一次即可直接跳转到这篇对话。"),
      });
    } catch (error) {
      toast({
        title: tr("打开云酒馆窗口失败"),
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    } finally {
      setBusy(false);
    }
  };

  const confirmWriteSummary = tr(
    "将把主线 {{floors}} 楼写回：\n{{target}}\n写回前自动备份当前 ST 文件到库内 .ste/写回备份/（每故事保留最近 {{keep}} 版，可恢复）。",
    { floors: story.session.messages.length, target: displayTarget, keep: WRITEBACK_KEEP },
  );

  return (
    <Card>
      <CardContent className="py-5 space-y-3">
        <div className="flex items-center gap-2">
          <FileUp className="w-4 h-4 text-primary" />
          <p className="text-sm font-medium">{isCloud ? tr("推回云酒馆") : tr("写回 ST")}</p>
          <Badge variant="outline" className="h-5 text-[11px]">{isCloud ? tr("云端联动") : tr("客户端")}</Badge>
        </div>
        <p className="text-xs text-muted-foreground break-all">{tr("目标：")}{displayTarget}</p>
        <p className="text-xs text-muted-foreground">
          {tr("把主线（{{floors}} 楼）写回原文件；写前自动备份当前 ST 内容（保留最近 {{keep}} 版）。", {
            floors: story.session.messages.length,
            keep: WRITEBACK_KEEP,
          })}
        </p>

        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={() => setPending({ kind: 'write' })} disabled={busy || lockedByRoleplay}>
            <FileUp className="w-4 h-4 mr-1.5" />
            {isCloud ? tr("推回云端并实测") : tr("写回主线到 ST")}
          </Button>
          {desktop && isCloud && (
            <Button variant="outline" size="sm" onClick={() => void handleOpenInCompanion()} disabled={busy}>
              <ExternalLink className="w-4 h-4 mr-1.5" />
              {tr("在云酒馆打开")}
            </Button>
          )}
        </div>

        {story.writebacks && story.writebacks.length > 0 && (
          <div className="pt-2 border-t space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground flex items-center gap-1">
              <History className="w-3.5 h-3.5" />{tr("写回历史")}
            </p>
            {story.writebacks.map((r, i) => (
              <div key={`${r.at}-${i}`} className="flex items-center gap-2 text-xs">
                <span className="text-muted-foreground">{fmtTime(r.at)}</span>
                {r.kind === 'restore' && <Badge variant="secondary" className="h-4 px-1 text-[11px]">{tr("恢复前保护")}</Badge>}
                <span>{r.floors}{tr(" 楼")}</span>
                <span className="flex-1" />
                {r.backupFile ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="px-2 text-xs"
                    disabled={busy || lockedByRoleplay}
                    onClick={() => setPending({ kind: 'restore', backupFile: r.backupFile! })}
                  >
                    <Undo2 className="w-3 h-3 mr-1" />
                    {r.kind === 'restore' ? tr("再恢复到此状态") : tr("恢复写前备份")}
                  </Button>
                ) : (
                  <span className="text-muted-foreground/60">
                    {r.backupPruned ? tr("旧备份已按保留版数清理") : tr("首写无备份")}
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
      </CardContent>

      <AlertDialog open={pending !== null} onOpenChange={(o) => !o && !busy && setPending(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pending?.kind === 'restore'
                ? tr("恢复该版备份到 ST？")
                : (isCloud ? tr("确认推回云酒馆？") : tr("确认写回 ST？"))}
            </AlertDialogTitle>
            <AlertDialogDescription className="whitespace-pre-line break-all">
              {pending?.kind === 'restore'
                ? tr("将用库内备份覆盖：\n{{v0}}\nSTE 库内数据不受影响。", { v0: displayTarget })
                : confirmWriteSummary}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>{tr("取消")}</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(e) => {
                e.preventDefault();
                if (pending) void executePending(pending);
              }}
            >
              {busy ? tr("处理中…") : pending?.kind === 'restore' ? tr("确认恢复") : tr("确认写回")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={remoteAheadConflict !== null} onOpenChange={(o) => !o && !busy && setRemoteAheadConflict(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{tr("云端酒馆里有新聊的楼层尚未收进来")}</AlertDialogTitle>
            <AlertDialogDescription>
              {tr("云端当前有 {{remote}} 楼，而拾忆主线目前是 {{local}} 楼。直接推回会把云端多聊的内容覆盖掉（仍会先备份到 .ste/写回备份/），建议先拉取合并新楼层。", {
                remote: remoteAheadConflict?.remoteFloors ?? 0,
                local: remoteAheadConflict?.localFloors ?? story.session.messages.length,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="flex-wrap gap-2">
            <AlertDialogCancel disabled={busy}>{tr("取消")}</AlertDialogCancel>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => {
                setRemoteAheadConflict(null);
                void executePending({ kind: 'write', allowOverwriteRemoteAhead: true });
              }}
            >
              {tr("仍然备份并覆盖推回")}
            </Button>
            <AlertDialogAction
              disabled={busy}
              onClick={(e) => {
                e.preventDefault();
                void handlePullBeforeWriteback();
              }}
            >
              {tr("先拉取合并新楼层")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
