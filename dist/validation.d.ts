import { type FileSource } from './types.js';
/** Fail before registering a handler or submitting work to the transport. */
export declare function assertCallback(value: unknown): void;
/** Check the JavaScript options bag before using defaults or composing deadlines. */
export declare function assertOptions(value: unknown): void;
/** A missing ID must never turn a directed operation into a broadcast. */
export declare function assertPeerId(value: unknown): void;
/** Validate the source before the receiver allocates a sink. */
export declare function assertSource(source: FileSource, limit: number): void;
