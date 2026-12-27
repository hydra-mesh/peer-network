import {setTimeout as delay} from 'node:timers/promises';
import {expect, test} from '@playwright/test';
import {connect, echo, fixture, join, open, pair, peersOf, poll, setupBrowsers} from './browser-fixture.mjs';

setupBrowsers();

const engines = process.env.PEER_NETWORK_ENGINES?.split(',') ?? ['chromium', 'firefox', 'webkit'];

test(`browser-only mesh with pipelines, audio and bulk (${engines.join(', ')})`, async () => {
  test.setTimeout(155_000);
  const participants = await Promise.all(engines.map(open));
  expect(participants.length).toBeGreaterThanOrEqual(3);
  const [a, b, c] = participants;
  const {ids: [aId, bId, cId], firstMs, meshMs} = await connect(participants);
  console.log(`Browser versions ${participants.map(({version}, index) => `${engines[index]} ${version}`).join(', ')}; first endpoint ready ${firstMs.toFixed(0)}ms; full mesh ${meshMs.toFixed(0)}ms`);

  await expect(echo(a, bId, {from: 'a'})).resolves.toEqual({from: 'a'});
  await expect(echo(b, cId, {from: 'b'})).resolves.toEqual({from: 'b'});
  await expect(echo(c, aId, {from: 'c'})).resolves.toEqual({from: 'c'});

  await b.page.evaluate(peer => { window.networkTest.nextPipelinePeer = peer; }, cId);
  for (const size of [4, 10, 16, 32, 40, 80].map(n => n * 1024)) {
    await a.page.evaluate(({target, size}) => window.networkTest.sendBinary(target, size), {target: bId, size});
    await poll(() => c.page.evaluate(bytes =>
      window.networkTest.messages.some(message =>
        message.topic === 'pipeline' && message.data.length === bytes && message.data.valid), size)).toBe(true);
  }

  const size = Number(process.env.PEER_NETWORK_BULK_MIB ?? 2) * 1024 * 1024;
  const count = 40;
  const start = performance.now();
  const sent = await Promise.all([
    a.page.evaluate(({target, size}) => window.networkTest.sendFile(target, size), {target: bId, size}),
    b.page.evaluate(({target, size}) => window.networkTest.sendFile(target, size), {target: aId, size}),
    ...participants.map(({page}) => page.evaluate(count => window.networkTest.sendFrames(count), count)),
    (async () => {
      const samples = [];
      for (let sequence = 0; sequence < 25; sequence++) {
        const requestedAt = performance.now();
        expect(await echo(c, bId, {sequence})).toEqual({sequence});
        samples.push(performance.now() - requestedAt);
        await delay(12);
      }
      return samples;
    })(),
  ]);
  const elapsedMs = performance.now() - start;
  for (const participant of [a, b]) {
    expect(await participant.page.evaluate(() => window.networkTest.received))
      .toEqual([expect.objectContaining({size, name: 'synthetic.bin'})]);
  }
  const audio = await Promise.all(participants.map(({page}) => page.evaluate(() =>
    [...window.networkTest.audio.values()].map(frames => frames.map((frame, index) => ({
      gap: index ? frame.arrived - frames[index - 1].arrived : 0,
      valid: frame.bytes === 640 && frame.sampleRate === 16_000 && frame.channels === 1 &&
        (index === 0 || frame.timestamp >= frames[index - 1].timestamp),
    }))))));
  for (const received of audio) {
    expect(received).toHaveLength(participants.length - 1);
    for (const frames of received) {
      expect(frames).toHaveLength(count);
      expect(frames.every(frame => frame.valid)).toBe(true);
    }
  }
  const echoSamples = sent.at(-1).sort((a, b) => a - b);
  const percentile = (samples, p) => samples[Math.ceil(samples.length * p) - 1];
  const gaps = audio.flat(2).map(frame => frame.gap).filter(Boolean).sort((a, b) => a - b);
  console.log(`Mixed workload: ${2 * size} verified bidirectional bytes, ${audio.flat(2).length} PCM frames, ${elapsedMs.toFixed(0)}ms wall time, browser-driven echo p50/p95/p99 ${[.5,.95,.99].map(p => percentile(echoSamples,p).toFixed(2)).join('/')}ms (n=${echoSamples.length}), PCM arrival gap p95/p99 ${[.95,.99].map(p => percentile(gaps,p).toFixed(2)).join('/')}ms (n=${gaps.length}).`);

  await a.page.evaluate(target => window.networkTest.sendTrack(target), bId);
  await poll(() => b.page.evaluate(() => window.networkTest.streams.map(({peerId, stream, metadata}) => ({
    peerId, metadata, audio: stream.getAudioTracks().some(track => track.readyState === 'live' && !track.muted),
  })))).toContainEqual({peerId: aId, metadata: {source: 'synthetic'}, audio: true});

  const stats = await a.page.evaluate(peer => window.networkTest.room.stats(peer), bId);
  expect(['direct', 'unknown']).toContain(stats.route);
  expect(fixture.errors).toEqual([]);
});

