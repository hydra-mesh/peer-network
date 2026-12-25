import {deepEqual, equal, ok} from 'node:assert/strict';
import {fork} from 'node:child_process';
import {randomBytes, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright';
import {startRelay} from './relay.mjs';
import {startTestSite} from './test-site.mjs';

const size = 768 * 1024;
const harness = new URL('./native-peer.mjs', import.meta.url);

async function fixture(t) {
  const {relay, url} = await startRelay();
  t.after(() => relay.close());
  return {
    roomId: randomUUID(),
    secret: randomBytes(24).toString('base64url'),
    signallingUrls: [url],
  };
}

function spawnPeer(t) {
  const child = fork(harness);
  const closed = once(child, 'exit');
  let serial = 0;
  let joined = false;
  const call = (method, data) => new Promise((resolve, reject) => {
    const id = serial++;
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`CLI call timed out (${method})`));
    }, 20_000);
    const cleanup = () => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', onExit);
    };
    const onMessage = message => {
      if (message.id !== id) return;
      cleanup();
      if (message.error) {
        reject(Object.assign(new Error(message.error.message), {code: message.error.code}));
      } else {
        resolve(message.value);
      }
    };
    const onExit = code => {
      cleanup();
      reject(new Error(`CLI exited during ${method} (status ${code})`));
    };
    child.on('message', onMessage);
    child.once('exit', onExit);
    child.send({id, method, data}, error => {
      if (error) {
        cleanup();
        reject(error);
      }
    });
  });
  t.after(async () => {
    if (child.connected && joined) {
      await call('leave').catch(() => undefined);
    }
    const exited = await Promise.race([closed.then(() => true), delay(2000, false, {ref: false})]);
    if (!exited) {
      child.kill();
      await closed;
      throw new Error('CLI peer did not exit after leave');
    }
  });
  return {
    call,
    async crash() {
      child.kill('SIGKILL');
      await closed;
    },
    async join(options) {
      const id = await call('join', options);
      joined = true;
      return id;
    },
  };
}

async function untilEqual(read, expected) {
  const deadline = Date.now() + 30_000;
  let observed;
  do {
    observed = await read();
    if (JSON.stringify(observed) === JSON.stringify(expected)) return;
    await delay(100);
  } while (Date.now() < deadline);
  deepEqual(observed, expected);
}

test('three independent Linux/macOS/Windows Node processes form a CLI-only mesh', {timeout: 80_000}, async t => {
  const config = await fixture(t);
  const peers = [spawnPeer(t), spawnPeer(t), spawnPeer(t)];
  const ids = await Promise.all(peers.map(peer => peer.join(config)));
  await Promise.all(peers.map((peer, index) =>
    untilEqual(() => peer.call('peers'), ids.filter((_, n) => n !== index).sort())));
  const [a, b, c] = peers;
  const [aId, bId, cId] = ids;
  deepEqual(await a.call('echo', {target: bId, data: {headless: true}}), {headless: true});
  deepEqual(await b.call('echo', {target: cId, data: [1, 2, 3]}), [1, 2, 3]);
  deepEqual(await c.call('echo', {target: aId, data: 'mesh'}), 'mesh');
  await c.call('file', {target: aId, size});
  deepEqual(await a.call('receipt'), {name: 'from-cli.bin', size, peerId: cId});
  t.diagnostic(`Node ${process.version} on ${process.platform} ${process.arch}`);
});

async function openBrowser(t) {
  const {site, url} = await startTestSite();
  t.after(() => site.close());
  const browser = await chromium.launch({args: ['--disable-features=WebRtcHideLocalIpsWithMdns']});
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(url);
  await page.waitForFunction(() => window.networkTest && window.isSecureContext);
  return {page, browser};
}

test('one Chromium browser and two independent CLI peers use the same room', {timeout: 80_000}, async t => {
  const config = await fixture(t);
  const {page, browser} = await openBrowser(t);
  const a = spawnPeer(t);
  const b = spawnPeer(t);
  const [aId, bId, browserId] = await Promise.all([
    a.join(config), b.join(config), page.evaluate(config => window.networkTest.join(config), config),
  ]);
  await Promise.all([
    untilEqual(() => a.call('peers'), [bId, browserId].sort()),
    untilEqual(() => b.call('peers'), [aId, browserId].sort()),
    untilEqual(() => page.evaluate(() => window.networkTest.peers()), [aId, bId].sort()),
  ]);
  deepEqual(await b.call('echo', {target: browserId, data: {kind: 'cli-to-browser'}}), {kind: 'cli-to-browser'});
  equal(await page.evaluate(target =>
    window.networkTest.room.request('echo', 'browser-to-cli', {target}), aId), 'browser-to-cli');

  await Promise.all([
    b.call('file', {target: browserId, size}),
    page.evaluate(({target, size}) => window.networkTest.sendFile(target, size), {target: aId, size}),
  ]);
  deepEqual(await a.call('receipt'), {name: 'synthetic.bin', size, peerId: browserId});
  const [receipt] = await page.evaluate(() => window.networkTest.received);
  ok(receipt.id);
  equal(receipt.name, 'from-cli.bin');
  equal(receipt.size, size);
  await page.evaluate(() => window.networkTest.leave());
  t.diagnostic(`Chromium ${browser.version()}, Node ${process.version} on ${process.platform} ${process.arch}`);
});

