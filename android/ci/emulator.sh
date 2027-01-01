#!/usr/bin/env bash
# Runs inside the CI emulator against ci/fake_jellyfin.py.
# Usage: emulator.sh APK OUTDIR PACKAGE SERVERDIR
set -euo pipefail
APK=$1 OUT=$2 PKG=$3 SRV=$4
. "$(dirname "$0")/lib.sh"

up; rm -f "$SRV/slow"
SDK=$(adb shell getprop ro.build.version.sdk | tr -d '\r')
curl -sf --cacert "$SRV/ca.crt" --connect-to 10.0.2.2:8443:127.0.0.1:8443 "$URL/System/Info/Public" || { cat "$SRV/out.txt"; echo "::error::the fake server is not running"; exit 1; }
echo; : > "$REQ"
adb install -r "$APK"
prepare_device

echo "== starts and draws"
open_app; await_ui "Connect" 60; alive start; shot 01-start
PID=$(adb shell pidof "$PKG")

echo "== refuses a server whose CA is unknown, without trying plain http"
fill "https://192.168.0.111:18096" "10.0.2.2:8443"
await "handshake refused" '.tls_error'; sleep 5
alive "untrusted server"; shot 02-untrusted
seen '.path' && fail "a request got through without the CA"
[ "$(jq -s 'map(select(.tls_error)) | length' "$REQ")" = 1 ] || fail "expected exactly one refused handshake"

echo "== survives losing its window and its Activity"
adb shell input keyevent KEYCODE_HOME; sleep 2
open_app; sleep 3; alive reopen
adb shell am start -W -n "$MAIN" --activity-clear-task; sleep 3; alive "activity recreated"; shot 03-recreated
[ "$PID" = "$(adb shell pidof "$PKG")" ] || fail "the process was restarted along the way"

echo "== trusts the CA once the user has installed it"
trust_ca
adb shell am force-stop "$PKG"; fresh_log; open_app
fill "https://192.168.0.111:18096" "$URL"
await "Rust reached the server through the user CA" '.path=="/System/Info/Public"'
await_ui "Sign in"; shot 04-server

echo "== signs in and browses"
fill "User name" demo; adb shell input text demo; sleep 1; shot 05-password; enter
await "signed in" '.path=="/UserItems/Resume" and .auth'
await "artwork" '(.path // "") | contains("/Images/")'
await_ui "hero Test Film 1"; sleep 3; shot 06-home

echo "== the large cards on the home page"
# Every request asks the server for a size that fits.
await "a large picture" '(.path // "") | endswith("/Images/Backdrop")'
adb shell input swipe $((W * 85 / 100)) $((H * 35 / 100)) $((W * 20 / 100)) $((H * 35 / 100)) 250
await_ui "hero Test Film 2" 6; shot 06-home-second
await_ui "hero Test Film 3" 30 # by itself
adb shell input swipe $((W / 2)) $((H * 40 / 100)) $((W / 2)) $((H * 15 / 100)) 600; sleep 2; shot 06-home-rows # down, although the finger was on a card
adb shell input swipe $((W / 2)) $((H * 40 / 100)) $((W / 2)) $((H * 80 / 100)) 300; sleep 3
# The cards also move by themselves, on the slow emulator for seconds, and a tap then misses.
opened='(.path // "") | test("^/Items/m[0-9]+$")'
for _ in 1 2 3; do press "hero details"; sleep 4; seen "$opened" && break; done
await "a card opens its page" "$opened"
back; await_ui "hero Test Film"
adb shell am force-stop "$PKG"; fresh_log; : > "$REQ"
open_app
await "still signed in after a restart" '.path=="/UserItems/Resume" and .auth'
reach "Test Film 1"
await "details" '.path=="/Items/m1"'
await_ui "Resume"; sleep 2; shot 07-details

echo "== plays, with the chosen tracks, from the resume point"
press "Resume"
await "playback info" '.path=="/Items/m1/PlaybackInfo"'
await "ExoPlayer streams through the user CA with the header" '.path=="/Videos/m1/stream" and .auth and .query.static=="true"'
await "started at the resume point" '.path=="/Sessions/Playing" and .body.PositionTicks>=590000000'
await "progress is reported, with Hindi audio and the subtitle on" '.path=="/Sessions/Playing/Progress" and .body.PositionTicks>650000000 and .body.AudioStreamIndex==2 and .body.SubtitleStreamIndex==3'
shot 08-player