test('room survives founder loss and accepts a late join through a surviving peer', async () => {
  const [a, b, c] = await Promise.all([open(), open(), open()]);
  const {ids: [, bId, cId]} = await connect([a, b, c]);
  await a.browser.close();
  await poll(() => peersOf(b)).toEqual([cId]);
  await expect(echo(b, cId, {roomStillUp: true})).resolves.toEqual({roomStillUp: true});
  const d = await open();
  const dId = await join(d);
  await pair(b, d);
  await poll(() => peersOf(d)).toEqual([bId, cId].sort());
  await expect(echo(c, dId, 'introduced')).resolves.toBe('introduced');
  await c.page.evaluate(() => window.networkTest.leave());
  await poll(() => peersOf(b)).toEqual([dId]);
  const cRejoinedId = await join(c);
  expect(cRejoinedId).not.toBe(cId);
  await pair(d, c);
  await poll(() => peersOf(b)).toEqual([cRejoinedId, dId].sort());
});

test('reject unrelated pairing answers and bound RPC, cancellation and payloads', async () => {
  const [a, b, stranger] = await Promise.all([open(), open(), open()]);
  const {ids: [, bId]} = await connect([a, b]);
  await join(stranger);
  const invite = await b.page.evaluate(() => window.networkTest.room.createInvitation());
  const answer = await stranger.page.evaluate(value => window.networkTest.room.acceptInvitation(value), invite);
  await a.page.evaluate(() => window.networkTest.room.createInvitation());
  await expect(a.page.evaluate(value => window.networkTest.room.acceptAnswer(value), answer)).rejects.toThrow();
  for (const {page} of [a, b, stranger]) await page.evaluate(() => window.networkTest.room.cancelPairing());
  expect(await peersOf(stranger)).toEqual([]);
  expect(await peersOf(a)).toEqual([bId]);

  const result = await a.page.evaluate(async target => {
    const {room} = window.networkTest;
    const rejected = promise => promise.then(() => 'unexpected success', error => error.code);
    const invalid = await rejected(room.send('invalid topic', null, {target}));
    const oversized = await rejected(room.send('valid', new Uint8Array(512 * 1024), {target}));
    const timeout = await rejected(room.request('slow', null, {target, timeoutMs: 150}));
    const controller = new AbortController();
    controller.abort();
    const aborted = await rejected(room.request('echo', null, {target, signal: controller.signal}));
    return {invalid, oversized, timeout, aborted};
  }, bId);
  expect(result).toEqual({invalid: 'invalid', oversized: 'invalid', timeout: 'indeterminate', aborted: 'aborted'});
  await expect(echo(a, bId, 'after rejection')).resolves.toBe('after rejection');
  expect(fixture.errors).toEqual([]);
});

/** Reuse the live source and run the previous publication's unsubscribe after republishing. */
async function exchange({page}, target, cycle) {
  await page.evaluate(async ({target, cycle}) => {
    const t = window.networkTest;
    await t.room.send('round', cycle, {target});
    await t.sendFrames(1);
    await t.sendFile(target, 300_000, undefined, `round-${cycle}.bin`);
  }, {target, cycle});
  await expect(echo({page}, target, cycle)).resolves.toBe(cycle);
  expect(await page.evaluate(target => window.networkTest.sendTrack(target, true), target))
    .toEqual({duplicate: 'busy', attached: 1});
}

/** Require one delivery per round, including after re-registering listeners in a new room. */
async function verifyRound({page}, target, cycle) {
  await poll(() => page.evaluate(() => {
    const t = window.networkTest;
    return {
      messages: t.messages,
      frames: [...t.audio].map(([id, frames]) => [id, frames.map(frame => frame.bytes)]),
      files: t.received.map(file => file.name),
      live: t.receivers.map(track => track.readyState === 'live' && !track.muted),
    };
  })).toEqual({
    messages: [{peerId: target, topic: 'round', data: cycle}],
    frames: [[target, [640]]],
    files: [`round-${cycle}.bin`],
    live: [true],
  });
}

