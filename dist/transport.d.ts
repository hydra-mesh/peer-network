import { Mesh } from './mesh.js';
import { AudioSession } from './rtc-audio.js';
import { NetworkError, type Json, type Payload } from './types.js';
type Identity = {
    peerId: string;
    userId: string;
};
type Options = {
    signal: AbortSignal;
    replay?: boolean;
};
type Receiver = (peer: Identity) => void;
type StreamReceiver = (stream: MediaStream, peer: Identity & {
    metadata?: Json;
}) => void;
type Kind = 'request' | 'response' | 'message';
type Context = Identity & {
    signal: AbortSignal;
    metadata?: Json;
    kind: Kind;
    byteLength: number;
};
type Target = string | string[];
type Delivery = {
    target: Target;
    metadata?: Json;
};
type Pending = {
    name: string;
    resolve: (value: Payload) => void;
    reject: (error: unknown) => void;
};
type Link = {
    connection: RTCPeerConnection;
    channel: RTCDataChannel;
    life: AbortController;
    ready: boolean;
    timer: ReturnType<typeof setTimeout>;
    pending: Map<string, Pending>;
    audio: AudioSession;
};
export declare class Action {
    private transport;
    private name;
    guard?: (context: Context) => boolean;
    message?: (data: Payload, context: Context) => void;
    handle?: (data: Payload, context: Context) => Promise<Payload>;
    constructor(transport: Transport, name: string);
    onReceive(handler: NonNullable<Action['guard']>, _options: Options): void;
    onMessage(handler: NonNullable<Action['message']>, _options: Options): void;
    onRequest(handler: NonNullable<Action['handle']>, _options: Options): void;
    send(data: Payload, { target, metadata, signal }: Delivery & Options): Promise<void>;
    request(data: Payload, { target, metadata, signal, timeoutMs }: Options & {
        target: string;
        metadata?: Json;
        timeoutMs: number;
    }): Promise<Payload>;
}
export declare class Transport {
    readonly mesh: Mesh;
    private links;
    private actions;
    private joined?;
    private departed?;
    private stream?;
    private error?;
    private probe;
    constructor(rtc?: typeof RTCPeerConnection);
    private report;
    private attach;
    private receive;
    private detach;
    link(id: string): Link;
    makeAction(name: string): Action;
    onPeerJoin(handler: Receiver, _options: Options): void;
    onPeerLeave(handler: Receiver, _options: Options): void;
    onPeerStream(handler: StreamReceiver, _options: Options): void;
    onError(handler: (error: NetworkError) => void, _options: Options): void;
    getPeers(): {
        [k: string]: Link;
    };
    ping(target: string): Promise<number>;
    addStream(stream: MediaStream, { target, metadata }: Delivery): Promise<void>;
    removeStream(stream: MediaStream, { target }: Delivery): void;
    leave(): void;
}
export {};
