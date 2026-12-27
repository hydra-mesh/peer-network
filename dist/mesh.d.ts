interface Options {
    rtc?: typeof RTCPeerConnection;
    onJoin: (id: string, pc: RTCPeerConnection) => void;
    onLeave: (id: string) => void;
    onError: (error: Error) => void;
}
export declare function validate(sdp: unknown): asserts sdp is string;
export declare class Mesh {
    private readonly options;
    readonly me: string;
    private readonly rtc;
    private readonly links;
    private readonly pending;
    private readonly all;
    private readonly offers;
    private readonly seen;
    private readonly attempts;
    private readonly heartbeat;
    private closed;
    private generation;
    private scheduled?;
    private lastTick;
    private tick;
    constructor(options: Options);
    private assertOpen;
    private read;
    createInvitation(): Promise<string>;
    acceptInvitation(invitation: string): Promise<string>;
    acceptAnswer(answer: string): Promise<void>;
    cancelPairing(): void;
    dropPeer(id: string): void;
    private schedule;
    private send;
    private announce;
    private readonly lifecycle;
    private pulse;
    private drop;
    private edge;
    private attach;
    private discover;
    private introduce;
    private receive;
    close(): void;
}
export {};
