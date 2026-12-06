// OWNER: foundation (core). Auth/session store (zustand, persisted to localStorage).
import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { api, resolveServer, type JellyfinClient } from '@/api/jellyfin';
import { getDeviceId } from '@/lib/device';
import { queryClient } from '@/lib/queryClient';

export interface AuthState {
  serverUrl: string | null;
  serverName: string | null;
  serverVersion: string | null;
  serverId: string | null;
  token: string | null;
  userId: string | null;
  userName: string | null;
  userImageTag: string | null;
  isAdmin: boolean;
  deviceId: string;
  /** Last server address the user typed (kept after logout to prefill the form). */
  lastServerInput: string | null;

  /** Resolve server, authenticate, persist session. Throws Error with a user-facing message. */
  login: (serverInput: string, username: string, password: string) => Promise<void>;
  /** Clear the session (best-effort server logout unless `remote` is false) and cached queries. */
  logout: (opts?: { remote?: boolean }) => Promise<void>;
}

type PersistedAuth = Pick<
  AuthState,
  | 'serverUrl'
  | 'serverName'
  | 'serverVersion'
  | 'serverId'
  | 'token'
  | 'userId'
  | 'userName'
  | 'userImageTag'
  | 'isAdmin'
  | 'lastServerInput'
>;

const signedOut = {
  token: null,
  userId: null,
  userName: null,
  userImageTag: null,
  isAdmin: false,
} satisfies Partial<AuthState>;

export const useAuth = create<AuthState>()(
  persist(
    (set, get) => ({
      serverUrl: null,
      serverName: null,
      serverVersion: null,
      serverId: null,
      ...signedOut,
      deviceId: getDeviceId(),
      lastServerInput: null,

      async login(serverInput, username, password) {
        const { url, info } = await resolveServer(serverInput);
        api.configure({ serverUrl: url, serverVersion: info.Version ?? null });
        const result = await api.authenticateByName(url, username.trim(), password);
        set({
          serverUrl: url,
          serverName: info.ServerName ?? null,
          serverVersion: info.Version ?? null,
          serverId: result.ServerId ?? info.Id ?? null,
          token: result.AccessToken,
          userId: result.User.Id,
          userName: result.User.Name,
          userImageTag: result.User.PrimaryImageTag ?? null,
          isAdmin: !!result.User.Policy?.IsAdministrator,
          lastServerInput: serverInput.trim(),
        });
        queryClient.clear();
      },

      async logout(opts) {
        if (opts?.remote !== false && get().token) await api.logout();
        set({ ...signedOut });
        queryClient.clear();
        // Runtime-cached poster/backdrop images (service worker) belong to the signed-out user.
        if (typeof caches !== 'undefined') {
          for (const name of ['jellyfin-images-v1', 'jellyfin-images-v2']) void caches.delete(name).catch(() => undefined);
        }
      },
    }),
    {
      name: 'jellyglass.auth',
      version: 1,
      storage: createJSONStorage(() => localStorage),
      partialize: (s): PersistedAuth => ({
        serverUrl: s.serverUrl,
        serverName: s.serverName,
        serverVersion: s.serverVersion,
        serverId: s.serverId,
        token: s.token,
        userId: s.userId,
        userName: s.userName,
        userImageTag: s.userImageTag,
        isAdmin: s.isAdmin,
        lastServerInput: s.lastServerInput,
      }),
    },
  ),
);

// ---- keep the API singleton in sync with the store -------------------------

function syncClient(s: AuthState): void {
  api.configure({
    serverUrl: s.serverUrl,
    token: s.token,
    userId: s.userId,
    serverVersion: s.serverVersion,
    deviceId: s.deviceId,
  });
}

syncClient(useAuth.getState());
useAuth.subscribe(syncClient);

// Any 401 from an authenticated request => local logout (token revoked/expired).
let loggingOut = false;
api.onUnauthorized(() => {
  if (loggingOut) return;
  loggingOut = true;
  void useAuth
    .getState()
    .logout({ remote: false })
    .finally(() => {
      loggingOut = false;
    });
});

// ---- hooks / selectors ------------------------------------------------------

/** The configured Jellyfin client. Re-renders when the session changes. */
export function useApi(): JellyfinClient {
  // Subscribe to identity fields so consumers re-render on login/logout.
  useAuth((s) => s.token);
  useAuth((s) => s.serverUrl);
  return api;
}

export const useIsAuthenticated = (): boolean => useAuth((s) => !!(s.token && s.userId && s.serverUrl));
