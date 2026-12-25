import {joinRoom} from '@trystero-p2p/ws-relay'
import {Peer} from 'peerjs'
import {joinRoom as joinLibrary} from '../dist/index.js'

export const connections = []
const wireChannels = []
const wire = {bytes: 0, messages: 0, highWaterBytes: 0}
const rtcSend = RTCDataChannel.prototype.send
RTCDataChannel.prototype.send = function (data) {
  const result = rtcSend.call(this, data)
  wire.messages++
  wire.bytes += typeof data === 'string'
    ? new TextEncoder().encode(data).length
    : data.byteLength ?? data.size
  wire.highWaterBytes = Math.max(wire.highWaterBytes, this.bufferedAmount)
  return result
}

export function wireStats() {
  const stats = {...wire}
  wire.bytes = wire.messages = wire.highWaterBytes = 0
  return stats
}

export async function connectTrystero(roomId, relay, receive) {
  const room = joinRoom({
    appId: 'peer-network-transport-bench', identity: 'none', rtcConfig: {iceServers: []},
    password: 'benchmark-only-public-test-data', relayConfig: {urls: [relay]}
  }, roomId)
  const action = room.makeAction('benchmark')
  action.onMessage((data, {peerId}) => receive(data, peerId))
  await room.ready
  return {
    ready: expected => Object.keys(room.getPeers()).length === expected,
    peers: () => Object.keys(room.getPeers()),
    self: async () => (await room.getSelf()).peerId,
    send: (data, target) => action.send(data, target ? {target} : {}),
    close: () => room.leave()
  }
}

export async function connectLibrary(roomId, relay, receive) {
  const room = await joinLibrary({
    roomId, secret: 'benchmark-only-public-test-data-0001', iceServers: [], signallingUrls: [relay]
  })
  room.onMessage(({data, peerId}) => receive(data, peerId))
  room.onTransfer(({size}) => {
    let written = 0
    return {
      write(bytes, offset) {
        if (offset !== written || !bytes.every((byte, index) => byte === ((offset + index) * 31 & 255))) {
          throw new Error('Verified file bytes did not match the test pattern')
        }
        written += bytes.length
      },
      close() {
        if (written !== size) throw new Error('Verified file length did not match')
      }
    }
  })
  return {
    ready: expected => room.peers.filter(peer => peer.state === 'connected').length === expected,
    peers: () => room.peers.map(peer => peer.peerId),
    self: () => room.peerId,
    send: (data, target) => room.send('benchmark', data, {target}),
    file: (size, signal) => room.sendFile({
      name: 'synthetic.bin', size,
      read: (offset, length) => Uint8Array.from({length}, (_, index) => (offset + index) * 31 & 255)
    }, {target: room.peers[0].peerId, signal}),
    close: () => room.leave()
  }
}

function event(emitter, name) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`PeerJS ${name} timed out`)), 15000)
    emitter.once(name, value => {
      clearTimeout(timer)
      resolve(value)
    })
    emitter.once('error', error => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

export async function connectPeerJs(id, from, remote, port, receive) {
  const peer = new Peer(id, {
    host: '127.0.0.1', port, path: '/', secure: false, config: {iceServers: []}
  })
  const transport = {
    open: false,
    ready: () => transport.open,
    close: () => peer.destroy()
  }
  function attach(connection) {
    connection.on('open', () => { transport.open = true })
    connection.on('close', () => { transport.open = false })
    connection.on('data', data => receive(data))
    transport.send = async data => {
      await waitForDrain(connection.dataChannel, 512 * 1024, 256 * 1024)
      connection.send(data)
    }
  }
  peer.on('connection', attach)
  await event(peer, 'open')
  if (from) attach(peer.connect(remote, {reliable: true, serialization: 'binary'}))
  return transport
}

export function createRawPeer(index, split) {
  const pc = new RTCPeerConnection({iceServers: []})
  connections[index] = pc
  const attach = (label, id) => {
    const channel = pc.createDataChannel(label, {negotiated: true, id, ordered: true})
    channel.binaryType = 'arraybuffer'
    return channel
  }
  wireChannels[index] = [attach('benchmark', 77)]
  if (split) wireChannels[index].push(attach('benchmark-bulk', 79))
}

export async function createDescription(index, answer) {
  const pc = connections[index]
  await pc.setLocalDescription(answer ? await pc.createAnswer() : await pc.createOffer())
  if (pc.iceGatheringState !== 'complete') {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ICE gathering timed out')), 10000)
      pc.addEventListener('icegatheringstatechange', () => {
        if (pc.iceGatheringState === 'complete') {
          clearTimeout(timer)
          resolve()
        }
      })
    })
  }
  return pc.localDescription.toJSON()
}

