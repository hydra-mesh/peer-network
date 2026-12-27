import test from 'node:test'
import assert from 'node:assert/strict'
import {Mesh} from '../../dist/mesh.js'
import {fragment, pack, readFragment} from '../../dist/codec.js'

const sdp =
  'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=candidate:1 1 udp 200 192.0.2.1 5555 typ host\r\n'

function fixture(t) {
  const peers = [],
    errors = [],
    events = []
  class RTC {
    signalingState = 'stable'
    iceGatheringState = 'complete'
    constructor(options) {
      peers.push(this)
      assert.deepEqual(options.iceServers, [])
      assert.equal(options.iceUseDefaultStunServer, false)
    }
    createDataChannel(label) {
      return (this.dc = {
        label,
        readyState: 'open',
        sent: [],
        send(s) {
          this.sent.push(JSON.parse(s))
        },
      })
    }
    createOffer() {
      return Promise.resolve({type: 'offer', sdp})
    }
    createAnswer() {
      return Promise.resolve({type: 'answer', sdp})
    }
    async setLocalDescription(desc) {
      this.localDescription = desc
      this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable'
    }
    async setRemoteDescription(desc) {
      this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable'
    }
    close() {
      this.closed = true
    }
    hello(id, nonce) {
      this.dc.onmessage({data: JSON.stringify({kind: 'hello', id, nonce})})
    }
  }
  const mesh = new Mesh({
    rtc: RTC,
    onJoin: (id) => events.push('+' + id),
    onLeave: (id) => events.push('-' + id),
    onError: (e) => errors.push(e.code),
  })
  t.after(() => mesh.close())
  return {mesh, peers, errors, events, RTC}
}

test('concurrent offer correlation, expiry, self, replay, mismatch and cancellation', async (t) => {
  const {mesh: a} = fixture(t),
    {mesh: b} = fixture(t),
    {mesh: c} = fixture(t)
  const [first, second] = await Promise.all([a.createInvitation(), a.createInvitation()])
  await assert.rejects(a.acceptInvitation(first), {code: 'invalid'})
  const expired = fragment(await pack('00000000-0000-0000-0000-000000000000', 'offer', sdp))
  await assert.rejects(b.acceptInvitation(expired), {code: 'timeout'})
  const answer = await b.acceptInvitation(first)
  await assert.rejects(b.acceptInvitation(first), {code: 'invalid'})
  await assert.rejects(c.acceptAnswer(answer), {code: 'invalid'})
  await assert.rejects(a.acceptAnswer(first), {code: 'invalid'})
  await a.acceptAnswer(await c.acceptInvitation(second))
  await a.acceptAnswer(answer)
  await assert.rejects(a.acceptAnswer(answer), {code: 'invalid'})
  const cancelled = await b.acceptInvitation(await a.createInvitation())
  a.cancelPairing()
  await assert.rejects(a.acceptAnswer(cancelled), {code: 'invalid'})
  const pending = b.acceptInvitation(await c.createInvitation())
  b.cancelPairing()
  await assert.rejects(pending, {code: 'aborted'})
})

test('cancellation even when the browser operation hangs, plus expiry and close', async (t) => {
  t.mock.timers.enable({apis: ['setTimeout', 'setInterval']})
  const {mesh, peers, errors, RTC} = fixture(t)
  await mesh.createInvitation()
  t.mock.timers.tick(89999)
  assert.equal(peers[0].closed, undefined)
  t.mock.timers.tick(1)
  assert.equal(peers[0].closed, true)
  assert.deepEqual(errors, ['timeout'])
  RTC.prototype.createOffer = () => new Promise(() => {})
  const promises = Array.from({length: 16}, () => mesh.createInvitation())
  await assert.rejects(mesh.createInvitation(), {code: 'busy'})
  mesh.cancelPairing()
  for (const pending of promises) await assert.rejects(pending, {code: 'aborted'})
  assert.ok(peers.every((p) => p.closed))
  mesh.close()
  mesh.close()
  await assert.rejects(mesh.createInvitation(), {code: 'closed'})
})

test('crossed invitations select one connection and suppress late closes', async (t) => {
  const {mesh, peers, events} = fixture(t)
  const id = crypto.randomUUID()
  const invites = await Promise.all([mesh.createInvitation(), mesh.createInvitation()])
  for (const raw of invites) {
    const [ref] = await readFragment(raw)
    await mesh.acceptAnswer(fragment(await pack(ref, 'answer', sdp)))
  }
  const later = peers[0].dc.onclose
  peers[0].hello(id, 'ffffffff-ffff-ffff-ffff-ffffffffffff')
  peers[1].hello(id, '00000000-0000-0000-0000-000000000000')
  later()
  assert.equal(peers[0].closed, true)
  assert.equal(peers[1].closed, undefined)
  assert.deepEqual(events, ['+' + id, '-' + id, '+' + id])
  mesh.cancelPairing()
  mesh.close()
  assert.deepEqual(events, ['+' + id, '-' + id, '+' + id, '-' + id])
  assert.ok(peers.every((p) => p.closed && p.dc.onmessage === null && p.onconnectionstatechange === null))
})

