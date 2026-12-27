import {Transport} from './transport.js'
import {
  asBytes, assertActive, assertTopic, bounded, expectSize, integerIn,
  isRecord, isTopic, maxMessageBytes, maxProbeBytes, receivedPayload
} from './protocol.js'
import {assertCallback, assertOptions, assertPeerId} from './validation.js'
import {Transfers} from './transfer.js'
import {
  NetworkError, type AudioFrame, type FileSource, type JoinOptions, type Json,
  type Message, type NetworkStats, type Payload, type Peer, type PeerEvent,
  type ProbeOptions, type ProbeResult, type ReceivedAudioFrame, type ReceivedAudioStream,
  type Request, type RequestOptions, type SendOptions, type TransferOffer, type TransferOptions,
  type TransferSink, type Unsubscribe
} from './types.js'

export * from './types.js'

export interface Room {
  /** Return a URL fragment. Keep this endpoint open until paired. */
  createInvitation(): Promise<string>
  /** Accept a fragment or URL and return the answer fragment. */
  acceptInvitation(invitation: string): Promise<string>
  /** Apply an answer. Wait for onPeer before sending. */
  acceptAnswer(answer: string): Promise<void>
  /** Cancel unfinished manual attempts without disconnecting active peers. */
  cancelPairing(): void
  readonly peerId: string
  readonly userId: string
  readonly peers: readonly Peer[]
  /** Observe presence changes until unsubscribed or the room closes. */
  onPeer(listener: (event: PeerEvent) => void): Unsubscribe
  /** Observe transport and listener errors. */
  onError(listener: (error: NetworkError) => void): Unsubscribe
  /** Receive admitted messages from remote peers. */
  onMessage(listener: (message: Message) => void): Unsubscribe
  /** Submit locally to connected recipients without waiting for delivery. */
  send(topic: string, data: Payload, options?: SendOptions): Promise<void>
  /** Register one handler for a topic and return its unsubscribe function. */
  handleRequest(topic: string, handler: (request: Request) => Payload | Promise<Payload>): Unsubscribe
  /** Await one reply. A disrupted request may already have executed. */
  request<T extends Payload = Payload>(topic: string, data: Payload, options: RequestOptions): Promise<T>
  /** Accept incoming offers with a staged sink, or decline by returning undefined. */
  onTransfer(accept: (offer: TransferOffer) => TransferSink | undefined | Promise<TransferSink | undefined>): Unsubscribe
  /** Send from offset zero by default, optionally reusing a staged prefix. Await verified completion. */
  sendFile(source: FileSource, options: TransferOptions): Promise<void>
  /** Receive timestamped PCM16 frames. */
  onAudioFrame(listener: (frame: ReceivedAudioFrame) => void): Unsubscribe
  /** Submit one PCM16 frame to connected recipients. */
  sendAudioFrame(frame: AudioFrame, options?: SendOptions): Promise<void>
  /** Observe remote WebRTC audio streams. */
  onAudioStream(listener: (stream: ReceivedAudioStream) => void): Unsubscribe
  /** Publish to current connections. Unsubscribe to detach, then stop your own track. */
  addAudioTrack(track: MediaStreamTrack, options?: Omit<SendOptions, 'signal'> & {metadata?: Json}): Promise<Unsubscribe>
  /** Measure application round-trip time in milliseconds. */
  ping(peerId: string): Promise<number>
  /** Read route, reported RTT and local queue usage. */
  stats(peerId: string): Promise<NetworkStats>
  /** Measure verified application goodput with a bounded transfer. */
  probe(peerId: string, options?: ProbeOptions): Promise<ProbeResult>
  /** Release this endpoint and its subscriptions before joining again. */
  leave(): Promise<void>
}

const maxQueuedBytes = 2 * 1024 ** 2
const maxAudioBytes = 4096
const maxActions = 64
const defaultDeadline = 10_000
const validFrame = (data: Uint8Array, timestamp: unknown, sampleRate: unknown, channels: unknown): boolean =>
  typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp >= 0 &&
  integerIn(sampleRate, 8000, 192000) && integerIn(channels, 1, 8) &&
  data.length > 0 && data.length <= maxAudioBytes && data.length % (2 * channels) === 0

class Listeners<T> {
  private listeners = new Map<(value: T) => void, symbol>()
  private closed = false
  constructor(private readonly onError: (error: unknown) => void) {}

