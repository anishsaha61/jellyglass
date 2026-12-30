#!/usr/bin/env bash
# Runs inside the CI emulator: does the app start, draw, survive losing its window, and take text?
set -euo pipefail
APK=$1 OUT=$2 PKG=$3
mkdir -p "$OUT"
adb install -r "$APK"
adb logcat -c
alive() { adb shell pidof "$PKG" >/dev/null || { echo "::error::app is not running after: $1"; adb logcat -d | tail -300; exit 1; }; }
shot() { adb exec-out screencap -p > "$OUT/$1.png"; }

adb shell am start -W -n "$PKG/me.anishsaha.jellyglass.MainActivity"
sleep 12; alive start; shot 1-start
PID=$(adb shell pidof "$PKG")
# The address field, by its place on the login page.
read -r W H < <(adb shell wm size | tail -1 | sed -E 's/.* ([0-9]+)x([0-9]+).*/\1 \2/')
adb shell input tap $((W * 4 / 10)) $((H * 48 / 100))
sleep 3; adb shell input text "http://10.0.2.2:8096"
sleep 2; alive typing; shot 2-typed
adb shell input keyevent KEYCODE_HOME
sleep 3; adb shell am start -W -n "$PKG/me.anishsaha.jellyglass.MainActivity"
sleep 4; alive reopen; shot 3-reopened
adb shell am start -W -n "$PKG/me.anishsaha.jellyglass.MainActivity" --activity-clear-task
sleep 4; alive "activity recreated"; shot 4-recreated
[ "$PID" = "$(adb shell pidof "$PKG")" ] || { echo "::error::the process was restarted along the way"; exit 1; }
adb logcat -d > "$OUT/logcat.txt"
grep -E "Jellyglass|AndroidRuntime|DEBUG   " "$OUT/logcat.txt" | tail -60 || true
if grep -qE "FATAL EXCEPTION|panic:|cannot draw" "$OUT/logcat.txt"; then echo "::error::crash or panic in the log"; exit 1; fi
# A blank screen compresses to almost nothing; the login page does not.
for f in "$OUT"/*.png; do
  colours=$(convert "$f" -format %k info:)
  echo "$(basename "$f"): $colours colours, $(convert "$f" -resize 1x1 -format '%[pixel:p{0,0}]' info:) average"
  [ "$colours" -gt 60 ] || { echo "::error::$f looks blank"; exit 1; }
done