echo "== the player comes back after Android has killed the process"
adb shell input keyevent KEYCODE_HOME; sleep 3
# "am kill" only takes processes that Android considers safe to kill, which can take a moment.
OLD=$(adb shell pidof "$PKG")
killed() { adb shell am kill "$PKG"; sleep 1; [ -z "$(adb shell pidof "$PKG")" ]; }
until_ok "process killed" killed
: > "$REQ"; open_app
await "prepared again" '.path=="/Items/m1/PlaybackInfo"'
await "goes on where it was" '.path=="/Sessions/Playing" and .body.PositionTicks>650000000'
[ "$OLD" != "$(adb shell pidof "$PKG")" ] || fail "same process"
sleep 3; shot 09-player-restored; : > "$REQ"
back
await "stop is reported" '.path=="/Sessions/Playing/Stopped" and .body.PositionTicks>650000000'
await "the page is refreshed after playback" '.path=="/Items/m1"'
alive playback; await_ui "Resume"; sleep 2; shot 10-back
[ "$(convert "$OUT/10-back.png" -colorspace gray -format '%[fx:mean>0.03]' info:)" = 1 ] || fail "nothing is drawn after the player has closed"

echo "== progress made without a connection arrives later"
press "Resume"; await "playing again" '.path=="/Sessions/Playing"'; sleep 3
down; sleep 2; back; await_ui "Resume"; sleep 3; : > "$REQ"
adb shell am force-stop "$PKG"; fresh_log; open_app
press "Home"; await_ui "Offline" 60; await_ui "Test Film 1"; sleep 2; shot 11-offline
up; press "Offline"
await "the position is sent with its date" '.path=="/UserItems/m1/UserData" and .body.PlaybackPositionTicks>650000000 and (.body.LastPlayedDate|length)>10'
sleep 2; showing "Offline" && fail "still says offline"

echo "== player: what it knows about the film"
: > "$REQ"; press "Home"; press "Home"; reach "Test Film 3"; press "Play"
await "playing" '.path=="/Sessions/Playing"'; await "asked for segments" '.path=="/MediaSegments/m3" and .auth'
sleep 5; key MEDIA_PAUSE; sleep 2; shot 40-player-tools
player_press "Skip"; await "the intro is skipped" '.path=="/Sessions/Playing/Progress" and .body.PositionTicks>=250000000'
player_choose "Sleep timer" 5 41-sleep-menu; SLEEP=$SECONDS
from_now; player_press "Stats for nerds"; key MEDIA_PLAY; sleep 9; shot 42-stats
await_said "direct play" "^STATS Play: Direct play"
await_said "the file" "^STATS File: MKV"
await_said "the picture at the decoder" "^STATS Video: avc1.*640.360"
await_said "a decoder and its kind" "^STATS : (c2|OMX)[^ ]+ (hardware|software)"
await_said "frames" "^STATS Frames: [0-9.]+ fps, [1-9][0-9]* shown, [0-9]+ dropped"
await_said "buffer" "^STATS Buffer: [1-9]"
key MEDIA_PAUSE; sleep 2; shot 43-stats-and-buttons

echo "== player: single frames"
from_now; player_press "One frame on"; player_press "One frame on"; player_press "One frame back"; shot 44-frame
FRAMES=$(player_log | sed -nE 's/^HINT ([0-9]+):([0-9]+)\.([0-9]+)$/\1 \2 \3/p' | awk '{print ($1*60+$2)*1000+$3}' | tr '\n' ' '); echo "frames: $FRAMES"
read -r F1 F2 F3 <<< "$FRAMES"
within "one frame on is 1/24 s" $((F2 - F1)) 41 43; within "and back is the same frame" $((F3 - F1)) -1 1

echo "== player: subtitles"
from_now; key MEDIA_PLAY; sleep 12; BEFORE=$(lag); key MEDIA_PAUSE; sleep 2
within "subtitles in time" "$BEFORE" -50 400
player_press "Subtitles"
steps() { local x y; read -r x y < <(place "$1" JellyglassPlayer:D); adb shell "for i in \$(seq $2); do input tap $x $y; done"; sleep 2; }
from_now; steps "Delay more" 10; steps "Size more" 5; SET=$(set_to Delay); shot 45-subtitle-menu; back
from_now; key MEDIA_PLAY; sleep 13; shot 46-subtitle-late; LATE=$(lag); key MEDIA_PAUSE; sleep 2
within "later, as set to $SET" $((LATE - BEFORE - SET)) -200 200; [ "$SET" -ge 500 ] || fail "the delay was not set"
player_press "Subtitles"; from_now; steps "Delay less" 20; SET=$(set_to Delay); back
from_now; key MEDIA_PLAY; sleep 13; EARLY=$(lag); key MEDIA_PAUSE; sleep 2
within "earlier, as set to $SET" $((EARLY - BEFORE - SET)) -200 200; [ "$SET" -le -500 ] || fail "the subtitles are not early"
player_press "Subtitles"; steps "Delay reset" 1; steps "Size reset" 1; back