  subscribe(listener: (value: T) => void): Unsubscribe {
    assertCallback(listener)
    if (this.closed) return () => {}
    // Repeated subscriptions share a registration until it is removed.
    const token = this.listeners.get(listener) ?? Symbol()
    this.listeners.set(listener, token)
    return () => {
      if (this.listeners.get(listener) === token) this.listeners.delete(listener)
    }
  }

  emit(value: T) {
    // A listener that resubscribes must wait for the next event.
    for (const [listener, token] of [...this.listeners]) {
      if (this.listeners.get(listener) !== token) continue
      try {
        void Promise.resolve(listener(value)).catch(this.onError)
      } catch (error) {
        this.onError(error)
      }
    }
  }

  clear() {
    this.closed = true
    this.listeners.clear()
  }
}

function toSendError(error: unknown, signal: AbortSignal): Error {
  if (signal.aborted) assertActive(signal)
  if (error instanceof NetworkError) return error
  if (isRecord(error) && error.kind === 'timeout') return new NetworkError('timeout', 'Send timed out')
  return new NetworkError('disconnected', 'Send did not complete locally')
}

function toRequestError(error: unknown): NetworkError {
  // The buffer guard runs before the first channel.send. No bytes left this peer.
  if (error instanceof NetworkError && error.code === 'busy') return error
  if (isRecord(error) && error.kind === 'rejected') return new NetworkError('rejected', 'Remote request rejected')
  return new NetworkError('indeterminate', 'Request completion is unknown. The remote handler may have run.')
}

type ObservedPeer = {tracks: WeakSet<MediaStreamTrack>; peer: Peer; detach: () => void}

class WebRtcRoom implements Room {
  private readonly lifetime = new AbortController()
  private readonly observed = new Map<string, ObservedPeer>()
  private readonly recent = new Map<string, number>()
  private readonly requests = new Map<string, (request: Request) => Payload | Promise<Payload>>()
  private readonly errors = new Listeners<NetworkError>(() => {})
  private readonly peersChanged = new Listeners<PeerEvent>(() => this.listenerError())
  private readonly messages = new Listeners<Message>(() => this.listenerError())
  private readonly audioFrames = new Listeners<ReceivedAudioFrame>(() => this.listenerError())
  private readonly audioStreams = new Listeners<ReceivedAudioStream>(() => this.listenerError())
  private readonly messagesAction
  private readonly rpc
  private readonly cancelRpc
  private readonly audio
  private readonly transfers: Transfers
  private readonly monitors = new Map<string, Promise<ProbeResult>>()
  private bytesQueued = 0
  private actionsQueued = 0
  private handling = 0
  private closing?: Promise<void>

