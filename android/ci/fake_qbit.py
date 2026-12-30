#!/usr/bin/env python3
"""A small qBittorrent (WebUI API v2) for tests. Usage: fake_qbit.py DIR PORT VERSION [BASE_PATH] [bypass] [password=...]
VERSION is 4.6, 5.1 or 5.3; what differs between them follows qBittorrent's source (release-4.6.7, 5.1.4, 5.3.2).
PORT 0 picks one and prints it. With DIR/server.pem it speaks TLS, else plain http. Requests go to DIR/qbit.jsonl,
without the values of passwords and cookies. User admin; the password is "p&ss+w0rd %41" unless given.
Files in DIR change its mind: qbit-expire (drop all sessions, once), qbit-down (answer 502)."""
import copy, json, os, re, secrets, ssl, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, parse_qsl, urlparse

DIR, PORT, VERSION = sys.argv[1], int(sys.argv[2]), sys.argv[3]
BASE = next((a for a in sys.argv[4:] if a.startswith("/")), "")
BYPASS = "bypass" in sys.argv[4:]
FIVE, NEWEST = VERSION[0] == "5", VERSION == "5.3"
FULL, API = {"4.6": ("v4.6.7", "2.9.3"), "5.1": ("v5.1.4", "2.11.4"), "5.3": ("v5.3.2", "2.16.2")}[VERSION]
USER, PASSWORD = "admin", next((a[9:] for a in sys.argv[4:] if a.startswith("password=")), "p&ss+w0rd %41")
LOG = open(os.path.join(DIR, "qbit.jsonl"), "a", buffering=1)
LOCK = threading.RLock()
MB, GB = 1024**2, 1024**3
NO_ETA = 8640000
WRITES = {"add", "delete", "recheck", "reannounce", "increasePrio", "decreasePrio", "topPrio", "bottomPrio", "setForceStart", "setDownloadLimit", "setUploadLimit",
          "toggleSpeedLimitsMode", "pause", "resume", "stop", "start"}


def torrent(name, state, progress, size, category="", down=0, up=0, eta=NO_ETA, seeds=0, peers=0, priority=0, added=0, **more):
    return {"name": name, "state": state, "progress": progress, "size": int(size), "total_size": int(size), "downloaded": int(size * progress), "uploaded": int(size * progress * 0.4),
            "amount_left": int(size * (1 - progress)), "dlspeed": int(down), "upspeed": int(up), "eta": eta, "num_seeds": seeds, "num_complete": seeds * 4 if seeds else -1,
            "num_leechs": peers, "num_incomplete": peers * 3 if peers else -1, "ratio": 0.4 if progress else 0, "category": category, "tags": "", "save_path": f"/data/torrents/{category}",
            "added_on": 1767000000 + added, "priority": priority, "force_start": False, "dl_limit": 0 if FIVE else -1, "up_limit": 0 if FIVE else -1,
            "tracker": "https://tracker.example/PASSKEY-0123/announce", "magnet_uri": "magnet:?xt=urn:btih:x", **more}


STOPPED = "stopped" if FIVE else "paused"
hash_of = lambda n: f"{n:02x}" * 20
TORRENTS = {hash_of(i + 1): t for i, t in enumerate([
    torrent("Neon.Harbor.2009.1080p.BluRay.x264-FAKE", "downloading", 0.45, 9.2 * GB, "radarr", 11.4 * MB, 0.3 * MB, 454, 12, 3, 1, 90),
    torrent("Orbital.Station.S02.COMPLETE.1080p.WEB-DL.DDP5.1.H.264-FAKE", "stalledDL", 0.12, 22.7 * GB, "sonarr", priority=2, added=80),
    torrent("ubuntu-24.04-desktop-amd64.iso", "uploading", 1, 5.7 * GB, "", 0, 1.8 * MB, NO_ETA, 0, 14, 0, 70),
    torrent("Copper.Sky.2025.2160p.UHD.BluRay.REMUX.HDR.HEVC-FAKE", "queuedDL", 0, 61.3 * GB, "radarr", priority=3, added=60),
    torrent("Night.Ferry.S01E01-E12.720p-FAKE", "stalledUP", 1, 8.1 * GB, "sonarr", added=50),
    torrent("Glass.Horizon.1995.1080p-FAKE", f"{STOPPED}DL", 0.71, 7.4 * GB, "radarr", priority=4, added=40),
    torrent("debian-13.0.0-amd64-netinst.iso", f"{STOPPED}UP", 1, 0.7 * GB, "", added=30),
    torrent("Lost.Files.2011.1080p-FAKE", "missingFiles", 0.33, 4.4 * GB, "radarr", added=20),
    torrent("magnet without details yet", "metaDL", 0, 0, "", priority=5, added=10),
])}
CATEGORIES = {c: {"name": c, "savePath": f"/data/torrents/{c}"} for c in ("books", "radarr", "sonarr")}
SERVER = {"dl_info_speed": 0, "up_info_speed": 0, "dl_rate_limit": 0, "up_rate_limit": 0, "use_alt_speed_limits": False, "queueing": True, "free_space_on_disk": 312 * GB,
          "connection_status": "connected", "refresh_interval": 1500, "alltime_dl": 5}
