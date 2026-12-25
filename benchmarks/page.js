import {connectLibrary, connectTrystero, connectPeerJs, connectRaw, connections, createRawPeer, createDescription, wireStats} from './transports.js'

const blockSize = 128 * 1024
const sizesKiB = [4, 10, 16, 32, 40, 80]
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
let transport
let echoNext = 0
let receiverError
let receiverErrors = 0
let streamReceived
let pcmSent = 0
let pipelineNext
const pending = new Map()
const errors = []

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.ceil(sorted.length * p / 100) - 1] ?? null
}

const distribution = values => ({
  n: values.length, p50: percentile(values, 50),
  p95: percentile(values, 95), p99: percentile(values, 99)
})

function pendingReply(key, timeout = 12000) {
  const {promise, resolve, reject} = Promise.withResolvers()
  const timer = setTimeout(() => reject(new Error(`unacknowledged operation ${key}`)), timeout)
  promise.catch(() => {})
  pending.set(key, resolve)
  return promise.finally(() => {
    clearTimeout(timer)
    pending.delete(key)
  })
}

function resolveReply(key, response) {
  pending.get(key)?.(response)
}

function vector(size, kind, id) {
  const bytes = new Uint8Array(size)
  bytes[0] = kind
  new DataView(bytes.buffer).setUint32(1, id)
  for (let offset = 5; offset < size; offset++) bytes[offset] = offset * 31 + id * 17
  return bytes
}

function verify(bytes, id) {
  for (let offset = 5; offset < bytes.length; offset++) {
    if (bytes[offset] !== ((offset * 31 + id * 17) & 255)) {
      throw new Error(`synthetic payload mismatch for operation ${id}`)
    }
  }
}

const recordError = error => {
  receiverErrors++
  if (errors.length < 10) errors.push(String(error))
}

function send(data, target) {
  return transport.send(data, target)
}

function receive(data, peerId) {
  if (data?.op) {
    switch (data.op) {
      case 'echo':
        send({...data, op: 'echoed'}, peerId).catch(recordError)
        break
      case 'echoed':
        resolveReply(`echo:${data.id}`, data)
        break
      case 'start':
        streamReceived = {blocks: new Uint8Array(data.blocks), count: 0, bytes: 0, id: data.id}
        send({op: 'started', id: data.id}, peerId).catch(recordError)
        break
      case 'started':
      case 'finished':
        resolveReply(`${data.op}:${data.id}`, data)
        break
    }
    return
  }
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const id = view.getUint32(1)
  switch (bytes[0]) {
    case 1:
      bytes[0] = 2
      send(bytes, peerId).catch(recordError)
      break
    case 2:
      resolveReply(`echo:${id}`, bytes)
      break
    case 3:
      if (!streamReceived || id >= streamReceived.blocks.length || streamReceived.blocks[id]) {
        receiverError = 'Unexpected or duplicate bulk block'
        return
      }
      try {
        verify(bytes, id)
        streamReceived.blocks[id] = 1
        streamReceived.count++
        streamReceived.bytes += bytes.byteLength
        if (streamReceived.count === streamReceived.blocks.length) {
          const {id: streamId, bytes: receivedBytes} = streamReceived
          streamReceived = undefined
          send({op: 'finished', id: streamId, bytes: receivedBytes}, peerId).catch(recordError)
        }
      } catch (error) {
        receiverError = String(error)
        recordError(error)
      }
      break
    case 4:
      bytes[0] = 5
      send(bytes, peerId).catch(recordError)
      break
    case 5:
      resolveReply(`pcm:${id}`, bytes)
      break
    case 6:
      bytes[0] = 7
      send(bytes, pipelineNext).catch(recordError)
      break
    case 7:
      bytes[0] = 8
      send(bytes, pipelineNext).catch(recordError)
      break
    case 8:
      resolveReply(`echo:${id}`, bytes)
      break
  }
}

async function echo(length, target, kind = 1) {
  const id = echoNext++
  const value = length ? vector(length, kind, id) : {op: 'echo', id, marker: 'hydra-peer-network-control-echo'}
  const reply = pendingReply(`echo:${id}`)
  const start = performance.now()
  await send(value, target)
  const response = await reply
  const elapsed = performance.now() - start
  if (length) {
    if (response.length !== length) throw new Error('Echo length mismatch')
    verify(response, id)
  } else if (response.marker !== value.marker) throw new Error('Echo content mismatch')
  return elapsed
}

async function measureEcho(samples) {
  const sequential = {}
  for (const sizeKiB of [0, ...sizesKiB]) {
    const group = []
    for (let sample = 0; sample < samples + 8; sample++) {
      const elapsed = await echo(sizeKiB * 1024)
      if (sample >= 8) group.push(elapsed)
    }
    sequential[sizeKiB || 'json'] = distribution(group)
  }
  const sustained = []
  const start = performance.now()
  await Promise.all(Array.from({length: 8}, async () => {
    for (let sample = 0; sample < 16; sample++) sustained.push(await echo(40 * 1024))
  }))
  return {
    sequential,
    sustained40KiB: {
      ...distribution(sustained),
      echoedMiBps: sustained.length * 40 * 1024 / ((performance.now() - start) / 1000) / 1024 ** 2
    }
  }
}

