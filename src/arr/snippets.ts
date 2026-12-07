// OWNER: arr integration. Copy-paste reverse-proxy configs that add CORS headers in front of Radarr / Sonarr.
// Same content as INTEGRATIONS.md; pre-filled with this app's origin and the addresses the user entered.

export interface SnippetInput {
  /** Origin allowed to call the proxy, e.g. https://jellyglass.example.com */
  origin: string;
  /** Upstreams as reachable FROM THE PROXY (container name or LAN address). */
  radarrUpstream: string;
  sonarrUpstream: string;
  radarrPort: number;
  sonarrPort: number;
}

export const DEFAULT_PROXY_PORTS = { radarr: 17878, sonarr: 18989 } as const;

/** "http://192.168.1.5:7878/radarr" -> "192.168.1.5:7878" (+ the path is kept by the proxy as-is). */
export function upstreamFromUrl(url: string, fallback: string): string {
  try {
    const u = new URL(url);
    return u.host || fallback;
  } catch {
    return fallback;
  }
}

const HEADERS = 'X-Api-Key, Content-Type';
const METHODS = 'GET, POST, PUT, DELETE, OPTIONS';

export function caddySnippet(i: SnippetInput): string {
  const block = (port: number, upstream: string) => `:${port} {
	# Answer the CORS preflight ourselves (Radarr/Sonarr never see OPTIONS)
	@preflight method OPTIONS
	header {
		defer
		Access-Control-Allow-Origin "${i.origin}"
		Access-Control-Allow-Headers "${HEADERS}"
		Access-Control-Allow-Methods "${METHODS}"
		Access-Control-Max-Age "600"
		Vary "Origin"
	}
	respond @preflight 204
	reverse_proxy ${upstream} {
		# drop any CORS headers from upstream so the browser sees exactly one set
		header_down -Access-Control-Allow-Origin
		header_down -Access-Control-Allow-Headers
		header_down -Access-Control-Allow-Methods
	}
}`;
  return `# Caddyfile: CORS front for Radarr and Sonarr (plain http on the LAN)
{
	auto_https off
}

${block(i.radarrPort, i.radarrUpstream)}

${block(i.sonarrPort, i.sonarrUpstream)}
`;
}

export function nginxSnippet(i: SnippetInput): string {
  const server = (port: number, upstream: string) => `server {
    listen ${port};
    location / {
        if ($request_method = OPTIONS) {
            add_header Access-Control-Allow-Origin "${i.origin}" always;
            add_header Access-Control-Allow-Headers "${HEADERS}" always;
            add_header Access-Control-Allow-Methods "${METHODS}" always;
            add_header Access-Control-Max-Age 600 always;
            add_header Vary Origin always;
            return 204;
        }
        proxy_hide_header Access-Control-Allow-Origin;
        proxy_hide_header Access-Control-Allow-Headers;
        proxy_hide_header Access-Control-Allow-Methods;
        add_header Access-Control-Allow-Origin "${i.origin}" always;
        add_header Access-Control-Allow-Headers "${HEADERS}" always;
        add_header Access-Control-Allow-Methods "${METHODS}" always;
        add_header Vary Origin always;
        proxy_set_header Host $host;
        proxy_pass http://${upstream};
    }
}`;
  return `# nginx (http {} context, e.g. /etc/nginx/conf.d/arr-cors.conf)
${server(i.radarrPort, i.radarrUpstream)}

${server(i.sonarrPort, i.sonarrUpstream)}
`;
}

export function composeSnippet(i: SnippetInput): string {
  return `# docker-compose.yml: add next to radarr/sonarr (same network), then
# create ./arr-cors/Caddyfile with the Caddy snippet (upstreams radarr:7878 / sonarr:8989).
services:
  arr-cors:
    image: caddy:2-alpine
    restart: unless-stopped
    ports:
      - "${i.radarrPort}:${i.radarrPort}"
      - "${i.sonarrPort}:${i.sonarrPort}"
    volumes:
      - ./arr-cors/Caddyfile:/etc/caddy/Caddyfile:ro
    depends_on:
      - radarr
      - sonarr
`;
}
