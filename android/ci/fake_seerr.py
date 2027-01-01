#!/usr/bin/env python3
"""A tiny Seerr (/api/v1) for the emulator test. Usage: fake_seerr.py DIR PORT
With DIR/server.pem it speaks TLS, else plain http. Every request is appended to DIR/seerr.jsonl. While DIR/seerr-down
exists it answers everything with an error. Shapes follow Seerr's seerr-api.yml and server code; this has never been
compared with a real server."""
import json, os, ssl, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

DIR = sys.argv[1]
KEY = "00112233445566778899seerrkey"
LOG = open(os.path.join(DIR, "seerr.jsonl"), "a", buffering=1)
NAMES = {("movie", 1): "Amber Road", ("tv", 2): "Salt Marsh", ("movie", 3): "Paper Kite", ("tv", 4): "Iron Orchard",
         ("movie", 5): "Quiet Comet", ("tv", 6): "Winter Ferry"}
REQUESTS = {}  # (kind, id) -> seasons

OVERVIEW = ("A lighthouse keeper's daughter follows an old trade road inland to find out who has been sending her "
            "father's letters back, unopened, for twenty years.")
CAST = [{"id": n, "name": who, "character": role, **({"profilePath": f"/face{n}.jpg"} if n < 4 else {})}
        for n, (who, role) in enumerate((("Ada Example", "Mira"), ("Ben Sample", "The keeper"), ("Cleo Mock", "Juno"),
                                          ("Dev Placeholder", "Ferryman"), ("Eli Stub", "Postmaster")), 1)]


def details(kind, i):
    """Everything for one film and one series; the others have little, as unknown titles do."""
    if (kind, i) == ("movie", 1):
        return {"overview": OVERVIEW, "tagline": "Every road goes back somewhere.", "backdropPath": "/backdrop1.jpg",
                "releaseDate": "2026-03-01", "status": "Released", "runtime": 101, "voteAverage": 7.8, "voteCount": 412,
                "originalLanguage": "en", "spokenLanguages": [{"iso_639_1": "en", "english_name": "English", "name": "English"}],
                "budget": 24000000, "revenue": 131000000, "keywords": [{"name": "road trip"}, {"name": "letters"}],
                "productionCompanies": [{"name": "Fake Pictures"}],
                "releases": {"results": [{"iso_3166_1": "US", "release_dates": [{"certification": "PG-13", "type": 3}]}]},
                "relatedVideos": [{"site": "YouTube", "type": "Trailer", "key": "fakeTrailer1", "size": 1080, "name": "Trailer"}],
                "collection": {"id": 10, "name": "The Amber Collection"},
                "credits": {"cast": CAST, "crew": [{"job": "Director", "name": "Noor Fixture"}, {"job": "Screenplay", "name": "Sam Dummy"}]}}
    if (kind, i) == ("tv", 2):
        return {"overview": OVERVIEW, "tagline": "The tide keeps the books.", "backdropPath": "/backdrop2.jpg",
                "firstAirDate": "2023-09-14", "lastAirDate": "2026-02-19", "status": "Returning Series", "episodeRunTime": [48],
                "voteAverage": 8.3, "originalLanguage": "en", "spokenLanguages": [{"iso_639_1": "en", "englishName": "English"}],
                "contentRatings": {"results": [{"iso_3166_1": "US", "rating": "TV-14"}]},
                "createdBy": [{"name": "Noor Fixture"}], "networks": [{"name": "Mock TV"}],
                "credits": {"cast": CAST, "crew": []}}
    return {}


def media(kind, i):
    if (kind, i) == ("movie", 3):
        return {"status": 5}
    if (kind, i) not in REQUESTS:
        return {"status": 4, "seasons": [{"seasonNumber": 1, "status": 5}]} if kind == "tv" else None
    seasons = [{"seasonNumber": n, "status": 1} for n in REQUESTS[kind, i]]
    return {"status": 2 if kind == "movie" else 4, "seasons": [{"seasonNumber": 1, "status": 5}] if kind == "tv" else [],
            "requests": [{"status": 1, "is4k": False, "seasons": seasons}]}


