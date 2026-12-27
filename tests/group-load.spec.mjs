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

// A track can mute briefly while a negotiation is still in progress. Inspect
// the whole session and require quiet RTP before discarding the old references.
async function stopped({page}) {
  return page.evaluate(async () => {
    const t = window.networkTest;
    const peers = Object.values(t.room.transport.getPeers());
    const snapshot = () => {
      const active = [];
      for (const {connection: pc, audio} of peers) {
        const directions = pc.getTransceivers().map(x => x.currentDirection);
        if (pc.signalingState !== 'stable' || audio.busy || audio.dirty || audio.requested ||
            directions.some(d => d && d !== 'inactive' && d !== 'stopped') ||
            pc.getSenders().some(s => s.track)) {
          active.push({state: pc.signalingState, directions, busy: audio.busy,
            dirty: audio.dirty, requested: audio.requested});
        }
      }
      for (const track of t.receivers) {
        if (track.readyState === 'ended' || track.muted) continue;
        const owner = peers.find(({connection}) => connection.getReceivers().some(r => r.track === track));
        active.push({state: owner?.connection.signalingState ?? 'departed',
          attached: t.streams.some(({stream}) => stream.getAudioTracks().includes(track))});
      }
      return active;
    };
    const pending = snapshot();
    if (pending.length) return pending;
    const before = await t.inboundAudio();
    await new Promise(resolve => setTimeout(resolve, 300));
    const after = await t.inboundAudio();
    return after.received > before.received ? [{packets: after.received - before.received}] : snapshot();
  });
}

// Leave media in flight while the two endpoint event loops process removal
// at different speeds. Capture unmute events even if they occur between polls.
async function delayedStop(stay, cycle) {
  const lag = cycle % 2 ? 100 : 25;
  const stall = cycle % 3 ? 150 : 0;
  const sessions = await each(stay, async ({page}) => {
    const session = await page.context().newCDPSession(page);
    await session.send('Network.enable');
    return session;
  });
  const latency = ms => each(sessions, session => session.send('Network.emulateNetworkConditionsByRule', {
    matchedNetworkConditions: [{urlPattern: '', latency: ms, downloadThroughput: -1, uploadThroughput: -1}],
  }));
  try {
    await latency(lag);
    await each(stay, ({page}) => page.evaluate(async () => {
      const t = window.networkTest;
      t.removalEvents = [];
      t.observers = new AbortController();
      const record = e => t.removalEvents.push({type: e.type, ms: Math.round(performance.now())});
      for (const track of t.receivers) {
        for (const event of ['mute','unmute','ended'])
          track.addEventListener(event, record, {signal: t.observers.signal});
      }
      for (const {stream} of t.streams)
        stream.addEventListener('removetrack', record, {signal: t.observers.signal});
      const before = await t.inboundAudio();
      await new Promise(resolve => setTimeout(resolve, 600));
      if ((await t.inboundAudio()).received <= before.received) throw Error('No live RTP before stop');
    }));
    const stopping = each(stay, ({page}, i) => page.evaluate(async delay => {
      const t = window.networkTest;
      t.removalEvents.push({type: 'stop', ms: Math.round(performance.now())});
      const done = t.stopTrack();
      const until = performance.now() + delay;
      while (performance.now() < until) { /* Controlled main-thread stall. */ }
      await done;
    }, i === cycle % stay.length ? stall : 0));
    // Shorten the path for the following in-band negotiation.
    await Promise.all([stopping, latency(0)]);
    await poll(() => each(stay, stopped)).toEqual(stay.map(() => []));
  } finally {
    const events = await each(stay, ({page}) => page.evaluate(() => {
      window.networkTest.observers?.abort();
      return window.networkTest.removalEvents;
    }));
    console.log('REMOVAL', JSON.stringify({cycle, lag, stall, events}));
    await each(sessions, session => session.detach());
  }
}

for (const size of sizes) {
  if (![4, 6, 8].includes(size)) throw Error('Expected group sizes 4, 6 or 8');
  test(`all-to-all media, verified files and half-group churn with ${size} Chromium processes`, async () => {
    test.skip(!process.env.PEER_NETWORK_GROUP_LOAD, 'Set PEER_NETWORK_GROUP_LOAD=4,8');
    const nodes = await Promise.all(Array.from({length: size}, () => open()));
    const stay = nodes.slice(0, size / 2), depart = nodes.slice(size / 2);
    const cycles = Number(process.env.PEER_NETWORK_GROUP_CYCLES ?? 1);
    if (!Number.isInteger(cycles) || cycles < 1 || cycles > 12) throw Error('Expected 1 to 12 cycles');
    test.setTimeout(180000 * cycles);
    const joinMs = await joinWave(nodes, nodes);
    await traffic(nodes, 1);
    for (let cycle = 1; cycle <= cycles; cycle++) {
      const start = now();
      await leaveWave(depart);
      await converged(stay);
      const leaveMs = Math.round(now() - start);
      if (process.env.PEER_NETWORK_DELAY_STOP === '1') await delayedStop(stay, cycle);
      else {
        await each(stay, ({page}) => page.evaluate(() => window.networkTest.stopTrack()));
        await poll(() => each(stay, stopped)).toEqual(stay.map(() => []));
      }
      await converged(stay);
      for (const {page} of stay) expect(await page.evaluate(() => window.networkTest.errors)).toEqual([]);
      await each(stay, ({page}) => page.evaluate(() => window.networkTest.resetRound()));
      const returnMs = await joinWave(nodes, depart);
      console.log('CHURN', JSON.stringify({size, cycle, joinMs, leaveMs, returnMs}));
      await traffic(nodes, cycle + 1);
    }
    await leaveWave(nodes);
  });
}
