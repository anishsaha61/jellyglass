# Shared by emulator.sh and update.sh, which set PKG, SRV and OUT first. Not run by itself.
MAIN="$PKG/me.anishsaha.jellyglass.MainActivity"
URL=https://10.0.2.2:8443
REQ="$SRV/requests.jsonl"
mkdir -p "$OUT"; touch "$REQ"

# Small copies in the job log, readable without downloading the artifact.
print_shots() { local f; for f in "$OUT"/*.png; do echo "SHOT $(basename "$f") $(convert "$f" -resize 400x400^ -quality 60 jpg:- | base64 -w0)"; done; }
fail() { echo "::error::$1"; shot failure; adb logcat -d | grep -E "Jellyglass|AndroidRuntime|ExoPlayer|DEBUG  " | tail -120 || true; echo "--- requests"; tail -40 "$REQ"; tail -15 "$SRV/arr.jsonl" || true; tail -15 "$SRV/qbit.jsonl" || true; tail -15 "$SRV/seerr.jsonl" || true; print_shots; exit 1; }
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
screen() { adb logcat -d -s "${1:-Jellyglass:I}" | sed -n 's/.*: UI //p' | tr -d '\r' | awk '$2=="end"{if($1==n)out=buf;buf="";n="";next} {if($1!=n){n=$1;buf=""} s=$0;sub(/^[^ ]+ /,"",s);buf=buf s "\n"} END{printf "%s",out}'; }
place() { screen "${2:-}" | awk -v want="$1" '{n=$0;sub(/^[^ ]+ [^ ]+ /,"",n);if(n==want){print $1,$2;exit}}'; }
showing() { screen | cut -d' ' -f3- | grep -qF -- "$1"; }
await_ui() { for _ in $(seq "${2:-30}"); do showing "$1" && { echo "ok: on screen: $1"; return; }; sleep 1; done; screen; fail "not on screen: $1"; }
# Tap something by name, scrolling to it if needed.
press() {
  local x y again
  for _ in $(seq 25); do
    read -r x y < <(place "$1") || { sleep 1; continue; }
    if [ "$y" -gt $((H - $(dp 118))) ] && [ "$y" -lt $((H * 9)) ] && ! [[ " Home Search Requests Downloads Settings " == *" $1 "* ]] && [[ "$1" != "Request "*season* ]]; then
      adb shell input swipe $((W / 2)) $((H * 65 / 100)) $((W / 2)) $((H * 45 / 100)) 600; sleep 2; continue
    fi
    sleep 0.7; again=$(place "$1")
    [ "$again" = "$x $y" ] || continue # still moving
    adb shell input tap "$x" "$y"; echo "tap: $1"; sleep 1; return
  done
  screen; fail "cannot tap: $1"
}
# Something further down the page, which is not on screen until scrolled to. $2: how many swipes at most.
reach() {
  for _ in $(seq "${2:-8}"); do
    # Twice: the page may still be gliding, e.g. back to its top.
    [ -n "$(place "$1")" ] && sleep 1.5 && [ -n "$(place "$1")" ] && break
    adb shell input swipe $((W / 2)) $((H * 65 / 100)) $((W / 2)) $((H * 40 / 100)) 600; sleep 2
  done
  press "$1"
}
# The player's controls are Android views, which log the same under a tag of their own.
player_press() {
  local x y
  for _ in $(seq 15); do
    read -r x y < <(place "$1" JellyglassPlayer:D) || { sleep 1; continue; }
    adb shell input tap "$x" "$y"; echo "player: $1"; sleep 3; return
  done
  screen JellyglassPlayer:D; fail "not in the player: $1"
}
# What the player has logged since the last `from_now`: hints, stats, subtitles.
MARK=0
all_player_log() { adb logcat -d -s JellyglassPlayer:D | tr -d '\r' | sed -n 's/.*JellyglassPlayer: //p'; }
player_log() { all_player_log | tail -n +$((MARK + 1)); }
from_now() { MARK=$(all_player_log | wc -l); }
said() { player_log | grep -E -- "$1" >/dev/null; } # not -q: it would end the pipe early
await_said() { for _ in $(seq "${3:-20}"); do said "$2" && { echo "ok: $1"; return; }; sleep 1; done; player_log | grep -vE '^UI' | tail -40; fail "the player did not say: $1"; }
key() { adb shell input keyevent "KEYCODE_$1"; }
# How late subtitles come, in ms, on average: line n of the file is due at (n - 1) * 3 s. Without the
# first, which may have been due before playback went on.
lag() { player_log | awk '/^CUE .* from the file/{if(c++) {n=$4; s+=$2-(n-1)*3000}} END{print (c > 1 ? int(s/(c-1)) : "none")}'; }
within() { [ "$2" != none ] && [ "$2" -ge "$3" ] && [ "$2" -le "$4" ] && echo "ok: $1 ($2)" || fail "$1: $2 is not in $3..$4"; }
# Open a menu of the player and choose from it. The slow emulator sometimes loses a tap.
player_choose() { for _ in 1 2 3; do player_press "$1"; [ -n "$(place "$1 $2" JellyglassPlayer:D)" ] && break; done; [ -z "${3:-}" ] || shot "$3"; player_press "$1 $2"; }
# What a stepper says it was set to, in thousandths.
set_to() { player_log | sed -nE "s/^SET $1 ([+-]?[0-9.]+) .*/\\1/p" | tail -1 | awk '{print int($1*1000)}'; }
# Type into a field: wait for the keyboard first, or the slow emulator loses the beginning.
fill() { press "$1"; sleep 3; adb shell input text "$2"; sleep 1; enter; sleep 1; }
down() { touch "$SRV/down"; }
fresh_log() { adb logcat -d >> "$OUT/logcat.txt"; adb logcat -c; MARK=0; }
up() { rm -f "$SRV/down"; }
# A request for m2 from the middle of one of the 16 MiB parts.
resumed() { jq -r 'select(.path=="/Videos/m2/stream.mkv" and .auth) | .range // "bytes=0-"' "$REQ" 2>/dev/null | sed -E 's/bytes=([0-9]+)-.*/\1/' | awk '$1 % 16777216 {found=1} END {exit !found}'; }
asked() { jq -se "any(.[]; $1)" "$SRV/arr.jsonl" >/dev/null 2>&1; }
seerr_asked() { jq -se "any(.[]; $1)" "$SRV/seerr.jsonl" >/dev/null 2>&1; }
torrents_asked() { jq -se "any(.[]; $1)" "$SRV/qbit.jsonl" >/dev/null 2>&1; }
count() { screen | cut -d' ' -f3- | grep -cxF -- "$1" || true; }
# Is the download service in the foreground?
serving() { adb shell dumpsys activity services "$PKG" | grep -q 'isForeground=true'; }
until_ok() { local what=$1; shift; for _ in $(seq 40); do "$@" && { echo "ok: $what"; return; }; sleep 1; done; fail "never happened: $what"; }
not() { ! "$@"; }

# After the app was installed.
prepare_device() {
  adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS || true
  adb shell setprop debug.jellyglass.trace 1
  adb shell setprop log.tag.JellyglassPlayer DEBUG
  adb logcat -G 16M
  # The slow emulator's launcher likes to stop responding; its dialog would take our taps. ANRs of the
  # app itself are looked for in the log at the end.
  adb shell settings put global hide_error_dialogs 1
  # "Viewing full screen" is shown once per device and would take the Back key from the player.
  adb shell settings put secure immersive_mode_confirmations confirmed
  adb shell am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null || true
  adb logcat -c

  # A fresh emulator may still be moving from its mobile network to its Wi-Fi.
  for _ in $(seq 40); do adb shell cmd wifi status | grep "is connected" && break; sleep 1; done
}

# As if the user had installed the CA in Android's settings.
trust_ca() {
  rooted() { [ "$(adb shell id -u 2>/dev/null | tr -d '\r')" = 0 ]; }
  for _ in $(seq 10); do adb root >/dev/null 2>&1 || true; sleep 3; timeout 20 adb wait-for-device || true; rooted && break; done
  rooted || fail "no root on this emulator"
  CA=$(basename "$(ls "$SRV"/*.0)")
  adb shell mkdir -p /data/misc/user/0/cacerts-added
  adb push "$SRV/$CA" /data/misc/user/0/cacerts-added/
  for _ in 1 2 3 4; do adb shell "chown -R system:system /data/misc/user/0/cacerts-added; chmod 755 /data/misc/user/0/cacerts-added; chmod 644 /data/misc/user/0/cacerts-added/*; restorecon -R /data/misc/user/0/cacerts-added" && break; sleep 3; done # adb may still be restarting
}