def title(kind, i):
    name, date = ("title", "releaseDate") if kind == "movie" else ("name", "firstAirDate")
    t = {"id": i, "mediaType": kind, name: NAMES[kind, i], date: "2026-03-01", "posterPath": f"/poster{i}.jpg",
         "overview": f"{NAMES[kind, i]} from the fake Seerr."}
    if media(kind, i):
        t["mediaInfo"] = media(kind, i)
    return t


def page(*titles):
    return {"page": 1, "totalPages": 1, "totalResults": len(titles), "results": list(titles)}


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
        sent = self.headers.get("X-Api-Key")
        down = os.path.exists(os.path.join(DIR, "seerr-down"))
        LOG.write(json.dumps({"method": self.command, "path": url.path, "query": q, "auth": sent == KEY, "key": sent is not None,
                              "down": down, "body": body}) + "\n")
        if down:
            return self.reply({"message": "Seerr is down on purpose."}, 500)
        if url.path.startswith("/imageproxy/"):
            picture = "backdrop.jpg" if "/w1280/" in url.path else "poster.jpg"
            return self.reply(open(os.path.join(DIR, picture), "rb").read(), kind="image/jpeg")
        path = url.path.removeprefix("/api/v1")
        if path == "/status":
            return self.reply({"version": "3.0.0"})
        if path == "/settings/public":
            return self.reply({"initialized": True, "partialRequestsEnabled": True, "enableSpecialEpisodes": False})
        if sent != KEY:
            return self.reply({"status": 403, "error": "You do not have permission to access this endpoint"}, 403)
        match path.strip("/").split("/"):
            case ["auth", "me"]:
                return self.reply({"id": 1, "displayName": "admin"})
            case ["discover", "trending"]:
                return self.reply(page(title("movie", 1), title("tv", 2), {"id": 9, "mediaType": "person", "name": "Nobody"}))
            case ["discover", "movies"]:
                return self.reply(page(title("movie", 3)))
            case ["discover", "tv"]:
                return self.reply(page(title("tv", 4)))
            case ["discover", "movies", "upcoming"]:
                return self.reply(page(title("movie", 5)))
            case ["discover", "tv", "upcoming"]:
                return self.reply(page(title("tv", 6)))
            case ["movie" | "tv" as kind, i] if (kind, int(i)) in NAMES:
                t = title(kind, int(i)) | {"genres": [{"id": 18, "name": "Drama"}]} | details(kind, int(i))
                if kind == "movie":
                    return self.reply(t)
                return self.reply(t | {"seasons": [{"seasonNumber": n, "episodeCount": 8} for n in (0, 1, 2, 3)]})
            case ["movie", "1", "ratingscombined"]:
                return self.reply({"rt": {"criticsScore": 91, "audienceScore": 84}, "imdb": {"criticsScore": 7.9}})
            case ["tv", "2", "ratings"]:
                return self.reply({"criticsScore": 96})
            case ["movie", _, "recommendations"]:
                return self.reply(page(title("movie", 3), title("movie", 5)))
            case ["tv", _, "recommendations"]:
                return self.reply(page(title("tv", 4), title("tv", 6)))
            case ["movie", _, "similar"]:
                return self.reply(page(title("movie", 5)))
            case ["tv", _, "similar"]:  # broken on purpose: the page does without
                return self.reply({"message": "Unable to retrieve similar series."}, 500)
            case ["collection", "10"]:
                return self.reply({"id": 10, "name": "The Amber Collection", "parts": [title("movie", 1), title("movie", 3)]})
            case ["request"] if self.command == "POST":
                wanted = (body.get("mediaType"), body.get("mediaId"))
                if wanted not in NAMES:
                    return self.reply({"message": "Not found"}, 404)
                REQUESTS[wanted] = body.get("seasons") or []
                return self.reply({"id": len(REQUESTS), "status": 1}, 201)
        self.reply({"message": "Not found"}, 404)

    do_GET = do_POST = handle_any


server = ThreadingHTTPServer(("0.0.0.0", int(sys.argv[2])), H)
server.daemon_threads = True
pem = os.path.join(DIR, "server.pem")
if os.path.exists(pem):
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(pem)
    server.socket = ctx.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
server.serve_forever()
