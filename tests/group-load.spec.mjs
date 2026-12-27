import {expect, test} from '@playwright/test';
import {join, open, pair, peersOf, poll, setupBrowsers} from './browser-fixture.mjs';

setupBrowsers();
const bytes = 262145;
const frames = 12;
const wave = Number(process.env.PEER_NETWORK_FILE_WAVE ?? 4);
if (!Number.isInteger(wave) || wave < 1 || wave > 4) throw Error('Expected file wave from 1 to 4');
const sizes = (process.env.PEER_NETWORK_GROUP_LOAD || '4,8').split(',').map(Number);
const now = () => performance.now();
const ids = nodes => nodes.map(node => node.id);
const others = (nodes, node) => nodes.filter(peer => peer !== node);
const each = (nodes, action) => Promise.all(nodes.map(action));

async function joinWave(group, incoming) {
  const started = now();
  await each(incoming, async node => {
    const previous = node.id;
    node.id = await join(node);
    expect(node.id).not.toBe(previous);
  });
  const [first] = group;
  await each(others(incoming, first), node => pair(first, node));
  await converged(group);
  return Math.round(now() - started);
}

async function converged(nodes) {
  await poll(() => each(nodes, peersOf)).toEqual(nodes.map(node => ids(others(nodes, node)).sort()));
  await poll(() => each(nodes, ({page}) => page.evaluate(() => window.networkTest.resources().connections)))
    .toEqual(nodes.map(() => nodes.length - 1));
}

async function leaveWave(nodes) {
  await each(nodes, ({page}) => page.evaluate(() => window.networkTest.leave()));
  await poll(() => each(nodes, ({page}) => page.evaluate(() => window.networkTest.resources())))
    .toEqual(nodes.map(() => ({connections: 0, channels: 0})));
  for (const {page} of nodes) expect(await page.evaluate(() => window.networkTest.errors)).toEqual([]);
}

async function traffic(nodes, round) {
  const start = now();
  // Publish one synthetic track per participant to every other participant.
  await each(nodes, ({page}) => page.evaluate(() => window.networkTest.sendTrack()));
  await poll(() => each(nodes, ({page}) => page.evaluate(() =>
    window.networkTest.streams.filter(({stream}) =>
      stream.getAudioTracks().some(track => track.readyState === 'live' && !track.muted))
      .map(({peerId}) => peerId).sort()))).toEqual(nodes.map(node => ids(others(nodes, node)).sort()));
  const liveMs = Math.round(now() - start);
  const counters = () => each(nodes, ({page}) => page.evaluate(() => window.networkTest.inboundAudio()));
  const before = await counters();

  // Offset waves keep each sender and receiver under the four-transfer bound.
  const files = async () => {
    for (let offset = 1; offset < nodes.length; offset += wave) {
      await each(nodes, (node, i) => {
        const targets = Array.from({length: Math.min(wave, nodes.length - offset)},
          (_, j) => nodes[(i + offset + j) % nodes.length].id);
        return node.page.evaluate(({targets, bytes, round}) => {
          const t = window.networkTest;
          return Promise.all(targets.map(id => t.sendFile(id, bytes, undefined, round + '-' + t.room.peerId)));
        }, {targets, bytes, round});
      });
    }
  };
  const chats = async () => each(nodes, node => node.page.evaluate(async ({targets, frames, round}) => {
    const t = window.networkTest;
    const value = round + '-' + t.room.peerId;
    const results = await Promise.all([
      Promise.all(targets.map(async target => {
        const started = performance.now();
        if (await t.room.request('echo', value, {target}) !== value) throw Error('Wrong group response');
        return Math.round(performance.now() - started);
      })),
      t.room.send('broadcast', value),
      t.sendFrames(frames),
    ]);
    return results[0];
  }, {targets: ids(others(nodes, node)), frames, round}));
  const [rpc] = await Promise.all([chats(), files()]).catch(async error => {
    const snapshots = await each(nodes, ({page}) => page.evaluate(() => {
      const t = window.networkTest;
      return {
        events: t.events.map(e => e.type), peers: t.peers().length, errors: t.errors.map(e => e.code),
        aborted: t.aborted.length, received: t.received.length, ...t.resources(),
      };
    }));
    console.log('INTERRUPTED', JSON.stringify({size: nodes.length, round, wave, snapshots}));
    throw error;
  });
  const mixedMs = Math.round(now() - start - liveMs);
  const after = await counters();
  const latency = rpc.flat().sort((a, b) => a - b);
  for (const [i, node] of nodes.entries()) {
    expect(after[i].received).toBeGreaterThan(before[i].received);
    const expected = ids(others(nodes, node)).sort();
    await poll(() => node.page.evaluate(() => {
      const t = window.networkTest;
      return {
        pcm: [...t.audio].map(([id, entries]) => [id, entries.length]).sort(),
        files: t.received.map(file => [file.name, file.size]).sort(),
        messages: t.messages.map(m => [m.peerId, m.data]).sort(),
        errors: t.errors,
      };
    })).toEqual({
      pcm: expected.map(id => [id, frames]),
      files: expected.map(id => [round + '-' + id, bytes]),
      messages: expected.map(id => [id, round + '-' + id]),
      errors: [],
    });
  }
  console.log('GROUP', JSON.stringify({
    size: nodes.length, round, wave, liveMs, mixedMs, verifiedBytes: latency.length * bytes,
    rpcCount: latency.length, rpcP95Ms: latency[Math.ceil(latency.length * .95) - 1],
    rtpReceived: after.reduce((total, sample, i) => total + sample.received - before[i].received, 0),
  }));
}

for (const size of sizes) {
  if (![4, 6, 8].includes(size)) throw Error('Expected group sizes 4, 6 or 8');
  test(`all-to-all media, verified files and half-group churn with ${size} Chromium processes`, async () => {
    test.skip(!process.env.PEER_NETWORK_GROUP_LOAD, 'Set PEER_NETWORK_GROUP_LOAD=4,8');
    test.setTimeout(180000);
    const nodes = await Promise.all(Array.from({length: size}, () => open()));
    const stay = nodes.slice(0, size / 2), depart = nodes.slice(size / 2);
    const joinMs = await joinWave(nodes, nodes);
    await traffic(nodes, 1);
    const start = now();
    await leaveWave(depart);
    await converged(stay);
    const leaveMs = Math.round(now() - start);
    // The remaining users stop their sources before publishing to the new group.
    await each(stay, ({page}) => page.evaluate(() => window.networkTest.stopTrack()));
    await poll(() => each(stay, ({page}) => page.evaluate(() =>
      window.networkTest.receivers.filter(track => track.readyState !== 'ended' && !track.muted).map(track => {
        const links = Object.values(window.networkTest.room.transport.getPeers());
        const owner = links.find(link => link.connection.getReceivers().some(r => r.track === track));
        if (!owner) return {state: 'departed'};
        const pc = owner.connection;
        const transceiver = pc.getTransceivers().find(t => t.receiver.track === track);
        return {state:pc.signalingState, direction:transceiver.currentDirection, busy:owner.audio.busy,
          dirty:owner.audio.dirty, errors:window.networkTest.errors.map(e=>e.code)};
      }))))
      .toEqual(stay.map(() => []));
    await each(stay, ({page}) => page.evaluate(() => window.networkTest.resetRound()));
    const returnMs = await joinWave(nodes, depart);
    console.log('CHURN', JSON.stringify({size, joinMs, leaveMs, returnMs}));
    await traffic(nodes, 2);
    await leaveWave(nodes);
  });
}
