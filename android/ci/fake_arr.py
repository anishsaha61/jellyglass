#!/usr/bin/env python3
"""A tiny Radarr and Sonarr (v3 API) for the emulator test. Usage: fake_arr.py DIR RADARR_PORT SONARR_PORT
With DIR/server.pem it speaks TLS, else plain http. Every request is appended to DIR/arr.jsonl. Shapes follow the
mocks of the web app's tests; this has never been compared with a real server."""
import json, os, ssl, sys, threading, time
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

DIR = sys.argv[1]
KEYS = {"Radarr": "0123456789abcdef0123456789abcdef", "Sonarr": "fedcba9876543210fedcba9876543210"}
LOG = open(os.path.join(DIR, "arr.jsonl"), "a", buffering=1)
GB = 1024**3
iso = lambda days: (datetime.now(timezone.utc) + timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%SZ")
poster = lambda i: [{"coverType": "poster", "url": f"/MediaCover/{i}/poster.jpg"}]


def movie(i, title, year, added=True, has_file=False):
    m = {"title": title, "year": year, "tmdbId": 900 + i, "overview": f"{title} from the fake Radarr.", "images": poster(i), "status": "released",
         "monitored": added, "hasFile": has_file, "isAvailable": True, "qualityProfileId": 1, "digitalRelease": iso(3)}
    return {"id": i, **m} if added else m


def series(i, title, added=True):
    s = {"title": title, "year": 2020, "tvdbId": 800 + i, "overview": f"{title} from the fake Sonarr.", "images": poster(i), "status": "continuing", "monitored": added,
         "seriesType": "standard", "seasonFolder": True, "qualityProfileId": 1, "seasons": [{"seasonNumber": n, "monitored": True} for n in (0, 1, 2)]}
    return {"id": i, **s} if added else s


def episode(i, of, season, number, days):
    return {"id": i, "seriesId": of["id"], "seasonNumber": season, "episodeNumber": number, "title": f"Part {number}", "airDateUtc": iso(days), "monitored": True, "hasFile": False}


MOVIES = [movie(1, "Neon Harbor", 2009), movie(2, "Copper Sky", 2025), movie(3, "Glass Horizon", 1995, has_file=True)]
NEW_MOVIES = [movie(4, "Glass Onion Express", 2022, added=False)]
SERIES = [series(1, "Orbital Station"), series(2, "Night Ferry")]
NEW_SERIES = [series(3, "Glass Planet", added=False)]
MISSING = [episode(10 + n, SERIES[0], 2, n, -n) for n in (4, 3)] + [episode(20 + n, SERIES[1], 1, n, -20 - n) for n in range(12, 0, -1)]
QUEUES = {
    "Radarr": [{"id": 1, "movieId": 1, "movie": MOVIES[0], "title": "Neon.Harbor.2009.1080p", "status": "downloading", "trackedDownloadState": "downloading", "trackedDownloadStatus": "ok",
                "size": 9 * GB, "sizeleft": 4 * GB, "timeleft": "00:12:00", "protocol": "torrent", "indexer": "Fake", "downloadId": "A"}],
    # One season pack: a row per episode, without the series object, as Sonarr may send it.
    "Sonarr": [{"id": 50 + n, "seriesId": 1, "episodeId": n, "episode": episode(n, SERIES[0], 1, n, -50), "title": "Orbital.Station.S01.1080p", "status": "downloading",
                "trackedDownloadState": "downloading", "trackedDownloadStatus": "ok", "size": 20 * GB, "sizeleft": 5 * GB, "timeleft": "01:05:00", "protocol": "usenet", "indexer": "Fake", "downloadId": "B"} for n in (1, 2, 3)],
}


def release(n, title, rejections=()):
    return {"guid": f"g{n}", "indexerId": 1, "title": title, "indexer": "Fake", "protocol": "torrent", "size": (4 + n) * GB, "ageMinutes": 600 * n, "age": n, "ageHours": 10 * n, "seeders": 50 - n,
            "leechers": 1, "quality": {"quality": {"name": "Bluray-1080p", "resolution": 1080}}, "qualityWeight": 10, "languages": [{"name": "English"}], "customFormats": [], "customFormatScore": 0,
            "rejected": bool(rejections), "rejections": list(rejections), "downloadAllowed": True}


RELEASES = [release(1, "Good.Release.1080p"), release(2, "Rejected.Release.1080p", ["Not an upgrade"])]


def handler(app):
    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):
            pass

        def reply(self, body, status=200, kind="application/json"):
            body = body if isinstance(body, bytes) else json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def handle_any(self):
            url = urlparse(self.path)
            q = {k: v[0] for k, v in parse_qs(url.query).items()}
            n = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(n) or b"{}")
            ok = self.headers.get("X-Api-Key") == KEYS[app]
            LOG.write(json.dumps({"app": app, "method": self.command, "path": url.path, "query": q, "auth": ok, "body": body}) + "\n")
            if not ok:
                return self.reply(b"", 401)
            if url.path.startswith("/MediaCover/"):
                return self.reply(open(os.path.join(DIR, "poster.jpg"), "rb").read(), kind="image/jpeg")
            self.api(url.path.removeprefix("/api/v3"), q, body)

        def api(self, path, q, body):
            films = app == "Radarr"
            post = self.command == "POST"
            page = lambda items: self.reply({"page": int(q.get("page", 1)), "totalRecords": len(items), "records": items if q.get("page", "1") == "1" else []})
            match path:
                case "/system/status":
                    return self.reply({"appName": app, "version": "5.0.0", "instanceName": app})
                case "/qualityprofile":
                    return self.reply([{"id": 1, "name": "Any"}, {"id": 4, "name": "HD-1080p"}])
                case "/rootfolder":
                    return self.reply([{"id": 1, "path": "/movies" if films else "/tv", "freeSpace": 900 * GB, "accessible": True}])
                case "/movie/lookup" | "/series/lookup":
                    known, new = (MOVIES, NEW_MOVIES) if films else (SERIES, NEW_SERIES)
                    term = q.get("term", "").lower()
                    added = {m["title"] for m in known}
                    return self.reply([m for m in known + [m for m in new if m["title"] not in added] if term in m["title"].lower()])
                case "/movie" | "/series" if post:
                    known = MOVIES if films else SERIES
                    known.append({**body, "id": len(known) + 1})
                    return self.reply(known[-1], 201)
                case "/movie" | "/series":
                    return self.reply(MOVIES if films else SERIES)
                case "/queue":
                    return page(QUEUES[app])
                case "/wanted/missing":
                    if films:
                        return page([m for m in MOVIES if not m["hasFile"]])
                    return page([{**e, "series": next(s for s in SERIES if s["id"] == e["seriesId"])} for e in MISSING])
                case "/calendar":
                    if films:
                        return self.reply([MOVIES[1]])
                    return self.reply([{**episode(70 + d, SERIES[0], 2, 5 + d, d), "series": SERIES[0]} for d in (0, 1, 8)])
                case "/release" if post:
                    QUEUES[app].append({**QUEUES[app][0], "id": 90, "downloadId": "C", "size": GB, "sizeleft": GB})
                    return self.reply({})
                case "/release":
                    time.sleep(2)
                    return self.reply(RELEASES)
                case "/episode":
                    return self.reply([e for e in MISSING if str(e["seriesId"]) == q.get("seriesId")])
                case "/command" if post:
                    return self.reply({"id": 1, "name": body.get("name"), "status": "queued"}, 201)
            if path.startswith("/queue/") and self.command == "DELETE":
                gone = next((i for i in QUEUES[app] if str(i["id"]) == path[7:]), None)
                QUEUES[app][:] = [i for i in QUEUES[app] if gone and i["downloadId"] != gone["downloadId"]]
                return self.reply({})
            self.reply({"message": "NotFound"}, 404)

        do_GET = do_POST = do_PUT = do_DELETE = handle_any

    return H


def serve(app, port):
    server = ThreadingHTTPServer(("0.0.0.0", port), handler(app))
    server.daemon_threads = True
    pem = os.path.join(DIR, "server.pem")
    if os.path.exists(pem):
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(pem)
        server.socket = ctx.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
    server.serve_forever()


threading.Thread(target=serve, args=("Radarr", int(sys.argv[2])), daemon=True).start()
serve("Sonarr", int(sys.argv[3]))
