# Contributing

## Branches and commits

- Never commit to `main` directly. Branch from it: `feat/...`, `fix/...` or `chore/...` (also docs, CI and refactoring).
- [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/): `feat(android): sleep timer`, `fix(pwa): ...`,
  `chore`, `docs`, `test`, `refactor`, `ci`. A breaking change has `!` before the colon. Commits before this file differ.
- No force-push to `main`, no rewriting of its history, no secrets in the repository.

## Pull requests

1. Open a pull request against `main`. Its title is a Conventional Commit too: it becomes the subject of the squash commit.
2. A change that Android users notice adds a line under "Unreleased" in [android/CHANGELOG.md](android/CHANGELOG.md).
3. Merge (squash) only when every check is green.

The **Android** workflow runs only if `android/` or the workflow itself changed. It runs unit tests, builds the APK and
tests the app in two emulators. Pull requests get no signing key and publish nothing. The web app has no CI:
run `npm run typecheck && npm test && npm run build` before opening the pull request, and say so in it.

These rules are a convention. GitHub enforces them only if branch protection is switched on for `main`.

## Android releases

Versions follow [SemVer](https://semver.org/): MAJOR for a change that costs users something (data, settings, a dropped
Android version), MINOR for features, PATCH for fixes. The tag is `android-vX.Y.Z`, without suffixes, on a commit of `main`.

1. In a pull request, rename "Unreleased" in `android/CHANGELOG.md` to `## [X.Y.Z] - YYYY-MM-DD` and put an empty
   `## [Unreleased]` above it. This section becomes the release notes.
2. Merge it, and wait until the Android workflow on `main` is green.
3. Tag that commit:

       git switch main && git pull
       git tag -a android-vX.Y.Z -m "Jellyglass for Android X.Y.Z"
       git push origin android-vX.Y.Z

4. The workflow tests that commit again, then publishes the signed `jellyglass.apk` and `jellyglass.apk.sha256`.

It publishes nothing if a test fails, the signing secrets are missing ([setup](android/README.md#set-up-signing-once)),
the tag or changelog section is wrong, or the version is not newer than the last release.

- A test failed by chance: "Re-run failed jobs". If a newer build was published meanwhile, choose the tag under Actions >
  Android > Run workflow, which gives a new build number.
- Never move or reuse a published tag. Fix forward with the next PATCH version.
- The app finds releases by what `ci/release.sh` writes: the tag, both file names, and "(build N)" in the notes. Changing
  these cuts off the installed versions.
- `versionCode` is the run number of `.github/workflows/android.yml`. Do not rename that file: numbering would restart.
- The emulators run an x86_64 build with a throw-away key, made from the same commit. The arm64 APK itself is checked for
  signature, name and version, but never started by CI.

Every green push to `main` that changes the Android app also replaces the APK of the prerelease `android-latest`, for testing.

## Web app (PWA)

Its release process is unchanged: no tags, versions or changelog; see [DEPLOY.md](DEPLOY.md).
