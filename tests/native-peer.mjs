import {connect} from '@hydra-mesh/peer-network';
import {RTCPeerConnection} from 'werift';

// werift has its own fallback server even when iceServers is empty.
class LocalRTC extends RTCPeerConnection {
  constructor(config) {
    if (config?.iceServers?.length !== 0 || config.iceUseDefaultStunServer !== false) {
      throw Error('Expected host-only WebRTC with werift default STUN disabled');
    }
    super(config);
  }
}

let room;
const receipts = [];
const messages = [];
const frames = [];
let pending;
const respond = (id, value) => process.send({id, value});

const bytesAt = (offset, length) =>
  Uint8Array.from({length}, (_, index) => (Math.imul(offset + index, 17) ^ ((offset + index) >>> 9)) & 255);

const operations = {
  createInvitation: () => room.createInvitation(),
  acceptInvitation: value => room.acceptInvitation(value),
  acceptAnswer: value => room.acceptAnswer(value),
  join() {
    room = connect({rtc: LocalRTC});
    room.handleRequest('echo', ({data}) => data);
    room.onMessage(({peerId, topic, data}) => messages.push({peerId, topic, data}));
    room.onAudioFrame(({peerId, timestamp, data}) => frames.push({peerId, timestamp, bytes: [...data]}));
    room.handleRequest('hold', ({signal}) => {
      pending = signal;
      return new Promise(() => {});
    });
    room.onTransfer(({name, size, peerId}) => {
      let written = 0;
      return {
        write(bytes, offset) {
          const expected = bytesAt(offset, bytes.length);
          if (offset !== written || !bytes.every((value, index) => value === expected[index])) {
            throw new Error('transfer verification failed');
          }
          written += bytes.length;
        },
        close() {
          if (written !== size) throw new Error('transfer is incomplete');
          receipts.push({size, name, peerId});
        },
      };
    });
    return room.peerId;
  },
  peers: () => room.peers.filter(peer => peer.state === 'connected').map(peer => peer.peerId).sort(),
  echo: ({target, data}) => room.request('echo', data, {target, timeoutMs: 8000}),
  async file({target, size}) {
    await room.sendFile({name: 'from-cli.bin', size, read: bytesAt}, {target});
  },
  receipt: () => receipts.at(-1) ?? null,
  async send({target, sequence}) {
    await room.send('round', sequence, {target});
    await room.sendAudioFrame({
      data: Uint8Array.of(sequence, 0), timestamp: sequence, sampleRate: 16_000, channels: 1,
    }, {target});
  },
  drain: () => ({messages: messages.splice(0), frames: frames.splice(0), files: receipts.splice(0)}),
  holding: () => pending?.aborted === false,
  async leaveRoom() {
    await room.leave();
    return {peers: room.peers, aborted: pending?.aborted};
  },
  leave: () => room.leave(),
};

process.on('message', async ({id, method, data}) => {
  try {
    respond(id, await operations[method](data));
  } catch (error) {
    process.send({id, error: {message: String(error.message), code: error.code}});
  }
  if (method === 'leave') process.disconnect();
});
