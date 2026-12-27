import {Mesh} from './mesh.js'
import {AudioSession} from './rtc-audio.js'
import {asBytes, assertActive, bounded, chunkBytes, integerIn, isRecord} from './protocol.js'
import {NetworkError, type Json, type Payload} from './types.js'

type Identity = {peerId: string; userId: string}
type Options = {signal: AbortSignal; replay?: boolean}
type Receiver = (peer: Identity) => void
type StreamReceiver = (stream: MediaStream, peer: Identity & {metadata?: Json}) => void
type Kind = 'request' | 'response' | 'message'
type Context = Identity & {signal: AbortSignal; metadata?: Json; kind: Kind; byteLength: number}
type Target = string | string[]
type Delivery = {target: Target; metadata?: Json}
type Packet = {name: string; kind: Kind; id?: string; metadata?: Json; rejected?: boolean}
type Pending = {name: string; resolve: (value: Payload) => void; reject: (error: unknown) => void}
type Link = {
  connection: RTCPeerConnection
  channel: RTCDataChannel
  life: AbortController
  ready: boolean
  timer: ReturnType<typeof setTimeout>
  pending: Map<string, Pending>
  audio: AudioSession
}

const utf8 = new TextEncoder()
const decoder = new TextDecoder('utf-8', {fatal: true})
const fragment = 16 * 1024
const maxHeader = 8192
const maxBody = chunkBytes
const offline = () => new NetworkError('disconnected', 'Peer channel unavailable')
const invalid = () => new NetworkError('invalid', 'Invalid peer frame')

// Ordered SCTP channel. One small JSON header followed by exactly size bytes.
// Synchronous writes prevent interleaving. A partial write invalidates the channel.
function write(link: Link, packet: Packet, value: Payload) {
  const channel = link.channel
  if (channel.readyState !== 'open') throw offline()
  const binary = asBytes(value)
  const bytes = binary ?? utf8.encode(JSON.stringify(value))
  const header = JSON.stringify({...packet, binary: !!binary, size: bytes.length})
  if (bytes.length > maxBody || utf8.encode(header).length > maxHeader) throw invalid()
  if (channel.bufferedAmount + bytes.length > 4 * 1024 ** 2) throw new NetworkError('busy', 'Peer queue is full')
  try {
    channel.send(header)
    for (let offset = 0; offset < bytes.length; offset += fragment) {
      channel.send(bytes.slice(offset, offset + fragment))
    }
  } catch {
    channel.close()
    throw offline()
  }
}

function reader(deliver: (header: Packet, payload: Payload, size: number) => void) {
  let header: (Packet & {binary: boolean}) | undefined
  let buffer: Uint8Array
  let offset = 0
  return (data: unknown) => {
    if (!header) {
      if (typeof data !== 'string' || data.length > maxHeader) throw invalid()
      const h = JSON.parse(data)
      if (!isRecord(h) || !integerIn(h.size, 0, maxBody) || typeof h.binary !== 'boolean' ||
        typeof h.name !== 'string' || !['request','response','message'].includes(String(h.kind)) ||
        (h.kind !== 'message' && (typeof h.id !== 'string' || h.id.length !== 36))) throw invalid()
      header = h as unknown as Packet & {binary: boolean}
      buffer = new Uint8Array(h.size)
      offset = 0
    } else {
      const part = data instanceof ArrayBuffer || data instanceof Uint8Array ? new Uint8Array(data) : null
      if (!part?.length || part.length > fragment || offset + part.length > buffer.length) throw invalid()
      buffer.set(part, offset)
      offset += part.length
    }
    if (offset === buffer.length) {
      const complete = header!
      header = undefined
      deliver(complete, complete.binary ? buffer : JSON.parse(decoder.decode(buffer)), offset)
    }
  }
}

export class Action {
  guard?: (context: Context) => boolean
  message?: (data: Payload, context: Context) => void
  handle?: (data: Payload, context: Context) => Promise<Payload>
  constructor(private transport: Transport, private name: string) {}
  onReceive(handler: NonNullable<Action['guard']>, _options: Options) { this.guard = handler }
  onMessage(handler: NonNullable<Action['message']>, _options: Options) { this.message = handler }
  onRequest(handler: NonNullable<Action['handle']>, _options: Options) { this.handle = handler }

  async send(data: Payload, {target, metadata, signal}: Delivery & Options) {
    assertActive(signal)
    for (const id of [target].flat()) write(this.transport.link(id), {name: this.name, metadata, kind: 'message'}, data)
  }

  async request(data: Payload, {target, metadata, signal, timeoutMs}: Options & {
    target: string; metadata?: Json; timeoutMs: number
  }) {
    const link = this.transport.link(target)
    const lifetime = AbortSignal.any([signal, link.life.signal, AbortSignal.timeout(timeoutMs)])
    assertActive(lifetime)
    const id = crypto.randomUUID()
    try {
      return await bounded(new Promise<Payload>((resolve, reject) => {
        link.pending.set(id, {name: this.name, resolve, reject})
        write(link, {name: this.name, metadata, kind: 'request', id}, data)
      }), lifetime)
    } finally {
      link.pending.delete(id)
    }
  }
}

