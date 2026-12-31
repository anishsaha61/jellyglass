#!/usr/bin/env bash
# Checks release.sh against a scratch repository and a fake `gh`. Publishes nothing.
set -euo pipefail
SCRIPT=$(cd "$(dirname "$0")" && pwd)/release.sh
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir "$T/bin" "$T/repo"; cd "$T/repo"
cat > "$T/bin/gh" <<'GH'
#!/usr/bin/env bash
echo "$*" >> "$T/calls"
case "$*" in
  *tag_name*) printf '%s\n' $TAGS ;;
  api*) printf '%s\n' "$BODIES" ;;
esac
GH
chmod +x "$T/bin/gh"
git init -q -b main; git config user.name t; git config user.email t@example.invalid; git config commit.gpgsign false
git commit -q --allow-empty -m one; git update-ref refs/remotes/origin/main HEAD
MAIN=$(git rev-parse HEAD); git commit -q --allow-empty -m "not on main"; SIDE=$(git rev-parse HEAD)
cat > "$T/CHANGELOG.md" <<'MD'
## [Unreleased]
secret plans
## [1.10.0] - 2027-01-02
### Added
- The new thing.
## [1.9.0] - 2027-01-01
- Old thing.
## [1.8.0] - 2027-01-01

[1.10.0]: https://example.invalid
MD
export T PATH="$T/bin:$PATH" CHANGELOG="$T/CHANGELOG.md" GITHUB_REPOSITORY=o/r VERSION_CODE=50
export TAGS="android-latest android-v1.9.0" BODIES=$'from abc (build 42).\nfrom def (build 9).'
mkdir apk; echo apk > apk/jellyglass.apk; echo apk > apk/jellyglass-debug.apk
on() { export GITHUB_REF=$1 GITHUB_REF_NAME=${1#refs/*/} GITHUB_SHA=${2:-$MAIN}; : > "$T/calls"; }
bad() { echo "FAILED: $1"; cat "$T/out" "$T/calls"; exit 1; }
ok() { local what=$1; shift; : > "$T/calls"; bash "$SCRIPT" "$@" > "$T/out" 2>&1 || bad "$what"; echo "ok: $what"; }
no() { # what, expected message, arguments: must fail for that reason and create nothing
  local what=$1 why=$2; shift 2; : > "$T/calls"
  if bash "$SCRIPT" "$@" > "$T/out" 2>&1; then bad "$what"; fi
  grep -qF -- "$why" "$T/out" || bad "$what (wrong reason)"
  ! grep -q '^release' "$T/calls" || bad "$what (published)"
  echo "ok: $what"
}

on refs/heads/main;       ok "untagged version" version; [ "$(cat "$T/out")" = 0.0.0-dev.50 ] || bad "untagged version"
on refs/tags/android-v1.10.0; ok "tagged version" version; [ "$(cat "$T/out")" = 1.10.0 ] || bad "tagged version"
for tag in android-v1.10 android-v01.1.0 android-v1.10.0-rc1 android-v1.10.0.1 android-vx; do
  on "refs/tags/$tag";    no "refuses $tag" "is not android-vX.Y.Z" version
done
on refs/tags/android-v1.10.0 "$SIDE"; no "refuses a commit outside main" "not on main" version
on refs/tags/android-v1.8.0;  no "refuses an empty changelog section" "has no text" version
on refs/tags/android-v2.0.0;  no "refuses a missing changelog section" "has no text" version

on refs/tags/android-v1.10.0; ok "publishes a release" release apk/jellyglass.apk
grep -q '^release create android-v1.10.0 apk/jellyglass.apk apk/jellyglass.apk.sha256 --verify-tag' "$T/calls" || bad "release files"
! grep -q -- --prerelease "$T/calls" || bad "release marked as prerelease"
(cd apk; sha256sum -c --quiet jellyglass.apk.sha256)
grep -q 'The new thing' notes.md && grep -q '(build 50)' notes.md && ! grep -qE 'Old thing|secret' notes.md || bad "release notes"
no "refuses a throw-away key" "not signed" release apk/jellyglass-debug.apk
VERSION_CODE=42 no "refuses a used versionCode" "not above" release apk/jellyglass.apk
TAGS="android-v1.10.0" no "refuses to release twice" "already released" release apk/jellyglass.apk
TAGS="android-v1.11.0" no "refuses an older version" "older than" release apk/jellyglass.apk
BODIES="" TAGS="" ok "publishes the first release" release apk/jellyglass.apk
on refs/heads/main; no "refuses a release without a tag" "tags only" release apk/jellyglass.apk

ok "updates android-latest" rolling apk/jellyglass.apk
grep -q '^release upload android-latest apk/jellyglass.apk --clobber' "$T/calls" && grep -q '^release edit android-latest --prerelease' "$T/calls" || bad "rolling calls"
ok "names a throw-away key" rolling apk/jellyglass-debug.apk; grep -q 'throw-away key' notes.md || bad "throw-away note"
on refs/heads/main; VERSION_CODE=41 ok "leaves a newer android-latest alone" rolling apk/jellyglass.apk
! grep -q '^release' "$T/calls" || bad "android-latest set back"
echo "all release checks passed"
