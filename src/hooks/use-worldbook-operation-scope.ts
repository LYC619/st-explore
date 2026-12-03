import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getVaultEpoch, subscribeActiveVault } from '@/lib/vault/active';

export interface WorldbookOperationScope {
  generation: object;
  isCurrent: () => boolean;
  invalidate: () => void;
  trackUndoToast: (handle: { dismiss: () => void }) => void;
}

/** An accepted book owns operations until replacement, vault switch or unmount.
 * A fresh token (not the asset ID) prevents A → B → A from reviving old actions.
 * Entry hooks can also run standalone, with their own mount/vault lifetime.
 */
export function useWorldbookOperationScope(parent?: WorldbookOperationScope): WorldbookOperationScope {
  const [generation, setGeneration] = useState(() => ({ vaultEpoch: getVaultEpoch() }));
  const current = useRef(generation);
  const mounted = useRef(false);
  const undoToast = useRef<{ dismiss: () => void } | null>(null);
  const inherited = parent !== undefined;

  const dismissUndoToast = useCallback(() => {
    const handle = undoToast.current;
    undoToast.current = null;
    handle?.dismiss();
  }, []);

  const invalidate = useCallback(() => {
    current.current = { vaultEpoch: getVaultEpoch() };
    dismissUndoToast();
    setGeneration(current.current);
  }, [dismissUndoToast]);

  useLayoutEffect(() => {
    if (inherited) return;
    mounted.current = true;
    // StrictMode's effect replay must not revive callbacks from the first mount.
    setGeneration(current.current);
    const unsubscribe = subscribeActiveVault(invalidate);
    return () => {
      mounted.current = false;
      current.current = { vaultEpoch: getVaultEpoch() };
      dismissUndoToast();
      unsubscribe();
    };
  }, [inherited, invalidate, dismissUndoToast]);

  const scope = useMemo(() => {
    const isCurrent = () => mounted.current && current.current === generation && generation.vaultEpoch === getVaultEpoch();
    return {
      generation, isCurrent, invalidate,
      trackUndoToast: (handle: { dismiss: () => void }) => {
        if (!isCurrent()) { handle.dismiss(); return; }
        // The toast store displays one toast. Only retain our latest undo's own dismiss handle.
        dismissUndoToast();
        undoToast.current = handle;
      },
    };
  }, [generation, invalidate, dismissUndoToast]);
  return parent ?? scope;
}
