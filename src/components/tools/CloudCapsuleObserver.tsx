import { useEffect } from 'react';
import { getLocale, subscribeLocale, tr } from '@/lib/i18n';
import { isTauri } from '@/lib/runtime';
import { useToast } from '@/hooks/use-toast';
import {
  ensureCloudConnectionsHydrated,
  getCloudCompanionStatus,
  handleCloudCapsuleAction,
  listenCloudCapsuleActions,
  syncCloudCompanionPreferences,
} from '@/lib/st-cloud';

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
      void handleCloudCapsuleAction(event)
        .then((outcome) => {
          if (!active) return;
          toast({ title: outcome.title, description: outcome.description });
        })
        .catch((error) => {
          if (!active) return;
          toast({
            title: tr("处理云酒馆操作失败"),
            description: error instanceof Error ? error.message : String(error),
            variant: 'destructive',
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
