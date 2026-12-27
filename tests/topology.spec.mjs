import {expect, test} from '@playwright/test';
import {connect, echo, join, open, pair, peersOf, poll, setupBrowsers} from './browser-fixture.mjs';

setupBrowsers();
const resources = ({page}) => page.evaluate(() => window.networkTest.resources());

async function verify(group) {
  await poll(() => Promise.all(group.map(peersOf))).toEqual(
    group.map(node => group.filter(peer => peer !== node).map(peer => peer.id).sort()),
  );
  await poll(() => Promise.all(group.map(async node => (await resources(node)).connections)))
    .toEqual(group.map(() => group.length - 1));
  for (const [i, node] of group.entries()) {
    const target = group[(i + 1) % group.length].id;
    expect(await echo(node, target, node.id)).toBe(node.id);
  }
}

async function partition(left, right) {
  const remote = (await Promise.all(right.map(({page}) => page.evaluate(() =>
    window.networkTest.fingerprints())))).flat();
  expect(remote.length).toBeGreaterThan(0);
  await Promise.all(left.map(({page}) => page.evaluate(addresses =>
    window.networkTest.dropConnections(addresses), remote)));
}

test('simultaneous invitations converge to one connection and survive repeated pairing', async () => {
  const nodes = await Promise.all([open(), open()]);
  for (const node of nodes) node.id = await join(node);
  const [a, b] = nodes;
  for (let n = 0; n < 3; n++) {
    await Promise.all([pair(a, b), pair(b, a)]);
    await verify(nodes);
  }
  await Promise.all(nodes.map(({page}) => page.evaluate(() => window.networkTest.leave())));
  for (const node of nodes) await poll(() => resources(node)).toEqual({connections: 0, channels: 0});
});

test('one broken link heals through a third peer during a file transfer and pending RPC', async () => {
  const nodes = await Promise.all([open(), open(), open()]);
  const {ids} = await connect(nodes);
  nodes.forEach((node, i) => { node.id = ids[i]; });
  const [a, b, c] = nodes;
  for (let cycle = 1; cycle <= 3; cycle++) {
    await b.page.evaluate(() => {
      const t = window.networkTest;
      t.pauseWrite = () => new Promise(resolve => {
        delete t.pauseWrite;
        t.unblock = resolve;
      });
    });
    const disrupted = a.page.evaluate(target => {
      const t = window.networkTest;
      return Promise.all([
        t.sendFile(target, 262145),
        t.room.request('blackhole', null, {target, timeoutMs: 10000}),
      ].map(p => p.then(() => 'unexpected success', error => error.code)));
    }, b.id);
    await poll(() => b.page.evaluate(() =>
      window.networkTest.pending === 1 && !!window.networkTest.unblock)).toBe(true);
    await partition([a], [b]);
    await expect(disrupted).resolves.toEqual(['transfer-interrupted', 'indeterminate']);
    expect(await echo(a, c.id, cycle)).toBe(cycle);
    await poll(() => b.page.evaluate(() => {
      const t = window.networkTest;
      return [t.aborted.length, t.pending];
    })).toEqual([cycle, 0]);
    await verify(nodes);
    await a.page.evaluate(id => window.networkTest.sendFile(id, 17), b.id);
    await b.page.evaluate(() => {
      window.networkTest.unblock();
      delete window.networkTest.unblock;
    });
    expect(await b.page.evaluate(() => window.networkTest.received.map(file => file.size)))
      .toEqual(Array(cycle).fill(17));
    for (const [node, peer] of [[a, b], [b, a]]) {
      const events = await node.page.evaluate(id => window.networkTest.events
        .filter(e => e.peerId === id && e.type !== 'reconnecting')
        .map(e => e.type), peer.id);
      expect(events).toEqual(['joined', ...Array(cycle).fill(['left', 'reconnected']).flat()]);
    }
  }
});

test('two isolated groups reunite with one or multiple manual bridges', async () => {
  const nodes = await Promise.all(Array.from({length: 6}, () => open()));
  const {ids} = await connect(nodes);
  nodes.forEach((node, i) => { node.id = ids[i]; });
  const left = nodes.slice(0, 3), right = nodes.slice(3);
  for (const count of [1, 2, 3]) {
    await partition(left, right);
    await Promise.all([verify(left), verify(right)]);
    await Promise.all(left.slice(0, count).map((node, i) => pair(node, right[i])));
    await verify(nodes);
  }
});

