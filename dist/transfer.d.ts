import type { RequestAction } from '@trystero-p2p/ws-relay';
import { type FileSource, type Json, type Payload, type TransferOffer, type TransferOptions, type TransferSink, type Unsubscribe } from './types.js';
type OfferHandler = (offer: TransferOffer) => TransferSink | undefined | Promise<TransferSink | undefined>;
export declare class Transfers {
    private readonly action;
    private readonly signal;
    private incoming;
    private outgoing;
    private accept?;
    constructor(action: RequestAction<Payload, Json>, signal: AbortSignal);
    onTransfer(accept: OfferHandler): Unsubscribe;
    /** Report failure without letting a sink exception mask the transport error. */
    private abortSink;
    private finish;
    private arm;
    private receive;
    /** Release both directions before the same peer ID can be reused. */
    disconnect(peer: string): void;
    close(): void;
    send(source: FileSource, options: TransferOptions, probe?: boolean): Promise<void>;
}
export {};
