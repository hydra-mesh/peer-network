#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp package*.json "$stage/"
(cd "$stage" && npm ci --ignore-scripts --no-audit --cache "$stage/cache")
docker run --rm --network none --cpus=2 --memory=1g -v "$PWD:/source:ro" \
  -v "$stage/cache:/cache:ro" \
  node:22-bookworm@sha256:9e8b1147e80ab337b0f2f41bfac690fea276ca07260da6131096cee403152d63 \
  sh -ec '
    mkdir /work
    cd /work
    cp -R /source/package*.json /source/tsconfig.json /source/src /source/dist /source/tests /source/scripts /source/*.md /source/LICENSE .
    node -v
    npm ci --engine-strict --ignore-scripts --offline --cache /cache --no-audit
    npm run test:package
    npm run test:release
    npm test
  '
