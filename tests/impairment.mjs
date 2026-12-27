// Logical packet impairments below the ordered, reliable data channel boundary.
// Run separately with node --test tests/impairment.mjs (no browser or external services).
import assert from 'node:assert/strict'
import test from 'node:test'
import {setImmediate as flush} from 'node:timers/promises'
import {connect} from '@hydra-mesh/peer-network'

const range = 256 * 1024
const fileSize = 3 * range + 1
const sample = (sender, i) => (sender * 59 + Math.imul(i, 17) + (i >>> 8)) & 255

function network(seed, impaired) {
  const events = []
  const links = [{free: 0}, {free: 0}]
  const counts = {randomLoss: 0, burst: 0, outage: 0, overflow: 0, duplicate: 0, reordered: 0,
    mtuSplit: 0, contention: 0, clean: 0, degraded: 0, restored: 0}
  let clock = 0, serial = 0, changed = false
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
  // Time in microseconds. The earliest event (FIFO on ties) is at the end.
  function schedule(at, run) {
    let lo = 0, hi = events.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (events[mid].at > at) lo = mid + 1
      else hi = mid
    }
    events.splice(lo, 0, {at, run})
  }
  function transmit(sender, bytes, complete) {
    const degraded = impaired && clock >= 60_000 && clock < 1_000_000
    const mtu = degraded ? 640 : 1440
    if (bytes > mtu) {
      if (degraded) counts.mtuSplit++
      let pieces = Math.ceil(bytes / mtu)
      for (let i = 0; i < bytes; i += mtu)
        transmit(sender, Math.min(mtu, bytes - i), () => { if (!--pieces) complete() })
      return
    }
    const direction = sender % 2
    const link = links[direction]
    const wait = Math.max(0, link.free - clock)
    const retry = reason => {
      counts[reason]++
      schedule(clock + 110_000 + Math.floor(random() * 60_000), () => transmit(sender, bytes, complete))
    }
    if (degraded && wait > 150_000) return retry('overflow')
    if (wait && link.sender !== sender) counts.contention++
    link.sender = sender
    const bytesPerSecond = degraded ? [850_000, 360_000][direction] : 6_000_000
    link.free = clock + wait + Math.ceil(bytes * 1_000_000 / bytesPerSecond)
    if (degraded) {
      if (clock >= 400_000 && clock < 640_000) return retry('outage')
      if (clock % 150_000 < 22_000) return retry('burst')
      if (random() < .05) return retry('randomLoss')
    }
    counts[degraded ? 'degraded' : !impaired || clock < 60_000 ? 'clean' : 'restored']++
    const arrival = link.free + (degraded ? 45_000 + Math.floor(45_000 * random()) : 3_000)
    const sequence = ++serial
    let received = false
    const receive = () => {
      if (received) { counts.duplicate++; return }
      received = true
      if (sequence < link.high) counts.reordered++
      link.high = Math.max(link.high ?? 0, sequence)
      complete()
    }
    schedule(arrival, receive)
    if (degraded && random() < .07) schedule(arrival + 1_000, receive)
  }

  class Channel {
    readyState = 'connecting'
    bufferedAmount = 0
    queue = []
    constructor(label, sender) {
      this.label = label
      this.sender = sender
    }
    pair(peer) {
      this.peer = peer
      peer.peer = this
      queueMicrotask(() => {
        for (const ch of [this, peer]) {
          ch.readyState = 'open'
          ch.onopen?.()
        }
      })
    }
    send(data) {
      assert.equal(this.readyState, 'open')
      // Control traffic and SDP are independent from the impaired application links.
      if (this.sender === undefined) return queueMicrotask(() => this.peer.onmessage?.({data}))
      const binary = typeof data !== 'string'
      const bytes = binary ? data.byteLength : Buffer.byteLength(data)
      const frame = {data: binary ? data.slice() : data, bytes}
      this.queue.push(frame)
      this.bufferedAmount += bytes
      transmit(this.sender, bytes, () => {
        frame.ready = true
        // Model reassembly, deduplication and ordered release before RTC delivery.
        while (this.queue[0]?.ready) {
          const head = this.queue.shift()
          this.bufferedAmount -= head.bytes
          this.peer.onmessage?.({data: head.data})
          changed = true
        }
      })
    }
    close() {
      if (this.readyState === 'closed') return
      this.readyState = 'closed'
      this.peer?.close()
      queueMicrotask(() => this.onclose?.())
    }
  }

  const edges = []
  class RTC extends EventTarget {
    signalingState = 'stable'
    iceGatheringState = 'complete'
    constructor() {
      super()
      this.id = edges.length
      edges.push(this)
    }
    createDataChannel(label, options) {
      if (!options) return (this.control = new Channel(label))
      this.data = new Channel(label, this.id)
      if (this.other.data) this.data.pair(this.other.data)
      return this.data
    }
    async createOffer() {
      const sdp = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' +
        'a=candidate:1 1 udp 100 192.0.2.1 ' + (4000 + this.id) + ' typ host\r\n'
      return {type: 'offer', sdp}
    }
    async createAnswer() {
      return {...(await this.createOffer()), type: 'answer'}
    }
    async setLocalDescription(desc) {
      this.localDescription = desc
      this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable'
    }
    async setRemoteDescription(desc) {
      this.other = edges[Number(desc.sdp.match(/(\d+) typ host/)[1]) - 4000]
      if (desc.type === 'offer') this.signalingState = 'have-remote-offer'
      else {
        this.signalingState = 'stable'
        this.other.control = new Channel(this.control.label)
        this.other.ondatachannel({channel: this.other.control})
        this.control.pair(this.other.control)
      }
    }
    close() {
      this.signalingState = 'closed'
      this.control?.close()
      this.data?.close()
    }
  }

  async function drain() {
    await flush()
    while (events.length) {
      const next = events.pop()
      clock = next.at
      assert.ok(clock < 10_000_000, 'virtual queue did not converge')
      changed = false
      next.run()
      if (changed) await flush()
    }
  }
  function at(ms, fn) {
    schedule(ms * 1000, () => {
      changed = true
      fn()
    })
  }
  return {RTC, drain, edges, counts, at, now: () => clock / 1000}
}

