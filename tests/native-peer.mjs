import {joinRoom} from '../dist/index.js';
import {RTCPeerConnection} from 'werift';

let room;
let receipt;
const respond = (id, value) => process.send({id, value});

const bytesAt = (offset, length) =>
  Uint8Array.from({length}, (_, index) => (Math.imul(offset + index, 17) ^ ((offset + index) >>> 9)) & 255);

const operations = {
  async join(options) {
    room = await joinRoom({...options, rtcPolyfill: RTCPeerConnection, iceServers: []});
    room.handleRequest('echo', ({data}) => data);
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
          receipt = {size, name, peerId};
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
  receipt: () => receipt ?? null,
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
