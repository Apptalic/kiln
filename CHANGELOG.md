# Changelog

## 0.1.1

- A second Kiln starting while one is already running no longer marks the first one's build as stopped.
- Terminal colour codes are taken out of build logs.
- Flutter template: `flutter` and `pod` run without Homebrew fastlane's Ruby settings, which made CocoaPods report itself broken.
- Flutter template: iOS signing settings are passed to the export once.
- README: how to let background builds use an SSH key that has a passphrase.

## 0.1.0

First release.

- Pipelines in `kiln.yml`: steps, environment, secrets, artifacts, time limits.
- Web UI on localhost: projects, Run button, live logs, run history, downloads, secrets.
- Builds in Kiln's own copy of the repo; `--here` builds the folder as it is.
- Builds start by hand, from the terminal, or when a watched branch moves.
- Secrets in the macOS Keychain (a private file elsewhere), hidden in logs.
- Optional ✓ / ✗ on GitHub commits.
- `kiln init` templates for Flutter (with a fastlane Fastfile) and other projects.
- `kiln service install` to run at login on macOS.
