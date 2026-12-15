import { useEffect } from 'react';
import { getLocale, subscribeLocale, tr } from '@/lib/i18n';
import { isTauri } from '@/lib/runtime';
import { useToast } from '@/hooks/use-toast';
import {
  ensureCloudConnectionsHydrated,
  getCloudCompanionStatus,
  handleCloudCapsuleAction,
  listenCloudCapsuleActions,
  notifyCloudCompanionCapsule,
  syncCloudCompanionPreferences,
  type STCloudCapsuleEvent,
} from '@/lib/st-cloud';

function describeActionStart(event: STCloudCapsuleEvent): string {
  const target = event.characterName?.trim() || event.avatar?.replace(/\.png$/i, '') || '';
  if (event.action === 'pull-current-character') {
    return target
      ? tr("正在从云酒馆收录角色「{{name}}」与关联世界书…", { name: target })
      : tr("正在从云酒馆收录当前角色与关联世界书…");
  }
  if (event.action === 'rescue-live-chat') {
    return tr("正在抢救云酒馆当前内存对话到本地库…");
  }
  return target
    ? tr("正在从云酒馆收录「{{name}}」的当前对话…", { name: target })
    : tr("正在从云酒馆收录当前对话…");
}

export function CloudCapsuleObserver() {
  const { toast } = useToast();

  useEffect(() => {
    void ensureCloudConnectionsHydrated().catch((error) => {
      console.warn('[st-cloud] 预热云连接名称缓存失败:', error instanceof Error ? error.name : 'Error');
    });
    if (!isTauri()) return;

    let unlisten: (() => void) | undefined;
    let active = true;

    void listenCloudCapsuleActions((event) => {
      const startMsg = describeActionStart(event);
      if (active) {
        toast({ title: tr("正在处理云酒馆收录"), description: startMsg, duration: 8000 });
      }
      void notifyCloudCompanionCapsule(event.connectionId, 'working', startMsg);

      void handleCloudCapsuleAction(event)
        .then((outcome) => {
          const summary = outcome.description ? `${outcome.title}：${outcome.description}` : outcome.title;
          void notifyCloudCompanionCapsule(event.connectionId, outcome.partial ? 'info' : 'success', summary);
          if (!active) return;
          toast({ title: outcome.title, description: outcome.description, duration: 8000 });
        })
        .catch((error) => {
          const errText = error instanceof Error ? error.message : String(error);
          void notifyCloudCompanionCapsule(
            event.connectionId,
            'error',
            tr("收录失败：{{reason}}", { reason: errText }),
          );
          if (!active) return;
          toast({
            title: tr("处理云酒馆操作失败"),
            description: errText,
            variant: 'destructive',
            duration: 10000,
          });
        });
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    }).catch((error) => {
      console.warn('[st-cloud] 注册云酒馆胶囊事件失败:', error instanceof Error ? error.name : 'Error');
    });

    const unsubLocale = subscribeLocale(() => {
      void getCloudCompanionStatus().then((st) => {
        if (st.open && st.connectionId) {
          void syncCloudCompanionPreferences(st.connectionId, { locale: getLocale() });
        }
      });
    });

    return () => {
      active = false;
      unlisten?.();
      unsubLocale();
    };
  }, [toast]);

  return null;
}
