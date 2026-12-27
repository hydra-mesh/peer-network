import {isRecord} from './protocol.js'
import {NetworkError, type Json, type Payload} from './types.js'

// Only the elected coordinator grants offer turns. This avoids simultaneous
// local offers when both participants publish from the same user gesture.
export class AudioSession {
  private sent = new Map<MediaStream, {sender: RTCRtpSender; metadata?: Json}>()
  private remote = new Map<string, Json>()
  private dirty = false
  private busy = false
  private requested = false
  private closed = false
  private timer?: ReturnType<typeof setTimeout>
  private chain = Promise.resolve()

  constructor(private pc: RTCPeerConnection, private coordinator: boolean,
    private send: (packet: Json) => void,
    private stream: (s: MediaStream, metadata?: Json) => void,
    private error: (e: unknown) => void) {
    pc.ontrack = event => {
      for (const stream of event.streams) this.stream(stream, this.remote.get(stream.id))
    }
  }

  add(stream: MediaStream, metadata?: Json) {
    if (this.closed || !this.pc.addTrack) throw new NetworkError('unsupported', 'Track publishing unavailable')
    const sender = this.pc.addTrack(stream.getAudioTracks()[0], stream)
    this.sent.set(stream, {sender, metadata})
    this.changed()
  }

  remove(stream: MediaStream) {
    const item = this.sent.get(stream)
    if (!item || this.closed) return
    this.sent.delete(stream)
    this.pc.removeTrack(item.sender)
    this.changed()
  }

  private changed() {
    if (this.dirty) return
    this.dirty = true
    if (this.coordinator) this.enqueue(() => this.schedule())
    else {
      this.watch()
      try {
        this.send({op: 'request'})
      } catch (error) {
        this.fail(error)
        throw error
      }
    }
  }

  // A missing grant is just as terminal as a missing answer. A delayed
  // description must never be applied after this turn has been abandoned.
  private watch() {
    if (this.timer !== undefined) return
    this.timer = setTimeout(() => this.fail(new NetworkError('timeout', 'Audio negotiation timed out')), 10000)
  }

  private fail(error: unknown) {
    if (this.closed) return
    this.close()
    this.error(error instanceof NetworkError ? error :
      new NetworkError('disconnected', 'Audio negotiation failed', {cause: error}))
  }

  private enqueue(run: () => Promise<void>) {
    this.chain = this.chain.then(() => this.closed ? undefined : run()).catch(e => {
      this.fail(e)
    })
    return this.chain
  }

  private async schedule() {
    if (this.busy || (!this.dirty && !this.requested)) return
    this.busy = true
    this.watch()
    if (this.requested) {
      this.requested = false
      this.send({op: 'grant'})
    } else await this.describe('offer')
  }

  private async describe(op: 'offer' | 'answer') {
    if (op === 'offer') this.dirty = false
    const description = op === 'offer' ? await this.pc.createOffer() : await this.pc.createAnswer()
    if (this.closed) return
    await this.pc.setLocalDescription(description)
    const streams: Record<string, Json> = {}
    for (const [stream, item] of this.sent) if (item.metadata !== undefined) streams[stream.id] = item.metadata
    if (!this.closed) this.send({op, sdp: this.pc.localDescription!.sdp, streams})
  }

  receive(data: Payload) {
    return this.enqueue(async () => {
      if (!isRecord(data)) throw new NetworkError('invalid', 'Invalid audio negotiation')
      const op = data.op
      if (op === 'request' && this.coordinator) {
        this.requested = true
        return this.schedule()
      }
      if (op === 'grant' && !this.coordinator) return this.describe('offer')
      if ((op !== 'offer' && op !== 'answer') || typeof data.sdp !== 'string' ||
        data.sdp.length > 65536 || !isRecord(data.streams) ||
        data.sdp.split(/\r?\n/).some(line => line.startsWith('a=candidate:') && !/ typ host( |$)/.test(line))) {
        throw new NetworkError('invalid', 'Invalid audio description')
      }
      this.watch()
      this.remote = new Map(Object.entries(data.streams as Record<string, Json>))
      await this.pc.setRemoteDescription({type: op, sdp: data.sdp})
      if (this.closed) return
      if (op === 'offer') await this.describe('answer')
      if (this.closed) return
      clearTimeout(this.timer)
      this.timer = undefined
      if (this.coordinator) {
        this.busy = false
        await this.schedule()
      } else if (this.dirty) this.watch()
    })
  }

  close() {
    this.closed = true
    clearTimeout(this.timer)
    this.pc.ontrack = null
    this.sent.clear()
    this.remote.clear()
  }
}
