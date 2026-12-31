#!/usr/bin/env python3
"""A tiny Jellyfin behind TLS for the emulator test. Usage: fake_jellyfin.py DIR PORT
DIR holds server.pem, video.mkv and poster.jpg; every request is appended to DIR/requests.jsonl.
While DIR/down exists every connection is dropped; while DIR/slow exists media trickles."""
import json, os, re, ssl, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

DIR, PORT = sys.argv[1], int(sys.argv[2])
TOKEN = "ci-token"
TICKS = 10_000_000
LOG = open(os.path.join(DIR, "requests.jsonl"), "a", buffering=1)


def movie(i, resume=0):
    return {
        "Id": f"m{i}", "Name": f"Test Film {i}", "Type": "Movie", "ProductionYear": 2000 + i, "RunTimeTicks": (400 if i == 2 else 1000) * TICKS,
        "CommunityRating": 7.5, "OfficialRating": "PG-13", "Genres": ["Drama", "Science Fiction"], "Overview": "A film made of coloured bars. परीक्षण फ़िल्म, টেস্ট চলচ্চিত্র।", "ImageTags": {"Primary": "p"}, "BackdropImageTags": ["b"],
        "UserData": {"PlaybackPositionTicks": resume * TICKS, "Played": False}, "MediaSources": [source(i)],
        "Chapters": [{"StartPositionTicks": s * TICKS, "Name": n} for s, n in ((0, "Bars"), (40, "More bars"), (90, "Even more bars"))],
        "Trickplay": {f"s{i}": {"320": {"Width": 320, "Height": 180, "TileWidth": 10, "TileHeight": 10, "ThumbnailCount": 18, "Interval": 10000, "Bandwidth": 9}}},
    }


def source(i):
    audio = lambda n, lang, name, default: {"Type": "Audio", "Index": n, "Codec": "aac", "Profile": "LC", "Channels": 2, "SampleRate": 44100, "BitRate": 128000, "Language": lang, "DisplayTitle": name, "IsDefault": default}
    # The fourth film cannot be played as it is: the server converts its sound.
    hls = {"TranscodingUrl": f"/videos/m4/master.m3u8?ApiKey={TOKEN}&TranscodeReasons=AudioCodecNotSupported"} if i == 4 else {}
    return {
        **hls, "Size": os.path.getsize(os.path.join(DIR, "video.mkv")), "Bitrate": 2500000,
        "Id": f"s{i}", "Container": "mkv", "SupportsDirectPlay": i != 4, "SupportsTranscoding": True, "DefaultAudioStreamIndex": 2, "DefaultSubtitleStreamIndex": 3,
        "MediaStreams": [{"Type": "Video", "Index": 0, "Codec": "h264", "Profile": "Constrained Baseline", "Level": 30, "Width": 640, "Height": 360, "AverageFrameRate": 24, "BitDepth": 8, "VideoRange": "SDR", "VideoRangeType": "SDR", "BitRate": 2200000}, audio(1, "eng", "English", True), audio(2, "hin", "Hindi", False),
                         {"Type": "Subtitle", "Index": 3, "Codec": "subrip", "Language": "eng", "DisplayTitle": "English", "IsTextSubtitleStream": True}]
        # A file of its own next to every film but the first.
        + [{"Type": "Subtitle", "Index": 4, "Codec": "subrip", "Language": "ben", "DisplayTitle": "Bengali file", "IsTextSubtitleStream": True, "IsExternal": True}] * (i > 1),
    }


MOVIES = [movie(1, 60)] + [movie(i) for i in range(2, 31)]