echo "== player: speed, chapters"
# One tap at a time until it says 1.1: a quick second tap is sometimes lost.
player_press "Speed"; from_now
for _ in 1 2 3 4; do said '^SET Fine 1\.1([^0-9]|$)' && break; player_press "Fine more"; done
shot 47-speed-menu; back
# A key that comes while the menu is still closing is lost.
from_now; for i in 1 2 3; do key RIGHT_BRACKET; echo "] pressed ($i)"; sleep 4; said "^HINT 1" && break; done
await_said "fine speed" "^HINT 1.15"
player_choose "Speed" 100
: > "$REQ"; player_choose "Chapters" 2 48-chapters
await "at the third chapter" '.path=="/Sessions/Playing/Progress" and .body.PositionTicks>=900000000 and .body.PositionTicks<950000000'

echo "== player: gestures"
gesture() { adb shell input swipe $((H * $1 / 100)) $((W * $2 / 100)) $((H * $3 / 100)) $((W * $4 / 100)) "$5"; }
from_now; key MEDIA_PLAY; sleep 5
for _ in $(seq 6); do adb shell "input tap $((H * 85 / 100)) $((W / 2)); input tap $((H * 85 / 100)) $((W / 2))"; sleep 1; said "^HINT .10 s" && break; done
await_said "double tap" "^HINT .[0-9]+ s"; key MEDIA_PAUSE; sleep 1; key MEDIA_PLAY; sleep 5
gesture 20 70 20 40 700; await_said "brightness" "^HINT Brightness"
gesture 80 40 80 70 700; await_said "volume" "^HINT Volume"
gesture 80 50 80 50 5000 & sleep 3; shot 49-hold; wait $!; await_said "double speed" "^HINT 2"
gesture 40 55 70 55 6000 & sleep 4; shot 50-scrub; wait $!
await "a sheet of thumbnails, with the header" '.path=="/Videos/m3/Trickplay/320/0.jpg" and .auth'
key Z; await_said "fills the screen" "^HINT Fill"; sleep 2; shot 51-fill; key Z; key Z
key MEDIA_PAUSE; sleep 2; player_press "Lock"; gesture 50 50 50 50 100; back; shot 52-locked
[ -z "$(place Pause JellyglassPlayer:D)$(place Play JellyglassPlayer:D)" ] || fail "the lock does not lock"
gesture 50 50 50 50 100; player_press "Unlock"

echo "== player: repeats from A to B until the sleep timer ends it"
player_choose "Chapters" 1; from_now
key L; await_said "A" "^HINT A at"; key MEDIA_PLAY; sleep 6; key L; await_said "B" "^HINT Repeats"
await_said "twice around" "^LOOP" 40; sleep 7; [ "$(player_log | grep -c ^LOOP)" -ge 2 ] || fail "went around only once"
key MEDIA_PAUSE; sleep 2; shot 53-loop; key MEDIA_PLAY
await_said "sleep timer" "^HINT Sleep timer: paused" $((330 - (SECONDS - SLEEP)))
key L

echo "== player: small window, which makes room for the next film"
player_press "Small window"; await_said "in the window" "^WINDOW true"; key MEDIA_PLAY; sleep 4; shot 54-window
: > "$REQ"; open_app; press "Home"; press "Home"; sleep 2
# The small window lies over the lower part of the page.
for _ in $(seq 12); do
  read -r _ y < <(place "Test Film 4") && [ "$y" -lt $((H * 55 / 100)) ] && break
  adb shell input swipe $((W / 2)) $((H * 60 / 100)) $((W / 2)) $((H * 45 / 100)) 600; sleep 2
