import { type Json, type Payload } from './types.js';
export declare class AudioSession {
    private pc;
    private coordinator;
    private send;
    private stream;
    private error;
    private sent;
    private remote;
    private dirty;
    private busy;
    private requested;
    private closed;
    private timer?;
    private chain;
    constructor(pc: RTCPeerConnection, coordinator: boolean, send: (packet: Json) => void, stream: (s: MediaStream, metadata?: Json) => void, error: (e: unknown) => void);
    add(stream: MediaStream, metadata?: Json): void;
    remove(stream: MediaStream): void;
    private changed;
    private watch;
    private fail;
    private enqueue;
    private schedule;
    private describe;
    receive(data: Payload): Promise<void>;
    close(): void;
}
