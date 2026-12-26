#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
stage=$(mktemp -d)
PEER_TEST_TURN_PASSWORD=$(openssl rand -hex 24)
export PEER_TEST_TURN_PASSWORD
turnserver -n --no-cli --no-tls --no-dtls --no-tcp --no-tcp-relay --no-multicast-peers \
  --listening-ip=127.0.0.1 --relay-ip=127.0.0.1 --listening-port=34789 \
  --allow-loopback-peers --denied-peer-ip=0.0.0.0-255.255.255.255 --allowed-peer-ip=127.0.0.1 \
  --min-port=54880 --max-port=54920 --relay-threads=1 --realm=localhost --lt-cred-mech \
  --user="test:$PEER_TEST_TURN_PASSWORD" --pidfile="$stage/pid" --log-file=stdout >"$stage/log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" || true; rm -rf "$stage"' EXIT
sleep 1
kill -0 "$pid" || { tail "$stage/log"; exit 1; }
npm run test:browser -- turn.spec.mjs
