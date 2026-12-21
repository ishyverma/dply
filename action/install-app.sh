#!/usr/bin/env bash
# Installs the app's dependencies with the package manager its lockfile belongs to.
# Usage: install-app.sh <app folder> <top of the repository>
set -euo pipefail

# Install scripts are other people's code, so they can't ask GitHub for an AWS sign-in.
unset ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL

if [ $# -ne 2 ]; then
  echo "::error::Usage: install-app.sh <app folder> <top of the repository>"
  exit 1
fi
if [ ! -d "$1" ]; then
  echo "::error::There is no folder called \"$1\" in the repository. Check the dir input."
  exit 1
fi
folder=$(cd "$1" && pwd -P)
top=$(cd "$2" && pwd -P)
case "$folder/" in
  "$top"/*) ;;
  *) echo "::error::The app's folder has to be inside the repository."; exit 1 ;;
esac

# A Go app downloads its modules while it builds, and a plain site has none.
if [ ! -f "$folder/package.json" ]; then
  if [ -f "$folder/go.mod" ]; then echo "A Go app, so there are no packages to install first."; exit 0; fi
  if [ -f "$folder/index.html" ] || [ -f "$folder/public/index.html" ]; then echo "A site of plain files, so there is nothing to install."; exit 0; fi
fi

# Looks upwards in the same order as OpenNext, so both pick the same one.
while true; do
  cd "$folder"
  if [ -f bun.lockb ] || [ -f bun.lock ]; then
    npm install --global bun@1
    exec bun install --frozen-lockfile
  elif [ -f package-lock.json ]; then
    exec npm ci
  elif [ -f yarn.lock ]; then
    export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
    corepack enable yarn
    # Version 2 and later keep their settings in this file, and renamed the option.
    if [ -f .yarnrc.yml ]; then exec yarn install --immutable; fi
    exec yarn install --frozen-lockfile
  elif [ -f pnpm-lock.yaml ]; then
    exec pnpm install --frozen-lockfile
  fi
  [ "$folder" != "$top" ] || break
  folder=$(dirname "$folder")
done

echo "::error::No lockfile found. Commit the one your package manager made, such as package-lock.json or pnpm-lock.yaml."
exit 1
