#!/usr/bin/env bash
# Runs inside the CI emulator against ci/fake_jellyfin.py.
# Usage: emulator.sh APK OUTDIR PACKAGE SERVERDIR
set -euo pipefail
APK=$1 OUT=$2 PKG=$3 SRV=$4
MAIN="$PKG/me.anishsaha.jellyglass.MainActivity"
URL=https://10.0.2.2:8443
REQ="$SRV/requests.jsonl"
mkdir -p "$OUT"; touch "$REQ"

# Small copies in the job log, readable without downloading the artifact.
print_shots() { local f; for f in "$OUT"/*.png; do echo "SHOT $(basename "$f") $(convert "$f" -resize 400x -quality 55 jpg:- | base64 -w0)"; done; }
fail() { echo "::error::$1"; shot failure; adb logcat -d | grep -E "Jellyglass|AndroidRuntime|ExoPlayer|DEBUG  " | tail -120; echo "--- requests"; tail -40 "$REQ"; print_shots; exit 1; }
alive() { adb shell pidof "$PKG" >/dev/null || fail "app is not running after: $1"; }
shot() { adb exec-out screencap -p > "$OUT/$1.png" || true; }
seen() { jq -se "any(.[]; $1)" "$REQ" >/dev/null 2>&1; }
await() { for _ in $(seq "${3:-40}"); do seen "$2" && { echo "ok: $1"; return; }; sleep 1; done; fail "never happened: $1"; }

read -r W H < <(adb shell wm size | tail -1 | sed -E 's/.* ([0-9]+)x([0-9]+).*/\1 \2/')
DPI=$(adb shell wm density | tail -1 | grep -oE '[0-9]+$')
dp() { echo $(($1 * DPI / 160)); }
open_app() { adb shell am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n "$MAIN" >/dev/null; }
enter() { adb shell input keyevent KEYCODE_ENTER; }
back() { adb shell input keyevent KEYCODE_BACK; sleep 1; }

# With debug.jellyglass.trace the app logs "UI <serial> <x> <y> <name>" for all that can be tapped,
# then "UI <serial> end". Prints "x y name" of the newest complete list.
screen() { adb logcat -d -s Jellyglass:I | sed -n 's/.*: UI //p' | tr -d '\r' | awk '$2=="end"{if($1==n)out=buf;buf="";n="";next} {if($1!=n){n=$1;buf=""} s=$0;sub(/^[^ ]+ /,"",s);buf=buf s "\n"} END{printf "%s",out}'; }
place() { screen | awk -v want="$1" '{n=$0;sub(/^[^ ]+ [^ ]+ /,"",n);if(n==want){print $1,$2;exit}}'; }
showing() { screen | cut -d' ' -f3- | grep -qF -- "$1"; }
await_ui() { for _ in $(seq "${2:-30}"); do showing "$1" && { echo "ok: on screen: $1"; return; }; sleep 1; done; screen; fail "not on screen: $1"; }
# Tap something by name, scrolling to it if needed.
press() {
  local x y again
  for _ in $(seq 25); do
    read -r x y < <(place "$1") || { sleep 1; continue; }
    if [ "$y" -gt $((H - $(dp 118))) ] && [ "$y" -lt $((H * 9)) ] && ! [[ " Home Search Requests Downloads Settings " == *" $1 "* ]]; then
      adb shell input swipe $((W / 2)) $((H * 65 / 100)) $((W / 2)) $((H * 45 / 100)) 600; sleep 2; continue
    fi
    sleep 0.7; again=$(place "$1")
    [ "$again" = "$x $y" ] || continue # still moving
    adb shell input tap "$x" "$y"; echo "tap: $1"; sleep 1; return
  done
  screen; fail "cannot tap: $1"
}
down() { touch "$SRV/down"; }
fresh_log() { adb logcat -d >> "$OUT/logcat.txt"; adb logcat -c; }
up() { rm -f "$SRV/down"; }
resumed() { jq -se 'any(.[]; .path=="/Videos/m2/stream.mkv" and .auth and ((.range // "bytes=0-") | capture("bytes=(?<a>[0-9]+)").a | tonumber) as $a | $a > 0 and $a % 16777216 != 0)' "$REQ" >/dev/null 2>&1; } # 16 MiB: where parts begin
# Is the download service in the foreground?
serving() { adb shell dumpsys activity services "$PKG" | grep -q 'isForeground=true'; }
until_ok() { local what=$1; shift; for _ in $(seq 40); do "$@" && { echo "ok: $what"; return; }; sleep 1; done; fail "never happened: $what"; }
not() { ! "$@"; }
# Tap in the player, whose controls are ordinary Android views, by id or text.
tap_view() {
  local b
  adb shell uiautomator dump /data/local/tmp/ui.xml >/dev/null 2>&1 || true
  b=$(adb shell cat /data/local/tmp/ui.xml | tr '>' '\n' | grep -E "$1" | head -1 | grep -oE 'bounds="[^"]*"' | grep -oE '[0-9]+' | tr '\n' ' ')
  [ -n "$b" ] || fail "no view $1"
  set -- $b; adb shell input tap $((($1 + $3) / 2)) $((($2 + $4) / 2)); sleep 2
}

up; rm -f "$SRV/slow"
SDK=$(adb shell getprop ro.build.version.sdk | tr -d '\r')
curl -sf --cacert "$SRV/ca.crt" --connect-to 10.0.2.2:8443:127.0.0.1:8443 "$URL/System/Info/Public" || { cat "$SRV/out.txt"; echo "::error::the fake server is not running"; exit 1; }
echo; : > "$REQ"
adb install -r "$APK"
adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS || true
adb shell setprop debug.jellyglass.trace 1
adb logcat -G 16M
# The slow emulator's launcher likes to stop responding; its dialog would take our taps. ANRs of the
# app itself are looked for in the log at the end.
adb shell settings put global hide_error_dialogs 1
# "Viewing full screen" is shown once per device and would take the Back key from the player.
adb shell settings put secure immersive_mode_confirmations confirmed
adb shell am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null || true
adb logcat -c

echo "== starts and draws"
open_app; await_ui "Connect" 60; alive start; shot 01-start
PID=$(adb shell pidof "$PKG")

echo "== refuses a server whose CA is unknown, without trying plain http"
press "https://192.168.0.111:18096"; sleep 2
adb shell input text "10.0.2.2:8443"; sleep 1; enter; sleep 6
alive "untrusted server"; shot 02-untrusted
seen '.path' && fail "a request got through without the CA"
[ "$(jq -s 'map(select(.tls_error)) | length' "$REQ")" = 1 ] || fail "expected exactly one refused handshake"

echo "== survives losing its window and its Activity"
adb shell input keyevent KEYCODE_HOME; sleep 2
open_app; sleep 3; alive reopen
adb shell am start -W -n "$MAIN" --activity-clear-task; sleep 3; alive "activity recreated"; shot 03-recreated
[ "$PID" = "$(adb shell pidof "$PKG")" ] || fail "the process was restarted along the way"

echo "== trusts the CA once the user has installed it"
adb root; sleep 3; adb wait-for-device
CA=$(basename "$(ls "$SRV"/*.0)")
adb shell mkdir -p /data/misc/user/0/cacerts-added
adb push "$SRV/$CA" /data/misc/user/0/cacerts-added/
adb shell "chown -R system:system /data/misc/user/0/cacerts-added; chmod 755 /data/misc/user/0/cacerts-added; chmod 644 /data/misc/user/0/cacerts-added/*; restorecon -R /data/misc/user/0/cacerts-added"
adb shell am force-stop "$PKG"; fresh_log; open_app
press "https://192.168.0.111:18096"; sleep 1; adb shell input text "$URL"; sleep 1; enter
await "Rust reached the server through the user CA" '.path=="/System/Info/Public"'
await_ui "Sign in"; shot 04-server

echo "== signs in and browses"
press "User name"; adb shell input text demo; enter; sleep 1; adb shell input text demo; sleep 1; shot 05-password; enter
await "signed in" '.path=="/UserItems/Resume" and .auth'
await "artwork" '(.path // "") | contains("/Images/")'
await_ui "Test Film 1"; sleep 3; shot 06-home
adb shell am force-stop "$PKG"; fresh_log; : > "$REQ"
open_app
await "still signed in after a restart" '.path=="/UserItems/Resume" and .auth'
press "Test Film 1"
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
OLD=$(adb shell pidof "$PKG"); adb shell am kill "$PKG"; sleep 2
[ -z "$(adb shell pidof "$PKG")" ] || fail "the process was not killed"
: > "$REQ"; open_app
await "prepared again" '.path=="/Items/m1/PlaybackInfo"'
await "goes on where it was" '.path=="/Sessions/Playing" and .body.PositionTicks>650000000'
[ "$OLD" != "$(adb shell pidof "$PKG")" ] || fail "same process"
sleep 3; shot 09-player-restored; : > "$REQ"
back
await "stop is reported" '.path=="/Sessions/Playing/Stopped" and .body.PositionTicks>650000000'
await "the page is refreshed after playback" '.path=="/Items/m1"'
alive playback; await_ui "Resume"; shot 10-back

echo "== progress made without a connection arrives later"
press "Resume"; await "playing again" '.path=="/Sessions/Playing"'; sleep 3
down; sleep 2; back; await_ui "Resume"; sleep 3; : > "$REQ"
adb shell am force-stop "$PKG"; fresh_log; open_app
press "Home"; await_ui "Offline" 60; await_ui "Test Film 1"; sleep 2; shot 11-offline
up; press "Offline"
await "the position is sent with its date" '.path=="/UserItems/m1/UserData" and .body.PlaybackPositionTicks>650000000 and (.body.LastPlayedDate|length)>10'
sleep 2; showing "Offline" && fail "still says offline"

echo "== downloads with a notification, pauses and continues"
touch "$SRV/slow"; : > "$REQ"
press "Test Film 2"; await_ui "download Test Film 2"
press "download Test Film 2"
await "the original file is requested with the header" '.path=="/Videos/m2/stream.mkv" and .auth and .query.static=="true"'
until_ok "foreground service" serving
sleep 3; shot 12-downloading
adb shell cmd statusbar expand-notifications; sleep 3; shot 13-notification
adb shell cmd statusbar collapse; sleep 2
adb shell dumpsys notification --noredact | grep -q "android.title=String (Test Film 2)" || fail "no notification"
press "Pause Test Film 2"; await_ui "Continue Test Film 2"
until_ok "no service while paused" not serving
sleep 2; press "Downloads"; await_ui "Continue Test Film 2"; shot 14-paused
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
tap_view 'resource-id="[^"]*exo_subtitle"'; shot 18-subtitle-menu
tap_view 'text="[^"]*(Bengali|ben)[^"]*"'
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

if [ "$SDK" -ge 35 ]; then
  echo "== Android's time limit"
  adb shell device_config put activity_manager data_sync_fgs_timeout_duration 15000
  touch "$SRV/slow"
  press "Home"; press "Test Film 3"; press "download Test Film 3"
  until_ok "service" serving
  until_ok "stopped by the limit" not serving
  sleep 12; alive "time limit" # Android would crash an app that did not stop in time
  press "Downloads"; await_ui "Continue all"; shot 20-time-limit
  adb shell device_config delete activity_manager data_sync_fgs_timeout_duration
  rm "$SRV/slow"; press "Continue all"
  await_ui "play Test Film 3" 60
fi

echo "== log"
fresh_log
grep -E "GPU:|AndroidRuntime" "$OUT/logcat.txt" | tail -20 || true
! grep -qE "FATAL EXCEPTION|panic:|cannot draw" "$OUT/logcat.txt" || fail "crash or panic in the log"
! grep -q "ANR in $PKG" "$OUT/logcat.txt" || fail "the app stopped responding"
! grep -q "ci-token" "$OUT/logcat.txt" || fail "the access token is in the log"

print_shots
