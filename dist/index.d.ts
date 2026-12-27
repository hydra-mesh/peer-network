import { NetworkError, type AudioFrame, type FileSource, type JoinOptions, type Json, type Message, type NetworkStats, type Payload, type Peer, type PeerEvent, type ProbeOptions, type ProbeResult, type ReceivedAudioFrame, type ReceivedAudioStream, type Request, type RequestOptions, type SendOptions, type TransferOffer, type TransferOptions, type TransferSink, type Unsubscribe } from './types.js';
export * from './types.js';
export interface Room {
    /** Return a URL fragment. Keep this endpoint open until paired. */
    createInvitation(): Promise<string>;
    /** Accept a fragment or URL and return the answer fragment. */
    acceptInvitation(invitation: string): Promise<string>;
    /** Apply an answer. Wait for onPeer before sending. */
    acceptAnswer(answer: string): Promise<void>;
    /** Cancel unfinished manual attempts without disconnecting active peers. */
    cancelPairing(): void;
    readonly peerId: string;
    readonly userId: string;
    readonly peers: readonly Peer[];
    /** Observe presence changes until unsubscribed or the room closes. */
    onPeer(listener: (event: PeerEvent) => void): Unsubscribe;
    /** Observe transport and listener errors. */
    onError(listener: (error: NetworkError) => void): Unsubscribe;
    /** Receive admitted messages from remote peers. */
    onMessage(listener: (message: Message) => void): Unsubscribe;
    /** Submit locally to connected recipients without waiting for delivery. */
    send(topic: string, data: Payload, options?: SendOptions): Promise<void>;
    /** Register one handler for a topic and return its unsubscribe function. */
    handleRequest(topic: string, handler: (request: Request) => Payload | Promise<Payload>): Unsubscribe;
    /** Await one reply. A disrupted request may already have executed. */
    request<T extends Payload = Payload>(topic: string, data: Payload, options: RequestOptions): Promise<T>;
    /** Accept incoming offers with a staged sink, or decline by returning undefined. */
    onTransfer(accept: (offer: TransferOffer) => TransferSink | undefined | Promise<TransferSink | undefined>): Unsubscribe;
    /** Send from offset zero by default, optionally reusing a staged prefix. Await verified completion. */
    sendFile(source: FileSource, options: TransferOptions): Promise<void>;
    /** Receive timestamped PCM16 frames. */
    onAudioFrame(listener: (frame: ReceivedAudioFrame) => void): Unsubscribe;
    /** Submit one PCM16 frame to connected recipients. */
    sendAudioFrame(frame: AudioFrame, options?: SendOptions): Promise<void>;
    /** Observe remote WebRTC audio streams. */
    onAudioStream(listener: (stream: ReceivedAudioStream) => void): Unsubscribe;
    /** Publish to current connections. Unsubscribe to detach, then stop your own track. */
    addAudioTrack(track: MediaStreamTrack, options?: Omit<SendOptions, 'signal'> & {
        metadata?: Json;
    }): Promise<Unsubscribe>;
    /** Measure application round-trip time in milliseconds. */
    ping(peerId: string): Promise<number>;
    /** Read route, reported RTT and local queue usage. */
    stats(peerId: string): Promise<NetworkStats>;
    /** Measure verified application goodput with a bounded transfer. */
    probe(peerId: string, options?: ProbeOptions): Promise<ProbeResult>;
    /** Release this endpoint and its subscriptions before joining again. */
    leave(): Promise<void>;
}
/** Create an isolated local endpoint. No network discovery or permissions on import. */
export declare function connect(options?: JoinOptions): Room;