  constructor(
    private readonly transport: Transport,
    readonly peerId: string,
    readonly userId: string,
  ) {
    const {signal} = this.lifetime
    this.messagesAction = transport.makeAction('hn-message')
    this.rpc = transport.makeAction('hn-request')
    this.cancelRpc = transport.makeAction('hn-cancel')
    this.audio = transport.makeAction('hn-audio')
    this.transfers = new Transfers(transport.makeAction('hn-transfer'), signal)

    this.messagesAction.onReceive(({byteLength, metadata}) => byteLength <= maxMessageBytes &&
      isRecord(metadata) && isTopic(metadata.topic), {signal})
    this.messagesAction.onMessage((data, {metadata, peerId, userId}) => {
      if (isRecord(metadata) && isTopic(metadata.topic)) {
        this.messages.emit({peerId, userId, topic: metadata.topic, data: receivedPayload(data)})
      }
    }, {signal})

    // At most one entry per active, explicitly cancellable handler.
    const cancellations = new Map<string, AbortController>()
    this.cancelRpc.onReceive(({byteLength}) => byteLength <= 64, {signal})
    this.cancelRpc.onMessage((id, {peerId}) => {
      if (typeof id === 'string') cancellations.get(peerId + ':' + id)?.abort()
    }, {signal})

    this.rpc.onReceive(({byteLength, metadata, kind}) => byteLength <= maxMessageBytes &&
      (kind === 'response' || (isRecord(metadata) && isTopic(metadata.topic) && this.requests.has(metadata.topic))), {signal})
    this.rpc.onRequest(async (data, {metadata, peerId, userId, signal}) => {
      const topic = isRecord(metadata) && isTopic(metadata.topic) ? metadata.topic : ''
      const handler = this.requests.get(topic)
      if (!handler || this.handling >= 16) throw new NetworkError('rejected', 'Request handler unavailable')
      const {timeoutMs, cancelId} = isRecord(metadata) ? metadata : {}
      const deadline = integerIn(timeoutMs, 1, 60_000) ? timeoutMs : 60_000
      const expires = performance.now() + deadline
      const signals = [signal, this.lifetime.signal, AbortSignal.timeout(deadline)]
      const key = typeof cancelId === 'string' && cancelId.length === 36 ? peerId + ':' + cancelId : undefined
      if (key) {
        if (cancellations.has(key)) throw new NetworkError('rejected', 'Duplicate request')
        const controller = new AbortController()
        cancellations.set(key, controller)
        signals.push(controller.signal)
      }
      this.handling++
      try {
        const handlerSignal = AbortSignal.any(signals)
        const response = await bounded(Promise.resolve(handler({
          peerId, userId, topic, data: receivedPayload(data), signal: handlerSignal
        })), handlerSignal)
        assertActive(handlerSignal)
        if (performance.now() >= expires) throw new NetworkError('timeout', 'Handler deadline elapsed')
        expectSize(response)
        return response
      } catch {
        throw new NetworkError('rejected', 'Remote handler rejected the request')
      } finally {
        if (key) cancellations.delete(key)
        this.handling--
      }
    }, {signal})

    this.audio.onReceive(({byteLength}) => byteLength > 0 && byteLength <= maxAudioBytes, {signal})
    this.audio.onMessage((payload, {metadata, peerId, userId}) => {
      const data = asBytes(payload)
      if (!data || !isRecord(metadata)) return
      const {timestamp, sampleRate, channels} = metadata
      if (typeof timestamp === 'number' && typeof sampleRate === 'number' && typeof channels === 'number' &&
        validFrame(data, timestamp, sampleRate, channels)) {
        this.audioFrames.emit({peerId, userId, data, timestamp, sampleRate, channels})
      }
    }, {signal})

    transport.onPeerStream((stream, {peerId, userId, metadata}) => {
      if (stream.getAudioTracks().length) this.audioStreams.emit({stream, peerId, userId, metadata})
    }, {signal})
    transport.onPeerJoin(({peerId, userId}) => this.observe(peerId, userId), {signal, replay: true})
    transport.onPeerLeave(({peerId}) => this.depart(peerId), {signal})
    transport.onError(error => this.errors.emit(error), {signal})
  }

  createInvitation() { return this.transport.mesh.createInvitation() }
  acceptInvitation(value: string) { return this.transport.mesh.acceptInvitation(value) }
  acceptAnswer(value: string) { return this.transport.mesh.acceptAnswer(value) }
  cancelPairing() { this.transport.mesh.cancelPairing() }

  private listenerError() {
    this.errors.emit(new NetworkError('rejected', 'An application listener failed'))
  }

  private observe(peerId: string, userId: string) {
    const previous = this.observed.get(peerId)
    previous?.detach()
    const connection = this.transport.getPeers()[peerId]?.connection
    const peer: Peer = {peerId, userId, state: 'connected'}
    const observeState = () => {
      const ice = connection?.iceConnectionState
      const state = connection?.connectionState
      if (ice === 'disconnected' || ice === 'failed' || state === 'disconnected' || state === 'failed') {
        if (peer.state !== 'reconnecting') {
          peer.state = 'reconnecting'
          this.peersChanged.emit({type: 'reconnecting', peer: {...peer}})
        }
      } else if (peer.state === 'reconnecting' &&
        (ice === 'connected' || ice === 'completed' || state === 'connected')) {
        peer.state = 'connected'
        this.peersChanged.emit({type: 'reconnected', peer: {...peer}})
      }
    }
    const detach = () => {
      connection?.removeEventListener('iceconnectionstatechange', observeState)
      connection?.removeEventListener('connectionstatechange', observeState)
    }
    this.observed.set(peerId, {tracks: new WeakSet(), peer, detach})
    connection?.addEventListener('iceconnectionstatechange', observeState)
    connection?.addEventListener('connectionstatechange', observeState)
    const lastSeen = this.recent.get(peerId)
    this.recent.delete(peerId)
    this.peersChanged.emit({type: lastSeen && Date.now() - lastSeen <= 120_000 ? 'reconnected' : 'joined', peer: {...peer}})
  }

