# Transfer failure checks

Run from the repository root after installing dependencies.

```sh
npm run build
PEER_SIMULATE_8GIB=1 node --test tests/unit/phases.test.mjs tests/unit/protocol.test.mjs tests/unit/lifecycle.test.mjs
```

The phase fixture connects two transfer state machines in memory. It drops a request before delivery or drops its reply after delivery. These are deterministic application-level failures. The sender reports `transfer-interrupted` in each case.

| Point of failure | Receiver observation |
| --- | --- |
| Offer never arrives | No sink opened |
| Offer reply lost or first write request lost | One abort, no writes |
| Write reply lost before separate digest, or digest request lost | Staged write aborted, no publication |
| Final reply lost after separate digest or inline digest | One verified publication, no abort |

An explicit restart succeeds in every case. **A missing final reply leaves publication uncertain for the sender.** Applications that cannot tolerate duplicate publication should check the destination before restarting. A late application write can still complete after disconnect. Keep writes in transfer-specific staging and publish only in `close()`.

The phase suite checks real hashing and byte equality around 4 KiB and 256 KiB boundaries. A blocked first write prevents a second source range read. The protocol and lifecycle suites cover the pipeline window, concurrent slots, prefix validation, storage errors, blocked reads, late acceptance and disconnect during publication.

The opt-in simulation reuses one 256 KiB buffer and replaces hash updates with byte counters in an isolated test process. All 32,768 reads and the corresponding writes must preserve offsets through 4 GiB to 8 GiB. Oversized files and probes must fail validation before storage access. This checks range arithmetic and control flow. Measuring actual 8 GiB hashing, peak browser memory, storage throughput and network behavior requires separate runs.
