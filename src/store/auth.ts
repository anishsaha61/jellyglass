// OWNER: foundation (core). Auth/session store (zustand, persisted to localStorage).
import { clearImageCaches } from '@/lib/jellyImage';
import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { ApiError, api, resolveServer, type JellyfinClient } from '@/api/jellyfin';
import { sameServerId } from '@/lib/serverAddress';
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
  /**
   * Point the session at a new address of the SAME server (checked by server id) without signing out. The first
   * address that answers wins. Downloads are keyed by item id, so they are unaffected. Throws a user-facing Error.
   */
  changeServer: (addresses: string[]) => Promise<void>;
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

      async changeServer(addresses) {
        let found: Awaited<ReturnType<typeof resolveServer>> | null = null;
        let lastErr: unknown;
        for (const a of addresses) {
          try {
            found = await resolveServer(a);
            break;
          } catch (e) {
            lastErr = e;
          }
        }
        if (!found) throw lastErr instanceof Error ? lastErr : new Error('Could not reach the server.');
        const { url, info } = found;
        // Checked before the token is ever sent to the new address.
        if (!sameServerId(info.Id, get().serverId)) {
          throw new Error(`${info.ServerName ?? 'That address'} is a different Jellyfin server. Sign out first, then sign in there.`);
        }
        const auth = api.authHeader();
        const res = await fetch(`${url}/Users/Me`, { headers: { Accept: 'application/json', Authorization: auth, 'X-Emby-Authorization': auth } });
        if (!res.ok) {
          throw new ApiError(res.status, url, res.status === 401 ? 'The server no longer accepts this sign-in. Sign out and sign in again.' : `Server responded ${res.status}`);
        }
        set({ serverUrl: url, serverName: info.ServerName ?? get().serverName, serverVersion: info.Version ?? get().serverVersion, lastServerInput: url });
        await queryClient.resetQueries();
      },

      async logout(opts) {
        if (opts?.remote !== false && get().token) await api.logout();
        set({ ...signedOut });
        queryClient.clear();
        // Cached poster/backdrop images (in-page blob loader) belong to the signed-out user.
        clearImageCaches();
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