done
shot 55-window-over-app; press "Test Film 4"; press "Play"
await "the first film is stopped" '.path=="/Sessions/Playing/Stopped" and .body.ItemId=="m3"'
await "the converted stream plays" '.path=="/Sessions/Playing" and .body.ItemId=="m4" and .body.PlayMethod=="Transcode"'
sleep 5; key I; sleep 4; shot 56-converted
await_said "how" "^STATS Play: Transcoding: sound only"; await_said "why" "^STATS Why: audio codec not supported"
key MEDIA_PAUSE; sleep 2; player_press "Audio"; shot 57-audio-menu; back; back; alive "player extras"; await_ui "download Test Film 4"; press "Home"; press "Home"

echo "== downloads with a notification, pauses and continues"
touch "$SRV/slow"; : > "$REQ"
reach "Test Film 2"; await_ui "download Test Film 2"
press "download Test Film 2"
await "the original file is requested with the header" '.path=="/Videos/m2/stream.mkv" and .auth and .query.static=="true"'
until_ok "foreground service" serving
sleep 3; shot 12-downloading
adb shell cmd statusbar expand-notifications; sleep 3; shot 13-notification
adb shell cmd statusbar collapse; sleep 2
adb shell dumpsys notification --noredact | grep -q "android.title=String (Test Film 2)" || fail "no notification"
press "Pause Test Film 2"; await_ui "Continue Test Film 2"
until_ok "no service while paused" not serving
sleep 2; press "Downloads"; await_ui "Continue Test Film 2"; sleep 2; shot 14-paused
: > "$REQ"; press "Continue Test Film 2"
until_ok "continues where it was" resumed
until_ok "service again" serving

echo "== goes on after the process was killed"
sleep 8; shot 15-continued
adb shell am force-stop "$PKG"; fresh_log; : > "$REQ"; open_app
until_ok "continues by itself" resumed
until_ok "service after a restart" serving
adb shell input keyevent KEYCODE_HOME; rm "$SRV/slow"
await "the separate subtitle too" '.path=="/Videos/m2/s2/Subtitles/4/0/Stream.vtt" and .auth'
until_ok "finished in the background, service gone" not serving

echo "== plays offline, with tracks"
down; adb shell am force-stop "$PKG"; fresh_log; open_app
press "Downloads"; await_ui "play Test Film 2"; sleep 2; shot 16-offline-library
press "play Test Film 2"; sleep 14; shot 17-offline-player
adb shell input keyevent KEYCODE_MEDIA_PAUSE; sleep 2
DB="/data/data/$PKG/files/jellyglass.db"
state() { adb shell "sqlite3 $DB 'select local, audio_index, subtitle_index from playback_session'" | tr -d '\r'; }
[ "$(state)" = "1|2|3" ] || fail "expected the local file with Hindi audio and the embedded subtitle, got $(state)"
shot 17-player-controls
from_now; player_press "Stats for nerds"; sleep 2; await_said "from the file" "^STATS Play: Downloaded file"; shot 17-offline-stats; player_press "Stats for nerds"
player_press "Subtitles"; shot 18-subtitle-menu
player_press "Subtitles 4"; [ "$(state)" = "1|2|4" ] || fail "expected the separate subtitle, got $(state)"
player_press "Audio"; shot 18-audio-menu
player_press "Audio 1"; [ "$(state)" = "1|1|4" ] || fail "expected English audio, got $(state)"
player_press "Audio"; player_press "Audio 2"
player_press "Speed"; shot 18-speed-menu; back # closes the menu, not the player
at() { adb shell "sqlite3 $DB 'select position_ms from playback_session'" | tr -d '\r'; }
BEFORE=$(at); player_press "Forward 10 seconds"
[ $(($(at) - BEFORE)) -ge 9000 ] || fail "did not seek forward: $BEFORE to $(at)"
adb shell input keyevent KEYCODE_MEDIA_PLAY; sleep 14
[ "$(state)" = "1|2|4" ] || fail "expected the separate subtitle, got $(state)"
shot 19-offline-subtitle
adb shell input keyevent KEYCODE_MEDIA_PAUSE; sleep 1; adb shell am force-stop "$PKG"; fresh_log; : > "$REQ"

echo "== the offline position arrives"
up; open_app
await "synced after a kill" '.path=="/UserItems/m2/UserData" and .body.PlaybackPositionTicks>200000000'

echo "== deletes"
press "Downloads"; press "Delete Test Film 2"; press "Delete"
gone() { [ -z "$(adb shell "ls /data/data/$PKG/no_backup/downloads | grep m2")" ] && [ -z "$(adb shell "ls /data/data/$PKG/no_backup/artwork")" ]; }
until_ok "files and artwork are gone" gone

