// OWNER: arr integration. "Fix CORS" help sheet: why the browser blocks Radarr/Sonarr and copy-paste reverse-proxy
// configs (Caddy, nginx, Docker Compose) pre-filled with this app's origin and the addresses the user entered.
import { useMemo, useState } from 'react';
import { GlassButton, GlassSegmented, GlassSheet } from '@/components/glass';
import { useArrStore } from './store';
import { DEFAULT_PROXY_PORTS, caddySnippet, composeSnippet, nginxSnippet, upstreamFromUrl } from './snippets';
import './arr.css';

type Kind = 'caddy' | 'nginx' | 'docker';

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

export function CorsHelpSheet({
  open,
  onClose,
  draft,
}: {
  open: boolean;
  onClose: () => void;
  /** Address typed in the connection sheet (not saved yet) that failed with CORS. */
  draft?: { service: 'radarr' | 'sonarr'; url: string };
}) {
  const storedRadarr = useArrStore((s) => s.radarr.url);
  const storedSonarr = useArrStore((s) => s.sonarr.url);
  const radarrUrl = draft?.service === 'radarr' && draft.url ? draft.url : storedRadarr;
  const sonarrUrl = draft?.service === 'sonarr' && draft.url ? draft.url : storedSonarr;
  const [kind, setKind] = useState<Kind>('caddy');
  const [copied, setCopied] = useState<string | null>(null);
  const origin = typeof location !== 'undefined' ? location.origin : 'https://jellyglass.example.com';
  const radarrHost = upstreamFromUrl(radarrUrl, '192.168.1.10:7878');
  const sonarrHost = upstreamFromUrl(sonarrUrl, '192.168.1.10:8989');
  const proxyHost = (() => {
    try {
      return new URL(radarrUrl || sonarrUrl).hostname || '<server-ip>';
    } catch {
      return '<server-ip>';
    }
  })();

  const text = useMemo(() => {
    const lan = { origin, radarrUpstream: radarrHost, sonarrUpstream: sonarrHost, radarrPort: DEFAULT_PROXY_PORTS.radarr, sonarrPort: DEFAULT_PROXY_PORTS.sonarr };
    if (kind === 'caddy') return caddySnippet(lan);
    if (kind === 'nginx') return nginxSnippet(lan);
    const docker = { ...lan, radarrUpstream: 'radarr:7878', sonarrUpstream: 'sonarr:8989' };
    return `${composeSnippet(docker)}\n# ./arr-cors/Caddyfile\n${caddySnippet(docker)}`;
  }, [kind, origin, radarrHost, sonarrHost]);

  return (
    <GlassSheet open={open} onClose={onClose} title="Fix CORS" aria-label="Fix CORS for Radarr and Sonarr" className="arr-sheet arr-cors">
      <p className="arr-cors__p">
        Jellyglass runs in your browser at <code>{origin}</code> and calls Radarr/Sonarr directly. The browser only lets it read the reply when the server
        says this origin is allowed (CORS headers). If yours doesn't, no setting in the app can change that: put a tiny proxy in front that adds the headers.
      </p>
      <ol className="arr-cors__steps">
        <li>Run one of the configs below on the machine that runs Radarr/Sonarr.</li>
        <li>
          In Settings &gt; Integrations use the proxy instead: Radarr <code>http://{proxyHost}:{DEFAULT_PROXY_PORTS.radarr}</code>, Sonarr{' '}
          <code>http://{proxyHost}:{DEFAULT_PROXY_PORTS.sonarr}</code>.
        </li>
        <li>Tap Test connection again.</li>
      </ol>
      <GlassSegmented
        size="sm"
        aria-label="Proxy type"
        options={[
          { value: 'caddy', label: 'Caddy' },
          { value: 'nginx', label: 'nginx' },
          { value: 'docker', label: 'Docker' },
        ]}
        value={kind}
        onChange={(v) => {
          setKind(v);
          setCopied(null);
        }}
      />
      <pre className="arr-code" tabIndex={0} aria-label={`${kind} configuration`}>
        <code>{text}</code>
      </pre>
      <div className="arr-sheet__actions">
        <span className="jg-muted arr-cors__copied" role="status">
          {copied}
        </span>
        <GlassButton
          size="sm"
          onClick={() => void copyText(text).then((ok) => setCopied(ok ? 'Copied' : 'Copy failed: select the text manually'))}
        >
          Copy
        </GlassButton>
        <GlassButton size="sm" variant="primary" onClick={onClose}>
          Done
        </GlassButton>
      </div>
      <p className="arr-cors__note jg-muted">
        Notes: the proxy answers the OPTIONS preflight itself and forwards everything else. The API key still travels in the X-Api-Key header, so only
        expose these ports on your LAN/VPN. If Jellyglass is https and the proxy is plain http, the browser may still block it as mixed content; give the
        proxy an https address (e.g. through your existing reverse proxy) if that happens. More in INTEGRATIONS.md.
      </p>
    </GlassSheet>
  );
}
