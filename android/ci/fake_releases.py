#!/usr/bin/env python3
"""Answers like GitHub's list of releases, for the updater. Not GitHub.

Usage: fake_releases.py SERVERDIR PORT [http]
Offers every SERVERDIR/releases/X.Y.Z/ with jellyglass.apk, jellyglass.apk.sha256 and notes.md, next to releases that must
be ignored. SERVERDIR/releases/limited: over the rate limit. SERVERDIR/releases/slow: 1.5 MB/s. Log: updates.jsonl.
"""
import http.server, json, os, pathlib, ssl, sys, time

ROOT, PORT, PLAIN = pathlib.Path(sys.argv[1]), int(sys.argv[2]), sys.argv[3:] == ["http"]
RELEASES = ROOT / "releases"
REPO = "/repos/anishsaha61/jellyglass/releases"


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def answer(self, status, body=b"", **headers):
        self.send_response(status)
        for k, v in headers.items():
            self.send_header(k.replace("_", "-"), str(v))
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            if (RELEASES / "slow").exists():
                for i in range(0, len(body), 150_000):
                    self.wfile.write(body[i : i + 150_000])
                    time.sleep(0.1)
            else:
                self.wfile.write(body)
        except OSError:
            self.close_connection = True

    def release(self, tag, folder, prerelease=False):
        base = f"{'http' if PLAIN else 'https'}://{self.headers['Host']}/download/{tag}"
        files = [(n, folder / n) for n in ("jellyglass.apk", "jellyglass.apk.sha256")]
        return {
            "tag_name": tag, "draft": False, "prerelease": prerelease, "body": (folder / "notes.md").read_text(),
            "assets": [{"name": n, "size": f.stat().st_size, "state": "uploaded", "browser_download_url": f"{base}/{n}"} for n, f in files],
        }

    def do_GET(self):
        path = self.path.split("?")[0]
        rng = self.headers.get("Range")
        with open(ROOT / "updates.jsonl", "a") as log:
            log.write(json.dumps({"path": path, "range": rng, "auth": "Authorization" in self.headers}) + "\n")
        if path == REPO:
            if (RELEASES / "limited").exists():
                return self.answer(403, b"{}", X_RateLimit_Remaining=0, X_RateLimit_Reset=int(time.time()) + 1800)
            real = sorted(d for d in RELEASES.iterdir() if (d / "jellyglass.apk").exists())
            out = [self.release("android-latest", d, True) for d in real[:1]] + [self.release("v99.0.0", d) for d in real[:1]]
            out += [self.release(f"android-v{d.name}", d) for d in real]
            return self.answer(200, json.dumps(out).encode(), Content_Type="application/json")
        parts = path.strip("/").split("/")
        if len(parts) == 3 and parts[0] == "download" and ".." not in parts:
            # Like GitHub, which sends one on to its storage.
            return self.answer(302, Location="/store/" + "/".join(parts[1:]))
        file = RELEASES / parts[1].removeprefix("android-v") / parts[2] if len(parts) == 3 and parts[0] == "store" and ".." not in parts else None
        if not file or not file.is_file():
            return self.answer(404)
        data = file.read_bytes()
        if not rng:
            return self.answer(200, data)
        a, b = rng.removeprefix("bytes=").split("-")
        a, b = int(a), min(int(b or len(data)), len(data) - 1)
        self.answer(206, data[a : b + 1], Content_Range=f"bytes {a}-{b}/{len(data)}")


os.makedirs(RELEASES, exist_ok=True)
server = http.server.ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
if not PLAIN:
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(ROOT / "server.pem")
    server.socket = tls.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
server.serve_forever()