test('seeded lifecycle model keeps one connection per peer through simultaneous opens and drops', async (t) => {
  const {mesh, peers, events} = fixture(t)
  let seed = 1209
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0)
  const ids = Array.from({length: 6}, (_, i) => '12345678-0000-0000-0000-00000000000' + i)
  const model = new Set()
  const observed = new Set()
  let cursor = 0
  for (let i = 0; i < 256; i++) {
    const id = ids[next() % ids.length]
    switch (next() % 5) {
      case 0:
        mesh.dropPeer(id)
        model.delete(id)
        break
      case 1:
        await mesh.createInvitation()
        mesh.cancelPairing()
        break
      default:
        await mesh.createInvitation()
        peers.at(-1).hello(id, crypto.randomUUID())
        model.add(id)
    }
    for (; cursor < events.length; cursor++) {
      const op = events[cursor][0],
        peer = events[cursor].slice(1)
      assert.equal(observed.has(peer), op === '-', String(i))
      if (op === '+') observed.add(peer)
      else observed.delete(peer)
    }
    assert.deepEqual(observed, model, String(i))
    assert.equal(peers.filter((p) => !p.closed).length, model.size, String(i))
  }
  mesh.close()
  assert.ok(peers.every((p) => p.closed))
})

test('construction failures and stalled ICE gathering settle with typed errors', async (t) => {
  t.mock.timers.enable({apis: ['setTimeout', 'setInterval']})
  const {mesh, peers, RTC} = fixture(t)
  const broken = new Mesh({
    rtc: class {
      constructor() {
        throw Error('resource unavailable')
      }
    },
    onJoin() {},
    onLeave() {},
    onError() {},
  })
  t.after(() => broken.close())
  await assert.rejects(broken.createInvitation(), {code: 'unsupported'})
  RTC.prototype.setLocalDescription = async function () {
    this.iceGatheringState = 'gathering'
  }
  const started = mesh.createInvitation()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(typeof peers[0].onicegatheringstatechange, 'function')
  t.mock.timers.tick(10000)
  await assert.rejects(started, {code: 'timeout'})
  assert.equal(peers[0].onicegatheringstatechange, null)
  assert.ok(peers[0].closed)
})

test('failed ICE before hello reports a failed manual attempt only once', async t => {
  const {mesh, peers, errors} = fixture(t)
  await mesh.createInvitation()
  const pc = peers[0]
  pc.connectionState = 'failed'
  const notify = pc.onconnectionstatechange
  notify()
  notify()
  assert.ok(pc.closed)
  assert.deepEqual(errors,['disconnected'])
  await mesh.createInvitation()
  mesh.cancelPairing()
  assert.deepEqual(errors,['disconnected'])
})

test('clock skew, stale answers and replayed URLs never allocate an extra connection', async (t) => {
  const epoch = 1_800_000_000_000
  let now = epoch
  t.mock.method(Date, 'now', () => now)
  const {mesh: sender, peers: outgoing} = fixture(t)
  const {mesh: receiver, peers: incoming} = fixture(t)
  const invite = await sender.createInvitation()
  const url = 'https://example.test/lan/' + invite

  now = epoch - 30001
  await assert.rejects(receiver.acceptInvitation(url), {code: 'timeout'})
  assert.equal(incoming.length, 0)
  now = epoch - 30000
  const attempts = await Promise.allSettled([receiver.acceptInvitation(url), receiver.acceptInvitation(invite)])
  assert.equal(attempts.filter((a) => a.status === 'fulfilled').length, 1)
  assert.equal(attempts.find((a) => a.status === 'rejected').reason.code, 'invalid')
  const answer = attempts.find((a) => a.status === 'fulfilled').value
  receiver.cancelPairing()
  await assert.rejects(receiver.acceptInvitation(url), {code: 'invalid'})
  assert.equal(incoming.length, 1)
  assert.ok(incoming[0].closed)

  now = epoch + 90000
  await assert.rejects(sender.acceptAnswer('https://example.test/lan/' + answer), {code: 'timeout'})
  assert.ok(outgoing[0].closed)
  await assert.rejects(sender.acceptAnswer(answer), {code: 'invalid'})
  const fresh = fixture(t)
  await assert.rejects(fresh.mesh.acceptInvitation(invite), {code: 'timeout'})
  assert.equal(fresh.peers.length, 0)
})

test('invalid manual descriptions fail before WebRTC setup and leave valid invitations usable', async (t) => {
  const {mesh, peers} = fixture(t)
  const {mesh: sender} = fixture(t)
  const invitation = await sender.createInvitation()
  const [id] = await readFragment(invitation)
  for (const [description, code] of [
    [sdp.split('a=candidate:')[0], 'unsupported'],
    [sdp.replace('typ host', 'typ srflx'), 'invalid'],
    [sdp.replace('udp', 'sctp'), 'invalid'],
    [sdp.replace('5555', 'port'), 'invalid'],
    [sdp + 'a=candidate:broken\r\n', 'invalid'],
    [sdp + 'm=video 9 RTP/AVP 96\r\n', 'invalid'],
  ]) {
    await assert.rejects(mesh.acceptInvitation(fragment(await pack(id, 'offer', description))), {code})
  }
  assert.equal(peers.length, 0)
  const answer = await mesh.acceptInvitation(invitation)
  assert.equal(peers.length, 1)
  await sender.acceptAnswer(answer)
})
