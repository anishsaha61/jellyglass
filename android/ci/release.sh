#!/usr/bin/env bash
# The release rules, apart from the workflow so that release_test.sh can check them without a tag.
#   release.sh version             print the versionName for this run; refuse a bad release tag
#   release.sh rolling APK         update the android-latest prerelease (test builds from main)
#   release.sh release APK         publish the release of the pushed android-vX.Y.Z tag
# Reads GITHUB_REF, GITHUB_REF_NAME, GITHUB_SHA, GITHUB_REPOSITORY; VERSION_CODE; gh needs GH_TOKEN.
set -euo pipefail
CHANGELOG=${CHANGELOG:-$(dirname "$0")/../CHANGELOG.md}
die() { echo "::error::$1" >&2; exit 1; }
is_tag() { [[ $GITHUB_REF == refs/tags/* ]]; }

# The text under "## [X.Y.Z] - date", up to the next version or the links at the end.
changes() { awk -v head="## [$1] - " 'index($0,head)==1{on=1;next} /^## /||/^\[[^]]+\]: /{on=0} on' "$CHANGELOG"; }

version() {
  is_tag || { echo "0.0.0-dev.$VERSION_CODE"; return; }
  local n='(0|[1-9][0-9]*)'
  [[ $GITHUB_REF_NAME =~ ^android-v$n\.$n\.$n$ ]] || die "Tag $GITHUB_REF_NAME is not android-vX.Y.Z."
  local v=${GITHUB_REF_NAME#android-v}
  git merge-base --is-ancestor "$GITHUB_SHA" origin/main || die "The tagged commit is not on main."
  grep -q '[^[:space:]]' <<< "$(changes "$v")" || die "android/CHANGELOG.md has no text under \"## [$v] - DATE\"."
  echo "$v"
}

# Highest versionCode named in the notes of any published release: "(build N)".
published_code() {
  gh api --paginate "repos/$GITHUB_REPOSITORY/releases" --jq '.[] | select(.draft | not) | .body // ""' |
    { grep -oE '\(build [0-9]+\)' || true; } | grep -oE '[0-9]+' | sort -n | tail -1 || true
}

rolling() {
  local apk=$1 note last
  last=$(published_code)
  if [ "$VERSION_CODE" -lt "${last:-0}" ]; then
    echo "::warning::Build $last is already published; android-latest is not set back to $VERSION_CODE."; return
  fi
  if [ "$(basename "$apk")" = jellyglass.apk ]; then
    note="\`jellyglass.apk\` installs over earlier signed builds."
  else
    note="**\`jellyglass-debug.apk\` has a throw-away key.** Uninstall the previous test build before installing this one."
  fi
  printf 'Test build of the newest tested commit on main, not a release: %s (build %s).\n\n%s\n' "$GITHUB_SHA" "$VERSION_CODE" "$note" > notes.md
  gh release view android-latest >/dev/null 2>&1 ||
    gh release create android-latest --prerelease --target "$GITHUB_SHA" --title "Android (latest build)" --notes-file notes.md
  gh release upload android-latest "$apk" --clobber
  gh release edit android-latest --prerelease --notes-file notes.md
}

release() {
  local apk=$1 v last newest
  v=$(version)
  is_tag || die "Releases are made from tags only."
  [ "$(basename "$apk")" = jellyglass.apk ] || die "$apk is not signed with the release key."
  last=$(published_code)
  [ "$VERSION_CODE" -gt "${last:-0}" ] || die "versionCode $VERSION_CODE is not above the published $last. Use Run workflow on the tag for a new number."
  newest=$(gh api --paginate "repos/$GITHUB_REPOSITORY/releases" --jq '.[] | select(.draft | not) | .tag_name' | sed -n 's/^android-v//p' | sort -V | tail -1)
  [ "$newest" != "$v" ] || die "$GITHUB_REF_NAME is already released."
  [ "$(printf '%s\n' "$newest" "$v" | sort -V | tail -1)" = "$v" ] || die "$v is older than the released $newest."
  (cd "$(dirname "$apk")" && sha256sum "$(basename "$apk")" > jellyglass.apk.sha256)
  { changes "$v" | sed '/./,$!d'
    printf '\n---\nInstall `jellyglass.apk` (arm64, Android 8 or newer). Built from %s (build %s).\n\nSHA-256: `%s`\n' \
      "$GITHUB_SHA" "$VERSION_CODE" "$(cut -d' ' -f1 "$(dirname "$apk")/jellyglass.apk.sha256")"
  } > notes.md
  # gh uploads to a draft and publishes last, so nobody sees a release without its files.
  gh release create "$GITHUB_REF_NAME" "$apk" "$(dirname "$apk")/jellyglass.apk.sha256" \
    --verify-tag --title "Jellyglass for Android $v" --notes-file notes.md
}

case ${1:-} in
  version) version ;;
  rolling | release) "$1" "$2" ;;
  *) die "usage: release.sh version | rolling APK | release APK" ;;
esac
