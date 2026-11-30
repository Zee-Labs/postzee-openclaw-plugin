#!/bin/bash
# Release script: bump version, build, pack, and optionally push
# Usage: ./release.sh [patch|minor|major] [--push]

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
echo "Version: $CURRENT → $NEW"

# Build
echo "Building..."
npm run build

# Pack
echo "Packing..."
npm pack

TARBALL=$(ls -t *.tgz | head -1)
echo ""
echo "Done! Upload to ClawHub:"
echo "  $TARBALL"

# Push if requested
if $PUSH; then
  echo "Pushing to GitHub..."
  git add .
  git commit -m "$NEW: release"
  git push
fi