  private depart(peerId: string) {
    const member = this.observed.get(peerId)
    if (!member) return
    member.detach()
    this.observed.delete(peerId)
    this.transfers.disconnect(peerId)
    if (this.recent.size >= 32) {
      const oldest = this.recent.keys().next()
      if (!oldest.done) this.recent.delete(oldest.value)
    }
    this.recent.set(peerId, Date.now())
    this.peersChanged.emit({type: 'left', peer: {...member.peer, state: 'left'}})
  }

  get peers(): readonly Peer[] {
    return [...this.observed.values()].map(({peer}) => ({...peer}))
  }

  onPeer(listener: (event: PeerEvent) => void) { return this.peersChanged.subscribe(listener) }
  onError(listener: (error: NetworkError) => void) { return this.errors.subscribe(listener) }
  onMessage(listener: (message: Message) => void) { return this.messages.subscribe(listener) }
  onAudioFrame(listener: (frame: ReceivedAudioFrame) => void) { return this.audioFrames.subscribe(listener) }
  onAudioStream(listener: (stream: ReceivedAudioStream) => void) { return this.audioStreams.subscribe(listener) }

  handleRequest(topic: string, handler: (request: Request) => Payload | Promise<Payload>): Unsubscribe {
    assertTopic(topic)
    assertCallback(handler)
    if (this.lifetime.signal.aborted) throw new NetworkError('closed', 'Room is closed')
    if (this.requests.has(topic) || this.requests.size >= 128) {
      throw new NetworkError('busy', 'Request handler already registered or handler limit reached')
    }
    const registration = (request: Request) => handler(request)
    this.requests.set(topic, registration)
    return () => {
      if (this.requests.get(topic) === registration) this.requests.delete(topic)
    }
  }