echo "== sets up Radarr and Sonarr"
arr_up() { fill "$1 address, e.g. 192.168.0.111:$2" "https://10.0.2.2:$3"; fill "$1 API key" "$4"; }
RADARR=0123456789abcdef0123456789abcdef SONARR=fedcba9876543210fedcba9876543210
press "Settings"; await_ui "no self-update" # this build has a throw-away key

echo "== a harder flick goes farther"
flicks() { adb logcat -d -s Jellyglass:I | tr -d '\r-' | sed -n 's/.*FLICK //p'; }
# Leaves speed and distance in $V and $D once the page rests, which takes the slow emulator a while.
flick() {
  local before; before=$(flicks | wc -l); V=none D=none
  adb shell input swipe $((W / 2)) $((H * $1 / 100)) $((W / 2)) $((H * $2 / 100)) "$3"
  for _ in $(seq 25); do sleep 1; [ "$(flicks | wc -l)" -gt "$before" ] && { read -r V D < <(flicks | tail -1); break; }; done
  echo "swipe over $(($1 - $2))% in $3 ms: $V dp/s, went on for $D dp"
  [ "$V" != none ] || fail "a swipe was lost"
}
flick 60 40 400; SOFT=$V SOFT_WENT=$D
[ "$SOFT" -gt 0 ] || fail "a soft flick has no speed"
# "input" sends no movement at all, just the two ends, if the emulator is busy for that long. Then
# Android itself says 0, and it is tried again.
for _ in 1 2 3 4; do
  flick 30 80 400; flick 30 80 400 # back to the top
  flick 60 40 80; [ "$V" = 0 ] || break
done
[ "$V" -gt $((SOFT * 3)) ] && [ "$D" -gt $((SOFT_WENT * 3)) ] || fail "a hard flick is no faster than a soft one"
flick 30 80 400; flick 30 80 400; sleep 3 # until the places of the buttons are logged again
await_ui "no self-update"

arr_up Radarr 7878 8444 wrong; sleep 3; shot 21-wrong-key
asked '.app=="Radarr" and (.auth|not)' || fail "Radarr was not asked"
fill "clear Radarr API key" "$RADARR"; await_ui "change Radarr"
arr_up Sonarr 8989 8445 "$SONARR"; await_ui "change Sonarr"; sleep 1; shot 22-arr-ready

echo "== searches and adds"
press "Requests"; fill "Film or series to add" glass
await_ui "add Glass Onion Express"; await_ui "add Glass Planet"; sleep 2; shot 23-lookup
press "add Glass Onion Express"; await_ui "Add to Radarr"; press "HD-1080p"; shot 24-add; press "Add to Radarr"
until_ok "added with the chosen quality" asked '.app=="Radarr" and .method=="POST" and .path=="/api/v3/movie" and .body.tmdbId==904 and .body.qualityProfileId==4 and .body.addOptions.searchForMovie'
await_ui "releases Glass Onion Express"

echo "== queue, missing, calendar"
press "section Queue"; await_ui "queue Neon Harbor"; sleep 2; shot 25-queue
[ "$(count "queue Orbital Station")" = 1 ] || fail "a season pack is not one line"
press "section Missing"; await_ui "Night Ferry"; sleep 2; shot 26-missing
[ "$(count "Orbital Station") $(count "Night Ferry")" = "1 1" ] || fail "not one entry per series"
press "search Night Ferry"
until_ok "searches all twelve episodes" asked '.app=="Sonarr" and .path=="/api/v3/command" and .body.name=="EpisodeSearch" and (.body.episodeIds|length)==12'
# The last section is only half on a phone's screen.
read -r _ Y < <(place "section Missing"); adb shell input swipe $((W * 85 / 100)) "$Y" $((W * 25 / 100)) "$Y" 500; sleep 2
press "section Calendar"; until_ok "calendar" asked '.app=="Sonarr" and .path=="/api/v3/calendar"'; sleep 3; shot 27-calendar

echo "== interactive search"
press "section Missing"; press "releases Neon Harbor"
until_ok "asked for releases" asked '.path=="/api/v3/release" and .method=="GET" and .query.movieId=="1"'
await_ui "grab Good.Release.1080p"; sleep 1; shot 28-releases
press "grab Good.Release.1080p"
until_ok "grabbed" asked '.path=="/api/v3/release" and .method=="POST" and .body.guid=="g1"'
press "grab Rejected.Release.1080p"; sleep 1; shot 29-reject
asked '.body.guid=="g2"' && fail "a rejected release was grabbed without asking"
press "Download"
until_ok "grabbed after asking" asked '.path=="/api/v3/release" and .method=="POST" and .body.guid=="g2"'
sleep 2; back

