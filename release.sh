#!/bin/bash
# Release script: bump version, build, pack, and optionally push.
# Usage: ./release.sh [patch|minor|major] [--push]
# Publishing is manual: upload the generated .tgz to ClawHub.

set -e

BUMP="${1:-patch}"
PUSH=false
[[ "$2" == "--push" ]] && PUSH=true

# Validate bump type
if [[ ! "$BUMP" =~ ^(patch|minor|major)$ ]]; then
  echo "Usage: ./release.sh [patch|minor|major] [--push]"
  exit 1
fi

# Get current version
CURRENT=$(node -p "require('./package.json').version")

# Bump version (no git tag)
NEW=$(npm version "$BUMP" --no-git-tag-version)
VERSION="${NEW#v}"
echo "Version: $CURRENT → $VERSION"

# Keep the plugin manifest and the client version string in sync
node -e '
const fs = require("fs");
const v = process.argv[1];
const m = JSON.parse(fs.readFileSync("openclaw.plugin.json", "utf8"));
m.version = v;
fs.writeFileSync("openclaw.plugin.json", JSON.stringify(m, null, 2) + "\n");
const src = fs.readFileSync("src/index.ts", "utf8");
const out = src.replace(/const PLUGIN_VERSION = "[^"]*";/, `const PLUGIN_VERSION = "${v}";`);
if (out === src && !src.includes(`const PLUGIN_VERSION = "${v}";`)) { console.error("PLUGIN_VERSION not found in src/index.ts"); process.exit(1); }
fs.writeFileSync("src/index.ts", out);
' "$VERSION"

# Build
echo "Building and testing..."
rm -rf dist
npm test

# Pack
echo "Packing..."
TARBALL=$(npm pack | tail -1)
echo ""
echo "Done! Upload to ClawHub:"
echo "  $TARBALL"
shasum -a 256 "$TARBALL"

# Push if requested
if $PUSH; then
  echo "Pushing to GitHub..."
  git add package.json package-lock.json openclaw.plugin.json src skills test README.md CHANGELOG.md release.sh
  git commit -m "$NEW: release"
  git push
fi
