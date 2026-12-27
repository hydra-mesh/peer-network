import {connect} from '@hydra-mesh/peer-network';

const channels = new Map();
const connections = new Set();
const hostMdns = /(\s)[^\s]+\.local( \d+ typ host\b)/g;
const localAddress = address => window.peerNetworkTestLoopbackIce
  ? address.replace(hostMdns, (_, space, rest) => `${space}127.0.0.1${rest}`)
  : address;

class ObservedRTC extends RTCPeerConnection {
  constructor(config) {
    super(config);
    if (this.getConfiguration().iceServers.length) throw Error('Expected host-only WebRTC');
    connections.add(this);
    this.addEventListener('datachannel', ({channel}) => this.observe(channel));
  }

  close() {
    connections.delete(this);
    super.close();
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

// Match the two ends of an RTCPeerConnection using its public negotiated
// description. No peer IDs or implementation details from the Room are needed.
const fingerprint = description => description?.sdp.match(/^a=fingerprint:.*$/m)?.[0];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const sample = index => (Math.imul(index, 17) ^ (index >>> 9)) & 255;
// Do not allocate an intermediate array or call a general iterator per byte
// during the GiB probe. Generation and verification still cover every offset.
function bytesAt(offset, length) {
  const block = new Uint8Array(length);
  for (let i=0; i<length; i++) block[i] = sample(offset+i);
  return block;
}

function validBlock(bytes, offset) {
  for (let i=0; i<bytes.length; i++) if (bytes[i] !== sample(offset+i)) return false;
  return true;
}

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

  join() {
    const room = this.room = connect({rtc: ObservedRTC});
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
          if (offset !== written || !validBlock(bytes, offset)) {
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

  // Pin the original media and transport objects for an uninterrupted run.
  monitorSession() {
    const [pc] = connections;
    const original = [...channels.keys()];
    const track = this.receivers[0];
    const failures = [];
    const check = () => {
      if (connections.size !== 1 || !connections.has(pc) || pc.connectionState !== 'connected' ||
          !original.length || channels.size !== original.length ||
          original.some(c => !channels.has(c) || c.readyState !== 'open') ||
          this.events.length !== 1 || this.events[0].type !== 'joined' ||
          this.receivers.length !== 1 || track.readyState !== 'live' || track.muted ||
          this.track.readyState !== 'live') failures.push('Session changed');
    };
    const controller = new AbortController();
    const watch = (object, type) => object.addEventListener(type, () => failures.push(type),
      {signal: controller.signal});
    watch(pc, 'connectionstatechange');
    watch(pc, 'iceconnectionstatechange');
    watch(track, 'mute');
    watch(track, 'ended');
    for (const channel of original) watch(channel, 'close');
    this.checkSession = finish => {
      check();
      if (finish) {
        controller.abort();
        delete this.checkSession;
      }
      return failures;
    };
    check();
  },

  resources() {
    return {connections: connections.size, channels: channels.size};
  },

  peers() {
    return this.room.peers.filter(peer => peer.state === 'connected').map(peer => peer.peerId).sort();
  },

  /** Chromium may retain a stopped SSRC in the report after republishing. */
  async inboundAudio() {
    let received = 0, lost = 0;
    for (const pc of connections) {
      for (const entry of (await pc.getStats()).values()) {
        if (entry.type === 'inbound-rtp' && entry.kind === 'audio') {
          received += entry.packetsReceived;
          lost += entry.packetsLost;
        }
      }
    }
    return {received, lost};
  },

  fingerprints() {
    return [...connections].map(pc => fingerprint(pc.localDescription)).filter(Boolean);
  },

  dropConnections(remotes) {
    for (const [channel, pc] of channels) {
      if (remotes && !remotes.includes(fingerprint(pc.remoteDescription))) continue;
      if (channel.readyState === 'open') channel.close();
    }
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
      const senders = [...connections].flatMap(pc => pc.getSenders());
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
