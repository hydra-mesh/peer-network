import {expect, test} from '@playwright/test';
import {connect, echo, fixture, open, poll, setupBrowsers} from './browser-fixture.mjs';

setupBrowsers();
const sizes = (process.env.PEER_NETWORK_SIZES || '2,4,6').split(',').map(Number);
for (const size of sizes) {
  if (!Number.isInteger(size) || size < 2 || size > 17) throw Error('Expected mesh sizes from 2 to 17');
  test(`Chromium mesh with ${size} participants`, async () => {
    const nodes = await Promise.all(Array.from({length: size}, () => open()));
    const {ids, meshMs} = await connect(nodes);
    const start = performance.now();
    const latencies = [];
    await Promise.all(nodes.map(async (node, i) => {
      const targets = ids.filter(id => id !== ids[i]);
      await Promise.all([
        node.page.evaluate(id => window.networkTest.room.send('scale', id), ids[i]),
        ...targets.map(async target => {
          const sent = performance.now();
          expect(await echo(node, target, ids[i])).toBe(ids[i]);
          latencies.push(performance.now() - sent);
        }),
      ]);
      await poll(() => node.page.evaluate(() => window.networkTest.messages
        .filter(m => m.topic === 'scale' && m.data === m.peerId).map(m => m.peerId).sort()))
        .toEqual(targets.sort());
    }));
    const elapsed = performance.now() - start;
    latencies.sort((a, b) => a - b);
    const percentile = p => latencies[Math.ceil(latencies.length * p) - 1];
    const counts = await Promise.all(nodes.map(({page}) => page.evaluate(() => window.networkTest.resources().connections)));
    expect(counts).toEqual(nodes.map(() => size - 1));
    console.log(JSON.stringify({size, meshMs, elapsed, requests: latencies.length, links: size * (size - 1) / 2,
      p50Ms: percentile(.5), p95Ms: percentile(.95), p99Ms: percentile(.99)}));
    await Promise.all(nodes.map(({page}) => page.evaluate(() => window.networkTest.room.leave())));
    for (const {page} of nodes) {
      expect(await page.evaluate(() => window.networkTest.errors)).toEqual([]);
      await poll(() => page.evaluate(() => window.networkTest.resources())).toEqual({connections: 0, channels: 0});
    }
    expect(fixture.errors).toEqual([]);
  });
}
