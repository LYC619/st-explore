import { tr } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n/react';
import { useEffect, useRef, useState } from 'react';
import { DownloadCloud, ExternalLink, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { useToast } from '@/hooks/use-toast';
import { isTauri, readAbsText } from '@/lib/vault/tauri-fs';
import { compareSTText, mergeSTText, type STUpdateStatus } from '@/lib/vault/st-update';
import {
  canUseCloudTavern,
  checkCloudStoryUpdate,
  isCloudSourcePath,
  isSTCloudException,
  openCloudCompanionWindow,
  parseCloudSourcePath,
  resolveCloudClient,
  type STCloudConnection,
} from '@/lib/st-cloud';
import type { ArchiveStory } from '@/types/archive';

interface Props {
  story: ArchiveStory;
  onStoryUpdate: (fn: (cur: ArchiveStory) => ArchiveStory) => void;
  lockedByRoleplay?: boolean;
}

export function STUpdateHint({ story, onStoryUpdate, lockedByRoleplay = false }: Props) {
  useI18n();
  const { toast } = useToast();
  const [status, setStatus] = useState<STUpdateStatus | null>(null);
  const [needVerifyConn, setNeedVerifyConn] = useState<STCloudConnection | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [merging, setMerging] = useState(false);
  const [recheckTick, setRecheckTick] = useState(0);
  const storyRef = useRef(story);
  storyRef.current = story;

  const sourcePath = story.sourcePath;
  const isCloud = isCloudSourcePath(sourcePath);

  useEffect(() => {
    if (!sourcePath || sourcePath.startsWith('st-backup://')) return;
    if (isCloud && !canUseCloudTavern()) return;
    if (!isCloud && !isTauri()) return;

    let cancelled = false;
    const controller = new AbortController();
    setStatus(null);
    setNeedVerifyConn(null);

    if (isCloud) {
      const locator = parseCloudSourcePath(sourcePath);
      if (!locator || locator.kind !== 'chat') return;
      void resolveCloudClient(locator.connectionId)
        .then(async ({ connection, client }) => {
          try {
            const next = await checkCloudStoryUpdate(client, storyRef.current, controller.signal);
            if (!cancelled && next) setStatus(next);
          } catch (err) {
            if (!cancelled && isTauri() && isSTCloudException(err) && err.needsCompanionWindow) {
              setNeedVerifyConn(connection);
            }
          }
        })
        .catch(() => {
          // 连接已被用户移除时不打扰阅读，可在导入导出页查看状态
        });
    } else {
      readAbsText(sourcePath)
        .then((text) => {
          if (!cancelled) setStatus(compareSTText(text, storyRef.current));
        })
        .catch(() => {
          // 本地来源文件被移动或删除时不弹窗打断阅读，由导入导出页兜底
        });
    }

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [story.id, sourcePath, isCloud, recheckTick]);

  if (dismissed || lockedByRoleplay) return null;

  if (needVerifyConn && !status?.hasUpdate) {
    return (
      <Card className="fixed bottom-[calc(1.5rem+var(--mobile-tab-bar-h,0px)+env(safe-area-inset-bottom))] right-6 z-50 flex items-center gap-3 border-primary/40 p-3 shadow-lg">
        <DownloadCloud className="h-4 w-4 shrink-0 text-primary" />
        <span className="text-sm">{tr("云酒馆需验证登录后才能检查新楼层")}</span>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => {
            void openCloudCompanionWindow(needVerifyConn)
              .then(() => {
                setNeedVerifyConn(null);
                setTimeout(() => setRecheckTick(n => n + 1), 3500);
              })
              .catch((err) => {
                toast({
                  title: tr("打开云酒馆窗口失败"),
                  description: err instanceof Error ? err.message : String(err),
                  variant: 'destructive',
                });
              });
          }}
        >
          <ExternalLink className="mr-1 h-3.5 w-3.5" />
          {tr("打开窗口")}
        </Button>
        <Button size="icon" variant="ghost" onClick={() => setDismissed(true)} aria-label={tr("忽略本次更新提示")}>
          <X className="h-4 w-4" />
        </Button>
      </Card>
    );
  }

  if (!status?.hasUpdate) return null;

  const handleApply = async () => {
    if (!sourcePath || lockedByRoleplay) return;
    setMerging(true);
    try {
      let text: string;
      if (isCloud) {
        const locator = parseCloudSourcePath(sourcePath);
        if (!locator || !locator.avatar || !locator.chatFile) {
          throw new Error(tr("云酒馆聊天定位信息不完整"));
        }
        const { client } = await resolveCloudClient(locator.connectionId);
        text = await client.fetchChatJsonl(locator.avatar, locator.chatFile);
      } else {
        text = await readAbsText(sourcePath);
      }
      const { result } = mergeSTText(text, storyRef.current);
      if (result.changed) {
        onStoryUpdate((cur) => {
          const merged = mergeSTText(text, cur);
          return merged.result.changed ? merged.story : cur;
        });
      }
      toast({ title: tr("已导入 ST 更新"), description: result.summary });
      setStatus(null);
    } catch (error) {
      toast({
        title: tr("导入失败"),
        description: isCloud && error instanceof Error
          ? error.message
          : tr("无法读取来源文件，可到「导入与导出」手动重导"),
        variant: 'destructive',
      });
    } finally {
      setMerging(false);
    }
  };

  return (
    <Card className="fixed bottom-[calc(1.5rem+var(--mobile-tab-bar-h,0px)+env(safe-area-inset-bottom))] right-6 z-50 flex items-center gap-3 border-primary/40 p-3 shadow-lg">
      <DownloadCloud className="h-4 w-4 shrink-0 text-primary" />
      <span className="text-sm">
        {isCloud
          ? tr("云酒馆有更新：多 {{extra}} 楼（{{from}} → {{to}}）", { extra: status.extraFloors, from: status.steFloors, to: status.stFloors })
          : tr("ST 端有更新：多 {{extra}} 楼（{{from}} → {{to}}）", { extra: status.extraFloors, from: status.steFloors, to: status.stFloors })}
      </span>
      <Button size="sm" onClick={() => void handleApply()} disabled={merging}>
        {merging ? tr("导入中…") : tr("导入更新")}
      </Button>
      <Button size="icon" variant="ghost" onClick={() => setDismissed(true)} aria-label={tr("忽略本次更新提示")}>
        <X className="h-4 w-4" />
      </Button>
    </Card>
  );
}
