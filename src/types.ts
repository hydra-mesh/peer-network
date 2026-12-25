export type Json = null | boolean | number | string | Json[] | {[key: string]: Json}
export type Payload = Json | ArrayBuffer | Uint8Array
export type Unsubscribe = () => void

export interface JoinOptions {
  roomId: string
  secret: string
  signallingUrls?: readonly string[]
  iceServers?: RTCIceServer[]
  rtcPolyfill?: typeof RTCPeerConnection
  waitForPeerMs?: number
  signal?: AbortSignal
}

export type PeerState = 'connected' | 'reconnecting' | 'left'
export interface Peer {
  peerId: string
  userId: string
  state: PeerState
}
export interface PeerEvent {
  type: 'joined' | 'left' | 'reconnecting' | 'reconnected'
  peer: Peer
}

export interface SendOptions {
  target?: string | readonly string[]
  signal?: AbortSignal
}
export interface RequestOptions {
  target: string
  signal?: AbortSignal
  timeoutMs?: number
}
export interface Message<T extends Payload = Payload> {
  peerId: string
  userId: string
  topic: string
  data: T
}
export interface Request<T extends Payload = Payload> extends Message<T> {
  signal: AbortSignal
}

export interface FileSource {
  name: string
  size: number
  read(offset: number, length: number): Uint8Array | Promise<Uint8Array>
}
export interface TransferOffer {
  peerId: string
  id: string
  name: string
  size: number
}
export interface TransferSink {
  write(chunk: Uint8Array, offset: number): void | Promise<void>
  close(): void | Promise<void>
  abort?(error: Error): void | Promise<void>
}
export interface TransferOptions {
  target: string
  signal?: AbortSignal
  onProgress?(bytes: number, total: number): void
}
export interface AudioFrame {
  data: Uint8Array
  /** Capture time in milliseconds according to the sender's clock. */
  timestamp: number
  sampleRate: number
  channels: number
}
export interface ReceivedAudioFrame extends AudioFrame {
  peerId: string
  userId: string
}
export interface ReceivedAudioStream {
  peerId: string
  userId: string
  stream: MediaStream
  metadata?: Json
}
export interface NetworkStats {
  route: 'direct' | 'relay' | 'unknown'
  rttMs: number | null
  state: PeerState
  /** Application bytes currently reserved for outgoing messages and requests. */
  queuedBytes: number
}
export interface ProbeOptions {
  bytes?: number
  signal?: AbortSignal
  onProgress?(bytes: number, total: number): void
}
export interface ProbeResult {
  bytes: number
  elapsedMs: number
  mbps: number
  rttMs: number
}
export type ErrorCode = 'invalid' | 'closed' | 'unsupported' | 'busy' |
  'authentication' | 'signalling' | 'disconnected' | 'timeout' | 'aborted' |
  'indeterminate' | 'rejected' | 'transfer-interrupted'

export class NetworkError extends Error {
  constructor(public readonly code: ErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'NetworkError'
  }
}
