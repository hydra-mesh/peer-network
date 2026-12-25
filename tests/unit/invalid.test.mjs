import {deepEqual, equal, rejects} from 'node:assert/strict'
import test from 'node:test'
import {RTCPeerConnection} from 'werift'
import {joinRoom, NetworkError} from '../../dist/index.js'
import {startRelay} from '../relay.mjs'

const stress = process.env.PEER_NETWORK_STRESS === '1'

/** Generate repeatable invalid JS calls and retain the failing case labels. */
test('public API rejects malformed values without reserving room resources', {timeout: 30_000}, async t => {
  const {relay, url} = await startRelay()
  t.after(() => relay.close())
  const options = {roomId: crypto.randomUUID(), secret: 'a'.repeat(32),
    signallingUrls: [url], iceServers: [], rtcPolyfill: RTCPeerConnection}
  const room = await joinRoom(options)
  t.after(() => room.leave())
  const frame = {data: Uint8Array.of(1, 2), timestamp: 0, sampleRate: 8000, channels: 1}
  const detached = new ArrayBuffer(16)
  const view = new Uint8Array(detached)
  structuredClone(detached, {transfer: [detached]})
  const cycle = {}
  cycle.child = cycle
  const calls = []
  function cases(label, values, invoke) {
    values.forEach((value, i) => calls.push([label + '/' + i, () => invoke(value)]))
  }
  const malformed = [null, 1, true, 'bad value', [], Symbol('x'), new Map()]
  cases('join', [undefined, ...malformed], value => joinRoom(value))
  cases('relay', [1, {}, [42], [Symbol()], ['https://localhost'], ['ws://'], ['ws://localhost/#secret'], [], null], signallingUrls =>
    joinRoom({...options, signallingUrls}))
  cases('ice', [null, {}, [null], [{}], [{urls: []}], [{urls: ['wrong']}]], iceServers =>
    joinRoom({...options, iceServers}))
  cases('rtc', [true, 'bad', 1, {}], rtcPolyfill => joinRoom({...options, rtcPolyfill}))
  cases('deadline', [0, -1, 60001, null, 0.1, '500', NaN, Infinity], timeoutMs =>
    room.request('ok', null, {target: 'peer', timeoutMs}))
  cases('probe size', [0, -1, 2 ** 24 + 1, null, 0.1, '32', Infinity], bytes =>
    room.probe('peer', {bytes}))
  cases('topic', [...malformed, '', 'a'.repeat(97), 'a b'], topic => room.send(topic, null))
  cases('options', malformed, options => room.send('ok', null, options))
  cases('request', [undefined, ...malformed], options => room.request('ok', null, options))
  cases('file', [undefined, ...malformed, {}], options => room.sendFile({name: '', size: 0, read() {}}, options))
  cases('frame', [undefined, ...malformed, {}], value => room.sendAudioFrame(value))
  cases('probe', malformed, options => room.probe('peer', options))
  cases('handler', [...malformed, {}], value => room.handleRequest('handler', value))
  cases('listener', [...malformed, {}], value => room.onMessage(value))
  cases('receiver', [...malformed, {}], value => room.onTransfer(value))
  cases('signal', [null, false, 1, {}, []], signal => room.send('ok', 1, {signal}))
  cases('target', [null, 0, true, {}, '', [1], [''], [null], new Set()], target => room.send('ok', 1, {target}))
  for (const method of ['stats', 'ping', 'probe']) {
    cases(method, [null, undefined, {}, [], 1, '', ' '], peer => room[method](peer))
  }
  cases('progress', [null, false, 1, {}, []], onProgress => room.probe('peer', {onProgress}))
  cases('PCM length', [0, 1, 3, 4097, 4098], length =>
    room.sendAudioFrame({...frame, data: new Uint8Array(length)}))
  cases('payload', [undefined, NaN, Infinity, Symbol(), 1n, () => {}, cycle, {a: undefined},
    detached, view, new Map(), new Set(), {a: new Uint8Array(1)}, [new ArrayBuffer(1)]],
    value => room.send('ok', value))
  let seed = 0x5eed
  const next = () => seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  for (let i = 0; i < (stress ? 10000 : 100); i++) {
    const n = next()
    const invalid = [NaN, Infinity, -n - 1, null, String(n), {}, false][n % 7]
    const key = ['sampleRate', 'timestamp', 'channels', 'data'][next() >>> 30]
    let nested = [undefined, 1n, Infinity, cycle, new Map(), new Uint16Array(2)][(next() >>> 8) % 6]
    for (let depth = next() >>> 28; depth > 0; depth--) {
      nested = next() >>> 31 ? [n, nested] : {['field' + depth]: nested}
    }
    calls.push(['pcm/' + i, () => room.sendAudioFrame({...frame, [key]: invalid})])
    calls.push(['json/' + i, () => room.send('ok', {n, nested})])
  }
  const failures = []
  for (const [label, invoke] of calls) {
    try {
      const result = await invoke()
      if (typeof result === 'function') result()
      failures.push([label, 'accepted'])
    } catch (error) {
      if (!(error instanceof NetworkError && error.code === 'invalid' && error.message)) {
        failures.push([label, error.code ?? error.name])
      }
    }
  }
  t.diagnostic(`${calls.length} cases, ${failures.length} unexpected outcomes`)
  deepEqual(failures.slice(0, 100), [])
  equal((await room.stats('peer')).queuedBytes, 0)
  room.handleRequest('handler', () => null)()
  room.onTransfer(() => undefined)()
  await rejects(room.request('ok', null, {target: 'peer'}), {code: 'disconnected'})
})
