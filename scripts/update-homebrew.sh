#!/usr/bin/env bash
# After `npm publish`, point the Homebrew formula at the new version.
#   scripts/update-homebrew.sh            uses the version in package.json
#   scripts/update-homebrew.sh 0.6.0      a specific version
# Needs the tap checked out; set TAP_DIR if it isn't next to this repo.
set -euo pipefail
cd "$(dirname "$0")/.."

version="${1:-$(node -p "require('./package.json').version")}"
tap="${TAP_DIR:-../homebrew-tap}"
formula="$tap/Formula/kiln.rb"
[ -f "$formula" ] || { echo "No formula at $formula. Clone Apptalic/homebrew-tap next to this repo, or set TAP_DIR." >&2; exit 1; }

url="$(npm view "kiln-ci@$version" dist.tarball 2>/dev/null || true)"
[ -n "$url" ] || { echo "kiln-ci@$version isn't on npm yet. Publish it first (it can take a few minutes to appear)." >&2; exit 1; }
sha="$(curl -fsSL "$url" | shasum -a 256 | cut -d' ' -f1)"

sed -E "s#^  url \".*\"#  url \"$url\"#; s#^  sha256 \".*\"#  sha256 \"$sha\"#" "$formula" > "$formula.new"
mv "$formula.new" "$formula"
ruby -c "$formula" >/dev/null

git -C "$tap" add Formula/kiln.rb
if git -C "$tap" diff --cached --quiet; then
  echo "The formula is already at $version."
  exit 0
fi
git -C "$tap" commit -q -m "kiln $version"
git -C "$tap" push -q origin HEAD:main
echo "Homebrew now installs kiln $version: brew upgrade apptalic/tap/kiln"
