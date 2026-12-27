// Isolate one change at a time in throwaway copies of the built modem.
// The shipped control and the 22-byte variant both use the package's public decoder.
import {encodeAudio, decodeAudio} from '@hydra-mesh/peer-network/acoustic'
import {fragment, payload} from '../dist/codec.js'
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises'
import {execFileSync} from 'node:child_process'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'

const source = await readFile(new URL('../dist/modem.js', import.meta.url), 'utf8')
const scratch = await mkdtemp(new URL('../.media-ablation-', import.meta.url))
async function variant(name, edits) {
  let code = source.replaceAll("from './", "from '../dist/")
  for (const [before, after] of edits) {
    assert.equal(code.split(before).length, 2, 'Review experiment after a modem change: ' + before)
    code = code.replace(before, after)
  }
  const file = scratch + '/' + name + '.mjs'
  await writeFile(file, code)
  return import(pathToFileURL(file))
}

const arms = {
  shipped: [encodeAudio, decodeAudio],
  preEmphasis: [encodeAudio, samples => decodeAudio(samples.map((v, i) => v - .9 * (samples[i - 1] ?? 0)))]
}
try {
  const short = await variant('short', [['bytes.length <= 199 ? 54 : 22', '22']])
  arms.parity22 = [value => short.encode(payload(value)), decodeAudio]
  const narrow = await variant('narrow', [['if (best > .85)', 'if (false)']])
  arms.noRetryWindow = [encodeAudio, samples => fragment(narrow.decode(samples))]
  // Single 158-byte codeword, stride 17 is coprime to 158. Invert before correction.
  const striped = await variant('striped', [
    ['encoder.encode(data, parity);', 'encoder.encode(data, parity); data.set(data.map((_, i) => data[i * 17 % 158]));'],
    ['decoder.decode(data, parity);', 'data.slice().forEach((v, i) => data[i * 17 % 158] = v); decoder.decode(data, parity);']
  ])
  arms.interleaved = [value => striped.encode(payload(value)), samples => fragment(striped.decode(samples))]
} finally {
  await rm(scratch, {recursive: true, force: true})
}

const speech = new Float32Array(Uint8Array.from(execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi',
  '-i', 'flite=text=We have another chair at the table if you would like to sit down and play a round with us',
  '-ar', '48000', '-f', 'f32le', 'pipe:1'], {maxBuffer: 4000000})).buffer)
const packet = seed => '#hm3=' + Buffer.from(Array.from({length: 102}, () =>
  (seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) >>> 24)).toString('base64url')
const positives = ['clean', 'burst', 'header', 'speech', 'echo', 'severe']
const negatives = ['noise', 'truncated', 'overlap']
const rows = {}
const count = 6

function capture(mode, input, other, seed) {
  const out = new Float32Array(2 * 48000)
  const offset = seed % 4800
  if (mode === 'noise') return out.map(() => ((seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) / 2 ** 32 - .5) * .1)
  out.set(mode === 'truncated' ? input.subarray(0, 26000) : input, offset)
  if (mode === 'overlap') other.forEach((v, i) => out[offset + 14400 + i] += v)
  if (mode === 'burst') {
    const start = offset + 21000 + seed % 19500
    out.fill(0, start, start + 48 * (60 + seed % 116))
  }
  if (mode === 'header') {
    for (let j = 14400; j < 18240; j++) out[offset + j] += .15 * Math.sin(2 * Math.PI * 900 * j / 48000)
  }
  if (mode === 'echo' || mode === 'severe') {
    for (const [k, d] of [5, 17, 33, 57, 90, 130].entries()) {
      const lag = d * 48 + ((seed >>> (4 * k)) % 96)
      const gain = (mode === 'severe' ? .8 : .45) * .75 ** k
      input.forEach((v, j) => out[offset + lag + j] += gain * v)
    }
  }
  if (mode === 'speech' || mode === 'severe') {
    const start = seed % (speech.length - out.length)
    for (let i = 0; i < out.length; i++) out[i] += speech[start + i] * 2
  }
  return out
}

const names = Object.keys(arms)
for (const name of names) {
  const [send, read] = arms[name]
  const warm = send(packet(1))
  assert.equal(read(warm), packet(1))
  rows[name] = {audioMs: warm.length / 48, ...Object.fromEntries(positives.map(k => [k, 0])),
    first: 0, retries: 0, rescued: 0, wrong: 0, falseAccepts: 0, cpu: []}
}
for (const mode of [...positives, ...negatives]) {
  const negative = negatives.includes(mode)
  for (let trial = 0; trial < count; trial++) {
    const expected = packet(4731 + trial)
    // Rotate the method order on each trial to reduce JIT and host-load bias.
    for (const name of names) {
      const [send, read] = arms[name], row = rows[name]
      const input = send(expected), other = send(packet(1258 + trial))
      for (let attempt = 0; attempt < (negative ? 1 : 2); attempt++) {
        const seed = Math.imul(651 + trial * 79 + attempt * 19, 2654435761) >>> 0
        const samples = capture(mode, input, other, seed)
        if (attempt) row.retries++
        const start = process.cpuUsage()
        let received
        try { received = read(samples) }
        catch (e) { assert.equal(e.code, 'invalid') }
        const cost = process.cpuUsage(start)
        row.cpu.push((cost.user + cost.system) / 1000)
        if (received === undefined) continue
        if (negative) row.falseAccepts++
        else if (received !== expected) row.wrong++
        else if (attempt) row.rescued++
        else { row.first++; row[mode]++ }
        break
      }
    }
    names.push(names.shift())
  }
}
for (const row of Object.values(rows)) {
  const costs = row.cpu.sort((a, b) => a - b)
  row.medianCpuMs = +costs[Math.floor(costs.length / 2)].toFixed(2)
  row.p95CpuMs = +costs[Math.ceil(costs.length * .95) - 1].toFixed(2)
  delete row.cpu
}
console.table(rows)
assert.ok(Object.values(rows).every(r => !r.wrong && !r.falseAccepts && r.clean === count))
assert.equal(rows.shipped.header, count)
assert.equal(rows.noRetryWindow.header, 0)