async function pipeline(target, next, samples) {
  pipelineNext = next
  if (!samples) return
  const rtts = []
  for (let sample = 0; sample < samples + 8; sample++) {
    const rtt = await echo(40 * 1024, target, 6)
    if (sample >= 8) rtts.push(rtt)
  }
  return distribution(rtts)
}

async function bulk(sizeMiB, target, deadline) {
  const id = echoNext++
  const size = sizeMiB * 1024 ** 2
  const blocks = Math.ceil(size / blockSize)
  const started = pendingReply(`started:${id}`)
  await send({op: 'start', blocks, id}, target)
  await started
  const start = performance.now()
  const finished = pendingReply(`finished:${id}`, deadline)
  let done = false
  const watchdog = setTimeout(() => {
    if (!done) recordError(new Error('Bulk transfer exceeded 60 seconds'))
  }, 60000)
  try {
    for (let block = 0; block < blocks; block++) {
      const bytes = vector(Math.min(blockSize, size - block * blockSize), 3, block)
      await send(bytes, target)
    }
    const response = await finished
    const elapsedMs = performance.now() - start
    if (response.bytes !== size) throw new Error(receiverError ?? 'Incorrect received bulk byte count')
    return {elapsedMs, actualBytes: response.bytes, usefulMiBps: sizeMiB * 1000 / elapsedMs}
  } finally {
    done = true
    clearTimeout(watchdog)
  }
}

function audio(target, rate = 20) {
  let sent = 0
  let skips = 0
  let inFlight = false
  let last = performance.now()
  let pendingSample
  const rtts = []
  const intervals = []
  const timer = setInterval(() => {
    if (inFlight) {
      skips++
      return
    }
    const start = performance.now()
    const id = pcmSent++
    const frame = vector(13 + 640, 4, id)
    new DataView(frame.buffer).setFloat64(5, start)
    inFlight = true
    sent++
    const reply = pendingReply(`pcm:${id}`)
    pendingSample = Promise.all([send(frame, target), reply]).then(([, returned]) => {
      const timestamp = new DataView(returned.buffer, returned.byteOffset, returned.length).getFloat64(5)
      if (timestamp !== start) throw new Error('PCM timestamp mismatch')
      const arrival = performance.now()
      rtts.push(arrival - start)
      intervals.push(Math.abs(arrival - last - rate))
      last = arrival
    }).catch(recordError).finally(() => { inFlight = false })
  }, rate)
  return async () => {
    clearInterval(timer)
    await pendingSample
    intervals.shift()
    return {sourceFrames: sent, skippedTicks: skips, echoRttMs: distribution(rtts), gapDeviationMs: distribution(intervals)}
  }
}

async function measureMixed(sizeMiB, target, deadline) {
  const control = []
  let controlFlight
  const audioStop = audio(target)
  const timer = setInterval(() => {
    if (controlFlight) return
    controlFlight = echo(0, target).then(rtt => control.push(rtt)).catch(recordError)
      .finally(() => { controlFlight = undefined })
  }, 20)
  const start = performance.now()
  try {
    const result = await bulk(sizeMiB, target, deadline)
    await delay(Math.max(0, 1000 - (performance.now() - start)))
    return {bulk: result, controlRttMs: distribution(control), pcm: await audioStop()}
  } finally {
    clearInterval(timer)
    await Promise.all([controlFlight, audioStop()])
  }
}

window.bench = {
  createRawPeer, createDescription,
  setRemote: (index, reference) => connections[index].setRemoteDescription(reference),
  setup: async (method, cfg) => {
    if (method === 'library') transport = await connectLibrary(cfg.room, cfg.relay, receive)
    else if (method === 'trystero') transport = await connectTrystero(cfg.room, cfg.relay, receive)
    else if (method === 'peerjs') transport = await connectPeerJs(cfg.id, cfg.from, cfg.remote, cfg.port, receive)
    else transport = connectRaw(cfg, receive)
  },
  ready: count => transport?.ready(count),
  peers: () => transport?.peers?.() ?? [],
  self: () => transport?.self?.(),
  close: () => transport?.close(),
  stats: () => ({wire: wireStats(), errors: receiverErrors, errorDetails: [...errors], receiverError}),
  measureEcho, bulk, measureMixed, audio: (target, seconds) => {
    const stop = audio(target)
    return delay(seconds * 1000).then(stop)
  },
  async file(sizeMiB, timeoutMs) {
    const start = performance.now()
    const size = sizeMiB * 1024 ** 2
    await transport.file(size, AbortSignal.timeout(timeoutMs))
    const elapsedMs = performance.now() - start
    return {elapsedMs, actualBytes: size, usefulMiBps: sizeMiB * 1000 / elapsedMs}
  },
  pipeline
}
