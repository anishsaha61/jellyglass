#!/usr/bin/env bash
# Runs inside the CI emulator: a build with a "release" key updates itself from ci/fake_releases.py.
# The APKs are built with TEST_RELEASES, versions 0.1.0 (build 1) and 0.2.0 (build 2); OTHER is 0.2.0 with another key.
# ASKS=yes: the builds have TEST_ALWAYS_ASK, so Android must ask the user. Otherwise it decides.
# Usage: update.sh OLD NEW OTHER OUTDIR PACKAGE SERVERDIR
set -euo pipefail
OLD=$1 NEW=$2 OTHER=$3 OUT=$4 PKG=$5 SRV=$6
. "$(dirname "$0")/lib.sh"
ASKS=${ASKS:-no} RELEASES="$SRV/releases" LOG="$SRV/updates.jsonl"
SDK=$(adb shell getprop ro.build.version.sdk | tr -d '\r')
touch "$LOG"

code() { adb shell dumpsys package "$PKG" | tr -d '\r' | sed -nE 's/.*versionCode=([0-9]+).*/\1/p' | head -1; }
is_code() { [ "$(code)" = "$1" ]; }
files() { adb shell "ls /data/data/$PKG/cache/updates 2>/dev/null" | tr -d '\r'; }
no_files() { [ -z "$(files)" ]; }
offer() { # an APK as release 0.2.0
  mkdir -p "$SRV/new"; cp "$1" "$SRV/new/jellyglass.apk"; (cd "$SRV/new"; sha256sum jellyglass.apk > jellyglass.apk.sha256)
  printf '### Added\n\n- **Something new** to read about.\n\n---\nInstall `jellyglass.apk`. Built from abc (build 2).\n' > "$SRV/new/notes.md"
  rm -rf "$RELEASES/0.2.0"; mv "$SRV/new" "$RELEASES/0.2.0"
}
# Android's own screens. Prints "x y" of the first element whose text matches.
dialog() {
  adb shell uiautomator dump /sdcard/ui.xml >/dev/null 2>&1 || return 0
  adb exec-out cat /sdcard/ui.xml | python3 -c '
import re, sys, xml.etree.ElementTree as E
for n in E.fromstring(sys.stdin.read()).iter("node"):
    if re.fullmatch(sys.argv[1], n.get("text") or "", re.I) and "jellyglass" not in n.get("package", ""):
        a, b, c, d = map(int, re.findall(r"\d+", n.get("bounds")))
        print((a + c) // 2, (b + d) // 2); break
' "$1" 2>/dev/null || true
}
android_tap() { local x y; for _ in $(seq 15); do read -r x y < <(dialog "$1") && { adb shell input tap "$x" "$y"; echo "android: $1"; sleep 2; return; }; sleep 1; done; adb exec-out cat /sdcard/ui.xml | head -c 6000; fail "Android does not show: $1"; }

echo "== the old version, signed in, with a download"
adb install -r "$OLD"
is_code 1 || fail "expected build 1, got $(code)"
prepare_device; trust_ca; up; rm -f "$SRV/slow"; : > "$REQ"
adb shell appops set "$PKG" REQUEST_INSTALL_PACKAGES default
open_app; fill "https://192.168.0.111:18096" "$URL"; await_ui "Sign in"
fill "User name" demo; adb shell input text demo; sleep 1; enter
await "signed in" '.path=="/UserItems/Resume" and .auth'
await_ui "hero Test Film 1"
until_ok "looked for updates at the start" jq -se 'any(.[]; .path|endswith("/releases"))' "$LOG"
reach "Test Film 2"; press "download Test Film 2"
await "downloads" '.path=="/Videos/m2/stream.mkv" and .auth'
press "Downloads"; await_ui "play Test Film 2" 90

echo "== nothing newer; over GitHub's limit"
press "Settings"; reach "Check for updates"; await_ui "You have the newest version"; shot 01-newest
touch "$RELEASES/limited"; press "Check for updates"; await_ui "GitHub allows only so many"; shot 02-limited; rm "$RELEASES/limited"

echo "== an APK with another key is refused before Android sees it"
offer "$OTHER"; press "Check for updates"; await_ui "Jellyglass 0.2.0 is available"; shot 03-offer
press "What's new"; sleep 1; shot 04-notes; back
press "Update"; await_ui "not signed with the key" 60; shot 05-other-key
is_code 1 || fail "installed anyway"
until_ok "the file is gone" no_files

echo "== the prompt appears by itself"
offer "$NEW"; press "Later"
adb shell am force-stop "$PKG"
# As after a day: forget the last check and the reminder.
adb shell "sqlite3 /data/data/$PKG/files/jellyglass.db \"delete from setting where key='app_update'\""
fresh_log; open_app; await_ui "Jellyglass 0.2.0 is available" 60; shot 06-prompt
jq -se 'any(.[]; .auth) | not' "$LOG" >/dev/null || fail "a token was sent to the release server"

echo "== downloads in parts, then needs Android's permission"
touch "$RELEASES/slow"; press "Update"; await_ui "Downloading Jellyglass 0.2.0"; shot 07-downloading; rm "$RELEASES/slow"
await_ui "Android needs your permission" 60; shot 08-permission
is_code 1 || fail "installed without permission"
press "Open settings"; sleep 3; shot 09-android-settings
android_tap "Allow from this source"; sleep 3; back; sleep 2
# The app goes on by itself, unless Android ended it when it got the permission. Do not open it if it is updated
# already: that would remove the notification.
for _ in $(seq 10); do
  is_code 2 && break
  if [ -z "$(adb shell pidof "$PKG")" ]; then
    sleep 5; ! is_code 2 || break # it was the update that ended it
    echo "Android ended the app when it got the permission"; open_app; break
  fi
  [ -z "$(dialog "Cancel")" ] || break
  sleep 1
done
shot 10-allowed

CONFIRMED=no DECLINED=no
for _ in $(seq 60); do
  is_code 2 && break
  if showing "is ready" && [ -n "$(place Install)" ] && [ -z "$(dialog "Cancel")" ]; then press "Install"; sleep 4; continue; fi
  if read -r x y < <(dialog "Cancel") && [ "$DECLINED" = no ]; then
    shot 11-android-asks; adb shell input tap "$x" "$y"; DECLINED=yes; echo "said no once"; sleep 3
    await_ui "is ready"; is_code 1 || fail "installed although the user said no"; continue
  fi
  if read -r x y < <(dialog "Update|Install"); then adb shell input tap "$x" "$y"; CONFIRMED=yes; echo "confirmed"; fi
  sleep 2
done
is_code 2 || fail "the update was not installed"
echo "RESULT: API $SDK updated, Android asked: $CONFIRMED"
[ "$ASKS" != yes ] || [ "$CONFIRMED$DECLINED" = yesyes ] || fail "expected to be asked, and asked again after a no"
note() { adb shell dumpsys notification --noredact | grep "android.title=String (Jellyglass is now version 0.2.0)" >/dev/null; }
until_ok "a notification from the new version" note; shot 12-after

echo "== sign-in and download survived"
fresh_log; : > "$REQ"; open_app
await "still signed in" '.path=="/UserItems/Resume" and .auth'
press "Settings"; await_ui "You have the newest version"; shot 13-new-version
until_ok "the APK was deleted" no_files
down; adb shell am force-stop "$PKG"; fresh_log; : > "$REQ"; open_app
press "Downloads"; press "play Test Film 2"; sleep 12; key MEDIA_PAUSE; sleep 2; shot 14-offline
[ "$(adb shell "sqlite3 /data/data/$PKG/files/jellyglass.db 'select local from playback_session'" | tr -d '\r')" = 1 ] || fail "the download does not play"
up

echo "== log"
fresh_log
! grep -qE "FATAL EXCEPTION|panic:|cannot draw" "$OUT/logcat.txt" || fail "crash or panic in the log"
! grep -q "ANR in $PKG" "$OUT/logcat.txt" || fail "the app stopped responding"
grep "update: " "$OUT/logcat.txt" | tail -20 || true
print_shots
