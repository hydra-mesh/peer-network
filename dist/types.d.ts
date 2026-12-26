export type Json = null | boolean | number | string | Json[] | {
    [key: string]: Json;
};
export type Payload = Json | ArrayBuffer | Uint8Array;
export type Unsubscribe = () => void;
export interface JoinOptions {
    roomId: string;
    secret: string;
    signallingUrls?: readonly string[];
    iceServers?: RTCIceServer[];
    rtcPolyfill?: typeof RTCPeerConnection;
    waitForPeerMs?: number;
    signal?: AbortSignal;
}
export type PeerState = 'connected' | 'reconnecting' | 'left';
export interface Peer {
    peerId: string;
    userId: string;
    state: PeerState;
}
export interface PeerEvent {
    type: 'joined' | 'left' | 'reconnecting' | 'reconnected';
    peer: Peer;
}
export interface SendOptions {
    target?: string | readonly string[];
    signal?: AbortSignal;
}
export interface RequestOptions {
    target: string;
    signal?: AbortSignal;
    timeoutMs?: number;
}
export interface Message<T extends Payload = Payload> {
    peerId: string;
    userId: string;
    topic: string;
    data: T;
}
export interface Request<T extends Payload = Payload> extends Message<T> {
    signal: AbortSignal;
}
export interface FileSource {
    name: string;
    size: number;
    /** Return exactly length bytes. Release any caller-owned I/O on interruption. */
    read(offset: number, length: number): Uint8Array | Promise<Uint8Array>;
}
export interface TransferOffer {
    /** The sender permits the sink to supply a previously staged prefix. */
    canResume?: boolean;
    peerId: string;
    id: string;
    name: string;
    size: number;
}
export interface TransferSink {
    /** Existing immutable prefix of staged output. Only valid when canResume is true. */
    prefix?: Pick<FileSource, 'size' | 'read'>;
    /** Stage the next chunk at the given byte offset. */
    write(chunk: Uint8Array, offset: number): void | Promise<void>;
    /** Publish verified data. A lost acknowledgement can still leave the sender uncertain. */
    close(): void | Promise<void>;
    /** Discard staging on interruption or failed publication. */
    abort?(error: Error): void | Promise<void>;
}
export interface TransferOptions {
    /** Permit a receiver with staged data to request only the remaining bytes. */
    resume?: boolean;
    target: string;
    signal?: AbortSignal;
    /** Report acknowledged bytes. Thrown errors or rejected promises interrupt the transfer. */
    onProgress?(bytes: number, total: number): void;
}
export interface AudioFrame {
    data: Uint8Array;
    /** Capture time in milliseconds according to the sender's clock. */
    timestamp: number;
    sampleRate: number;
    channels: number;
}
export interface ReceivedAudioFrame extends AudioFrame {
    peerId: string;
    userId: string;
}
export interface ReceivedAudioStream {
    peerId: string;
    userId: string;
    stream: MediaStream;
    metadata?: Json;
}
export interface NetworkStats {
    route: 'direct' | 'relay' | 'unknown';
    rttMs: number | null;
    state: PeerState;
    /** Application bytes currently reserved for outgoing messages and requests. */
    queuedBytes: number;
}
export interface ProbeOptions {
    bytes?: number;
    signal?: AbortSignal;
    /** Report acknowledged bytes. Thrown errors or rejected promises interrupt the transfer. */
    onProgress?(bytes: number, total: number): void;
}
export interface ProbeResult {
    bytes: number;
    elapsedMs: number;
    mbps: number;
    rttMs: number;
}
export type ErrorCode = 'invalid' | 'closed' | 'unsupported' | 'busy' | 'authentication' | 'signalling' | 'disconnected' | 'timeout' | 'aborted' | 'indeterminate' | 'rejected' | 'transfer-interrupted';
export declare class NetworkError extends Error {
    readonly code: ErrorCode;
    constructor(code: ErrorCode, message: string, options?: ErrorOptions);
}
