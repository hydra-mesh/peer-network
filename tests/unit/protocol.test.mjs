import {deepEqual, equal, rejects, throws} from 'node:assert/strict'
import test from 'node:test'
import {joinRoom, NetworkError} from '../../dist/index.js'
import {assertTopic, bounded, chunkBytes, expectSize} from '../../dist/protocol.js'
import {Transfers} from '../../dist/transfer.js'

test('validates room invitations and identifies an unsupported runtime', async () => {
  await rejects(joinRoom({roomId: 'room', secret: '123456'}), {code: 'invalid'})
  await rejects(joinRoom({roomId: 'room', secret: 'a'.repeat(32)}), {code: 'unsupported'})
})

test('validates topic, JSON limits and binary view bounds', () => {
  assertTopic('voice.pcm/v1')
  throws(() => assertTopic('invalid topic'), {code: 'invalid'})
  throws(() => expectSize({x: Infinity}), {code: 'invalid'})
  throws(() => expectSize(new Uint8Array(8), 7), {code: 'invalid'})
  throws(() => expectSize(new DataView(new ArrayBuffer(8))), {code: 'invalid'})
  throws(() => expectSize(new Blob(['test'])), {code: 'invalid'})
  equal(expectSize(new Uint8Array(new ArrayBuffer(16), 5, 3), 3), 3)
  equal(expectSize('é'), 4)
  equal(expectSize('a'.repeat(131070)), 131072)
  throws(() => expectSize('a'.repeat(4 * 1024 * 1024)), {code: 'invalid'})
  throws(() => expectSize('é'.repeat(65536)), {code: 'invalid'})
})

test('bounded work can be cancelled even if application I/O never returns', async () => {
  const controller = new AbortController()
  const work = bounded(new Promise(() => {}), controller.signal)
  controller.abort()
  await rejects(work, {code: 'aborted'})
})

function paired() {
  const ends = []
  function endpoint(peerId) {
    const end = {peerId}
    ends.push(end)
    return {
      onReceive: callback => { end.gate = callback },
      onRequest: callback => { end.handle = callback },
      async request(data, options) {
        const far = ends.find(other => other !== end)
        const context = {...options, peerId, kind: 'request',
          byteLength: data instanceof Uint8Array ? data.length : JSON.stringify(data).length}
        if (!far.gate(context)) throw new NetworkError('rejected', 'Blocked by receive gate')
        return far.handle(data, context)
      }
    }
  }
  const controller = new AbortController()
  const senderAction = endpoint('sender')
  const receiverAction = endpoint('receiver')
  const sender = new Transfers(senderAction, controller.signal)
  const receiver = new Transfers(receiverAction, controller.signal)
  return {sender, receiver, senderAction, signal: controller.signal}
}

test('streamed file uses correct offsets and verifies an empty and a multi-chunk transfer', async () => {
  const {sender, receiver} = paired()
  const results = []
  receiver.onTransfer(({size}) => {
    let written = 0
    return {
      write(bytes, offset) {
        equal(offset, written)
        equal(bytes.length, Math.min(chunkBytes, size - offset))
        written += bytes.length
      },
      close() { results.push(written) }
    }
  })
  for (const size of [0, chunkBytes + 1]) {
    const progress = []
    await sender.send({name: 'sample.bin', size, read: (_, length) => new Uint8Array(length)}, {
      target: 'receiver', onProgress: bytes => progress.push(bytes)
    })
    equal(progress[0], 0)
    equal(progress.at(-1), size)
  }
  deepEqual(results, [0, chunkBytes + 1])
  sender.close()
  receiver.close()
})

test('wrong offsets, duplicates and incorrect hashes cannot commit a sink', async () => {
  const {receiver, senderAction, signal} = paired()
  let aborted = 0
  let closes = 0
  receiver.onTransfer(() => ({
    write() {},
    close() { closes++ },
    abort() { aborted++ }
  }))
  const id = 'a'.repeat(36)
  const send = (metadata, data = null) =>
    senderAction.request(data, {signal, metadata: {id, ...metadata}})

  await send({op: 'begin', name: 'sample', size: 2})
  await rejects(send({op: 'chunk', offset: 1}, new Uint8Array(2)), {code: 'invalid'})
  await send({op: 'begin', name: 'sample', size: 2})
  await send({op: 'chunk', offset: 0}, new Uint8Array(2))
  await rejects(send({op: 'chunk', offset: 0}, new Uint8Array(2)), {code: 'invalid'})
  await send({op: 'begin', name: 'sample', size: 2})
  await send({op: 'chunk', offset: 0}, new Uint8Array(2))
  await rejects(send({op: 'end'}, 'bad digest'), {code: 'rejected'})
  equal(aborted, 3)
  equal(closes, 0)
  receiver.close()
})

test('file I/O failures settle, cancel staging and release both slots for reuse', async () => {
  const {sender, receiver} = paired()
  const target = 'receiver'
  const source = {name: 'sample', size: 2, read: () => Uint8Array.of(1, 2)}
  let offers = 0
  let published = 0
  let aborted = 0
  let fault
  receiver.onTransfer(async () => {
    offers++
    if (fault === 'offer') throw new Error('Storage unavailable')
    if (fault === 'sink') return {close() { published++ }, abort() { aborted++ }}
    return {
      async write() {
        if (fault === 'write') throw new Error('Disk full')
      },
      close() { published++ },
      async abort() {
        aborted++
        throw new Error('Cleanup failure')
      }
    }
  })
  for (const bad of [null, {}, {...source, read: 1}, {...source, size: 2 ** 33 + 1}]) {
    await rejects(sender.send(bad, {target}), {code: 'invalid'})
  }
  equal(offers, 0)
  for (fault of ['offer', 'sink', 'write', 'read', 'progress']) {
    const read = fault === 'read' ? async () => { throw new Error('Read failed') } : source.read
    await rejects(sender.send({...source, read}, {
      target,
      async onProgress(bytes) {
        if (bytes && fault === 'progress') throw new Error('Progress failed')
      }
    }), {code: 'transfer-interrupted'})
  }
  equal(published, 0)
  equal(aborted, 4)
  fault = undefined
  const controller = new AbortController()
  await rejects(sender.send(source, {
    target, signal: controller.signal,
    onProgress() {
      controller.abort()
      return new Promise(() => {})
    }
  }), {code: 'transfer-interrupted'})
  await sender.send(source, {target})
  equal(aborted, 5)
  equal(published, 1)
  sender.close()
  receiver.close()
})

