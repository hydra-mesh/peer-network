// Browser substitute for two endpoints. The package still performs the entire
// handshake, framing, RPC correlation, cancellation and verified transfer.
export function wire() {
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
