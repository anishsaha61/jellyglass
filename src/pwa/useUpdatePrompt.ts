// OWNER: PWA/deploy agent.
import { useSyncExternalStore } from 'react';
import {
  applyUpdate,
  dismissNeedRefresh,
  dismissOfflineReady,
  getPwaState,
  subscribePwa,
} from './register';

export function useUpdatePrompt() {
  const s = useSyncExternalStore(subscribePwa, getPwaState, getPwaState);
  return {
    needRefresh: s.needRefresh,
    offlineReady: s.offlineReady,
    update: () => void applyUpdate(),
    dismissUpdate: dismissNeedRefresh,
    dismissOfflineReady,
  };
}
