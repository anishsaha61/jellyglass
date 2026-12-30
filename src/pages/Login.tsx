// OWNER: pages agent. Sign-in: server check (name/version), credentials, remember server, mixed-content/CORS hints.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { GlassButton, GlassInput, GlassPanel } from '@/components/glass';
import { useAuth } from '@/store/auth';
import { isMixedContent, resolveServer, serverUrlCandidates, supportsModernRoutes } from '@/api/jellyfin';
import { httpsCandidates } from '@/lib/serverAddress';
import './Login.css';

const REMEMBER_KEY = 'jellyglass.rememberServer';

type Check =
  | { state: 'idle' }
  | { state: 'checking' }
  | { state: 'ok'; url: string; name: string; version: string; modern: boolean }
  | { state: 'error'; message: string; kind: 'mixed' | 'network' | 'other' };

function readRemember(): boolean {
  try {
    return localStorage.getItem(REMEMBER_KEY) !== '0';
  } catch {
    return true;
  }
}

function safeCandidates(input: string): string[] {
  try {
    return input.trim() ? serverUrlCandidates(input) : [];
  } catch {
    return [];
  }
}

export default function Login() {
  const login = useAuth((s) => s.login);
  const lastServer = useAuth((s) => s.lastServerInput ?? s.serverUrl ?? '');
  const navigate = useNavigate();
  const location = useLocation();
  const from = (location.state as { from?: string } | null)?.from ?? '/';

  const [remember, setRemember] = useState(readRemember);
  const [server, setServer] = useState(() => (readRemember() ? lastServer : ''));
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [check, setCheck] = useState<Check>({ state: 'idle' });
  const checkSeq = useRef(0);

  const first = safeCandidates(server)[0] ?? server;
  const mixedContent = isMixedContent(first) || (window.location.protocol === 'https:' && /^\s*http:\/\//i.test(server));

  async function runCheck(input: string) {
    const trimmed = input.trim();
    if (!trimmed) return setCheck({ state: 'idle' });
    const seq = ++checkSeq.current;
    setCheck({ state: 'checking' });
    try {
      const { url, info } = await resolveServer(trimmed);
      if (seq !== checkSeq.current) return;
      setCheck({
        state: 'ok',
        url,
        name: info.ServerName ?? 'Jellyfin server',
        version: info.Version ?? 'unknown version',
        modern: supportsModernRoutes(info.Version),
      });
    } catch (err) {
      if (seq !== checkSeq.current) return;
      const message = err instanceof Error ? err.message : 'Could not reach the server';
      const kind = /mixed content/i.test(message) ? 'mixed' : err instanceof TypeError || /network|fetch|reach|cors|timed? ?out/i.test(message) ? 'network' : 'other';
      setCheck({ state: 'error', message, kind });
    }
  }

  // Check the prefilled server once on mount.
  useEffect(() => {
    if (server) void runCheck(server);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Saved/typed http address that no longer answers: look for the same host on https.
  async function tryHttps() {
    const seq = ++checkSeq.current;
    setCheck({ state: 'checking' });
    for (const candidate of httpsCandidates(server.trim())) {
      try {
        const { url } = await resolveServer(candidate);
        if (seq !== checkSeq.current) return;
        setServer(url);
        return void runCheck(url);
      } catch {
        /* next candidate */
      }
    }
    if (seq !== checkSeq.current) return;
    setCheck({ state: 'error', kind: 'network', message: 'No https answer on the usual ports. Type the full https address, including its port.' });
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      try {
        localStorage.setItem(REMEMBER_KEY, remember ? '1' : '0');
      } catch {
        /* ignore */
      }
      await login(server, username, password);
      if (!remember) useAuth.setState({ lastServerInput: null });
      navigate(from, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed');
    } finally {
      setBusy(false);
    }
  }

  const serverError = check.state === 'error' ? check.message : undefined;

  return (
    <div className="login">
      <GlassPanel variant="thick" className="login__panel">
        <div className="login__brand">
          <h1 className="login__title">Jellyglass</h1>
          <p className="login__subtitle jg-muted">Sign in to your Jellyfin server</p>
        </div>
        <form onSubmit={onSubmit} className="login__form" noValidate={false}>
          <GlassInput
            label="Server"
            placeholder="https://jellyfin.example.com"
            value={server}
            onChange={(e) => {
              setServer(e.target.value);
              if (check.state !== 'idle') {
                checkSeq.current++;
                setCheck({ state: 'idle' });
              }
            }}
            onBlur={() => server.trim() && check.state === 'idle' && void runCheck(server)}
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            autoComplete="url"
            error={serverError}
            required
          />

          <div className="login__server-status" aria-live="polite">
            {check.state === 'checking' ? <span className="jg-muted">Checking server...</span> : null}
            {check.state === 'ok' ? (
              <span className="login__ok">
                <span className="login__dot" aria-hidden="true" />
                <strong>{check.name}</strong> <span className="jg-muted">v{check.version}</span>
                <span className="login__url jg-muted">{check.url}</span>
              </span>
            ) : null}
            {check.state === 'ok' && !check.modern ? (
              <span className="jg-warning login__legacy">Older server detected; some features may behave differently.</span>
            ) : null}
            {check.state === 'idle' && server.trim() ? (
              <button type="button" className="link-button" onClick={() => void runCheck(server)}>
                Check server
              </button>
            ) : null}
            {check.state === 'error' ? (
              <button type="button" className="link-button" onClick={() => void runCheck(server)}>
                Retry
              </button>
            ) : null}
            {check.state === 'error' && httpsCandidates(server.trim()).length ? (
              <button type="button" className="link-button" onClick={() => void tryHttps()}>
                Try https
              </button>
            ) : null}
          </div>

          <GlassInput
            label="Username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="username"
            required
          />
          <GlassInput
            label="Password"
            type={showPassword ? 'text' : 'password'}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
          />
          <div className="login__options">
            <label className="login__check">
              <input type="checkbox" checked={showPassword} onChange={(e) => setShowPassword(e.target.checked)} />
              Show password
            </label>
            <label className="login__check">
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
              Remember server
            </label>
          </div>

          {error ? (
            <div className="jg-error login__error" role="alert">
              {error}
            </div>
          ) : null}
          <GlassButton type="submit" variant="primary" size="lg" disabled={busy || !server.trim() || !username.trim()}>
            {busy ? 'Signing in...' : 'Sign in'}
          </GlassButton>
        </form>

        {mixedContent || check.state === 'error' ? (
          <div className="login__hints" role="note">
            {mixedContent ? (
              <p className="jg-warning">
                This app is loaded over HTTPS but the server address is HTTP. Browsers usually block that (mixed content).
                Chrome can allow it for a local IP address. Otherwise use an HTTPS address, for example behind a reverse proxy.
              </p>
            ) : null}
            {check.state === 'error' && check.kind === 'network' && !mixedContent ? (
              <p className="jg-warning">
                The server did not answer. Check the address and port, that the server is online, and that it allows
                cross-origin requests from this app (Jellyfin: Dashboard, Networking, CORS / known proxies).
              </p>
            ) : null}
          </div>
        ) : null}

        <details className="login__help">
          <summary>Trouble connecting?</summary>
          <ul>
            <li>Use the full address, for example https://jellyfin.example.com or http://192.168.1.10:8096.</li>
            <li>If Jellyglass is installed from an HTTPS site, your server must also be reachable over HTTPS.</li>
            <li>Own certificate authority (Caddy "tls internal"): install its root certificate on this phone. Tapping past the browser warning is temporary and breaks some features.</li>
            <li>Your server must allow cross-origin (CORS) requests from this app's origin.</li>
          </ul>
        </details>
      </GlassPanel>
    </div>
  );
}