/** Cut the link only once the receiver is inside both the transfer and the RPC. */
async function interrupt(a, b, target, drop) {
  await b.page.evaluate(() => {
    window.networkTest.streamDelay = 30;
    window.networkTest.written = 0;
  });
  const disrupted = a.page.evaluate(target => {
    const t = window.networkTest;
    return Promise.all([
      t.sendFile(target, 8 * 1024 * 1024, undefined, 'disrupted.bin'),
      t.room.request('blackhole', null, {target, timeoutMs: 12_000}),
    ].map(promise => promise.then(() => 'unexpected success', error => error.code)));
  }, target);
  await poll(() => b.page.evaluate(() => {
    const t = window.networkTest;
    return t.written > 0 && t.pending === 1;
  })).toBe(true);
  await b.page.evaluate(drop => {
    const t = window.networkTest;
    return drop ? t.dropConnections() : t.room.leave();
  }, drop);
  await expect(disrupted).resolves.toEqual(['transfer-interrupted', 'indeterminate']);
  await poll(() => b.page.evaluate(() => {
    const t = window.networkTest;
    return [t.aborted.length, t.received.length, t.pending];
  })).toEqual([1, 1, 0]);
  for (const {page} of [a, b]) {
    await poll(() => page.evaluate(() => {
      const t = window.networkTest;
      return [t.track.readyState, ...t.receivers.map(track => track.readyState)];
    })).toEqual(['live', 'ended']);
  }
}

/** Re-pairing the same two rooms preserves identity. Recreating a room issues a fresh ID. */
async function verifyPresence({page}, peerId, priorId) {
  await poll(() => peersOf({page})).toEqual([peerId]);
  const events = await page.evaluate(() => window.networkTest.events.filter(e => e.type !== 'reconnecting'));
  expect(events).toEqual(priorId ? [
    {type: 'left', peerId: priorId, count: 0},
    {type: priorId === peerId ? 'reconnected' : 'joined', peerId, count: 1},
  ] : [{type: 'joined', peerId, count: 1}]);
  await page.evaluate(() => window.networkTest.resetRound());
}

for (const engine of new Set(engines)) {
  test(`repeated channel loss and rejoin during RPC, audio and file transfer (Chromium + ${engine})`, async () => {
    test.setTimeout(150_000);
    const [a, b] = await Promise.all([open(), open(engine)]);
    if (engine === 'webkit') await b.page.locator('main').click();
    if (engine === 'firefox') await b.page.evaluate(() => { window.networkTest.fakeMicrophone = true; });
    const {ids: [aId, initialId]} = await connect([a, b]);
    let bId = initialId, priorId;

    for (let cycle = 0; cycle <= 3; cycle++) {
      await verifyPresence(a, bId, priorId);
      await verifyPresence(b, aId, cycle === 1 ? aId : undefined);
      await exchange(a, bId, cycle);
      await exchange(b, aId, cycle);
      await Promise.all([verifyRound(a, bId, cycle), verifyRound(b, aId, cycle)]);
      if (cycle === 3) break;

      const drop = cycle === 0;
      await interrupt(a, b, bId, drop);
      priorId = bId;
      for (const node of [a, b]) {
        await poll(() => peersOf(node)).toEqual([]);
        await poll(() => node.page.evaluate(() => window.networkTest.resources())).toEqual({connections: 0, channels: 0});
      }
      await expect(a.page.evaluate(target => window.networkTest.room.send('offline', 0, {target})
        .catch(error => error.code), bId)).resolves.toBe('disconnected');
      if (!drop) {
        await b.page.evaluate(() => window.networkTest.stopTrack());
        bId = await join(b);
        expect(bId).not.toBe(priorId);
      }
      await pair(a, b);
    }
    await Promise.all([a, b].map(({page}) => page.evaluate(() => window.networkTest.leave())));
    expect(fixture.errors).toEqual([]);
  });
}

test('optional 1 GiB transfer verifies a deterministic source and sink', async () => {
  test.skip(process.env.PEER_NETWORK_TEST_1GIB !== '1', 'Run with PEER_NETWORK_TEST_1GIB=1')
  test.setTimeout(600_000)
  const [a, b] = await Promise.all([open(), open()])
  const {ids: [, target]} = await connect([a, b])
  const size = 1024 ** 3
  const started = performance.now()
  const progress = setInterval(async () => {
    const bytes = await b.page.evaluate(() => window.networkTest.written).catch(() => undefined)
    if (bytes !== undefined) console.log('GiB progress', {bytes, ms: Math.round(performance.now()-started)})
  }, 30000)
  try {
    await a.page.evaluate(({target, size}) => window.networkTest.sendFile(target, size), {target, size})
  } finally {
    clearInterval(progress)
  }
  const elapsedMs = performance.now() - started
  expect(await b.page.evaluate(() => window.networkTest.received))
    .toEqual([expect.objectContaining({size, name: 'synthetic.bin'})])
  console.log(`1 GiB verified in ${(elapsedMs / 1000).toFixed(2)}s, ${(1024 * 1000 / elapsedMs).toFixed(2)} MiB/s`)
})