  private signal(signal?: AbortSignal, timeoutMs = defaultDeadline) {
    if (this.lifetime.signal.aborted) throw new NetworkError('closed', 'Room is closed')
    return AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])])
  }

  // Action.send writes synchronously. Action.request owns the response timer
  // and combines this signal with the link lifetime. Avoid a second deadline
  // and its pending browser task on each message, PCM frame and RPC.
  private deliverySignal(signal?: AbortSignal) {
    const lifetime = this.lifetime.signal
    if (lifetime.aborted) throw new NetworkError('closed', 'Room is closed')
    return signal ? AbortSignal.any([lifetime, signal]) : lifetime
  }

  private target(target?: SendOptions['target']): string | string[] {
    if (this.lifetime.signal.aborted) throw new NetworkError('closed', 'Room is closed')
    if (target !== undefined && typeof target !== 'string' && !Array.isArray(target)) {
      throw new NetworkError('invalid', 'Expected a peer ID or array of peer IDs')
    }
    const connected = () => this.peers.filter(peer => peer.state === 'connected').map(peer => peer.peerId)
    const ids = typeof target === 'string' ? [target] : [...new Set(target ?? connected())]
    ids.forEach(assertPeerId)
    for (const id of ids) {
      if (this.observed.get(id)?.peer.state !== 'connected') {
        throw new NetworkError('disconnected', 'A target peer is not connected')
      }
    }
    return typeof target === 'string' ? target : ids
  }

  private async queue<T>(bytes: number, send: () => Promise<T>): Promise<T> {
    if (this.actionsQueued >= maxActions || this.bytesQueued + bytes > maxQueuedBytes) {
      throw new NetworkError('busy', 'Outgoing room queue is full')
    }
    this.actionsQueued++
    this.bytesQueued += bytes
    try {
      return await send()
    } finally {
      this.actionsQueued--
      this.bytesQueued -= bytes
    }
  }

  async send(topic: string, data: Payload, options: SendOptions = {}): Promise<void> {
    assertTopic(topic)
    assertOptions(options)
    const target = this.target(options.target)
    const size = expectSize(data)
    await this.queue(size, async () => {
      const signal = this.deliverySignal(options.signal)
      assertActive(signal)
      try {
        await this.messagesAction.send(data, {target, signal, metadata: {topic}})
      } catch (error) {
        throw toSendError(error, signal)
      }
    })
  }

  async request<T extends Payload = Payload>(topic: string, data: Payload, options: RequestOptions): Promise<T> {
    assertTopic(topic)
    assertOptions(options)
    const {timeoutMs = defaultDeadline} = options
    if (!integerIn(timeoutMs, 1, 60_000)) throw new NetworkError('invalid', 'Invalid request deadline')
    const target = options.target
    assertPeerId(target)
    this.target(target)
    return this.queue(expectSize(data), async () => {
      const expires = performance.now() + timeoutMs
      const signal = this.deliverySignal(options.signal)
      assertActive(signal)
      const cancelId = options.signal ? crypto.randomUUID() : undefined
      const metadata: Record<string, Json> = {topic, timeoutMs}
      if (cancelId) metadata.cancelId = cancelId
      try {
        const response = await this.rpc.request(data, {target, signal, timeoutMs, metadata})
        // A queued reply can run before a delayed timeout task on a busy tab.
        if (signal.aborted || performance.now() >= expires) throw toRequestError(undefined)
        return receivedPayload(response) as T
      } catch (error) {
        if (cancelId && options.signal?.aborted && !this.lifetime.signal.aborted) {
          void this.cancelRpc.send(cancelId, {target, signal: this.signal(undefined, 2000)}).catch(() => {})
        }
        throw toRequestError(signal.aborted || performance.now() >= expires ? undefined : error)
      }
    })
  }

  onTransfer(accept: Parameters<Room['onTransfer']>[0]): Unsubscribe {
    return this.transfers.onTransfer(accept)
  }

  async sendFile(source: FileSource, options: TransferOptions): Promise<void> {
    if (this.lifetime.signal.aborted) throw new NetworkError('closed', 'Room is closed')
    assertOptions(options)
    assertPeerId(options.target)
    this.target(options.target)
    await this.transfers.send(source, options)
  }

  async sendAudioFrame(frame: AudioFrame, options: SendOptions = {}): Promise<void> {
    assertOptions(options)
    if (!isRecord(frame)) throw new NetworkError('invalid', 'Expected a PCM16 frame')
    const {data, timestamp, sampleRate, channels} = frame
    if (!(data instanceof Uint8Array) || !validFrame(data, timestamp, sampleRate, channels)) {
      throw new NetworkError('invalid', 'Invalid PCM16 audio frame')
    }
    const target = this.target(options.target)
    await this.queue(data.byteLength, async () => {
      const signal = this.deliverySignal(options.signal)
      assertActive(signal)
      try {
        await this.audio.send(data, {target, signal, metadata: {timestamp, sampleRate, channels}})
      } catch (error) {
        throw toSendError(error, signal)
      }
    })
  }

  async addAudioTrack(
    track: MediaStreamTrack, options: Omit<SendOptions, 'signal'> & {metadata?: Json} = {}
  ): Promise<Unsubscribe> {
    if (this.lifetime.signal.aborted) throw new NetworkError('closed', 'Room is closed')
    if (typeof MediaStream === 'undefined') throw new NetworkError('unsupported', 'MediaStream is unavailable')
    assertOptions(options)
    if (!track || track.kind !== 'audio' || track.readyState !== 'live') throw new NetworkError('invalid', 'Expected a live audio track')
    if (options.metadata !== undefined) expectSize(options.metadata, 4096)
    const target = this.target(options.target)
    const recipients = typeof target === 'string' ? [target] : target
    // A returning ID can have a new sender for the very same caller-owned track.
    const sessions = recipients.map(id => ({id, tracks: this.observed.get(id)!.tracks}))
    if (sessions.some(({tracks}) => tracks.has(track))) {
      throw new NetworkError('busy', 'Track is already shared with a target peer')
    }
    let stream: MediaStream
    try {
      stream = new MediaStream([track])
    } catch {
      throw new NetworkError('invalid', 'Expected an audio MediaStreamTrack')
    }
    for (const {tracks} of sessions) tracks.add(track)
    let removed = false
    const remove = () => {
      if (removed || this.lifetime.signal.aborted) return
      removed = true
      for (const {tracks} of sessions) tracks.delete(track)
      const current = sessions.filter(({id, tracks}) => this.observed.get(id)?.tracks === tracks).map(({id}) => id)
      if (current.length) this.transport.removeStream(stream, {target: current})
    }
    try {
      await bounded(this.transport.addStream(stream, {target, metadata: options.metadata}), this.signal())
      return remove
    } catch (error) {
      remove()
      throw error
    }
  }

  async ping(peerId: string): Promise<number> {
    assertPeerId(peerId)
    const signal = this.signal()
    this.target(peerId)
    return this.queue(0, async () => {
      try {
        return await bounded(this.transport.ping(peerId), signal)
      } catch (error) {
        throw toSendError(error, signal)
      }
    })
  }

  async stats(peerId: string): Promise<NetworkStats> {
    assertPeerId(peerId)
    const peer = this.observed.get(peerId)?.peer
    const snapshot: NetworkStats = {
      route: 'unknown', rttMs: null, state: peer?.state ?? 'left', queuedBytes: this.bytesQueued
    }
    const connection = this.transport.getPeers()[peerId]?.connection
    if (!connection) return snapshot
    try {
      const reports = await bounded(connection.getStats(), this.signal(undefined, 2000))
      let selected: string | undefined
      reports.forEach(report => {
        if (report.type === 'transport' && report.selectedCandidatePairId) selected = report.selectedCandidatePairId
      })
      const pair = selected ? reports.get(selected) : undefined
      const local = pair && reports.get(pair.localCandidateId)
      const remote = pair && reports.get(pair.remoteCandidateId)
      if (local?.candidateType === 'relay' || remote?.candidateType === 'relay') snapshot.route = 'relay'
      else if (local?.candidateType && remote?.candidateType) snapshot.route = 'direct'
      if (typeof pair?.currentRoundTripTime === 'number') snapshot.rttMs = pair.currentRoundTripTime * 1000
    } catch {
      // Some runtimes omit candidate-pair statistics.
    }
    return snapshot
  }

  async probe(peerId: string, options: ProbeOptions = {}): Promise<ProbeResult> {
    assertPeerId(peerId)
    assertOptions(options)
    const {bytes: size = 1024 * 1024} = options
    if (!integerIn(size, 1, maxProbeBytes)) throw new NetworkError('invalid', 'Invalid probe size')
    if (this.monitors.has(peerId) || this.monitors.size >= 2) throw new NetworkError('busy', 'Probe limit reached')
    const signal = this.signal(options.signal, 60_000)
    const run = async () => {
      assertActive(signal)
      const rttMs = await bounded(this.ping(peerId), signal)
      const start = performance.now()
      await this.transfers.send({
        name: 'probe', size,
        read: (_offset, length) => new Uint8Array(length)
      }, {target: peerId, signal, onProgress: options.onProgress}, true)
      const elapsedMs = Math.max(performance.now() - start, 0.001)
      return {bytes: size, elapsedMs, mbps: size * 8 / (1000 * elapsedMs), rttMs}
    }
    const task = run()
    this.monitors.set(peerId, task)
    try {
      return await task
    } finally {
      this.monitors.delete(peerId)
    }
  }

  leave(): Promise<void> {
    if (this.closing) return this.closing
    // Aborting a handler synchronously invokes application listeners, including leave().
    let settle!: (shutdown: Promise<void>) => void
    this.closing = new Promise(resolve => { settle = resolve })
    settle(this.close())
    return this.closing
  }

  private async close() {
    this.lifetime.abort()
    for (const {detach} of this.observed.values()) detach()
    this.observed.clear()
    this.recent.clear()
    this.requests.clear()
    this.errors.clear()
    this.peersChanged.clear()
    this.messages.clear()
    this.audioFrames.clear()
    this.audioStreams.clear()
    this.transfers.close()
    this.monitors.clear()
    this.transport.leave()
  }
}


/** Create an isolated local endpoint. No network discovery or permissions on import. */
export function connect(options: JoinOptions = {}): Room {
  assertOptions(options)
  if (Object.keys(options).some(key => key !== 'rtc') ||
    (options.rtc !== undefined && typeof options.rtc !== 'function')) {
    throw new NetworkError('invalid', 'Expected only an optional WebRTC constructor')
  }
  if (!options.rtc && typeof RTCPeerConnection === 'undefined') {
    throw new NetworkError('unsupported', 'WebRTC is unavailable')
  }
  const transport = new Transport(options.rtc)
  return new WebRtcRoom(transport, transport.mesh.me, transport.mesh.me)
}