echo "== remembers the servers, removes from the queue"
adb shell am force-stop "$PKG"; fresh_log; open_app
press "Requests"; press "section Queue"; press "remove Orbital Station"
press "Delete it in the download client"; press "Remove"
until_ok "removed" asked '.app=="Sonarr" and .method=="DELETE" and (.path|startswith("/api/v3/queue/5")) and .query.removeFromClient=="true" and .query.blocklist=="false"'
adb shell "grep -rlE '$RADARR|$SONARR|ci-token' /data/data/$PKG" | grep . && fail "a secret is stored in plain text"
asked '.auth|not' && [ "$(jq -s 'map(select(.auth|not))|length' "$SRV/arr.jsonl")" -gt 1 ] && fail "requests without the right key"

echo "== signs in to qBittorrent"
QBIT=ci-qbit-word NEON=Neon.Harbor.2009.1080p.BluRay.x264-FAKE MAGNET=00112233445566778899aabbccddeeff00112233
syncs() { jq -s 'map(select(.path|endswith("sync/maindata")))|length' "$SRV/qbit.jsonl"; }
press "Settings"; fill "qBittorrent address, e.g. 192.168.0.111:8080" "https://10.0.2.2:8446"
fill "qBittorrent user name" admin; fill "qBittorrent password" wrong
until_ok "the password was refused" torrents_asked '.version=="5.3" and .path=="/api/v2/auth/login"'; sleep 3; shot 60-qbit-wrong
fill "qBittorrent password" "$QBIT"; await_ui "sign out of qBittorrent"; sleep 1; shot 61-qbit-saved
[ "$(jq -s 'map(select(.path=="/api/v2/auth/login"))|length' "$SRV/qbit.jsonl")" = 2 ] || fail "not one login per try"

echo "== torrents"
press "Requests"; press "section Torrents"; await_ui "torrent $NEON"; sleep 3; shot 62-torrents
until_ok "asks only for changes" torrents_asked '.path=="/api/v2/sync/maindata" and .query!="rid=0"'
press "Pause $NEON"; await_ui "Resume $NEON"
torrents_asked '.version=="5.3" and .path=="/api/v2/torrents/stop" and .method=="POST"' || fail "not stopped the new way"
press "Resume $NEON"; await_ui "Pause $NEON"
adb shell input keyevent KEYCODE_HOME; sleep 5; N=$(syncs); sleep 6
[ "$(syncs)" = "$N" ] || fail "goes on asking in the background"
open_app; await_ui "torrent $NEON"; press "torrent $NEON"; await_ui "queue to the end"; sleep 3; shot 63-torrent
until_ok "files and trackers" torrents_asked '.path=="/api/v2/torrents/trackers"'
reach "Download limit 2.0 MB/s"
until_ok "limit" torrents_asked '.path=="/api/v2/torrents/setDownloadLimit" and .body.limit=="2097152"'
back; press "speed limits"; press "Alternative limits"; await_ui "Alternative download limit"; sleep 1; shot 64-limits; back
press "add torrent"; fill "Magnet link or .torrent address" "'magnet:?xt=urn:btih:$MAGNET&dn=New.Film'"; await_ui "torrent New.Film"; shot 65-added
torrents_asked '.path=="/api/v2/torrents/add" and (.body.urls|endswith("&dn=New.Film"))' || fail "the link arrived damaged"
press "torrent New.Film"; press "Delete"; await_ui "Also delete its files on the server"; shot 66-delete; press "Delete"
until_ok "deleted, files kept" torrents_asked '.path=="/api/v2/torrents/delete" and .body.deleteFiles=="false"'
await_ui "torrent $NEON"