test('recovery endurance with blocked reads and concurrent RPC', async () => {
  test.skip(process.env.PEER_NETWORK_ENDURANCE !== '1', 'Run with PEER_NETWORK_ENDURANCE=1');
  test.setTimeout(600_000);
  const [a, b] = await Promise.all([open(), open()]);
  const {ids: [aId, initialId]} = await connect([a, b]);
  let bId = initialId;
  const latencies = [];
  const recovery = [];
  let blocked = 0;
  let start;
  for (let round = 0; round <= 100; round++) {
    if (round === 1) start = performance.now();
    // Interrupt a source after offer acceptance. Keep the read pending across rejoin.
    await a.page.evaluate(target => new Promise(resolve => {
      const t = window.networkTest;
      t.result = t.room.sendFile({
        name: 'held', size: 1,
        read: () => new Promise(done => { t.release = () => done(Uint8Array.of(0)); resolve(); }),
      }, {target}).then(() => 'unexpected success', error => error.code);
    }), bId);
    const loss = performance.now();
    await b.page.evaluate(() => window.networkTest.leave());
    await poll(() => peersOf(a)).toEqual([]);
    bId = await join(b);
    await pair(a, b);
    await poll(() => Promise.all([peersOf(a), peersOf(b)])).toEqual([[bId], [aId]]);
    if (round) recovery.push(performance.now() - loss);

    const result = await a.page.evaluate(async target => {
      const t = window.networkTest;
      const retry = () => t.sendFile(target, 262145);
      const failure = await retry().then(() => null, error => error.code);
      t.release();
      const interrupted = await t.result;
      if (failure === 'busy') await retry();
      const samples = [];
      for (let batch = 0; batch < 25; batch++) {
        await Promise.all(Array.from({length: 8}, async (_, index) => {
          const value = batch * 8 + index;
          const before = performance.now();
          if (await t.room.request('echo', value, {target}) !== value) throw Error('Wrong reply');
          samples.push(performance.now() - before);
        }));
      }
      return {failure, interrupted, samples, queued: (await t.room.stats(target)).queuedBytes};
    }, bId);
    expect(result.interrupted).toBe('transfer-interrupted');
    expect([null, 'busy']).toContain(result.failure);
    expect(result.queued).toBe(0);
    expect(await b.page.evaluate(() => window.networkTest.received.map(file => file.size))).toEqual([262145]);
    if (round) {
      if (result.failure) blocked++;
      latencies.push(...result.samples);
    }
  }
  const p95 = values => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
  console.log({rounds: recovery.length, blocked, requests: latencies.length, rpcP95Ms: p95(latencies),
    rejoinP95Ms: p95(recovery), elapsedMs: performance.now() - start});
  expect(blocked).toBe(0);
  expect(fixture.errors).toEqual([]);
});

test('simultaneous live track publication, removal and reuse keep the data channel alive', async () => {
  const nodes = await Promise.all([open(), open()]);
  const {ids} = await connect(nodes);
  const cycles = Number(process.env.PEER_NETWORK_TRACK_CYCLES ?? 3)
  if (!Number.isInteger(cycles) || cycles < 1 || cycles > 100) throw Error('Expected 1 to 100 cycles')
  test.setTimeout(Math.max(90000, cycles * 6000))
  for (let cycle = 0; cycle < cycles; cycle++) {
    await Promise.all(nodes.map(({page}, i) =>
      page.evaluate(id => window.networkTest.sendTrack(id), ids[1 - i])));
    for (const [i, node] of nodes.entries()) {
      await poll(() => node.page.evaluate(() => {
        const t = window.networkTest;
        const latest = t.streams.at(-1);
        return {
          from: latest?.peerId,
          metadata: latest?.metadata,
          live: latest?.stream.getAudioTracks().some(track => !track.muted && track.readyState === 'live'),
        };
      })).toEqual({from: ids[1 - i], metadata: {source: 'synthetic'}, live: true});
      const packets = () => node.page.evaluate(async () => (await window.networkTest.inboundAudio()).received);
      const initial = await packets();
      await poll(packets).toBeGreaterThan(initial);
      expect(await echo(node, ids[1 - i], cycle)).toBe(cycle);
    }
    await Promise.all(nodes.map(({page}) => page.evaluate(() => window.networkTest.stopTrack())));
    for (const {page} of nodes) {
      await poll(() => page.evaluate(() =>
        window.networkTest.receivers.filter(track => !track.muted && track.readyState !== 'ended').map(track => {
          const link = Object.values(networkTest.room.transport.getPeers())[0]
          const transceiver = link.connection.getTransceivers().find(t=>t.receiver.track===track)
          return {direction:transceiver?.currentDirection, state:link.connection.signalingState,
            busy:link.audio.busy, dirty:link.audio.dirty, errors:networkTest.errors}
        }))).toEqual([]);
      expect(await page.evaluate(() => window.networkTest.errors)).toEqual([]);
    }
  }
});
