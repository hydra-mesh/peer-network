import {deepEqual, equal, rejects} from 'node:assert/strict'
import test from 'node:test'
import {sha256} from '@noble/hashes/sha2.js'
import {chunkBytes} from '../../dist/protocol.js'
import {Transfers} from '../../dist/transfer.js'

const limit = 8 * 1024 ** 3
const target = 'bob'
const source = size => ({size, name: 'test.bin', read: (_, length) => new Uint8Array(length)})

// Keep both transfer state machines real. Interrupt either side of the
// request/response boundary independently, including after publication.
function pair(t, sink, intercept = (_, deliver) => deliver()) {
  const {signal} = new AbortController()
  let receive
  const receiver = new Transfers({
    onReceive() {},
    onRequest(handler) { receive = handler }
  }, signal)
  receiver.onTransfer(sink)
  const deliver = (metadata, data = null) => receive(data, {peerId: 'alice', signal, metadata})
  const sender = new Transfers({
    onReceive() {},
    onRequest() {},
    async request(data, {metadata}) {
      return intercept(metadata, () => deliver(metadata, data))
    }
  }, signal)
  t.after(() => { sender.close(); receiver.close() })
  return {sender, receiver, deliver}
}

for (const [phase, expected] of [
  ['before begin', []],
  ['after begin', ['offer', 'abort']],
  ['before chunk', ['offer', 'abort']],
  ['after chunk', ['offer', 'write', 'abort']],
  ['before end', ['offer', 'write', 'abort']],
  ['after end', ['offer', 'write', 'close']],
  ['after inline', ['offer', 'write', 'close']]
]) {
  test(`transfer interruption ${phase} permits an explicit restart`, async t => {
    const events = []
    let fault = phase
    const {sender} = pair(t, () => {
      events.push('offer')
      return {
        write() { events.push('write') },
        close() { events.push('close') },
        abort() { events.push('abort') }
      }
    }, async ({op, digest}, deliver) => {
      const command = digest ? 'inline' : op
      if (fault === `before ${command}`) throw new Error('lost request')
      const ack = await deliver()
      if (fault === `after ${command}`) throw new Error('lost response')
      return ack
    })
    const options = phase.endsWith('inline') ? {target} : {target, onProgress() {}}
    await rejects(sender.send(source(1), options), {code: 'transfer-interrupted'})
    deepEqual(events, expected)
    fault = undefined
    await sender.send(source(1), options)
    deepEqual(events, [...expected, 'offer', 'write', 'close'])
  })
}

test('real hash and byte equality around part and range boundaries', async t => {
  const bytes = Uint8Array.from({length: chunkBytes + 1}, (_, i) => i % 251)
  const observed = []
  const {sender} = pair(t, ({size}) => {
    const output = new Uint8Array(size)
    return {
      write(chunk, offset) { output.set(chunk, offset) },
      close() { observed.push(output) }
    }
  })
  for (const size of [0, 1, 4095, 4096, 4097, chunkBytes - 1, chunkBytes, chunkBytes + 1]) {
    const read = (offset, length) => bytes.subarray(offset, offset + length)
    await sender.send({size, name: 'boundary', read}, {target})
    deepEqual(observed.pop(), bytes.subarray(0, size))
  }
})

test('unsupported sizes are rejected on both sides before storage access', async t => {
  let calls = 0
  const {sender, deliver} = pair(t, () => { calls++ })
  for (const [size, probe] of [[limit + 1, false], [16 * 1024 ** 2 + 1, true], [2 ** 32 + 0.5, false]]) {
    const name = 'oversized'
    await rejects(sender.send({name, size, read() { calls++ }}, {target}, probe), {code: 'invalid'})
    await rejects(deliver({op: 'begin', id: crypto.randomUUID(), size, probe, name}), {code: 'invalid'})
  }
  equal(calls, 0)
})

test('virtual 8 GiB stream preserves all offsets across 4 GiB', {
  skip: process.env.PEER_SIMULATE_8GIB !== '1'
}, async t => {
  // Isolated test process only. Count bytes instead of hashing 16 GiB.
  const prototype = Object.getPrototypeOf(sha256.create())
  const counts = []
  t.mock.method(prototype, 'update', function (bytes) {
    this.total = (this.total ?? 0) + bytes.length
    return this
  })
  t.mock.method(prototype, 'digest', function () {
    counts.push(this.total)
    return new Uint8Array(32)
  })
  const buffer = new Uint8Array(chunkBytes)
  let read = 0
  let written = 0
  let published = 0
  const {sender} = pair(t, ({size}) => {
    equal(size, limit)
    return {
      write(bytes, offset) {
        equal(offset, written)
        written += bytes.length
      },
      close() { published = written }
    }
  })
  await sender.send({
    name: 'virtual', size: limit,
    read(offset, length) {
      equal(offset, read)
      equal(length, chunkBytes)
      read += length
      return buffer
    }
  }, {target})
  equal(read, limit)
  equal(published, limit)
  deepEqual(counts, [limit, limit])
})

test('blocked storage limits reads and late writes cannot publish after disconnect', {timeout: 5000}, async t => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const events = []
  const {sender, receiver} = pair(t, () => ({
    async write() {
      started.resolve()
      await release.promise
      events.push('late write')
    },
    close() { events.push('close') },
    abort() { events.push('abort') }
  }))
  const work = sender.send({
    name: 'slow', size: limit,
    read(offset, length) {
      events.push(offset)
      return new Uint8Array(length)
    }
  }, {target})
  await started.promise
  await new Promise(resolve => setImmediate(resolve))
  deepEqual(events, [0])
  receiver.disconnect('alice')
  sender.disconnect(target)
  await rejects(work, {code: 'transfer-interrupted'})
  release.resolve()
  await new Promise(resolve => setImmediate(resolve))
  deepEqual(events, [0, 'abort', 'late write'])
})

test('stream 8 GiB with real hashing and bounded staging', {
  skip: process.env.PEER_NETWORK_FULL_STREAM !== '1', timeout: 600_000
}, async t => {
  const block = Buffer.alloc(chunkBytes)
  const expected = Buffer.alloc(chunkBytes)
  let written = 0, published = 0, peak = 0
  const started = performance.now()
  const {sender} = pair(t, () => ({
    write(bytes, offset) {
      equal(offset, written)
      expected.fill(Math.floor(offset / chunkBytes) % 251)
      expected.writeDoubleLE(offset)
      equal(expected.equals(bytes), true)
      written += bytes.length
    },
    close() { published++ }
  }))
  await sender.send({
    name: 'full', size: limit,
    async read(offset, length) {
      equal(offset, written)
      equal(length, chunkBytes)
      if (offset % (32 * 1024 ** 2) === 0) {
        await new Promise(resolve => setImmediate(resolve))
        peak = Math.max(peak, process.memoryUsage.rss())
        if (peak > 512 * 1024 ** 2) throw Error('Exceeded 512 MiB RSS')
      }
      block.fill(Math.floor(offset / chunkBytes) % 251)
      block.writeDoubleLE(offset)
      return block
    }
  }, {target})
  equal(written, limit)
  equal(published, 1)
  t.diagnostic(JSON.stringify({written,peakRssBytes:peak,ms:performance.now()-started}))
})
