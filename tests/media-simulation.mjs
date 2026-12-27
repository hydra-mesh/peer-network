// Seeded 48 kHz mono PCM. FFmpeg must include the flite text-to-speech source.
import {encodeAudio, decodeAudio} from '@hydra-mesh/peer-network/acoustic'
import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'

function voice(text) {
  const pcm = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'flite=text=' + text,
    '-ar', '48000', '-f', 'f32le', 'pipe:1'], {maxBuffer: 4000000})
  return new Float32Array(Uint8Array.from(pcm).buffer)
}
const voices = [
  voice('Can you open the window while I go and bring another chair to the table'),
  voice('Would anyone like some more water before we start the next round')
]
const holdout = process.argv.includes('--holdout')
const holdoutScenarios = ['speech0', 'speech-6', 'echo', 'echoSpeech', 'hardRoom', 'sync', 'late350']
let seed = holdout ? 912 : 321
const rnd = () => (seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) / 4294967296
const rms = a => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length)
const results = []
const scenarios = {
  clean: {}, speech10: {db: 10}, speech0: {db: 0}, 'speech-6': {db: -6},
  echo: {echo: .45}, echoSpeech: {db: 6, echo: .45}, hardRoom: {db: 0, echo: .8},
  sync: {gain: 1}, late350: {delay: 350, gain: 1}, late1000: {delay: 1000, gain: 1},
  louder350: {delay: 350, gain: 2}, weaker350: {delay: 350, gain: .5},
  three: {delay: 300, gain: 1}, separate: {delay: 1700, gain: 1},
  clock05: {drift: .005}, clock10: {drift: .01}, clock15: {drift: .015},
  clockSpeech: {drift: .01, db: 6}, quiet: {level: .01}, clipping: {level: 12},
  dynamic: {}, whiteNoise: {}, shortLoss: {}, longLoss: {}
}

for (const [name, {delay = 0, gain, db, echo, drift, level}] of Object.entries(scenarios)) {
  const row = {name, first: 0, other: 0, rejected: 0, wrong: 0}
  const times = []
  for (let i = 0; i < 24; i++) {
    const data = Array.from({length: 3}, () =>
      '#hm3=' + Buffer.from(Uint8Array.from({length: 102}, () => rnd() * 256)).toString('base64url'))
    const [a, b, c] = data.map(encodeAudio)
    let buf = new Float32Array(4 * 48000)
    function mix(x, offset, g) {
      for (let j = 0; j < x.length && offset + j < buf.length; j++) buf[offset + j] += g * x[j]
    }
    mix(a, 0, 1)
    if (gain) mix(b, delay * 48, gain)
    if (name === 'three') mix(c, 600 * 48, 1)
    if (echo) {
      for (const [k, d] of [5, 17, 33, 57, 90, 130].entries()) {
        mix(a, d * 48 + Math.floor(rnd() * 96), echo * .75 ** k)
      }
    }
    if (db != null) {
      const y = new Float32Array(a.length)
      for (const v of voices) {
        const start = Math.floor(rnd() * (v.length - y.length))
        for (let j = 0; j < y.length; j++) y[j] += v[start + j]
      }
      mix(y, 0, rms(a) / rms(y) * 10 ** (-db / 20))
    }
    if (drift) {
      const factor = 1 + (i % 2 ? drift : -drift)
      buf = buf.map((_, j) => {
        const p = j * factor, h = Math.floor(p)
        return (buf[h] ?? 0) * (1 - p + h) + (buf[h + 1] ?? 0) * (p - h)
      })
    }
    if (level) buf = buf.map(x => Math.max(-1, Math.min(1, x * level)))
    if (name === 'dynamic') buf = buf.map((x, j) => x * (.55 + .45 * Math.sin(j * .0005)))
    if (name === 'whiteNoise') buf = buf.map(x => x + (rnd() - .5) * .2)
    if (name.endsWith('Loss')) {
      const start = 19500 + Math.floor(rnd() * 24000)
      buf.fill(0, start, start + 48 * (name === 'shortLoss' ? 70 : 200))
    }
    if (holdout) {
      // Generate all preceding inputs to retain the same seeded sequence.
      if (!holdoutScenarios.includes(name) || i >= 12) continue
      const offset = 900 + (i * 1801) % 18500
      const shifted = new Float32Array(buf.length)
      shifted.set(buf.subarray(0, buf.length - offset), offset)
      buf = shifted
    }
    const start = performance.now()
    let decoded
    try { decoded = decodeAudio(buf) }
    catch (e) { assert.equal(e.code, 'invalid'); row.rejected++ }
    if (decoded) {
      const k = data.indexOf(decoded)
      row[k === 0 ? 'first' : k < 0 ? 'wrong' : 'other']++
    }
    times.push(performance.now() - start)
  }
  if (!times.length) continue
  row.p95Ms = Math.round(times.sort((a, b) => a - b)[Math.ceil(.95 * times.length) - 1])
  results.push(row)
  if (holdout && name === holdoutScenarios.at(-1)) break
}
console.table(results)
assert.ok(results.every(r => !r.wrong && !r.other))
if (!holdout) assert.equal(results[0].first, 24)
assert.ok(results.filter(r => scenarios[r.name].gain).every(r => r.rejected === (holdout ? 12 : 24)))
