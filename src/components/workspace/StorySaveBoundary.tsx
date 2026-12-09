import { useContext, useEffect } from 'react';
import { UNSAFE_DataRouterContext, useBlocker } from 'react-router-dom';

export interface PendingStorySave {
  isPending: () => boolean;
  flush: () => Promise<void>;
  onError: (error: unknown) => void;
}

function RouteBoundary({ save }: { save: PendingStorySave }) {
  const blocker = useBlocker(({ currentLocation, nextLocation }) => (
    currentLocation.pathname !== nextLocation.pathname && save.isPending()
  ));
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    let active = true;
    void save.flush().then(() => {
      if (active) blocker.proceed();
    }).catch(error => {
      if (active) {
        blocker.reset();
        save.onError(error);
      }
    });
    return () => { active = false; };
  }, [blocker, save]);
  return null;
}

/** SummaryWorkspace owns the router blocker while its record editor is mounted. */
export function StorySaveBoundary({ save, guardRoute }: { save: PendingStorySave; guardRoute: boolean }) {
  const router = useContext(UNSAFE_DataRouterContext);
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!save.isPending()) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [save]);
  return router && guardRoute ? <RouteBoundary save={save} /> : null;
}
