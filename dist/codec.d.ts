type Kind = 'offer' | 'answer';
type Packet = [string, Kind, string];
export declare function crc(a: Uint8Array): number;
export declare function pack(id: string, type: Kind, sdp: string): Promise<Uint8Array<ArrayBuffer>>;
export declare function unpack(bytes: Uint8Array): Promise<Packet>;
export declare function fragment(bytes: Uint8Array): string;
export declare function payload(input: string): Uint8Array;
export declare function readFragment(input: string): Promise<Packet>;
export {};
