#!/usr/bin/env bash
set -euo pipefail

version="$(node -p "require('./package-lock.json').packages['node_modules/@playwright/test'].version")"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
image="mcr.microsoft.com/playwright:v$version-resolute"
docker pull "$image" --quiet &
pull=$!

npm ci --no-audit --no-fund
if [[ "$1" == mobile ]]; then
  npm run build.mobile
  args=(-c playwright.mobile.config.ts)
else
  npm run build.desktop
  args=(-c playwright.desktop.config.ts --fully-parallel --shard="$1" --workers=2)
fi
wait "$pull"

node_home="$(dirname "$(dirname "$(command -v node)")")"
docker run --rm --init --ipc=host \
  --user "$(id -u):$(id -g)" --env HOME=/tmp --env CI=true \
  --volume "$GITHUB_WORKSPACE:/work" --volume "$node_home:/opt/ci-node:ro" \
  --workdir /work "$image" \
  env PATH=/opt/ci-node/bin:/usr/local/bin:/usr/bin:/bin \
  node node_modules/@playwright/test/cli.js test "${args[@]}" --reporter=list
