import {test} from 'node:test'
import assert from 'node:assert/strict'
import {encodeAudio, decodeAudio} from '@hydra-mesh/peer-network/acoustic'

const packet = '#hm3=' + Buffer.alloc(102, 77).toString('base64url')
function affectedRecording(offset) {
  const pcm = encodeAudio(packet)
  // 900 Hz masks the low-band synchronization byte of both headers.
  // Leave the start tones, high bands and packet body intact.
  for (let i = 14400; i < 18240; i++) pcm[i] += .15 * Math.sin(2 * Math.PI * 900 * i / 48000)
  const recording = new Float32Array(pcm.length + offset)
  recording.set(pcm, offset)
  return recording
}

test('retries a masked header after an audible preamble at multiple capture offsets', () => {
  for (const offset of [0, 121, 918, 5300, 34200]) {
    assert.equal(decodeAudio(affectedRecording(offset)), packet)
  }
})

test('fallback refuses missing preambles, broken payloads and multiple starts', () => {
  const recording = affectedRecording(0)
  assert.throws(() => decodeAudio(recording.slice(14400)), {code: 'invalid'})
  assert.throws(() => decodeAudio(recording.slice(0, 24000)), {code: 'invalid'})
  const multiple = new Float32Array(recording.length * 2)
  multiple.set(recording)
  multiple.set(recording, recording.length)
  assert.throws(() => decodeAudio(multiple), /Multiple signals/)
})
