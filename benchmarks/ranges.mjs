// Run in isolation after npm run build. Both ends use the same experimental module.
import assert from 'node:assert/strict'
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises'
import {pathToFileURL} from 'node:url'
import {setImmediate as flush} from 'node:timers/promises'

const source = await readFile(new URL('../dist/transfer.js', import.meta.url), 'utf8')
const unit = 256 * 1024
const length = 8 * unit
const files = [0, 1].map(id => Uint8Array.from({length}, (_, i) => (17 * i + (i >>> 8) + id) & 255))
const variants = {
  adaptive: {}, serial: {fixed: false}, pipeline: {fixed: true},
  range64: {range: 65536}, part8: {part: 8192}, window8: {window: 8},
  window32: {window: 32}, views: {views: true}, native: {native: true},
  balanced: {part: 8192, window: 8}, combined: {part: 8192, window: 8, views: true, native: true},
}

// Isolate experimental changes from the package and guard every patch against drift.
async function compile(dir, name, options) {
  let code = source.replaceAll("from './", "from '../dist/").replaceAll('performance.now()', 'time')
  const replace = (before, after) => {
    assert.equal(code.split(before).length, 2, 'Review benchmark patch for ' + before)
    code = code.replace(before, after)
  }
  if ('fixed' in options) {
    replace('adaptive: true', 'adaptive: false')
    replace('roundTrip >= pipelineThresholdMs', String(options.fixed))
  }
  if (options.range) {
    replace('bounded, chunkBytes, integerIn', 'bounded, integerIn')
    code += '\nconst chunkBytes = ' + options.range
  }
  if (options.part) replace('const partBytes = 4096;', 'const partBytes = ' + options.part + ';')
  if (options.window) replace('const windowParts = 16;', 'const windowParts = ' + options.window + ';')
  if (options.views) replace('new Uint8Array(chunk.subarray(i, i + step))', 'chunk.subarray(i, i + step)')
  if (options.native) replace("import { sha256 } from '@noble/hashes/sha2.js';",
    "import {createHash} from 'node:crypto'; const sha256 = {create: () => createHash('sha256')};")
  const path = dir + '/' + name + '.mjs'
  await writeFile(path, code + '\nlet time = 0; export function tick(now) { time = now }')
  return import(pathToFileURL(path))
}

// Two simultaneous transfers share one FIFO serializer. Delivery snapshots every request
// before returning to the sender. Only simulated network service advances the model clock.
async function exercise({Transfers, tick}, loss, seed) {
  let now = 0, free = 0, last = 0
  tick(now)
  const events = []
  const lifetime = new AbortController()
  const {signal} = lifetime
  const machines = []
  const rows = files.map((bytes, i) => {
    let receive, offset = 0, published = 0, pending = 0, previous = 0
    const row = {done: 0, peakBytes: 0, serial: 0, parts: 0, stalls: 0}
    const receiver = new Transfers({
      onReceive() {}, onRequest(fn) { receive = fn },
    }, signal)
    receiver.onTransfer(() => ({
      write(chunk, start) {
        assert.equal(start, offset)
        assert.deepEqual(chunk, bytes.subarray(start, start + chunk.length))
        offset += chunk.length
      },
      close() { published++ },
    }))
    const sender = new Transfers({
      onReceive() {}, onRequest() {},
      request(data, {metadata, signal}) {
        const payload = data instanceof Uint8Array ? data.slice() : data
        const n = payload?.byteLength ?? 0
        if (metadata.op === 'chunk') {
          previous = metadata.offset
          if (metadata.part) row.parts++
          else row.serial++
        }
        pending += n
        row.peakBytes = Math.max(row.peakBytes, pending)
        // Each transfer sees the same profile at equal source offsets, independent of mode.
        const bad = previous >= unit && previous < 5 * unit
        free = Math.max(free, now) + (n + 128) / (bad ? 1500 : 24000)
        if (bad && loss) {
          // A fixed set of 4 KiB source regions incurs one recovery penalty per hit.
          for (let j = 0; j < n; j += 4096) {
            const index = (previous + j) / 4096
            if (((Math.imul(index + seed, 2654435761) >>> 0) % 100) < 5) {
              free += 25
              row.stalls++
            }
          }
        }
        last = Math.max(last, free + (bad ? 190 : 8))
        return new Promise((resolve, reject) => {
          events.push({time: last, run() {
            receive(payload, {peerId: 'source', signal, metadata}).then(ack => {
              pending -= n
              resolve(ack)
            }, reject)
          }})
        })
      },
    }, signal)
    machines.push(sender, receiver)
    row.work = sender.send({
      size: length, name: i + '.bin', read: (offset, n) => bytes.subarray(offset, offset + n),
    }, {target: 'sink'}).then(() => {
      assert.equal(offset, length)
      assert.equal(published, 1)
      assert.equal(pending, 0)
      row.done = Math.round(now)
    })
    return row
  })
  try {
    const done = Promise.all(rows.map(r => r.work))
    done.catch(() => {})
    await flush()
    while (events.length) {
      const event = events.shift()
      tick(now = event.time)
      event.run()
      await flush()
    }
    await done
    for (const row of rows) delete row.work
    const times = rows.map(r => r.done)
    return {rows, finishSkewMs: Math.max(...times) - Math.min(...times)}
  } finally {
    lifetime.abort()
    machines.forEach(machine => machine.close())
  }
}

const smoke = process.argv.includes('--smoke')
const dir = await mkdtemp(new URL('../.ranges-', import.meta.url))
try {
  const names = Object.keys(variants)
  const modules = {}
  for (const name of names) modules[name] = await compile(dir, name, variants[name])
  for (const seed of smoke ? [413] : [413, 717, 1447]) {
    for (const loss of smoke ? [true] : [false, true]) {
      for (const name of names) {
        const start = !smoke && process.cpuUsage()
        const result = await exercise(modules[name], loss, seed)
        const cpu = !smoke && process.cpuUsage(start)
        for (const row of result.rows) {
          assert.equal(row.stalls > 0, loss)
          assert.equal(row.serial > 0, name !== 'pipeline')
          if (name !== 'range64') assert.equal(row.parts > 0, name !== 'serial', name)
        }
        if (!smoke) console.log(JSON.stringify({name, seed, loss, cpuMs: (cpu.user + cpu.system) / 1000, ...result}))
      }
      names.reverse()
    }
    names.push(names.shift())
  }
  if (smoke) console.log('All transfer variants verified.')
} finally {
  await rm(dir, {recursive: true, force: true})
}