echo "== qBittorrent: an expired session, a restart, an older version behind a path, signing out"
touch "$SRV/qbit-expire"; until_ok "signs in again" eval '[ "$(jq -s "map(select(.path==\"/api/v2/auth/login\"))|length" "$SRV/qbit.jsonl")" = 3 ]'
sleep 3; adb shell am force-stop "$PKG"; fresh_log; open_app; press "Requests"; press "section Torrents"; await_ui "torrent $NEON"
[ "$(jq -s 'map(select(.path=="/api/v2/auth/login"))|length' "$SRV/qbit.jsonl")" = 3 ] || fail "signed in again although the session was saved"
adb shell "grep -rlE '$QBIT|QBT_SID|$NEON' /data/data/$PKG" | grep . && fail "something of qBittorrent is stored in plain text"
press "Settings"; press "change qBittorrent"; press "clear qBittorrent address, e.g. 192.168.0.111:8080"; sleep 3; adb shell input text "https://10.0.2.2:8447/qbit/"; sleep 1; enter
press "Test and save qBittorrent"; await_ui "sign out of qBittorrent"
press "Requests"; press "section Torrents"; press "Pause $NEON"; await_ui "Resume $NEON"
torrents_asked '.version=="4.6" and .path=="/qbit/api/v2/torrents/pause"' || fail "not paused the old way"
press "Settings"; press "sign out of qBittorrent"; until_ok "signed out" torrents_asked '.path=="/qbit/api/v2/auth/logout"'
until_ok "nothing is kept" not adb shell "ls /data/data/$PKG/no_backup/secrets/qbittorrent"

echo "== player on a tablet"
adb shell am force-stop "$PKG"; adb shell wm size 1600x2560; adb shell wm density 320; sleep 3
PHONE="$W $H $DPI"; W=1600 H=2560 DPI=320
fresh_log; open_app; sleep 3; shot 32-tablet-home; press "Home"; press "Home"; reach "Test Film 1"; : > "$REQ"
# The slow emulator sometimes loses this tap.
for _ in 1 2 3; do press "Resume"; sleep 8; seen '.path=="/Sessions/Playing"' && break; done; await "playing" '.path=="/Sessions/Playing"'
sleep 4; key I; sleep 3; key MEDIA_PAUSE; sleep 2; shot 58-tablet-player; player_press "Chapters"; shot 59-tablet-menu; back; back
adb shell am force-stop "$PKG"; adb shell wm size reset; adb shell wm density reset; sleep 3
read -r W H DPI <<< "$PHONE"; fresh_log; open_app; sleep 3

if [ "$SDK" -ge 35 ]; then
  echo "== Android's time limit"
  adb shell device_config put activity_manager data_sync_fgs_timeout_duration 15000
  touch "$SRV/slow"
  press "Home"; press "Home"; reach "Test Film 3"; press "download Test Film 3"
  until_ok "service" serving
  adb shell input keyevent KEYCODE_HOME # the time only counts in the background
  until_ok "stopped by the limit" not serving
  sleep 12; alive "time limit" # Android would crash an app that did not stop in time
  adb logcat -d -s Jellyglass:I | grep -q "download service: time limit" || fail "the service stopped for another reason"
  adb shell dumpsys notification --noredact | grep -q "android.title=String (Downloads stopped)" || fail "no notification about the limit"
  adb shell cmd statusbar expand-notifications; sleep 3; shot 30-time-limit; adb shell cmd statusbar collapse; sleep 1
  adb shell device_config delete activity_manager data_sync_fgs_timeout_duration
  open_app; until_ok "goes on once the app is opened" serving
  rm "$SRV/slow"; press "Downloads"; await_ui "play Test Film 3" 60; shot 31-after-limit
fi

echo "== Seerr: rows on the home page, a film and two seasons requested"
SEERR=00112233445566778899seerrkey
adb shell am force-stop "$PKG"; fresh_log; open_app; press "Settings"
fill "Seerr address, e.g. 192.168.0.111:5055" "https://10.0.2.2:8449"; fill "Seerr API key" "$SEERR"; await_ui "change Seerr"
there() { [ -n "$(place "$1")" ]; }
press "Home"; press "Home"; reach "Trending Amber Road" 24
until_ok "the page of a film" there "Request"; await_ui "IMDb 7.9"; await_ui "rated PG-13"; sleep 3; shot 71-seerr-film
until_ok "posters through Seerr, without the key" seerr_asked '.path=="/imageproxy/tmdb/t/p/w342/poster1.jpg" and (.key|not)'
until_ok "the wide artwork too" seerr_asked '.path=="/imageproxy/tmdb/t/p/w1280/backdrop1.jpg" and (.key|not)'
press "Trailer"
linked() { adb logcat -d -s Jellyglass:I | grep 'link to www.youtube.com' >/dev/null; }
until_ok "the trailer is handed to another app" linked
sleep 5; adb shell am force-stop com.android.chrome; open_app; sleep 3; await_ui "Trailer"
press "Request"
until_ok "film requested" seerr_asked '.method=="POST" and .path=="/api/v1/request" and .auth and .body.mediaType=="movie" and .body.mediaId==1'
await_ui "Requested"
reach "Recommended Quiet Comet" 20
until_ok "from one title on to the next" seerr_asked '.path=="/api/v1/movie/5"'
sleep 3; shot 75-seerr-recommended; back; sleep 2; await_ui "Recommendations"; shot 76-seerr-back
back; sleep 3; shot 70-seerr-rows
press "Trending Salt Marsh"; await_ui "Rotten Tomatoes 96%"; press "Choose seasons"; sleep 4; press "Season 2 (8 episodes)"; press "Season 3 (8 episodes)"; sleep 1; shot 72-seerr-series; press "Request 2 seasons"
until_ok "seasons requested" seerr_asked '.method=="POST" and .body.mediaType=="tv" and .body.mediaId==2 and .body.seasons==[2,3]'
sleep 3; shot 73-seerr-requested; back