test('final digest negotiation preserves legacy acknowledgements and progress veto', async () => {
  for (const mode of ['combined', 'legacy', 'progress', 'corrupt']) {
    const {sender, receiver, senderAction} = paired()
    let closed = 0
    let aborted = 0
    receiver.onTransfer(() => ({
      write() {},
      close() { closed++ },
      abort() { aborted++ }
    }))
    const ops = []
    const request = senderAction.request
    senderAction.request = (data, options) => {
      const {metadata} = options
      ops.push(metadata.op)
      if (mode === 'legacy') {
        delete metadata.finalDigest
        delete metadata.parts
      }
      if (mode === 'corrupt' && metadata.op === 'chunk') metadata.digest = 'wrong'
      return request(data, options)
    }
    const result = sender.send({name: 'file', size: 2, read: () => new Uint8Array(2)}, {
      target: 'receiver',
      onProgress: mode === 'progress' ? n => { if (n === 2) throw Error('veto') } : undefined
    })
    if (mode === 'progress' || mode === 'corrupt') {
      await rejects(result, {code: 'transfer-interrupted'})
      deepEqual([closed, aborted], [0, 1])
      deepEqual(ops, ['begin', 'chunk', 'cancel'])
    } else {
      await result
      deepEqual([closed, aborted], [1, 0])
      deepEqual(ops, mode === 'legacy' ? ['begin', 'chunk', 'end'] : ['begin', 'chunk'])
    }
  }
})

test('delayed negotiation bounds the window and serializes reordered writes', {timeout: 5000}, async () => {
  const {sender, receiver, senderAction} = paired()
  const send = senderAction.request
  const release = Promise.withResolvers()
  let active = 0
  let peak = 0
  let written = 0
  let writing = false
  let published = false
  const size = chunkBytes + 37
  senderAction.request = async (data, options) => {
    const {op, part, offset} = options.metadata
    if (op === 'begin') await new Promise(resolve => setTimeout(resolve, 120))
    if (op !== 'chunk') return send(data, options)
    equal(part, true)
    peak = Math.max(peak, ++active)
    if (active === 16) release.resolve()
    if (offset === 0) await release.promise
    try {
      return await send(data, options)
    } finally {
      active--
    }
  }
  receiver.onTransfer(() => ({
    async write(bytes, offset) {
      equal(writing, false)
      writing = true
      await Promise.resolve()
      equal(offset, written)
      equal(bytes.length, Math.min(4096, size - offset))
      equal(bytes[0], offset < chunkBytes ? 1 : 2)
      written += bytes.length
      writing = false
    },
    close() { published = true }
  }))
  const buffer = new Uint8Array(chunkBytes)
  await sender.send({
    name: 'reused', size,
    read(offset, length) { return buffer.fill(offset ? 2 : 1).subarray(0, length) }
  }, {target: 'receiver'})
  deepEqual([active, peak, written, published], [0, 16, size, true])
})

test('queued parts expire on cancellation, duplicates and out-of-window offsets are refused', async () => {
  const {receiver, senderAction, signal} = paired()
  const events = []
  receiver.onTransfer(() => ({
    write() { events.push('write') }, close() { events.push('close') }, abort() { events.push('abort') }
  }))
  const id = crypto.randomUUID()
  const send = (metadata, data = null) => senderAction.request(data, {signal, metadata: {id, ...metadata}})
  await send({op: 'begin', parts: true, name: 'queued', size: chunkBytes})
  const part = offset => send({op: 'chunk', offset, part: true}, new Uint8Array(4096))
  const queued = part(4096)
  for (const offset of [4096, 65536, 1]) await rejects(part(offset), {code: 'invalid'})
  await send({op: 'cancel'})
  await rejects(queued, {code: 'aborted'})
  deepEqual(events, ['abort'])
})

test('resume requires opt-in, a valid prefix and the correct whole-file digest', async () => {
  const {sender, receiver} = paired()
  let prefix
  const events = []
  receiver.onTransfer(() => ({
    prefix, write(bytes, offset) { events.push([offset, bytes.length]) },
    close() { events.push('close') }, abort() { events.push('abort') }
  }))
  const send = resume => sender.send({
    name: 'file', size: 7, read: (_, length) => new Uint8Array(length)
  }, {target: 'receiver', resume})
  await rejects(send('true'), {code: 'invalid'})
  prefix = {size: 3, read: () => new Uint8Array(3)}
  await send(false)
  deepEqual(events.splice(0), [[0, 7], 'close'])
  for (const size of [0, -1, 7, 9, 0.1, 4]) {
    prefix.size = size
    await rejects(send(true), {code: 'transfer-interrupted'})
  }
  deepEqual(events.splice(0), Array(6).fill('abort'))
  prefix = {size: 3, read: () => new Uint8Array([0, 1, 0])}
  await rejects(send(true), {code: 'transfer-interrupted'})
  prefix.read = () => new Uint8Array(3)
  await send(true)
  deepEqual(events, [[3, 4], 'abort', [3, 4], 'close'])
})
