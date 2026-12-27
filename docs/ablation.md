# Acoustic pairing experiments

Run the short comparison from the repository root with Node 24, installed dependencies and an FFmpeg build with the flite speech source.

```sh
npm run build
node tests/media-ablation.mjs
```

The benchmark uses six deterministic 102-byte fragments in each of six conditions. Each variant receives matching payloads, capture offsets, speech excerpts and echo delays. On a failed first attempt it gets one more playback of the same fragment with a second deterministic capture. A wrong result counts as a failure and ends that trial. Eighteen additional negative recordings contain either noise, a truncated signal or two overlapping starts. These are small regression samples. See [the larger synthetic corpus and device tests](media.md) for other conditions.

## Controls

- **shipped** uses the package encoder and decoder.
- **preEmphasis** applies a first-order high-pass filter before decoding, subtracting 90% of the previous sample. This tests a fixed equalizer.
- **parity22** reduces the parity budget from 54 to 22 bytes for the same payload. The package decoder already understands both header versions.
- **noRetryWindow** disables the full-symbol timing retry, leaving the central 10 ms window and clock correction enabled. A timing retry uses the same recording. A second playback is counted separately.
- **interleaved** permutes bytes within one Reed–Solomon codeword using stride 17, then reverses the order before correction. A single block cannot distribute burst damage over independent blocks.

The last three controls require private settings that the public API deliberately omits. The runner modifies disposable copies of the built modem in a temporary directory, validates each edit against exactly one source location and deletes the copies. No package or distribution files change. Interleaving requires matching experimental endpoints.

## Reading the results

The burst erases 84–171 ms on first playback. Header interference adds a 900 Hz tone to both synchronization headers. Echo uses six delayed copies with decreasing amplitudes. The severe case raises the strongest reflection from 45% to 80% of direct amplitude and adds synthetic speech. The clock correction estimator is common to all arms.

The CPU columns report process user plus system milliseconds per decode, including pre-emphasis when present. They exclude encoding, capture generation and real-time playback. The runner rotates variant order and warms each codec. Failed recordings and second attempts also contribute to the CPU distribution. Host load, JIT compilation and garbage collection affect these figures.

## Measured example

Linux, Node 24.22.3, FFmpeg 7.1.5, package build from [3e8afb5](https://github.com/hydra-mesh/peer-network/commit/3e8afb5).

| Method | Signal ms | First success / 36 | Extra plays | Recovered on retry | Final success / 36 | CPU median / p95 ms |
|---|---:|---:|---:|---:|---:|---:|
| shipped | 1540 | 30 | 6 | 0 | 30 | 23.91 / 346.71 |
| preEmphasis | 1540 | 30 | 6 | 0 | 30 | 42.22 / 413.40 |
| parity22 | 1320 | 24 | 12 | 1 | 25 | 50.82 / 421.50 |
| noRetryWindow | 1540 | 22 | 14 | 2 | 24 | 27.34 / 143.12 |
| interleaved | 1540 | 30 | 6 | 0 | 30 | 29.28 / 278.68 |

Each method returned zero incorrect fragments on the positive trials and accepted zero of the 18 negative recordings. None recovered any of the six severe cases on either playback.

**Keep the current timing retry and parity budget.** The extra timing window recovered all six masked headers and two additional moderate echo cases on first playback. Its measured p95 CPU cost was higher. Reducing parity saved 220 ms per signal but lost all six first-attempt burst cases. The shipped profile needed 64.68 seconds of total playback across the 36 trials including retries. The short profile used 63.36 seconds and still delivered five fewer correct packets.

Neither the fixed filter nor the single-block interleaver improved recovery. The data does not justify changing the wire format or adding processing. Adaptive room estimation, multi-block interleaving and real loudspeaker tests remain separate questions. No threshold here extrapolates to a physical room.