echo "== Seerr away: the home page still works"
touch "$SRV/seerr-down"; adb shell am force-stop "$PKG"; fresh_log; : > "$REQ"; open_app; press "Home"; press "Home"
until_ok "asked while down" seerr_asked '.down and .path=="/api/v1/discover/trending"'
await "Jellyfin's home page is loaded" '.path=="/UserItems/Resume" and .auth'
await_ui "hero Test Film"; sleep 3; alive "Seerr down"; shot 74-seerr-down
rm "$SRV/seerr-down"
adb shell "grep -rl '$SEERR' /data/data/$PKG" | grep . && fail "the Seerr key is stored in plain text"

echo "== quality labels on posters, and OLED black"
# How bright the page is at its left edge, at $2 % of the height: 0 to 255 in each colour, summed.
margin() { local y=$((H * ${2:-50} / 100)); convert "$OUT/$1.png" -format "%[fx:round(255*(p{5,$y}.r+p{5,$y}.g+p{5,$y}.b))]" info:; }
# On the home page the neighbouring cards show at the edges, so look above them.
black_home() { [ "$(margin "$1" 10)" = 0 ] || fail "$1 is not black: $(margin "$1" 10)"; }
films() { press "Home"; press "Home"; sleep 3; reach "See all"; await_ui "Test Film 4"; sleep 3; }
labels() { screen | cut -d' ' -f3- | grep -c '^quality ' || true; }
: > "$REQ"; films
await "the list asks for stream data" '.path=="/Items" and (.query.fields|contains("MediaStreams"))'
await_ui "quality 4K · HDR: Test Film 1"; await_ui "quality 4K · DV: Test Film 2"; await_ui "quality HDR: Test Film 3"
showing ": Test Film 4" && fail "a film without anything special has a label"
shot 80-quality-labels
[ "$(margin 80-quality-labels)" -gt 0 ] || fail "the usual background is already black"
press "Settings"; press "Quality labels on posters"; press "OLED black"; sleep 2; shot 81-settings
: > "$REQ"; films
await "no stream data while labels are off" '.path=="/Items" and (.query.fields|contains("MediaStreams")|not)'
[ "$(labels)" = 0 ] || fail "labels are shown although switched off"
shot 82-black-library-without-labels
[ "$(margin 82-black-library-without-labels)" = 0 ] || fail "the background is not black: $(margin 82-black-library-without-labels)"
press "Settings"; press "Quality labels on posters"
films; await_ui "quality 4K · DV: Test Film 2"; shot 83-black-library
press "Home"; press "Home"; await_ui "hero details"; sleep 3; shot 84-black-home
black_home 84-black-home
press "Search"; sleep 2; shot 85-black-search
# It is remembered.
adb shell am force-stop "$PKG"; fresh_log; open_app; press "Home"; press "Home"; await_ui "hero details"; sleep 3; shot 86-black-after-restart
black_home 86-black-after-restart
press "Settings"; press "OLED black"; press "Home"; press "Home"; sleep 3

echo "== log"
fresh_log
grep -E "GPU:|AndroidRuntime" "$OUT/logcat.txt" | tail -20 || true
! grep -qE "FATAL EXCEPTION|panic:|cannot draw" "$OUT/logcat.txt" || fail "crash or panic in the log"
! grep -q "ANR in $PKG" "$OUT/logcat.txt" || fail "the app stopped responding"
! grep -qE "ci-token|$RADARR|$SONARR|$SEERR|$QBIT|QBT_SID_[0-9]+=|$MAGNET" "$OUT/logcat.txt" || fail "the access token is in the log"

print_shots