export async function waitForDrain(channel, high, low) {
  if (channel.readyState !== 'open') throw new Error('Data channel is closed')
  if (channel.bufferedAmount <= high) return
  channel.bufferedAmountLowThreshold = low
  await new Promise((resolve, reject) => {
    const cleanup = new AbortController()
    function done(error) {
      cleanup.abort()
      clearTimeout(timer)
      if (error) reject(error)
      else resolve()
    }
    const timer = setTimeout(() => done(new Error('Backpressure timed out')), 10000)
    channel.addEventListener('bufferedamountlow', () => done(), {signal: cleanup.signal})
    channel.addEventListener('close', () => done(new Error('Data channel closed')), {signal: cleanup.signal})
    if (channel.bufferedAmount <= low) done()
  })
}

// A fresh experimental framing format. No application wire compatibility or Pooled code.
// A single 12-byte header identifies each frame and its position for bounded logical blocks.
export function connectRaw({chunk, stripes = 1, high = 512 * 1024, reuse, split}, receive) {
  const header = 12
  const payload = chunk - header
  const incoming = new Map()
  const codec = new TextEncoder()
  const decoder = new TextDecoder()
  let sequence = 0
  let nextStripe = 0
  const scratch = new Uint8Array(chunk)
  for (const channels of wireChannels) {
    for (const channel of channels) {
      channel.onmessage = ({data}) => {
        const reader = new DataView(data)
        const id = reader.getUint32(0)
        const part = reader.getUint16(4)
        const type = reader.getUint8(6)
        const size = reader.getUint32(8)
        const bytes = new Uint8Array(data, header)
        if (part === 0 && bytes.length === size) {
          receive(type === 1 ? JSON.parse(decoder.decode(bytes)) : bytes)
          return
        }
        const frame = incoming.get(id) ?? {bytes: new Uint8Array(size), seen: 0}
        incoming.set(id, frame)
        frame.bytes.set(bytes, part * payload)
        frame.seen += bytes.length
        if (frame.seen === size) {
          incoming.delete(id)
          receive(type === 1 ? JSON.parse(decoder.decode(frame.bytes)) : frame.bytes)
        }
      }
    }
  }
  return {
    ready: () => wireChannels.flat().every(channel => channel.readyState === 'open'),
    close: () => connections.forEach(pc => pc.close()),
    send: async data => {
      const json = !(data instanceof Uint8Array)
      const bytes = json ? codec.encode(JSON.stringify(data)) : data
      const id = sequence++
      const subchannel = split && bytes[0] === 3 && !json ? 1 : 0
      for (let offset = 0; offset < bytes.length; offset += payload) {
        const size = Math.min(payload, bytes.length - offset)
        const channel = wireChannels[nextStripe++ % stripes][subchannel]
        if (channel.bufferedAmount > high) await waitForDrain(channel, high, high / 2)
        const frame = reuse ? scratch.subarray(0, header + size) : new Uint8Array(header + size)
        const writer = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
        writer.setUint32(0, id)
        writer.setUint16(4, offset / payload)
        writer.setUint8(6, json ? 1 : 0)
        writer.setUint32(8, bytes.length)
        frame.set(bytes.subarray(offset, offset + size), header)
        channel.send(frame)
      }
    }
  }
}
