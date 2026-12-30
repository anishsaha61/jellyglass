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
# Tap at points, like the layout code counts. y may be "27%+165": a share of the height plus points.
tap() { local x y; x=$(echo "$1*$DPI/160" | bc); case "$2" in *%+*) y=$(echo "$H*${2%\%*}/100+${2#*+}*$DPI/160" | bc);; *) y=$(echo "$2*$DPI/160" | bc);; esac; adb shell input tap "$x" "$y"; }
ADDRESS="27%+199" USER_FIELD="27%+165"
enter() { adb shell input keyevent KEYCODE_ENTER; }

curl -sf --cacert "$SRV/ca.crt" --connect-to 10.0.2.2:8443:127.0.0.1:8443 "$URL/System/Info/Public" || { cat "$SRV/out.txt"; echo "::error::the fake server is not running"; exit 1; }
echo; : > "$REQ"
adb install -r "$APK"
# The slow emulator's launcher likes to stop responding; its dialog would take our taps. ANRs of the
# app itself are looked for in the log at the end.
adb shell settings put global hide_error_dialogs 1
# "Viewing full screen" is shown once per device and would take the Back key from the player.
adb shell settings put secure immersive_mode_confirmations confirmed
adb shell am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null || true
adb logcat -c

echo "== starts and draws"
adb shell am start -W -n "$MAIN"; sleep 12; alive start; shot 1-start
PID=$(adb shell pidof "$PKG")

echo "== refuses a server whose CA is unknown, without trying plain http"
tap 120 "$ADDRESS"; sleep 3
adb shell input text "10.0.2.2:8443"; sleep 1; enter; sleep 6
alive "untrusted server"; shot 2-untrusted
seen '.path' && fail "a request got through without the CA"
[ "$(jq -s 'map(select(.tls_error)) | length' "$REQ")" = 1 ] || fail "expected exactly one refused handshake"

echo "== survives losing its window and its Activity"
adb shell input keyevent KEYCODE_HOME; sleep 2
adb shell am start -W -n "$MAIN"; sleep 3; alive reopen
adb shell am start -W -n "$MAIN" --activity-clear-task; sleep 3; alive "activity recreated"; shot 3-recreated
[ "$PID" = "$(adb shell pidof "$PKG")" ] || fail "the process was restarted along the way"

echo "== trusts the CA once the user has installed it"
adb root; sleep 3; adb wait-for-device
CA=$(basename "$(ls "$SRV"/*.0)")
adb shell mkdir -p /data/misc/user/0/cacerts-added
adb push "$SRV/$CA" /data/misc/user/0/cacerts-added/
adb shell "chown -R system:system /data/misc/user/0/cacerts-added; chmod 755 /data/misc/user/0/cacerts-added; chmod 644 /data/misc/user/0/cacerts-added/*; restorecon -R /data/misc/user/0/cacerts-added"
adb shell am force-stop "$PKG"; adb shell am start -W -n "$MAIN"; sleep 6
tap 120 "$ADDRESS"; sleep 2; adb shell input text "$URL"; sleep 1; enter
await "Rust reached the server through the user CA" '.path=="/System/Info/Public"'
sleep 2; shot 4-server

echo "== signs in and browses"
tap 120 "$USER_FIELD"; sleep 2; adb shell input text demo; enter; sleep 1; adb shell input text demo; sleep 1; shot 5-password; enter
await "signed in" '.path=="/UserItems/Resume" and .auth'
await "artwork" '(.path // "") | contains("/Images/")'
sleep 5; shot 6-home
adb shell am force-stop "$PKG"; : > "$REQ"
adb shell am start -W -n "$MAIN"
await "still signed in after a restart" '.path=="/UserItems/Resume" and .auth'
sleep 4; tap 100 230
await "details" '.path=="/Items/m1"'
sleep 3; shot 7-details

echo "== plays, with the chosen tracks, from the resume point"
tap 70 441
await "playback info" '.path=="/Items/m1/PlaybackInfo"'
await "ExoPlayer streams through the user CA with the header" '.path=="/Videos/m1/stream" and .auth and .query.static=="true"'
await "started at the resume point" '.path=="/Sessions/Playing" and .body.PositionTicks>=590000000'
await "progress is reported, with Hindi audio and the subtitle on" '.path=="/Sessions/Playing/Progress" and .body.PositionTicks>650000000 and .body.AudioStreamIndex==2 and .body.SubtitleStreamIndex==3'
shot 8-player
adb shell input keyevent KEYCODE_BACK
await "stop is reported" '.path=="/Sessions/Playing/Stopped" and .body.PositionTicks>650000000'
sleep 3; alive playback; shot 9-back
[ "$(jq -s 'map(select(.path=="/UserItems/Resume")) | length' "$REQ")" -ge 2 ] || fail "home was not refreshed after playback"

echo "== log"
adb logcat -d > "$OUT/logcat.txt"
grep -E "GPU:|AndroidRuntime" "$OUT/logcat.txt" | tail -20 || true
! grep -qE "FATAL EXCEPTION|panic:|cannot draw" "$OUT/logcat.txt" || fail "crash or panic in the log"
! grep -q "ANR in $PKG" "$OUT/logcat.txt" || fail "the app stopped responding"
! grep -q "ci-token" "$OUT/logcat.txt" || fail "the access token is in the log"

print_shots
