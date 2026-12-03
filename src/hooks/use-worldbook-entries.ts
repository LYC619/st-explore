import { tr } from '@/lib/i18n';
import { useCallback } from 'react';
import { DEFAULT_ENTRY } from '@/types/worldbook';
import type { WorldBook, WorldBookEntry } from '@/types/worldbook';
import { availableWorldbookIdentity, changeWorldbookUid } from '@/lib/worldbook-uid';
import type { ToastActionElement } from '@/components/ui/toast';
import type { useToast } from '@/hooks/use-toast';
import { useWorldbookOperationScope, type WorldbookOperationScope } from '@/hooks/use-worldbook-operation-scope';

type SetWorldbook = React.Dispatch<React.SetStateAction<WorldBook | null>>;
type Toast = ReturnType<typeof useToast>['toast'];

interface UseWorldbookEntriesOptions {
  operationScope?: WorldbookOperationScope;
  worldbook: WorldBook | null;
  setWorldbook: SetWorldbook;
  selectedUid: string | null;
  selectEntry: (key: string) => void;
  clearSelectedEntry: () => void;
  /** 追加/快速添加后要切回编辑模式，否则新条目在「快速添加」页看不见 */
  switchToEditTab: () => void;
  toast: Toast;
  renderUndoAction: (undo: () => void) => ToastActionElement;
}

export interface WorldbookEntryActions {
  updateEntry: (key: string, updated: WorldBookEntry) => void;
  toggleEnabled: (key: string, enabled: boolean) => void;
  addEntry: () => void;
  deleteEntry: (key: string) => void;
  /** 把另一本世界书的条目追加进来，key 与 uid 都顺延，避免覆盖 */
  appendWorldbook: (wb: WorldBook) => void;
  /** 快速添加：按 uid 作 key，保持与 ST 一致的映射 */
  quickAddEntries: (entries: WorldBookEntry[]) => void;
  applyPrefixCategorize: (updates: Record<string, { group: string; comment: string; order: number }>) => void;
}

/** 单条目与整书级别的条目增删改，全部走 setWorldbook 的函数式更新，不依赖挂载期快照 */
export function useWorldbookEntries({
  operationScope, worldbook, setWorldbook, selectedUid, selectEntry, clearSelectedEntry,
  switchToEditTab, toast, renderUndoAction,
}: UseWorldbookEntriesOptions): WorldbookEntryActions {
  const scope = useWorldbookOperationScope(operationScope);
  const updateEntry = useCallback((key: string, updated: WorldBookEntry) => {
    if (!worldbook?.entries[key]) return;
    try { changeWorldbookUid(worldbook, key, updated.uid); }
    catch (error) {
      toast({ title: tr("无法修改 UID"), description: String((error as Error).message), variant: 'destructive' });
      return;
    }
    setWorldbook((prev) => {
      if (!prev?.entries[key]) return prev;
      try {
        const changed = changeWorldbookUid(prev, key, updated.uid);
        return { ...changed, entries: { ...changed.entries, [key]: updated } };
      } catch { return prev; }
    });
  }, [setWorldbook, worldbook, toast]);

  const toggleEnabled = useCallback((key: string, enabled: boolean) => {
    setWorldbook((prev) => {
      if (!prev) return prev;
      const entry = prev.entries[key];
      return { ...prev, entries: { ...prev.entries, [key]: { ...entry, enabled } } };
    });
  }, [setWorldbook]);

  const addEntry = useCallback(() => {
    if (!worldbook) return;
    const { uid: newUid, key } = availableWorldbookIdentity(worldbook);
    const newEntry = { ...DEFAULT_ENTRY, uid: newUid, comment: '新条目' } as WorldBookEntry;
    setWorldbook((prev) => (prev ? { ...prev, entries: { ...prev.entries, [key]: newEntry } } : prev));
    selectEntry(key);
  }, [worldbook, setWorldbook, selectEntry]);

  const deleteEntry = useCallback((key: string) => {
    if (!scope.isCurrent()) return;
    const removed = worldbook?.entries[key];
    if (!removed) return;
    setWorldbook((prev) => {
      if (!scope.isCurrent() || !prev?.entries[key]) return prev;
      const { [key]: _dropped, ...rest } = prev.entries;
      return { ...prev, entries: rest };
    });
    if (selectedUid === key) clearSelectedEntry();
    if (removed) {
      const restore = removed;
      let consumed = false;
      scope.trackUndoToast(toast({
        title: tr("已删除条目"),
        description: restore.comment || tr("条目 {{v0}}", { v0: restore.uid }),
        action: renderUndoAction(() => {
          if (!scope.isCurrent() || consumed) return;
          consumed = true;
          setWorldbook((prev) => {
            if (!scope.isCurrent() || !prev) return prev;
            const identity = availableWorldbookIdentity(prev, restore.uid, key);
            return { ...prev, entries: { ...prev.entries, [identity.key]: { ...restore, uid: identity.uid } } };
          });
        }),
      }));
    }
  }, [worldbook, selectedUid, clearSelectedEntry, setWorldbook, toast, renderUndoAction, scope]);

  const appendWorldbook = useCallback((wb: WorldBook) => {
    setWorldbook((prev) => {
      if (!prev) return wb;
      const updated = { ...prev.entries };
      Object.values(wb.entries).forEach((e) => {
        const { key, uid } = availableWorldbookIdentity({ entries: updated });
        updated[key] = { ...e, uid };
      });
      return { ...prev, entries: updated };
    });
    const newCount = Object.keys(wb.entries).length;
    switchToEditTab();
    // 等状态更新完再提示，避免 toast 抢在列表刷新前弹出
    setTimeout(() => {
      toast({ title: tr("追加成功"), description: tr("已追加 {{v0}} 个条目", { v0: newCount }) });
    }, 0);
  }, [setWorldbook, switchToEditTab, toast]);

  const quickAddEntries = useCallback((newEntries: WorldBookEntry[]) => {
    setWorldbook((prev) => {
      const updated: Record<string, WorldBookEntry> = prev ? { ...prev.entries } : {};
      newEntries.forEach((e) => {
        const { key, uid } = availableWorldbookIdentity({ entries: updated }, e.uid);
        updated[key] = { ...e, uid };
      });
      return prev ? { ...prev, entries: updated } : { entries: updated };
    });
    switchToEditTab();
    toast({ title: tr("已添加"), description: tr("{{v0}} 个条目已添加到世界书", { v0: newEntries.length }) });
  }, [setWorldbook, switchToEditTab, toast]);

  const applyPrefixCategorize = useCallback((updates: Record<string, { group: string; comment: string; order: number }>) => {
    setWorldbook((prev) => {
      if (!prev) return prev;
      const updated = { ...prev.entries };
      Object.entries(updates).forEach(([key, { group, comment, order }]) => {
        if (updated[key]) updated[key] = { ...updated[key], group, comment, order };
      });
      return { ...prev, entries: updated };
    });
    toast({ title: tr("归类完成"), description: tr("已更新 {{v0}} 个条目的标签、前缀和 Order", { v0: Object.keys(updates).length }) });
  }, [setWorldbook, toast]);

  return { updateEntry, toggleEnabled, addEntry, deleteEntry, appendWorldbook, quickAddEntries, applyPrefixCategorize };
}
