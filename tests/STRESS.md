# Stress and fault injection

The short checks run with the default unit and browser suites. For the full run, use Node 22+ and the local WebSocket relay started by the tests. These commands use POSIX shell syntax.

```sh
npm ci
npx playwright install --with-deps chromium firefox webkit
PEER_NETWORK_STRESS=1 npm test
PEER_NETWORK_STRESS=1 PEER_NETWORK_LOOPBACK_ICE=1 npm run test:browser -- tests/stress.spec.mjs
node tests/validation-bench.mjs
```

In **Actions → CI → Run workflow**, select **Include generated inputs, bursts, packet loss and RPC expiry**. Inspect the browser job's unit and Playwright logs. The separate endurance option runs the [recovery and 1 GiB checks](README.md). The loopback mapping is for browsers on one test host only.

## What failed and how to reproduce it

The comparison uses `e6a21ec` and the same new tests in both checkouts. To measure the baseline, run the following from the current repository. The invalid-input and callback tests should fail there.

```sh
git worktree add --detach ../stress-base e6a21ec
cp tests/unit/invalid.test.mjs ../stress-base/tests/unit/
cp tests/browser-fixture.mjs tests/browser-harness.js tests/stress.spec.mjs tests/validation-bench.mjs ../stress-base/tests/
cd ../stress-base
npm ci
PEER_NETWORK_STRESS=1 node --test tests/unit/invalid.test.mjs
npm run test:browser -- -g 'bad callbacks'
node tests/validation-bench.mjs
PEER_NETWORK_STRESS=1 npm run test:browser -- -g 'outgoing pressure' --repeat-each=3
```

- **20,175 invalid calls.** Seed `0x5eed` generates 10,000 malformed PCM frames and 10,000 nested JSON cases. The remaining 175 cover options, IDs, deadlines, buffers, signalling, subscriptions and other boundaries. Every call must throw or reject with a nonempty `NetworkError` carrying `invalid`. Unexpected outcomes fell from 3,473 to zero. This counts calls, including repeated variants of the same error.
- **Two live pages.** An explicit null target previously delivered a broadcast. A fake audio track leaked a native exception. A handler returning a Map could silently reply with an empty object. A listener that unsubscribed and registered itself again ran ten times for one message before the test stopped it. A rejecting progress function produced two unhandled rejections and the receiver published the file. The regression checks exact messages, callback counts, errors and published files, then verifies a new RPC and transfer.
- **Storage and callbacks.** The unit loopback rejects invalid sources before offering them. Failed acceptance, missing sink methods, read/write failures, failing cleanup, failed progress and cancellation during stalled progress must all leave the next transfer usable.
- **Valid inputs.** Seed `0xcafe` exercises 1,000 pairs of JSON and binary echo calls per browser pairing. Compare every byte, including views with nonzero offsets, lengths 0, 1, 16 KiB ± 1, 16 KiB, 128 KiB − 1 and 128 KiB. Chromium initiates each pairing with Chromium, Firefox or Playwright WebKit.
- **RPC exhaustion.** Occupy all 16 handlers. The next request is rejected. Reload the receiving page while requests are pending, require all 16 outcomes to be indeterminate and verify a fresh echo with the replacement ID. In a separate run keep the connection open. Callers give up after 1 s, but handler signals abort independently after about 60 s. Verify queue drain and a fresh echo.

## Missing ICE updates

The three-engine mesh sometimes failed to establish one of its links, even with loopback mapping. Connection traces showed that a peer could receive an initial description without any usable address, then never receive the missing candidate. The mapping only replaces a received mDNS name. It cannot supply an absent address.

The host-only regression drops subsequent `addIceCandidate` calls in two isolated Chromium pages and checks that both initial descriptions include a host candidate. The baseline failed this assertion. With `iceServers: []` the library now asks Trystero to gather candidates before signalling. The regression and the full three-engine mesh both passed four consecutive runs without the mDNS mapping. Reproduce with `npm run test:browser -- -g 'host-only|browser-only mesh' --repeat-each=4` and leave `PEER_NETWORK_LOOPBACK_ICE` unset.

This setting trades a possible startup delay for fewer signalling dependencies in explicit host-only mode. It does not fix a missing mDNS resolver when neither side has a usable numeric address. Default, STUN and TURN configurations retain incremental signalling.

## Local measurements

Debian 13 x64, AMD EPYC 9V74, five visible CPUs with a four-CPU quota. Node 24.22.3, Playwright 1.66.1, Chromium 161.0.8219.4, Firefox 162.0.1 and WebKit 27.2. Browser processes shared one host. No physical Wi-Fi or microphone was involved.

| Workload | Baseline median | Updated median |
| --- | ---: | ---: |
| Reject 40 oversized strings, 4 MiB each | 444.65 ms | 0.17 ms |
| 50 bursts of 512 sends, 32 bytes each | 404 ms | 263 ms |
| 50 bursts of 512 sends, 128 KiB each | 5,123 ms | 3,628 ms |

The first row measures the size guard alone. It uses one warm-up batch and five timed batches, reusing an ASCII string. An impossible size now fails before JSON serialization and UTF-8 allocation. Each browser row uses three sequential runs per revision with fresh connections, no separate warm-up and an echo plus a queue check per burst. Deadline timers are now allocated only after queue admission. These timings include scheduling and vary between runs.

The 64-action limit admits 3,200 small messages. The 2 MiB limit admits 800 large messages. The receiver checks the counts, the remaining 47,200 calls return `busy`, and reserved bytes reach zero after every batch. This measures application reservations, not process memory.

## Packet loss

Chromium DevTools applies a global WebRTC rule on one page. After establishing a synthetic audio stream, each phase measures 20 sequential echoes and a verified 262,145-byte transfer. Each phase lasts at least three seconds. The table shows one run. Loss is stochastic. The RTP deltas confirm impairment of audio and do not measure SCTP packet loss.

| Configured loss and latency | RTP received / lost | Echo p95 | File time |
| --- | ---: | ---: | ---: |
| 0%, 0 ms | 148 / 0 | 21.7 ms | 55 ms |
| 1%, 10 ms | 152 / 2 | 40.7 ms | 819 ms |
| 5%, 25 ms | 225 / 9 | 414.1 ms | 2,668 ms |
| Restored | 225 / 0 | 13.5 ms | 38 ms |

Loss and latency change together. Reliable delivery can cost seconds under these conditions. A final 100% blackout must expire a 500 ms RPC as `indeterminate`. Restoring the link must allow another echo and verified file. The test only changes the browser fixture and leaves host networking untouched.