LIMITS = {False: [0, 0], True: [2 * MB, 512 * 1024]}
SESSIONS = {}  # cookie value -> what sync/maindata remembers
FAILED = [0]


def move():
    """The world goes on: called for each sync."""
    for t in TORRENTS.values():
        if t["state"] in ("downloading", "forcedDL"):
            wave = 1 + 0.15 * ((int(time.time() * 2) % 5) - 2) / 2
            t["dlspeed"] = int(11.4 * MB * wave)
            t["progress"] = min(0.99, t["progress"] + 0.0004)
        elif t["state"] not in ("uploading",):
            t["dlspeed"] = t["upspeed"] = 0
    alt = SERVER["use_alt_speed_limits"]
    SERVER.update(dl_info_speed=sum(t["dlspeed"] for t in TORRENTS.values()), up_info_speed=sum(t["upspeed"] for t in TORRENTS.values()),
                  dl_rate_limit=LIMITS[alt][0], up_rate_limit=LIMITS[alt][1])


def sync(memory, rid):
    """Full, or what changed since the answer that the client has (`rid`)."""
    move()
    now = {"torrents": copy.deepcopy(TORRENTS), "categories": copy.deepcopy(CATEGORIES), "server_state": dict(SERVER)}
    if rid > 0 and rid == memory["sent"]:
        memory["accepted"], memory["base"] = rid, memory["last"]
    full = not (rid > 0 and rid == memory["accepted"])
    out = {}
    if full:
        out = {**copy.deepcopy(now), "full_update": True}
    else:
        base = memory["base"]
        for key in ("torrents", "categories"):
            changed = {h: {k: v for k, v in t.items() if base[key].get(h, {}).get(k) != v} for h, t in now[key].items()}
            changed = {h: t for h, t in changed.items() if t}
            gone = [h for h in base[key] if h not in now[key]]
            out.update({key: changed} if changed else {})
            out.update({f"{key}_removed": gone} if gone else {})
        state = {k: v for k, v in now["server_state"].items() if base["server_state"].get(k) != v}
        out.update({"server_state": state} if state else {})
    memory["last"], memory["sent"] = now, memory["sent"] + 1
    return {**out, "rid": memory["sent"]}


def files(t):
    if t["state"] == "metaDL":
        return []
    names = [f"{t['name']}/{t['name']}.mkv", f"{t['name']}/Subs/English.srt", f"{t['name']}/Sample/sample.mkv"] if "FAKE" in t["name"] else [t["name"]]
    if "S01E01-E12" in t["name"]:
        names = [f"{t['name']}/Night.Ferry.S01E{n:02d}.720p-FAKE.mkv" for n in range(1, 13)]
    return [{"index": i, "name": n, "size": int(t["size"] / (1 if i == 0 or len(names) == 12 else 400)), "progress": t["progress"] if "Sample" not in n else 0,
             "priority": 0 if "Sample" in n else 1, "availability": 1, "piece_range": [0, 1]} for i, n in enumerate(names)]


