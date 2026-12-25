import {joinRoom} from '@hydra-mesh/peer-network';

const channels = new Set();
const hostMdns = /(\s)[^\s]+\.local( \d+ typ host\b)/g;
const localAddress = address => window.peerNetworkTestLoopbackIce
  ? address.replace(hostMdns, (_, space, rest) => `${space}127.0.0.1${rest}`)
  : address;

class ObservedRTC extends RTCPeerConnection {
  constructor(config) {
    super(config);
    this.addEventListener('datachannel', ({channel}) => this.observe(channel));
  }

  createDataChannel(...args) {
    const channel = super.createDataChannel(...args);
    this.observe(channel);
    return channel;
  }

  setRemoteDescription(description) {
    return super.setRemoteDescription(description?.sdp
      ? {...description, sdp: localAddress(description.sdp)}
      : description);
  }

  addIceCandidate(candidate) {
    return super.addIceCandidate(candidate?.candidate
      ? {...candidate, candidate: localAddress(candidate.candidate)}
      : candidate);
  }

  observe(channel) {
    channels.add(channel);
    channel.addEventListener('close', () => channels.delete(channel), {once: true});
  }
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const sample = index => (Math.imul(index, 17) ^ (index >>> 9)) & 255;
const bytesAt = (offset, length) =>
  Uint8Array.from({length}, (_, index) => sample(offset + index));

const harness = window.networkTest = {
  async join(options) {
    const room = this.room = await joinRoom({
      iceServers: [],
      rtcPolyfill: ObservedRTC,
      ...options,
    });
    this.events = [];
    this.messages = [];
    this.audio = new Map();
    this.streams = [];
    this.received = [];
    this.aborted = [];
    this.written = 0;
    this.errors = [];
    room.onPeer(({type, peer}) => this.events.push({type, peerId: peer.peerId}));
    room.onError(error => this.errors.push({message: error.message, code: error.code}));
    room.onMessage(({peerId, topic, data}) => {
      if (topic === 'pipeline' && this.nextPipelinePeer) {
        void room.send(topic, data, {target: this.nextPipelinePeer});
      }
      this.messages.push({
        peerId,
        topic,
        data: data instanceof Uint8Array
          ? {length: data.length, valid: data.every((value, index) => value === sample(index))}
          : data,
      });
    });
    room.onAudioFrame(({peerId, timestamp, sampleRate, channels, data}) => {
      const records = this.audio.get(peerId) ?? [];
      this.audio.set(peerId, records);
      records.push({timestamp, arrived: performance.now(), sampleRate, channels, bytes: data.byteLength});
    });
    room.onAudioStream(({peerId, stream, metadata}) => {
      this.streams.push({peerId, stream, metadata});
    });
    room.onTransfer(({id, name, size}) => {
      let written = 0;
      return {
        write: async (bytes, offset) => {
          if (offset !== written || !bytes.every((value, index) => value === sample(offset + index))) {
            throw new Error('transfer verification failed');
          }
          if (this.streamDelay) await delay(this.streamDelay);
          this.written = written += bytes.byteLength;
        },
        close: () => {
          if (written !== size) throw new Error('wrong transfer length');
          this.received.push({id, name, size});
        },
        abort: () => this.aborted.push(id),
      };
    });
    room.handleRequest('echo', ({data}) => data);
    room.handleRequest('slow', async ({data}) => {
      await delay(800);
      return data;
    });
    room.handleRequest('blackhole', () => new Promise(() => {}));
    return room.peerId;
  },

  peers() {
    return this.room.peers.filter(peer => peer.state === 'connected').map(peer => peer.peerId).sort();
  },

  dropConnections() {
    for (const channel of channels) if (channel.readyState === 'open') channel.close();
  },

  async leave() {
    await this.room.leave();
    this.oscillator?.stop();
    await this.audioContext?.close();
  },

  async sendFrames(count) {
    const pairs = [];
    for (let frame = 0; frame < count; frame++) {
      const stamp = performance.now();
      await this.room.sendAudioFrame({
        data: bytesAt(0, 640),
        timestamp: stamp,
        sampleRate: 16_000,
        channels: 1,
      });
      pairs.push(stamp);
      await delay(20);
    }
    return pairs;
  },

  async sendTrack(target) {
    this.audioContext = new AudioContext();
    const destination = this.audioContext.createMediaStreamDestination();
    this.oscillator = this.audioContext.createOscillator();
    this.oscillator.connect(destination);
    this.oscillator.start();
    await this.audioContext.resume();
    await this.room.addAudioTrack(destination.stream.getAudioTracks()[0], {
      target,
      metadata: {source: 'synthetic'},
    });
  },

  sendFile(target, size, signal, name = 'synthetic.bin') {
    return this.room.sendFile({name, size, read: bytesAt}, {target, signal});
  },

  sendBinary(target, size) {
    return this.room.send('pipeline', bytesAt(0, size), {target});
  },
};