test('announced background suspension preserves the pair, silent suspension requires pairing again', async () => {
  test.skip(process.env.PEER_NETWORK_STRESS !== '1', 'Run with PEER_NETWORK_STRESS=1');
  const [a, b] = await Promise.all([open(), open()]);
  const {ids: [left, right]} = await connect([a, b]);
  const debuggerSession = await b.page.context().newCDPSession(b.page);
  await debuggerSession.send('Debugger.enable');
  for (const notice of [true, false]) {
    const paused = new Promise(resolve => debuggerSession.once('Debugger.paused', resolve));
    const resume = b.page.evaluate(notice => {
      if (notice) document.dispatchEvent(new Event('freeze'));
      // Chromium can exempt active WebRTC pages from normal tab freezing.
      debugger;
      if (notice) document.dispatchEvent(new Event('resume'));
    }, notice);
    await paused;
    try {
      await new Promise(resolve => setTimeout(resolve, 9400));
      const ids = await peersOf(a);
      expect(ids).toEqual(notice ? [right] : []);
    } finally {
      await debuggerSession.send('Debugger.resume');
      await resume;
    }
    if (!notice) {
      await poll(() => peersOf(b)).toEqual([]);
      await pair(a, b);
    }
    await poll(() => peersOf(a)).toEqual([right]);
    await poll(() => peersOf(b)).toEqual([left]);
    expect(await echo(a, right, notice)).toBe(notice);
  }
  await debuggerSession.detach();
});

test('seeded pairing and lifecycle transitions preserve endpoint isolation', async () => {
  test.skip(process.env.PEER_NETWORK_STRESS !== '1', 'Run with PEER_NETWORK_STRESS=1');
  test.setTimeout(150000);
  const seed = Number(process.env.PEER_NETWORK_SEED ?? 0xC0FFEE);
  let state = seed;
  const choose = list => {
    state = Math.imul(state, 1664525) + 1013904223 >>> 0;
    return list[Math.floor(state / 4294967296 * list.length)];
  };
  const nodes = await Promise.all([open(), open()]);
  for (const node of nodes) node.id = await join(node);
  let connected = false;
  const trace = [];
  for (let round = 0; round < 32; round++) {
    const [a, b] = choose([nodes, [nodes[1], nodes[0]]]);
    const op = choose(connected
      ? ['echo', 'file', 'cancel', 'drop', 'leave', 'duplicate']
      : ['pair', 'cross', 'cancel', 'stale']);
    trace.push([nodes.indexOf(a), op]);
    await test.step(`seed ${seed}, prefix ${round + 1}, endpoint ${nodes.indexOf(a)}, ${op}`, async () => {
      if (op === 'pair' || op === 'duplicate') {
        await pair(a, b);
        connected = true;
      } else if (op === 'cross') {
        await Promise.all([pair(a, b), pair(b, a)]);
        connected = true;
      } else if (op === 'drop') {
        await a.page.evaluate(() => window.networkTest.dropConnections());
        connected = false;
      } else if (op === 'leave') {
        await a.page.evaluate(() => window.networkTest.leave());
        const previous = a.id;
        a.id = await join(a);
        expect(a.id).not.toBe(previous);
        connected = false;
      } else if (op === 'cancel') {
        expect(await a.page.evaluate(async () => {
          const {room} = window.networkTest;
          const invite = room.createInvitation();
          room.cancelPairing();
          return invite.then(() => 'unexpected success', error => error.code);
        })).toBe('aborted');
      } else if (op === 'stale') {
        const offer = await a.page.evaluate(() => window.networkTest.room.createInvitation());
        const answer = await b.page.evaluate(value => window.networkTest.room.acceptInvitation(value), offer);
        await Promise.all(nodes.map(({page}) => page.evaluate(() => window.networkTest.room.cancelPairing())));
        expect(await a.page.evaluate(value => window.networkTest.room.acceptAnswer(value)
          .then(() => 'unexpected success', error => error.code), answer)).toBe('invalid');
      } else if (op === 'file') {
        await a.page.evaluate(target => window.networkTest.sendFile(target, 16385), b.id);
      } else {
        expect(await echo(a, b.id, round)).toBe(round);
      }
      if (connected) await verify(nodes);
      else {
        for (const node of nodes) {
          await poll(() => peersOf(node)).toEqual([]);
          await poll(() => resources(node)).toEqual({connections: 0, channels: 0});
        }
      }
    });
  }
  console.log('Lifecycle trace', JSON.stringify({seed, trace}));
});