export class Transport {
  readonly mesh: Mesh
  private links = new Map<string, Link>()
  private actions = new Map<string, Action>()
  private joined?: Receiver
  private departed?: Receiver
  private stream?: StreamReceiver
  private error?: (error: NetworkError) => void
  private probe = this.makeAction('ping')

  constructor(rtc?: typeof RTCPeerConnection) {
    this.mesh = new Mesh({
      rtc,
      onJoin: (id, pc) => this.attach(id, pc),
      onLeave: id => this.detach(id),
      onError: error => this.report(error)
    })
    this.probe.guard = ctx => ctx.byteLength <= 4
    this.probe.handle = async () => null
  }

  private report(error: unknown) {
    this.error?.(error instanceof NetworkError ? error : new NetworkError('disconnected', 'Transport operation failed', {cause: error}))
  }

  private attach(id: string, connection: RTCPeerConnection) {
    this.detach(id)
    const peer = {peerId: id, userId: id}
    const channel = connection.createDataChannel('peer-network-v1', {negotiated: true, id: 42})
    channel.binaryType = 'arraybuffer'
    const life = new AbortController()
    const drop = () => { if (this.links.get(id) === link) this.mesh.dropPeer(id) }
    const audio = new AudioSession(connection, this.mesh.me < id,
      data => write(link, {kind: 'message', name: 'media'}, data),
      (stream, metadata) => this.stream?.(stream, {...peer, metadata}), error => {
        // An outstanding offer cannot be replayed safely. Re-pair just this edge.
        this.report(error)
        drop()
      })
    const link: Link = {connection, channel, audio, life, pending: new Map(), ready: false, timer: setTimeout(drop, 10000)}
    this.links.set(id, link)
    const read = reader((header, data, size) => {
      void this.receive(link, peer, header, data, size).catch(error => this.report(error))
    })
    channel.onmessage = event => {
      if (life.signal.aborted) return
      try { read(event.data) } catch { this.report(invalid()); drop() }
    }
    channel.onclose = drop
    channel.onerror = drop
    const open = () => {
      if (link.ready || life.signal.aborted) return
      clearTimeout(link.timer)
      link.ready = true
      this.joined?.(peer)
    }
    channel.onopen = open
    if (channel.readyState === 'open') open()
  }

  private async receive(link: Link, peer: Identity, h: Packet, data: Payload, byteLength: number) {
    if (h.name === 'media' && h.kind === 'message') return link.audio.receive(data)
    const action = this.actions.get(h.name)
    if (!action) throw invalid()
    const context: Context = {...peer, kind: h.kind, metadata: h.metadata, byteLength, signal: link.life.signal}
    const allowed = action.guard?.(context)
    if (h.kind === 'response') {
      const pending = link.pending.get(h.id!)
      if (pending?.name !== h.name) return
      if (!allowed || h.rejected) pending.reject({kind: 'rejected'})
      else pending.resolve(data)
    } else if (h.kind === 'message') {
      if (allowed) action.message?.(data, context)
    } else {
      let result: Payload = null
      let rejected = !allowed || !action.handle
      if (!rejected) {
        try { result = await action.handle!(data, context) } catch { rejected = true }
      }
      if (!context.signal.aborted) write(link, {name: h.name, id: h.id, kind: 'response', rejected}, result)
    }
  }

  private detach(id: string) {
    const link = this.links.get(id)
    if (!link) return
    this.links.delete(id)
    clearTimeout(link.timer)
    link.channel.onopen = link.channel.onmessage = link.channel.onerror = link.channel.onclose = null
    link.audio.close()
    if (link.ready) this.departed?.({peerId: id, userId: id})
    link.life.abort()
    link.pending.clear()
    link.channel.close()
  }

  link(id: string) {
    const link = this.links.get(id)
    if (!link?.ready) throw offline()
    return link
  }

  makeAction(name: string) {
    const action = new Action(this, name)
    this.actions.set(name, action)
    return action
  }
  onPeerJoin(handler: Receiver, _options: Options) { this.joined = handler }
  onPeerLeave(handler: Receiver, _options: Options) { this.departed = handler }
  onPeerStream(handler: StreamReceiver, _options: Options) { this.stream = handler }
  onError(handler: (error: NetworkError) => void, _options: Options) { this.error = handler }
  getPeers() { return Object.fromEntries(this.links) }
  async ping(target: string) {
    const start = performance.now()
    await this.probe.request(null, {target, timeoutMs: 10000, signal: this.link(target).life.signal})
    return performance.now() - start
  }
  async addStream(stream: MediaStream, {target, metadata}: Delivery) {
    await Promise.all([target].flat().map(id => this.link(id).audio.add(stream, metadata)))
  }
  removeStream(stream: MediaStream, {target}: Delivery) {
    for (const id of [target].flat()) this.links.get(id)?.audio.remove(stream)
  }
  leave() {
    this.mesh.close()
    for (const id of this.links.keys()) this.detach(id)
    this.actions.clear()
  }
}