async function scenario(t, seed, impaired) {
  const net = network(seed, impaired)
  const clock = t.mock.method(performance, 'now', net.now)
  const rooms = Array.from({length: 4}, () => connect({rtc: net.RTC}))
  const errors = []
  const state = rooms.map(() => ({files: 0, bytes: 0, messages: [], calls: [], frames: []}))
  const times = [0, 150, 500, 700, 1100]
  const operations = []
  const track = p => operations.push(p.catch(err => errors.push(err)))
  try {
    for (const [i, room] of rooms.entries()) {
      const row = state[i]
      room.onError(error => errors.push(error))
      room.onMessage(({data}) => row.messages.push(data))
      room.onAudioFrame(({timestamp, data}) => row.frames.push([timestamp, data[0]]))
      room.handleRequest('echo', ({data}) => { row.calls.push(data); return data })
      room.onTransfer(() => ({
        write(bytes, offset) {
          assert.equal(offset, row.bytes)
          assert.ok(bytes.every((v, j) => v === sample(i ^ 1, offset + j)))
          row.bytes += bytes.length
        },
        close() { row.files++ },
        abort() { errors.push('aborted') },
      }))
    }
    for (const [a, b] of [[rooms[0], rooms[1]], [rooms[2], rooms[3]]]) {
      await a.acceptAnswer(await b.acceptInvitation(await a.createInvitation()))
      await flush()
      assert.equal(a.peers[0].peerId, b.peerId)
    }
    const completed = []
    for (const [i, room] of rooms.entries()) {
      const target = rooms[i ^ 1].peerId
      track(room.sendFile({
        size: fileSize, name: 'stream.bin',
        read(offset, length) {
          return Uint8Array.from({length}, (_, j) => sample(i, offset + j))
        },
      }, {target}).then(() => { completed[i] = Math.round(net.now()) }))
      for (const ms of times) {
        net.at(ms, () => {
          track(room.send('ordered', ms, {target}))
          track(room.sendAudioFrame({data: new Uint8Array(640).fill(i + 1),
            timestamp: ms, channels: 1, sampleRate: 16_000}, {target}))
          track(room.request('echo', ms, {target}).then(reply => assert.equal(reply, ms)))
        })
      }
    }
    await net.drain()
    assert.equal(operations.length, 4 * (1 + 3 * times.length))
    await Promise.all(operations)
    assert.deepEqual(errors, [])
    assert.equal(completed.length, 4)
    for (const [i, room] of rooms.entries()) {
      assert.deepEqual(state[i], {
        files: 1, bytes: fileSize, messages: times, calls: times, frames: times.map(ms => [ms, (i ^ 1) + 1]),
      })
      const target = rooms[i ^ 1].peerId
      assert.equal((await room.stats(target)).queuedBytes, 0)
      assert.equal(room.peers.length, 1)
      if (impaired) assert.ok(completed[i] > 1000, 'file finished before restoration')
    }
    const recovered = rooms.map((room, i) => room.request('echo', i, {target: rooms[i ^ 1].peerId}))
    await net.drain()
    assert.deepEqual(await Promise.all(recovered), [0, 1, 2, 3])
    assert.deepEqual(errors, [])
    for (const [i, room] of rooms.entries()) {
      assert.deepEqual(state[i].calls, [...times, i ^ 1])
      assert.equal(net.edges[i].data.bufferedAmount, 0)
      assert.equal(net.edges[i].data.queue.length, 0)
      assert.equal((await room.stats(rooms[i ^ 1].peerId)).queuedBytes, 0)
    }
    return {completed, ...net.counts}
  } finally {
    await Promise.all(rooms.map(room => room.leave()))
    clock.mock.restore()
    for (const edge of net.edges) {
      assert.equal(edge.signalingState, 'closed')
      assert.equal(edge.data?.readyState, 'closed')
      assert.equal(edge.control?.readyState, 'closed')
    }
  }
}

test('reliable channels over two independent pairs sharing an impaired network', {timeout: 30000}, async t => {
  const clean = await scenario(t, 0, false)
  assert.equal(clean.degraded + clean.restored + clean.randomLoss + clean.burst + clean.outage + clean.overflow + clean.duplicate + clean.reordered, 0)
  t.diagnostic('clean ' + JSON.stringify(clean))
  for (const seed of [413, 717, 1447]) {
    const run = await scenario(t, seed, true)
    t.diagnostic(seed + ' ' + JSON.stringify(run))
    for (const [name, count] of Object.entries(run)) if (name !== 'completed') assert.ok(count > 0, name)
    assert.deepEqual(await scenario(t, seed, true), run, 'identical replay for seed ' + seed)
  }
})
