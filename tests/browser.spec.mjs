import {randomBytes, randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium, expect, firefox, test, webkit} from '@playwright/test';
import {startRelay} from './relay.mjs';
import {startTestSite} from './test-site.mjs';

const browserEngines = {chromium, firefox, webkit};
const launchOptions = {
  chromium: {
    args: [
      '--disable-features=WebRtcHideLocalIpsWithMdns',
      '--autoplay-policy=no-user-gesture-required',
    ],
  },
  firefox: {firefoxUserPrefs: {'media.peerconnection.ice.obfuscate_host_addresses': false}},
};

let fixture;
test.beforeEach(async () => {
  const [{site, url}, {relay, url: relayUrl}] =
    await Promise.all([startTestSite(), startRelay()]);
  fixture = {
    site,
    url,
    relay,
    browsers: [],
    errors: [],
    credentials: {
      roomId: randomUUID(),
      secret: randomBytes(24).toString('base64url'),
      signallingUrls: [relayUrl],
    },
  };
});

test.afterEach(async () => {
  if (!fixture) return;
  await Promise.allSettled(fixture.browsers.map(browser => browser.close()));
  await Promise.allSettled([fixture.relay.close(), fixture.site.close()]);
});

async function open(engine = 'chromium') {
  const browser = await browserEngines[engine].launch(launchOptions[engine]);
  fixture.browsers.push(browser);
  const page = await browser.newPage();
  page.on('pageerror', error => fixture.errors.push(`${engine}: ${error.message}`));
  if (engine === 'webkit') await page.context().grantPermissions(['microphone']);
  if (process.env.PEER_NETWORK_LOOPBACK_ICE === '1') {
    await page.addInitScript(() => { window.peerNetworkTestLoopbackIce = true; });
  }
  await page.goto(fixture.url);
  await page.waitForFunction(() => window.networkTest && window.isSecureContext);
  return {browser, page, version: browser.version()};
}

async function join({page}, credentials = fixture.credentials) {
  return page.evaluate(options => window.networkTest.join(options), credentials);
}

const peersOf = ({page}) => page.evaluate(() => window.networkTest.peers());
const poll = action => expect.poll(action, {timeout: 25_000, intervals: [75, 150, 500]});
const connect = async (participants, credentials) => {
  const start = performance.now();
  const ids = await Promise.all(participants.map(participant => join(participant, credentials)));
  await poll(async () => (await Promise.all(participants.map(peersOf))).some(peers => peers.length > 0))
    .toBe(true);
  const firstMs = performance.now() - start;
  await poll(() => Promise.all(participants.map(peersOf))).toEqual(
    ids.map(id => ids.filter(peer => peer !== id).sort()),
  );
  return {ids, firstMs, meshMs: performance.now() - start};
};

async function echo({page}, target, data) {
  return page.evaluate(({target, data}) =>
    window.networkTest.room.request('echo', data, {target, timeoutMs: 5000}),
  {target, data});
}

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

test('room survives creator close and signalling outage, then accepts late join', async () => {
  const a = await open();
  const b = await open();
  const c = await open();
  const aId = await join(a);
  const bId = await join(b);
  const cId = await join(c);
  await poll(() => peersOf(b)).toEqual([aId, cId].sort());

  const port = fixture.relay.address().port;
  await fixture.relay.close();
  await expect(echo(b, cId, ['signalling offline'])).resolves.toEqual(['signalling offline']);
  await a.browser.close();
  await poll(() => peersOf(b)).toEqual([cId]);
  await expect(echo(b, cId, {roomStillUp: true})).resolves.toEqual({roomStillUp: true});

  const {relay} = await startRelay({port});
  fixture.relay = relay;
  const d = await open();
  const dId = await join(d);
  await poll(() => peersOf(d)).toEqual([bId, cId].sort());
  await expect(echo(c, dId, {afterRestart: true})).resolves.toEqual({afterRestart: true});
  await c.page.evaluate(() => window.networkTest.leave());
  await poll(() => peersOf(b)).toEqual([dId]);
  const cRejoinedId = await join(c);
  await poll(() => peersOf(b)).toEqual([cRejoinedId, dId].sort());
  expect(fixture.errors).toEqual([]);
});

test('authentication, bounded payloads, and RPC cancellation and timeout', async () => {
  const [a, b, stranger] = await Promise.all([open(), open(), open()]);
  const {ids: [, bId]} = await connect([a, b]);
  const failedAuth = await stranger.page.evaluate(options =>
    window.networkTest.join(options).then(() => null, error => error.code), {
    ...fixture.credentials,
    secret: randomBytes(24).toString('base64url'),
    waitForPeerMs: 3500,
  });
  expect(['authentication', 'timeout']).toContain(failedAuth);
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

test('loss during an RPC and a partial transfer recovers with a fresh link', async () => {
  const [a, b] = await Promise.all([open(), open()]);
  const {ids: [aId, bId]} = await connect([a, b]);

  await b.page.evaluate(() => { window.networkTest.streamDelay = 30; });
  const disrupted = a.page.evaluate(target => {
    const {room} = window.networkTest;
    return Promise.all([
      window.networkTest.sendFile(target, 8 * 1024 * 1024, undefined, 'disrupted.bin'),
      room.request('blackhole', null, {target, timeoutMs: 12_000}),
    ].map(promise => promise.then(() => 'unexpected success', error => error.code)));
  }, bId);

  await poll(() => b.page.evaluate(() => window.networkTest.written)).toBeGreaterThan(0);
  const lossStart = performance.now();
  await a.page.evaluate(() => window.networkTest.dropConnections());
  const outcomes = await disrupted;
  expect(outcomes).toEqual(['transfer-interrupted', 'indeterminate']);
  expect(await b.page.evaluate(() => window.networkTest.received)).toEqual([]);
  await poll(() => peersOf(a)).toEqual([bId]);
  await poll(() => peersOf(b)).toEqual([aId]);
  console.log(`Data channel drop recovered in ${(performance.now() - lossStart).toFixed(0)}ms`);

  await b.page.evaluate(() => { window.networkTest.streamDelay = 0; });
  await a.page.evaluate(target => window.networkTest.sendFile(target, 640 * 1024, undefined, 'retry.bin'), bId);
  expect(await b.page.evaluate(() => window.networkTest.received))
    .toEqual([expect.objectContaining({name: 'retry.bin', size: 640 * 1024})]);
  expect(fixture.errors).toEqual([]);
});

test('optional 1 GiB transfer verifies a deterministic source and sink', async () => {
  test.skip(process.env.PEER_NETWORK_TEST_1GIB !== '1', 'Run with PEER_NETWORK_TEST_1GIB=1')
  test.setTimeout(240_000)
  const [a, b] = await Promise.all([open(), open()])
  const {ids: [, target]} = await connect([a, b])
  const size = 1024 ** 3
  const started = performance.now()
  await a.page.evaluate(({target, size}) => window.networkTest.sendFile(target, size), {target, size})
  const elapsedMs = performance.now() - started
  expect(await b.page.evaluate(() => window.networkTest.received))
    .toEqual([expect.objectContaining({size, name: 'synthetic.bin'})])
  console.log(`1 GiB verified in ${(elapsedMs / 1000).toFixed(2)}s, ${(1024 * 1000 / elapsedMs).toFixed(2)} MiB/s`)
})