/** Exercise both directions with distinct payloads so stale receipts cannot satisfy a later round. */
async function exchange(page, cli, browserId, cliId, sequence) {
  const bytes = 256 * 1024 + sequence;
  const [toBrowser, toCli] = await Promise.all([
    cli.call('echo', {target: browserId, data: sequence}),
    page.evaluate(async ({target, sequence, bytes}) => {
      const {room} = window.networkTest;
      await room.send('round', sequence, {target});
      await room.sendAudioFrame({
        data: Uint8Array.of(sequence, 0), timestamp: sequence, sampleRate: 16_000, channels: 1,
      }, {target});
      await window.networkTest.sendFile(target, bytes);
      return room.request('echo', sequence, {target});
    }, {target: cliId, sequence, bytes}),
    cli.call('send', {target: browserId, sequence})
      .then(() => cli.call('file', {target: browserId, size: bytes})),
  ]);
  equal(toBrowser, sequence);
  equal(toCli, sequence);
  deepEqual(await cli.call('drain'), {
    messages: [{peerId: browserId, topic: 'round', data: sequence}],
    frames: [{peerId: browserId, timestamp: sequence, bytes: [sequence, 0]}],
    files: [{name: 'synthetic.bin', size: bytes, peerId: browserId}],
  });
  const observed = await page.evaluate(() => {
    const {messages, audio, received} = window.networkTest;
    const frames = [...audio].flatMap(([peerId, records]) =>
      records.map(({timestamp, bytes}) => ({peerId, timestamp, bytes})));
    audio.clear();
    return {messages: messages.splice(0), frames, files: received.splice(0).map(({name, size}) => ({name, size}))};
  });
  deepEqual(observed, {
    messages: [{peerId: cliId, topic: 'round', data: sequence}],
    frames: [{peerId: cliId, timestamp: sequence, bytes: 2}],
    files: [{name: 'from-cli.bin', size: bytes}],
  });
}

/** Ensure the CLI started the handler before interrupting the connection. */
async function interrupt(page, cli, cliId, crash) {
  await page.evaluate(target => {
    const start = performance.now();
    window.pending = window.networkTest.room.request('hold', null, {target, timeoutMs: 2000})
      .then(() => 'unexpected success', error => error.code)
      .then(code => ({code, elapsed: performance.now() - start}));
  }, cliId);
  await untilEqual(() => cli.call('holding'), true);
  if (crash) await cli.crash();
  else deepEqual(await cli.call('leaveRoom'), {peers: [], aborted: true});
  const {code, elapsed} = await page.evaluate(() => window.pending);
  equal(code, 'indeterminate');
  ok(elapsed < 5000, `RPC exceeded the 2s deadline and scheduling margin (${elapsed}ms)`);
  await untilEqual(() => page.evaluate(() => window.networkTest.room.peers), []);
  equal(await page.evaluate(target => window.networkTest.room.send('round', 0, {target})
    .then(() => 'unexpected success', error => error.code), cliId), 'disconnected');
}

test('Chromium recovers after two CLI departures and a process crash during RPC', {timeout: 160_000}, async t => {
  const config = await fixture(t);
  const {page} = await openBrowser(t);
  let cli = spawnPeer(t);
  const browserId = await page.evaluate(options => window.networkTest.join(options), config);
  for (let sequence = 1; sequence <= 4; sequence++) {
    const cliId = await cli.join(config);
    await Promise.all([
      untilEqual(() => cli.call('peers'), [browserId]),
      untilEqual(() => page.evaluate(() => window.networkTest.peers()), [cliId]),
    ]);
    await exchange(page, cli, browserId, cliId, sequence);
    if (sequence === 4) break;

    const crash = sequence === 3;
    await interrupt(page, cli, cliId, crash);
    if (crash) cli = spawnPeer(t);
  }
  const events = await page.evaluate(() => window.networkTest.events.map(event => event.type));
  t.diagnostic(events.join(' → '));
  deepEqual(events.filter(type => type !== 'reconnecting'),
    ['joined', 'left', 'reconnected', 'left', 'reconnected', 'left', 'joined']);
  await page.evaluate(() => window.networkTest.leave());
});
