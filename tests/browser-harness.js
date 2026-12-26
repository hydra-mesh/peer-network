import {joinRoom} from '@hydra-mesh/peer-network';

const channels = new Map();
const hostMdns = /(\s)[^\s]+\.local( \d+ typ host\b)/g;
const localAddress = address => window.peerNetworkTestLoopbackIce
  ? address.replace(hostMdns, (_, space, rest) => `${space}127.0.0.1${rest}`)
  : address;

class ObservedRTC extends RTCPeerConnection {
  constructor(config) {
    super(window.testRelayOnly ? {...config, iceTransportPolicy: 'relay'} : config);
    this.addEventListener('datachannel', ({channel}) => this.observe(channel));
  }

  createDataChannel(...args) {
    const channel = super.createDataChannel(...args);
    this.observe(channel);
    return channel;
  }

  setRemoteDescription(description) {
    if (!this.remoteDescription && window.initialCandidates) {
      window.initialCandidates.push(/^a=candidate:.* typ host\b/m.test(description.sdp));
    }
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
    channels.set(channel, this);
    channel.addEventListener('close', () => channels.delete(channel), {once: true});
  }
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const sample = index => (Math.imul(index, 17) ^ (index >>> 9)) & 255;
const bytesAt = (offset, length) =>
  Uint8Array.from({length}, (_, index) => sample(offset + index));

const harness = window.networkTest = {
  resetRound() {
    this.events = [];
    this.messages = [];
    this.audio = new Map();
    this.streams = [];
    this.receivers = [];
    this.received = [];
    this.aborted = [];
    this.written = this.streamDelay = 0;
  },

  async join(options) {
    const room = this.room = await joinRoom({
      iceServers: [],
      rtcPolyfill: ObservedRTC,
      ...options,
    });
    this.resetRound();
    this.pending = 0;
    this.errors = [];
    room.onPeer(({type, peer}) => this.events.push({type, peerId: peer.peerId, count: room.peers.length}));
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
      this.receivers.push(...stream.getAudioTracks());
    });
    room.onTransfer(({id, name, size, canResume}) => {
      const prefix = canResume && this.staged?.length ? this.staged : undefined;
      let written = prefix?.length ?? 0;
      return {
        prefix: prefix && {size: prefix.length, read: (offset, length) => prefix.slice(offset, offset + length)},
        write: async (bytes, offset) => {
          if (offset !== written || !bytes.every((value, index) => value === sample(offset + index))) {
            throw new Error('transfer verification failed');
          }
          if (this.pauseWrite) await this.pauseWrite();
          if (this.streamDelay) await delay(this.streamDelay);
          if (this.stage) this.stage.set(bytes, offset);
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
    room.handleRequest('blackhole', ({signal}) => new Promise(resolve => {
      this.pending++;
      signal.addEventListener('abort', () => {
        this.pending--;
        resolve(null);
      }, {once: true});
    }));
    return room.peerId;
  },

  peers() {
    return this.room.peers.filter(peer => peer.state === 'connected').map(peer => peer.peerId).sort();
  },

  /** Read the browser's cumulative RTP counters for the active audio receiver. */
  async inboundAudio() {
    for (const pc of channels.values()) {
      for (const entry of (await pc.getStats()).values()) {
        if (entry.type === 'inbound-rtp' && entry.kind === 'audio') {
          return {received: entry.packetsReceived, lost: entry.packetsLost};
        }
      }
    }
    return {received: 0, lost: 0};
  },

  dropConnections() {
    for (const channel of channels.keys()) if (channel.readyState === 'open') channel.close();
  },

  async leave() {
    await this.room.leave();
    await this.stopTrack();
  },

  async stopTrack() {
    this.removeTrack?.();
    this.track?.stop();
    this.oscillator?.stop();
    await this.audioContext?.close();
    this.audioContext = this.oscillator = this.track = this.removeTrack = undefined;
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

  async sendTrack(target, checkDuplicate = false) {
    if (!this.track && this.fakeMicrophone) {
      this.track = (await navigator.mediaDevices.getUserMedia({audio: true})).getAudioTracks()[0];
    }
    if (!this.track) {
      this.audioContext = new AudioContext();
      const destination = this.audioContext.createMediaStreamDestination();
      this.oscillator = this.audioContext.createOscillator();
      this.oscillator.connect(destination);
      this.oscillator.start();
      await this.audioContext.resume();
      this.track = destination.stream.getAudioTracks()[0];
    }
    const previous = this.removeTrack;
    this.removeTrack = await this.room.addAudioTrack(this.track, {
      target,
      metadata: {source: 'synthetic'},
    });
    previous?.();
    if (checkDuplicate) {
      const duplicate = await this.room.addAudioTrack(this.track, {target})
        .then(() => 'unexpected success', error => error.code);
      const senders = [...channels.values()].flatMap(pc => pc.getSenders());
      return {duplicate, attached: senders.filter(s => s.track === this.track).length};
    }
  },

  sendFile(target, size, signal, name = 'synthetic.bin') {
    return this.room.sendFile({name, size, read: bytesAt}, {target, signal});
  },

  sendBinary(target, size) {
    return this.room.send('pipeline', bytesAt(0, size), {target});
  },
};