def trackers(t):
    row = lambda url, status, msg="", seeds=0, peers=0, **more: {"url": url, "status": status, "msg": msg, "num_seeds": seeds, "num_leeches": peers, "num_peers": 0, "num_downloaded": -1, "tier": 0, **more}
    failing = 5 if NEWEST else 4
    return [row("** [DHT] **", 2, seeds=3, peers=8), row("** [PeX] **", 2), row("** [LSD] **", 0),
            row("https://tracker.example/PASSKEY-0123/announce", 2, "", 48, 9, **({"updating": False} if NEWEST else {})),
            row("udp://dead.example:6969/announce", failing, "unregistered torrent", -1, -1)]


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def reply(self, body="", status=200, cookie=None, kind="text/plain; charset=UTF-8"):
        if isinstance(body, (dict, list)):
            body, kind = json.dumps(body), "application/json"
        data = body.encode()
        self.send_response(status)
        if status != 204:
            self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        for c in ([cookie] if cookie else []):
            self.send_header("Set-Cookie", c)
        self.end_headers()
        self.wfile.write(data)

    def start_session(self):
        sid = secrets.token_urlsafe(24)
        SESSIONS[sid] = {"sent": 0, "accepted": -1, "last": None, "base": None}
        name = f"QBT_SID_{self.server.server_address[1]}" if NEWEST else "SID"
        return sid, f"{name}={sid}; HttpOnly; SameSite={'Lax' if NEWEST else 'Strict'}; path=/"

    def handle_any(self):
        url = urlparse(self.path)
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
        post = self.command == "POST"
        form = "application/x-www-form-urlencoded" in (self.headers.get("Content-Type") or "")
        params = dict(parse_qsl(body, keep_blank_values=True)) if post and form else {k: v[0] for k, v in parse_qs(url.query).items()} if not post else {}
        with LOCK:
            LOG.write(json.dumps({"version": VERSION, "method": self.command, "path": url.path, "query": url.query, "cookie": bool(self.headers.get("Cookie")),
                                  "body": {k: "..." if k == "password" else v for k, v in params.items()} if post else {}}) + "\n")
            if os.path.exists(os.path.join(DIR, "qbit-down")):
                return self.reply("Bad Gateway", 502)
            try:
                os.remove(os.path.join(DIR, "qbit-expire"))
                SESSIONS.clear()
            except FileNotFoundError:
                pass
            self.answer(url.path, params, post)

    def answer(self, path, p, post):
        # What a browser sends to protect against other sites; an app does best to send none of it.
        host = self.headers.get("Host", "")
        for header in ("Origin", "Referer"):
            sent = self.headers.get(header)
            if sent and urlparse(sent).netloc != host:
                return self.reply("Unauthorized", 401)
        # Host header validation, as if no proxy changed the header.
        name = urlparse(f"//{host}")
        if (name.port or 0) != self.server.server_address[1] or name.hostname not in ("127.0.0.1", "10.0.2.2"):
            return self.reply("Unauthorized", 401)
        if not path.startswith(f"{BASE}/"):
            return self.reply("Not Found", 404)
        path = path[len(BASE):]
        if not path.startswith("/api/v2/"):
            return self.reply("<!DOCTYPE html><title>qBittorrent</title>", kind="text/html")
        scope, _, action = path[len("/api/v2/"):].partition("/")

        jar = dict(re.findall(r"([^=;\s]+)=([^;]*)", self.headers.get("Cookie") or ""))
        sid = jar.get(f"QBT_SID_{self.server.server_address[1]}" if NEWEST else "SID")
        memory, cookie = SESSIONS.get(sid), None
        if memory is None and BYPASS:
            sid, cookie = self.start_session()
            memory = SESSIONS[sid]
        if (scope, action) == ("auth", "login"):
            return self.login(p, post, memory, cookie)
        if memory is None:
            return self.reply("Forbidden", 403)
        if action in WRITES and not post:
            return self.reply("Method Not Allowed", 405)
        status, body = self.call(scope, action, p, memory, sid)
        self.reply(body, status, cookie)

    def login(self, p, post, memory, cookie):
        if not post:
            return self.reply("Method Not Allowed", 405)
        ok = lambda c: self.reply("", 204, c) if NEWEST else self.reply("Ok.", 200, c)
        if memory is not None:
            return ok(cookie)  # whatever the password is
        if FAILED[0] >= 5:
            return self.reply("Your IP address has been banned after too many failed authentication attempts.", 403)
        if (p.get("username"), p.get("password")) != (USER, PASSWORD):
            FAILED[0] += 1
            return self.reply("Unauthorized", 401) if NEWEST else self.reply("Fails.")
        FAILED[0] = 0
        ok(self.start_session()[1])

    def call(self, scope, action, p, memory, sid):
        chosen = [TORRENTS[h] for h in p.get("hashes", "").split("|") if h in TORRENTS]
        match scope, action:
            case "auth", "logout":
                SESSIONS.pop(sid, None)
                return 200, ""
            case "app", "version":
                return 200, FULL
            case "app", "webapiVersion":
                return 200, API
            case "sync", "maindata":
                return 200, sync(memory, int(p.get("rid", 0)))
            case "torrents", "files" | "trackers":
                t = TORRENTS.get(p.get("hash"))
                return (200, files(t) if action == "files" else trackers(t)) if t else (404, "Not Found")
            case "torrents", ("pause" | "stop") as name if (name == "stop") == FIVE:
                for t in chosen:
                    t.update(state=f"{STOPPED}{'UP' if t['progress'] == 1 else 'DL'}", force_start=False, eta=NO_ETA)
            case "torrents", ("resume" | "start") as name if (name == "start") == FIVE:
                for t in chosen:
                    t.update(state="uploading" if t["progress"] == 1 else "downloading", eta=600)
            case "torrents", "setForceStart":
                for t in chosen:
                    on = p["value"] == "true"
                    t.update(state=("forced" + ("UP" if t["progress"] == 1 else "DL")) if on else ("uploading" if t["progress"] == 1 else "downloading"), force_start=on)
            case "torrents", "recheck":
                for t in chosen:
                    t.update(state="checkingUP" if t["progress"] == 1 else "checkingDL")
            case "torrents", "reannounce":
                pass
            case "torrents", "delete":
                assert p["deleteFiles"] in ("true", "false")
                for h in p["hashes"].split("|"):
                    TORRENTS.pop(h, None)
            case "torrents", "topPrio" | "bottomPrio" | "increasePrio" | "decreasePrio":
                if not SERVER["queueing"]:
                    return 409, "Torrent queueing must be enabled"
                queue = sorted((t for t in TORRENTS.values() if t["priority"] > 0), key=lambda t: t["priority"])
                for t in chosen:
                    if t in queue:
                        at = queue.index(t)
                        queue.remove(t)
                        queue.insert({"topPrio": 0, "bottomPrio": len(queue), "increasePrio": max(0, at - 1), "decreasePrio": at + 1}[action], t)
                for i, t in enumerate(queue):
                    t["priority"] = i + 1
            case "torrents", "setDownloadLimit" | "setUploadLimit":
                for t in chosen:
                    t["dl_limit" if "Down" in action else "up_limit"] = int(p["limit"])
            case "transfer", "setDownloadLimit" | "setUploadLimit":
                LIMITS[SERVER["use_alt_speed_limits"]]["Up" in action] = int(p["limit"]) // 1024 * 1024
            case "transfer", "speedLimitsMode":
                return 200, str(int(SERVER["use_alt_speed_limits"]))
            case "transfer", "toggleSpeedLimitsMode":
                SERVER["use_alt_speed_limits"] = not SERVER["use_alt_speed_limits"]
            case "torrents", "add":
                return self.add(p)
            case _:
                return 404, "Not Found"
        return 200, ""

    def add(self, p):
        link = p.get("urls", "")
        magnet = re.match(r"magnet:\?xt=urn:btih:([0-9a-fA-F]{40})", link)
        h = magnet[1].lower() if magnet else None
        if h in TORRENTS or not (magnet or link.startswith("http")):
            return (409, "Conflict") if NEWEST else (200, "Fails.")
        h = h or secrets.token_hex(20)
        named = parse_qs(urlparse(link).query).get("dn", [link.rsplit("/", 1)[-1]])[0]
        stopped = p.get("stopped" if FIVE else "paused") == "true"
        TORRENTS[h] = torrent(named, f"{STOPPED}DL" if stopped else "metaDL", 0, 0, p.get("category", ""), priority=len(TORRENTS) + 1, added=int(time.time()) - 1767000000)
        if not NEWEST:
            return 200, "Ok."
        return (200 if magnet else 202), {"success_count": int(bool(magnet)), "failure_count": 0, "pending_count": int(not magnet), "added_torrent_ids": [h] if magnet else []}

    do_GET = do_POST = handle_any


server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
server.daemon_threads = True
pem = os.path.join(DIR, "server.pem")
if os.path.exists(pem):
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(pem)
    server.socket = ctx.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
print(server.server_address[1], flush=True)
server.serve_forever()
