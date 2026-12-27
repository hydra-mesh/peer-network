import test from 'node:test'
import assert from 'node:assert/strict'
import {getEventListeners} from 'node:events'
import {setImmediate as flush} from 'node:timers/promises'
import {connect} from '../../dist/index.js'

// Browser substitute for two endpoints. The package still performs the entire
// handshake, framing, RPC correlation, cancellation and verified transfer.
function wire() {
  const edges = []
  class Channel {
    readyState = 'connecting'
    bufferedAmount = 0
    constructor(label) {
      this.label = label
    }
    pair(peer) {
      this.peer = peer
      peer.peer = this
      queueMicrotask(() => {
        for (const ch of [this, peer]) {
          if (ch.readyState === 'closed') continue
          ch.readyState = 'open'
          ch.onopen?.()
        }
      })
    }
    send(data) {
      if (this.readyState !== 'open') throw Error('closed')
      queueMicrotask(() => this.peer.onmessage?.({data}))
    }
    close() {
      if (this.readyState === 'closed') return
      this.readyState = 'closed'
      this.peer?.close()
      queueMicrotask(() => this.onclose?.())
    }
  }
  class RTC extends EventTarget {
    signalingState = 'stable'
    iceGatheringState = 'complete'
    constructor() {
      super()
      this.port = 4000 + edges.length
      edges.push(this)
    }
    createDataChannel(label, options) {
      if (!options) return (this.control = new Channel(label))
      this.data = new Channel(label)
      if (this.other.data) this.data.pair(this.other.data)
      return this.data
    }
    async createOffer() {
      const sdp =
        'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' +
        'a=candidate:1 1 udp 100 192.0.2.1 ' +
        this.port +
        ' typ host\r\n'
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
      if (desc.type === 'offer') {
        this.signalingState = 'have-remote-offer'
      } else {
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
  return {RTC, edges}
}

for (const seed of [413, 717, 1447])
  test('bounded lifecycle sequence ' + seed, {timeout: 30000}, async (t) => {
    let state = seed
    const pick = (n) => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) >>> 8) % n
    const {RTC, edges} = wire()
    const previous = globalThis.document
    globalThis.document = new EventTarget()
    const errors = [],
      endpoints = [],
      trace = []
    t.after(async () => {
      await Promise.all(endpoints.map((room) => room.leave()))
      if (previous === undefined) delete globalThis.document
      else globalThis.document = previous
    })
    let published = 0,
      discarded = 0
    function join() {
      const room = connect({rtc: RTC})
      endpoints.push(room)
      room.onError((e) => errors.push(e.code))
      room.handleRequest('echo', ({data}) => data)
      room.handleRequest('stall', () => new Promise(() => {}))
      room.onTransfer(({size}) => {
        let staged = 0
        return {
          write(data, offset) {
            if (offset !== staged || data.some((byte, i) => byte !== ((offset + i) & 255)))
              errors.push('bad write')
            staged += data.length
          },
          close() {
            if (staged !== size) errors.push('wrong size')
            published++
          },
          abort() {
            discarded++
          },
        }
      })
      return room
    }
    const pair = [join(), join()]
    const ops = ['pause', 'cancel', 'echo', 'deadline', 'file', 'interrupt', 'leave', 'abort']
    try {
      for (let i = 0; i < 32; i++) {
        const side = pick(2)
        const [a, b] = [pair[side], pair[1 - side]]
        if (!a.peers.length) {
          await a.acceptAnswer(await b.acceptInvitation(await a.createInvitation()))
          await flush()
        }
        assert.equal(a.peers[0].peerId, b.peerId)
        assert.equal(b.peers[0].peerId, a.peerId)
        const target = b.peerId
        const op = ops[pick(ops.length)]
        trace.push(side + op)
        if (op === 'pause') {
          document.dispatchEvent(new Event('freeze'))
          await flush()
          document.dispatchEvent(new Event('resume'))
        } else if (op === 'cancel') {
          const pending = a.createInvitation()
          a.cancelPairing()
          await assert.rejects(pending, {code: 'aborted'})
        } else if (op === 'echo') {
          assert.equal(await a.request('echo', i, {target}), i)
        } else if (op === 'deadline' || op === 'abort') {
          const controller = new AbortController()
          const result = a.request('stall', null, {
            target,
            signal: controller.signal,
            timeoutMs: op === 'abort' ? 5000 : 3,
          })
          if (op === 'abort') queueMicrotask(() => controller.abort())
          await assert.rejects(result, {code: 'indeterminate'})
        } else if (op === 'leave') {
          await b.leave()
          pair[1 - side] = join()
        } else {
          const before = [published, discarded]
          const started = Promise.withResolvers()
          const release = Promise.withResolvers()
          const result = a.sendFile(
            {
              name: 'payload',
              size: 1 + pick(50000),
              async read(offset, n) {
                started.resolve()
                if (op === 'interrupt') await release.promise
                return Uint8Array.from({length: n}, (_, j) => (offset + j) & 255)
              },
            },
            {target},
          )
          if (op === 'interrupt') {
            await started.promise
            const rejected = assert.rejects(result, {code: 'transfer-interrupted'})
            await b.leave()
            await rejected
            release.resolve()
            pair[1 - side] = join()
            await flush()
            assert.deepEqual([published, discarded], [before[0], before[1] + 1])
          } else {
            await result
            assert.deepEqual([published, discarded], [before[0] + 1, before[1]])
          }
        }
        await flush()
        const linked = op !== 'leave' && op !== 'interrupt'
        for (const room of pair) {
          assert.equal(room.peers.length, Number(linked))
          assert.equal(room.transfers.incoming.size + room.transfers.outgoing.size, 0)
          for (const link of room.transport.links.values()) assert.equal(link.pending.size, 0)
        }
        assert.equal(edges.filter((e) => e.signalingState !== 'closed').length, linked ? 2 : 0)
        assert.deepEqual(errors, [])
      }
      await Promise.all(pair.map((room) => room.leave()))
      await flush()
      for (const event of ['freeze', 'resume']) assert.equal(getEventListeners(document, event).length, 0)
      for (const e of edges) {
        assert.equal(e.signalingState, 'closed')
        for (const event of ['connectionstatechange', 'iceconnectionstatechange'])
          assert.equal(getEventListeners(e, event).length, 0)
        for (const ch of [e.control, e.data])
          if (ch) {
            assert.equal(ch.readyState, 'closed')
            assert.equal(ch.onmessage, null)
          }
      }
    } catch (error) {
      t.diagnostic('Replay ' + seed + ': ' + trace.join(' '))
      throw error
    }
  })

test('stale unsubscribe cannot remove a new registration of the same function', async t => {
  const {RTC} = wire()
  const a = connect({rtc:RTC}), b = connect({rtc:RTC})
  t.after(() => Promise.all([a.leave(), b.leave()]))
  const events = []
  const listener = ({type}) => events.push(type)
  const old = a.onPeer(listener)
  old()
  a.onPeer(listener)
  old()
  await a.acceptAnswer(await b.acceptInvitation(await a.createInvitation()))
  await flush()
  assert.deepEqual(events,['joined'])
})

test('unsubscribe and re-add during delivery defers the replacement listener', async t => {
  const {RTC} = wire()
  const a = connect({rtc:RTC}), b = connect({rtc:RTC})
  t.after(() => Promise.all([a.leave(), b.leave()]))
  const seen = []
  const listener = ({type}) => seen.push(type)
  a.onPeer(({type}) => {
    if (type !== 'joined') return
    remove()
    a.onPeer(listener)
  })
  const remove = a.onPeer(listener)
  await a.acceptAnswer(await b.acceptInvitation(await a.createInvitation()))
  await flush()
  await b.leave()
  await flush()
  assert.deepEqual(seen,['left'])
})

for (const kind of ['request','transfer']) {
  test('stale unsubscribe leaves replacement ' + kind + ' handler active', async t => {
    const {RTC} = wire()
    const room = connect({rtc:RTC})
    t.after(() => room.leave())
    const handler = () => null
    const register = () => kind === 'request' ? room.handleRequest('test',handler) : room.onTransfer(handler)
    const old = register()
    old()
    const current = register()
    old()
    assert.throws(register,{code:'busy'})
    current()
    register()()
  })
}

test('RPC refused by a full data channel was never submitted and can be retried', async t => {
  const {RTC,edges} = wire()
  const a = connect({rtc:RTC}), b = connect({rtc:RTC})
  t.after(() => Promise.all([a.leave(), b.leave()]))
  let executions = 0
  b.handleRequest('count', () => ++executions)
  await a.acceptAnswer(await b.acceptInvitation(await a.createInvitation()))
  await flush()
  const target = b.peerId
  edges[0].data.bufferedAmount = 4 * 1024 ** 2
  await assert.rejects(a.request('count', null, {target}), {code:'busy'})
  assert.equal(executions,0)
  assert.equal((await a.stats(target)).queuedBytes,0)
  edges[0].data.bufferedAmount = 0
  assert.equal(await a.request('count', null, {target}),1)
})

test('one surviving endpoint across 1000 simulated re-entry cycles', {
  skip: process.env.PEER_NETWORK_CHURN_1000 !== '1', timeout:180000
}, async t => {
  const {RTC,edges} = wire()
  const survivor = connect({rtc:RTC})
  t.after(() => survivor.leave())
  const events = [], errors = []
  survivor.onPeer(({type})=>events.push(type))
  survivor.onError(e=>errors.push(e.code))
  survivor.handleRequest('echo',({data})=>data)
  let published = 0
  for (let i=0;i<1000;i++) {
    const peer = connect({rtc:RTC})
    peer.onError(e=>errors.push(e.code))
    peer.onTransfer(()=>({
      write(bytes,offset) {
        assert.equal(offset,0)
        assert.deepEqual(bytes,Uint8Array.of(i,i>>8))
      },
      close(){published++}
    }))
    await survivor.acceptAnswer(await peer.acceptInvitation(await survivor.createInvitation()))
    await flush()
    const target = peer.peerId
    assert.deepEqual(survivor.peers.map(p=>p.peerId),[target])
    assert.equal(await peer.request('echo',i,{target:survivor.peerId}),i)
    await survivor.sendFile({name:'cycle',size:2,read:()=>Uint8Array.of(i,i>>8)},{target})
    assert.equal(published,i+1)
    await peer.leave()
    await flush()
    assert.deepEqual(events.splice(0),['joined','left'])
    assert.deepEqual(errors,[])
    assert.equal(survivor.peers.length,0)
    assert.equal((await survivor.stats(target)).queuedBytes,0)
    assert.ok(edges.slice(-2).every(e=>e.signalingState==='closed'))
  }
})
