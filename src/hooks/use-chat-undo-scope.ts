import { useCallback, useLayoutEffect, useRef } from 'react';
import { getVaultEpoch, subscribeActiveVault } from '@/lib/vault/active';
import type { toast } from '@/hooks/use-toast';

interface ChatUndoScope {
  storyId?: string;
  branchId?: string | null;
  sessionId: string;
  readerMode?: boolean;
}

type UndoToast = Pick<ReturnType<typeof toast>, 'id' | 'dismiss'>;
type GuardUndo = (undo: () => void) => () => void;
interface ActiveScope {
  vaultEpoch: number;
  toast: UndoToast | null;
}

/** Toast callbacks can outlive their workbench. Invalidate the whole undo, including
 * marker/favorite/settings writes, whenever its editable context is left.
 * The synchronous factory binds the callback and returned toast to the same scope. */
export function useChatUndoScope({ storyId, branchId, sessionId, readerMode = false }: ChatUndoScope) {
  const activeScope = useRef<ActiveScope | null>(null);

  useLayoutEffect(() => {
    const replaceScope = (next: ActiveScope | null) => {
      const previous = activeScope.current;
      activeScope.current = next;
      // toast().dismiss is bound to its returned id; never dismiss the global queue.
      previous?.toast?.dismiss();
      if (previous) previous.toast = null;
    };
    const renew = () => replaceScope(readerMode ? null : {
      vaultEpoch: getVaultEpoch(), toast: null,
    });
    renew();
    const unsubscribe = subscribeActiveVault(renew);
    return () => {
      unsubscribe();
      replaceScope(null);
    };
  }, [storyId, branchId, sessionId, readerMode]);

  return useCallback((createToast: (scopeUndo: GuardUndo) => UndoToast) => {
    const scope = activeScope.current;
    if (!scope || scope.vaultEpoch !== getVaultEpoch()) return;
    const isCurrent = () => activeScope.current === scope && scope.vaultEpoch === getVaultEpoch();
    const handle = createToast(undo => () => {
      if (isCurrent()) undo();
    });
    // Also handle a switch during toast creation without attaching it to the new scope.
    if (isCurrent()) {
      // The global store displays one toast; retain only our latest undo's handle.
      scope.toast?.dismiss();
      scope.toast = handle;
    } else handle.dismiss();
    return handle;
  }, []);
}