def listed(item, fields):
    """As Jellyfin does: streams only when asked for. Made up, to have every quality label:
    4K HDR, 4K Dolby Vision, 1080p HDR and nothing, in turns."""
    if "MediaStreams" not in fields.split(","):
        return item
    i = int(item["Id"][1:])
    width, height, video_range, kind = [(1920, 1080, "SDR", "SDR"), (3840, 2160, "HDR", "HDR10"), (3840, 1600, "HDR", "DOVIWithHDR10"), (1920, 1080, "HDR", "HDR10")][i % 4]
    video = {"Type": "Video", "Index": 0, "Width": width, "Height": height, "VideoRange": video_range, "VideoRangeType": kind}
    return {**item, "MediaStreams": [video] + source(i)["MediaStreams"][1:]}


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def user_data(self, i, change):
        """As in Jellyfin 12.4: only the fields that are sent change."""
        MOVIES[i - 1]["UserData"].update(change)
        self.reply(MOVIES[i - 1]["UserData"])

    def reply(self, body, kind="application/json", status=200, extra=()):
        if not isinstance(body, bytes):
            body = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        for k, v in extra:
            self.send_header(k, v)
        self.end_headers()
        try:
            if kind.startswith("video/") and os.path.exists(os.path.join(DIR, "slow")):
                for i in range(0, len(body), 32768):
                    self.wfile.write(body[i:i + 32768])
                    if os.path.exists(os.path.join(DIR, "slow")):
                        time.sleep(0.1)
                    if os.path.exists(os.path.join(DIR, "down")):
                        break
                self.wfile.flush()
            else:
                self.wfile.write(body)
        except OSError:
            self.close_connection = True  # the app hung up

    def file(self, name, kind):
        data = open(os.path.join(DIR, name), "rb").read()
        m = re.match(r"bytes=(\d+)-(\d*)", self.headers.get("Range", ""))
        if not m:
            return self.reply(data, kind, extra=[("Accept-Ranges", "bytes"), ("ETag", '"v1"')])
        a, b = int(m[1]), int(m[2] or len(data) - 1)
        self.reply(data[a:b + 1], kind, 206, [("Accept-Ranges", "bytes"), ("ETag", '"v1"'), ("Content-Range", f"bytes {a}-{b}/{len(data)}")])

    def handle_any(self):
        if os.path.exists(os.path.join(DIR, "down")):
            self.close_connection = True
            return
        url = urlparse(self.path)
        path, q = url.path, {k: v[0] for k, v in parse_qs(url.query).items()}
        n = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(n) or b"{}")
        signed_in = f'Token="{TOKEN}"' in self.headers.get("Authorization", "")
        LOG.write(json.dumps({"method": self.command, "path": path, "query": q, "auth": signed_in, "range": self.headers.get("Range"),
                              "body": {k: v for k, v in body.items() if k not in ("Pw", "DeviceProfile")}}) + "\n")
        if path == "/System/Info/Public":
            return self.reply({"Id": "ci", "ServerName": "CI Server", "Version": "12.4.0"})
        if path == "/Users/AuthenticateByName":
            ok = (body.get("Username"), body.get("Pw")) == ("demo", "demo")
            return self.reply({"User": {"Id": "u", "Name": "demo"}, "AccessToken": TOKEN, "ServerId": "ci"} if ok else {}, status=200 if ok else 401)
        if not signed_in:
            return self.reply({}, status=401)
        page = lambda items: self.reply({"Items": items, "TotalRecordCount": len(items), "StartIndex": 0})
        films = lambda some: [listed(m, q.get("fields", "")) for m in some]
        if path == "/UserViews":
            return page([{"Id": "lib", "Name": "Films", "Type": "CollectionFolder", "CollectionType": "movies", "ImageTags": {"Primary": "p"}}])
        if path == "/UserItems/Resume":
            return page(films(MOVIES[:1]))
        if path == "/Items/Latest":
            return self.reply(films(MOVIES[1:12]))
        if path == "/Items":
            a, n = int(q.get("startIndex", 0)), int(q.get("limit", 60))
            return self.reply({"Items": films(MOVIES[a:a + n]), "TotalRecordCount": len(MOVIES), "StartIndex": a})
        if "/Images/" in path:
            return self.file("poster.jpg", "image/jpeg")
        if re.fullmatch(r"/Videos/m\d+/Trickplay/320/0\.jpg", path):
            return self.file("sheet.jpg", "image/jpeg")
        if m := re.fullmatch(r"/videos/m4/([\w.]+)", path):
            return self.file("hls/" + m[1], "application/vnd.apple.mpegurl" if path.endswith(".m3u8") else "video/mp4")
        if re.fullmatch(r"/MediaSegments/m\d+", path):
            segment = lambda kind, a, b: {"Id": kind, "ItemId": "x", "Type": kind, "StartTicks": a * TICKS, "EndTicks": b * TICKS}
            return page([segment("Intro", 3, 25), segment("Outro", 165, 180)])
        if re.fullmatch(r"/Videos/m\d+/stream(\.mkv)?", path):
            return self.file("video.mkv", "video/x-matroska")
        if re.fullmatch(r"/Videos/m\d+/s\d+/Subtitles/[34]/0/Stream.vtt", path):
            cue = lambda i: f"00:{i * 3 // 60:02}:{i * 3 % 60:02}.000 --> 00:{i * 3 // 60:02}:{i * 3 % 60 + 2:02}.900\nSeparate file {i + 1}\n\n"
            return self.reply(("WEBVTT\n\n" + "".join(cue(i) for i in range(60))).encode(), "text/vtt")
        if m := re.fullmatch(r"/Items/m(\d+)/PlaybackInfo", path):
            return self.reply({"MediaSources": [source(int(m[1]))], "PlaySessionId": "ps"})
        if m := re.fullmatch(r"/UserItems/m(\d+)/UserData", path):
            return self.user_data(int(m[1]), body)
        if path == "/System/Configuration":
            return self.reply({"MinResumePct": 5, "MaxResumePct": 90, "MinResumeDurationSeconds": 60})
        if m := re.fullmatch(r"/Items/m(\d+)", path):
            return self.reply(listed(MOVIES[int(m[1]) - 1], q.get("fields", "")))
        if path.startswith("/Sessions/"):
            self.send_response(204)
            return self.end_headers()
        page([])

    do_GET = do_POST = do_DELETE = handle_any


ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(os.path.join(DIR, "server.pem"))


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def finish_request(self, request, address):  # handshake in the connection's own thread
        try:
            super().finish_request(ctx.wrap_socket(request, server_side=True), address)
        except (ssl.SSLError, OSError) as e:
            LOG.write(json.dumps({"tls_error": str(e)}) + "\n")


Server(("0.0.0.0", PORT), H).serve_forever()
