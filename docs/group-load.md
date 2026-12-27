# Concurrent joins and all-to-all group load

Run this optional test on a machine that can launch the requested number of Chromium processes. Each size runs independently. No physical devices or microphone permission are needed.

```sh
npm ci
npm run build
npx playwright install --with-deps chromium
PEER_NETWORK_GROUP_LOAD=4,8 npm run test:browser -- tests/group-load.spec.mjs
```

The environment variable accepts a comma-separated subset of 4, 6 and 8. The same [static consumer fixture](../tests/README.md) serves the browser bundle for each participant. It uses host-only ICE. No network impairment is added.

## Procedure

1. Start independent participants and exchange all N−1 invitations with the first participant concurrently. Require every endpoint to report exactly the expected peers and N−1 open peer connections.
2. Publish one synthetic audio track from each participant to everyone else at the same time. Require exactly one live, unmuted remote stream per sender.
3. While tracks are active, broadcast a message and 12 PCM frames per sender, request an echo from every peer and send a deterministic 262,145-byte file to every other peer. The receiving sink checks byte contents and offsets. File names include the round and sender ID. The test verifies publication counts, sizes and names.
4. Half the participants leave together while tracks are still active. Wait for the remaining mesh and zero open connections and channels at the departed peers. The survivors then stop publishing and wait for remote tracks to end or mute.
5. The departed pages create fresh endpoints and all pair again concurrently. Verify the new IDs, run the traffic mix again and shut down all endpoints. Fail on stale peer counts, unexpected media or files, reported errors, or resources still open after shutdown.

The transfer limit is four active sends and four receives at each endpoint. Set `PEER_NETWORK_FILE_WAVE=1` to constrain each endpoint to one send and receive per wave. By default, each wave sends to the next four peers in cyclic order, or fewer when there are fewer remaining targets. The global barrier between waves prevents overbooking the receiving side. A group of eight therefore sends 32 files in the first wave and 24 in the second.

## Interpreting the log

- `CHURN` records milliseconds from starting room creation to mesh convergence, leaving to survivor convergence and fresh pairing to convergence.
- `GROUP` records milliseconds from starting publication to observing every stream live, followed by mixed traffic duration. The latter includes browser orchestration and RPC, file and frame submission work. The separate receiver assertions can finish later.
- RPC p95 is measured inside the sender pages using nearest rank. The RTP total is a change in packet counters during mixed traffic. Counters must increase at every receiver. This is separate from checking every sender's live stream state and does not measure audible quality or end-to-end delay.
- `INTERRUPTED` is emitted if one participant rejects a transfer or RPC during mixed traffic. Per-endpoint snapshots identify peer counts, resource counts, presence changes, aborted and completed files and public error codes. Missing publication alone cannot distinguish a failed write from a lost acknowledgement.

## Initial observations

Linux x64 with four CPU cores allocated, Node 24.22.3 and Playwright Chromium 161.0.8219.4. Every participant ran on the same host. Other automated jobs were active. The durations include scheduler delays. They do not predict performance on independent devices.

| Participants | Initial convergence | Half leave | Half return | RPC p95 before / after churn |
| --- | ---: | ---: | ---: | ---: |
| 4 | 1,162 ms | 70 ms | 1,082 ms | 275 / 164 ms |
| 8 | 3,459 ms | 2,619 ms | 2,750 ms | 1,682 ms / interrupted |

Four peers completed 24 directed file transfers and 24 echoes over both rounds. All eight peers exchanged 56 files and echoes in the first round, taking 23.3 s for the mixed workload. After four peers left and returned, all eight reached mutual presence and live tracks again. A file then returned `transfer-interrupted` under load. This run failed the test. A successful mesh-only test with more peers does not qualify audio and file handling at that size.

Repeating the eight-peer scenario with the same four-transfer limit completed both rounds. All 112 directed files were verified and all 112 echoes and 1,344 PCM frame deliveries were observed. Each round had 56 active remote streams. RPC p95 was 991 ms before departure and 2,099 ms after return. Mixed traffic took 12.9 s and 18.9 s. The first run's interruption did not reproduce. These results leave the cause unresolved. They also show that all-to-all loading can incur long delays even when every operation succeeds.

One additional run with `PEER_NETWORK_GROUP_LOAD=8 PEER_NETWORK_FILE_WAVE=1` completed all checks. RPC p95 was 157 ms and 61 ms. Mixed traffic took 20.7 s and 11.8 s. The two successful runs took roughly the same total mixed time. The lower concurrency run also formed its initial mesh much faster, before file scheduling began. This indicates differences in system load between runs. Alternate both limits over multiple independent trials before changing scheduling defaults.

## Alternating trials

The follow-up used four fresh eight-participant runs in order 4, 1, 1, 4. Every run passed before and after the departure of four participants. The original interruption remains in the record. Values are milliseconds.

| Files per endpoint per wave | Mixed time before / after | RPC p95 before / after |
|---:|---:|---:|
| 4 | 6090 / 8768 | 652 / 1128 |
| 1 | 16685 / 10245 | 335 / 1091 |
| 1 | 7543 / 12765 | 704 / 563 |
| 4 | 8555 / 13278 | 562 / 1912 |

Four-way fan-out reduced the median mixed time from 11.51 to 8.66 seconds across the four phases for each setting. The median of phase RPC p95 values rose from 634 to 890 ms. Phase samples from the same run share a host and participants. Preserve application control over concurrency. For interactive groups, stagger files and handle a local busy response. No eight-peer service level is established.
