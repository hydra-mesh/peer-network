import {expect, test} from '@playwright/test';
import {connect, echo, open, pair, peersOf, poll, setupBrowsers} from './browser-fixture.mjs';

setupBrowsers();

test('a nested RPC can call back into the original sender', async () => {
  const [a, b] = await Promise.all([open(), open()]);
  const {ids: [left, right]} = await connect([a, b]);
  await b.page.evaluate(() => {
    const {room} = window.networkTest;
    room.handleRequest('nested', async ({peerId, data, signal}) => {
      const result = await room.request('echo', data, {target: peerId, signal});
      return {from: peerId, result};
    });
  });
  const result = await a.page.evaluate(target => window.networkTest.room
    .request('nested', {value: 42}, {target}), right);
  expect(result).toEqual({from: left, result: {value: 42}});
});

// Record one complete outbound send on the negotiated application channel.
// Replay the same bytes without inspecting the private transport or frame format.
async function recordReply(node, delayReply) {
  await node.page.evaluate(hold => {
    const send = RTCDataChannel.prototype.send;
    const batch = [];
    RTCDataChannel.prototype.send = function (data) {
      if (!this.negotiated) return send.call(this, data);
      batch.push(() => send.call(this, data));
      if (batch.length === 1) queueMicrotask(() => {
        RTCDataChannel.prototype.send = send;
        window.replayReply = () => {
          delete window.replayReply;
          for (const replay of batch) replay();
        };
      });
      if (!hold) return send.call(this, data);
    };
  }, delayReply);
}

for (const lateRejection of [false, true]) {
  const scenario = lateRejection ? 'late rejection' : 'duplicate successful reply';
  test(`a ${scenario} cannot settle the next RPC`, async () => {
    const [a, b] = await Promise.all([open(), open()]);
    const {ids: [, target]} = await connect([a, b]);
    await b.page.evaluate(() => {
      const {room} = window.networkTest;
      room.handleRequest('previous', ({data}) => {
        if (data) throw Error('intentional rejection');
        return 'first';
      });
      room.handleRequest('held', () => new Promise(resolve => {
        window.finishCurrent = () => resolve('second');
      }));
    });
    await recordReply(b, lateRejection);
    const first = await a.page.evaluate(({target, lateRejection}) => window.networkTest.room
      .request('previous', lateRejection, {target, timeoutMs: lateRejection ? 800 : 5000})
      .catch(error => error.code), {target, lateRejection});
    expect(first).toBe(lateRejection ? 'indeterminate' : 'first');
    await a.page.evaluate(target => {
      window.current = window.networkTest.room.request('held', null, {target, timeoutMs: 10000})
        .catch(error => error.code);
    }, target);
    await poll(() => b.page.evaluate(() => !!window.finishCurrent && !!window.replayReply)).toBe(true);
    await b.page.evaluate(() => window.replayReply());
    // Ordered delivery of this echo proves the older packet has passed the reader.
    expect(await echo(a, target, 'barrier')).toBe('barrier');
    await b.page.evaluate(() => window.finishCurrent());
    expect(await a.page.evaluate(() => window.current)).toBe('second');
    expect(await a.page.evaluate(() => window.networkTest.errors)).toEqual([]);
  });
}

test('a side effect may execute before loss and is never replayed on re-pairing', async () => {
  const [a, b] = await Promise.all([open(), open()]);
  const {ids: [left, right]} = await connect([a, b]);
  await b.page.evaluate(() => {
    const {room} = window.networkTest;
    window.executions = 0;
    room.handleRequest('apply', ({signal}) => {
      window.executions++;
      return new Promise(resolve => signal.addEventListener('abort', () => {
        window.interrupted = true;
        resolve('too late');
      }, {once: true}));
    });
    room.handleRequest('read', () => window.executions);
  });
  const pending = a.page.evaluate(target => window.networkTest.room.request('apply', 1, {target})
    .then(() => 'unexpected success', error => error.code), right);
  await poll(() => b.page.evaluate(() => window.executions)).toBe(1);
  await b.page.evaluate(() => window.networkTest.dropConnections());
  expect(await pending).toBe('indeterminate');
  await poll(() => b.page.evaluate(() => window.interrupted)).toBe(true);
  for (const node of [a, b]) await poll(() => peersOf(node)).toEqual([]);
  await pair(a, b);
  await poll(() => peersOf(a)).toEqual([right]);
  await poll(() => peersOf(b)).toEqual([left]);
  expect(await a.page.evaluate(target => window.networkTest.room.request('read', null, {target}), right)).toBe(1);
  expect(await echo(b, left, 'healthy')).toBe('healthy');
  expect(await b.page.evaluate(() => window.executions)).toBe(1);
});
