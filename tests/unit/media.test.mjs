import {test} from 'node:test'
import assert from 'node:assert/strict'
import QR from 'qrcode'
import {encodeQR, decodeQR, scanQR} from '@hydra-mesh/peer-network/qr'
import {encodeAudio, decodeAudio, listenAudio, playAudio} from '@hydra-mesh/peer-network/acoustic'

const fragment = (size = 102, fill = 31) => '#hm3=' + Buffer.alloc(size, fill).toString('base64url')
const invite = fragment()
const url = 'https://example.test/room' + invite

test('QR encodes a PNG and decodes canonical fragments from RGBA without mutating input', async () => {
  assert.match(await encodeQR(url), /^data:image\/png;base64,/)
  const {modules} = QR.create(url)
  const scale = 5, width = (modules.size + 8) * scale
  const data = new Uint8ClampedArray(width * width * 4).fill(255)
  for (let i = 0; i < width * width; i++) {
    const row = Math.floor(i / width / scale) - 4, col = Math.floor(i % width / scale) - 4
    if (row >= 0 && row < modules.size && col >= 0 && col < modules.size && modules.get(row, col)) {
      data.fill(0, i * 4, i * 4 + 3)
    }
  }
  const copy = data.slice()
  assert.equal(decodeQR({width, height: width, data}), invite)
  assert.deepEqual(data, copy)
  data.fill(255)
  assert.throws(() => decodeQR({width, height: width, data}), {code: 'invalid'})
  await assert.rejects(encodeQR(fragment(2048)), {code: 'unsupported'})
})

test('acoustic packets round-trip across both correction profiles including leading zeroes', () => {
  for (const n of [20, 90, 102, 107, 199, 200, 230]) {
    const expected = fragment(n, n % 2 ? 255 : 0)
    assert.equal(decodeAudio(encodeAudio(expected)), expected)
  }
  assert.equal(decodeAudio(encodeAudio(url)), invite)
  assert.throws(() => encodeAudio(fragment(231)), {code: 'unsupported'})
})

test('short dropouts are recoverable but two different starts are ambiguous', () => {
  const pcm = encodeAudio(invite)
  pcm.fill(0, 22800, 25680)
  assert.equal(decodeAudio(pcm), invite)
  const both = new Float32Array(pcm.length * 2)
  both.set(pcm)
  both.set(encodeAudio(fragment(102, 9)), pcm.length)
  assert.throws(() => decodeAudio(both), /Multiple signals/)
})

test('media codecs reject invalid or oversized values with typed errors', async () => {
  for (const input of [null, undefined, {}, true, 0, 'abc', '#hm3=QQ', invite + '=', fragment(4097)]) {
    assert.throws(() => encodeAudio(input), {code: 'invalid'})
    await assert.rejects(encodeQR(input), {code: 'invalid'})
    assert.throws(() => decodeQR(input), {code: 'invalid'})
    assert.throws(() => decodeAudio(input), {code: 'invalid'})
  }
  for (const samples of [new Float32Array(16 * 48000 + 1), new Float32Array([NaN]), new Float32Array(12000)]) {
    assert.throws(() => decodeAudio(samples), {code: 'invalid'})
  }
})

test('capture honours pre-abort and validates options before requesting device access', async () => {
  for (const call of [listenAudio, o => playAudio(invite, o), o => scanQR(null, o)]) {
    for (const options of [null, [], {timeoutMs: 0}, {timeoutMs: Infinity}, {signal: {}}]) {
      await assert.rejects(call(options), {code: 'invalid'})
    }
    await assert.rejects(call({signal: AbortSignal.abort()}), {code: 'aborted'})
    await assert.rejects(call({}), {code: 'unsupported'})
  }
  await assert.rejects(listenAudio({recordMs: 16000}), {code: 'invalid'})
})
