#!/bin/sh
set -eu
mkdir -p artifacts
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
file=$(npm pack --silent --ignore-scripts --pack-destination "$stage")
tar -xzf "$stage/$file" -C "$stage"
(cd "$stage" && zip -q -r "${file%.tgz}.zip" package)
cp "$stage/$file" "$stage/${file%.tgz}.zip" artifacts/
(cd artifacts && sha256sum "$file" "${file%.tgz}.zip" > SHA256SUMS)
