import { encodeQR, scanQR } from '@hydra-mesh/peer-network/qr';
import { listenAudio, playAudio } from '@hydra-mesh/peer-network/acoustic';
import { connect as openRoom } from '@hydra-mesh/peer-network';
import { FRAME_MS, PCM_RATE, makeTestTrack, makeToneFrame } from './audio.js';
import {
  MIB, Notice, describeError, download, element, formatBytes, formatMs, percentile, sleep, status,
} from './support.js';
import './style.css';

declare const __DEMO_BUILD__: string;
declare const __DEMO_VERSION__: string;

type Room = Awaited<ReturnType<typeof openRoom>>;
type Probe = Awaited<ReturnType<Room['probe']>>;
type Route = Awaited<ReturnType<Room['stats']>>['route'];

interface PeerMetrics {
  joinedMs?: number;
  recoveredMs?: number;
  reconnectingAt?: number;
  rttMs?: number | null;
  reportedRttMs?: number | null;
  route?: Route;
  probe?: Probe;
  mixed?: { controlSamples: number; controlP95Ms: number | null; controlP99Ms: number | null; localAudioFrames: number };
  audio?: { frames: number; skips: number; jitterP95Ms: number | null };
}

const MAX_FILE = 32 * MIB;
const CONTROL_TOPIC = 'demo.echo';
const MESSAGE_TOPIC = 'demo.message';

const roomForm = element<HTMLFormElement>('room-form');
const incoming = element<HTMLInputElement>('incoming');
const camera = element<HTMLVideoElement>('camera');
const qr = element<HTMLImageElement>('qr');
let devices = new AbortController();
const inviteFallback = element('invite-fallback');
const inviteLink = element<HTMLInputElement>('invite-link');
const roomState = element('room-state');
const roomStatus = element('room-status');
const peers = element('peers');
const localPeer = element('local-peer');
const emptyPeers = element('empty-peers');

const messageTarget = element<HTMLSelectElement>('message-target');
const fileTarget = element<HTMLSelectElement>('file-target');
const benchTarget = element<HTMLSelectElement>('bench-target');
const fileInput = element<HTMLInputElement>('file');
const fileProgress = element<HTMLProgressElement>('file-progress');
const fileStatus = element('file-status');
const receiveProgress = element<HTMLProgressElement>('receive-progress');
const receiveStatus = element('receive-status');
const received = element('received');
const audioStatus = element('audio-status');
const audioList = element('audio-list');
const benchProgress = element<HTMLProgressElement>('bench-progress');
const benchStatus = element('bench-status');
const messages = element('messages');
const buttons = {
  join: element<HTMLButtonElement>('join'),
  create: element<HTMLButtonElement>('create'),
  invite: element<HTMLButtonElement>('invite'),
  leave: element<HTMLButtonElement>('leave'),
  refresh: element<HTMLButtonElement>('refresh'),
  send: element<HTMLButtonElement>('send'),
  sendFile: element<HTMLButtonElement>('send-file'),
  cancelFile: element<HTMLButtonElement>('cancel-file'),
  mic: element<HTMLButtonElement>('mic'),
  tone: element<HTMLButtonElement>('tone'),
  stopAudio: element<HTMLButtonElement>('stop-audio'),
  ping: element<HTMLButtonElement>('ping'),
  binaryTest: element<HTMLButtonElement>('binary-test'),
  mixedTest: element<HTMLButtonElement>('mixed-test'),
  cancelTest: element<HTMLButtonElement>('cancel-test'),
};
const rtcAvailable = typeof RTCPeerConnection !== 'undefined' && isSecureContext && Boolean(crypto.subtle);
const microphoneAvailable = Boolean(navigator.mediaDevices?.getUserMedia);

let room: Room | undefined;
let joining = false;
let joinedAt = 0;

let selectedFile: File | undefined;
let savedFile: { blob: Blob; name: string } | undefined;
let receiving = false;
let fileController: AbortController | undefined;
let benchController: AbortController | undefined;
let stopAudio: (() => void) | undefined;
let audioStarting = false;
const labels = new Map<string, string>();
const metrics = new Map<string, PeerMetrics>();
const remoteAudio = new Map<string, () => void>();
const pcmTracks = new Map<string, { timestamp: number; arrival: number; deviations: number[] }>();
const unsubscriptions: (() => void)[] = [];

function peerLabel(id: string) {
  let label = labels.get(id);
  if (!label) {
    label = `Peer ${labels.size + 1}`;
    labels.set(id, label);
  }
  return label;
}

function peerMetrics(id: string) {
  let record = metrics.get(id);
  if (!record) {
    record = {};
    metrics.set(id, record);
  }
  return record;
}

function updateControls() {
  const hasPeers = room?.peers.some(peer => peer.state === 'connected') ?? false;
  const canJoin = rtcAvailable && !joining;
  buttons.join.disabled = !canJoin;
  buttons.create.disabled = !canJoin;
  buttons.invite.disabled = !room || joining;
  for (const id of ['scan', 'play', 'listen']) element<HTMLButtonElement>(id).disabled = joining;
  buttons.leave.disabled = !room;
  buttons.refresh.disabled = !hasPeers;
  buttons.send.disabled = !hasPeers;
  buttons.sendFile.disabled = !hasPeers || !fileTarget.value || !selectedFile || Boolean(fileController);
  buttons.cancelFile.disabled = !fileController;
  buttons.mic.disabled = !hasPeers || !microphoneAvailable || audioStarting || Boolean(stopAudio);
  buttons.tone.disabled = !hasPeers || typeof AudioContext === 'undefined' || audioStarting || Boolean(stopAudio);
  buttons.stopAudio.disabled = !stopAudio;
  const canTest = hasPeers && Boolean(benchTarget.value) && !benchController;
  buttons.ping.disabled = !canTest;
  buttons.binaryTest.disabled = !canTest;
  buttons.mixedTest.disabled = !canTest;
  buttons.cancelTest.disabled = !benchController;
  element<HTMLButtonElement>('finish').disabled = !room || joining;
}

function renderPeers() {
  const current = room?.peers ?? [];
  const active = current.filter(peer => peer.state === 'connected');
  emptyPeers.hidden = Boolean(current.length);
  emptyPeers.textContent = room ? 'Waiting for another device to join.' : 'Connected devices will appear here.';
  peers.replaceChildren(...current.map(peer => {
    const record = peerMetrics(peer.peerId);
    const item = document.createElement('li');
    const name = document.createElement('strong');
    const connection = document.createElement('span');
    const speed = document.createElement('span');
    const route = record.route && record.route !== 'unknown' ? record.route : 'route unavailable';
    const measured = record.rttMs === undefined ? '' : ` · ping ${formatMs(record.rttMs)}`;
    const bitrate = record.probe ? ` · ${record.probe.mbps.toFixed(1)} Mb/s` : '';
    const audio = record.audio ? ` · ${record.audio.frames} PCM frames, ${record.audio.skips} skips` : '';
    const joined = record.joinedMs === undefined ? '' : ` · joined in ${formatMs(record.joinedMs)}`;
    const recovered = record.recoveredMs === undefined ? '' : ` · recovered in ${formatMs(record.recoveredMs)}`;
    name.textContent = peerLabel(peer.peerId);
    connection.textContent = `${peer.state} · ${route}${joined}${recovered}`;
    speed.textContent = `ICE RTT ${formatMs(record.reportedRttMs)}${measured}${bitrate}${audio}`;
    item.append(name, connection, speed);
    return item;
  }));
  for (const select of [messageTarget, fileTarget, benchTarget]) {
    const previous = select.value;
    select.replaceChildren(new Option(select === messageTarget ? 'All connected peers' : 'Choose a peer', ''),
      ...active.map(peer => new Option(peerLabel(peer.peerId), peer.peerId)));
    if (active.some(peer => peer.peerId === previous)) select.value = previous;
    else if (select !== messageTarget && active.length === 1) select.value = active[0].peerId;
  }
  updateControls();
}

async function refreshStats(peerId?: string) {
  const current = room;
  if (!current) return;
  await Promise.all(current.peers.filter(peer => !peerId || peer.peerId === peerId).map(async peer => {
    try {
      const result = await current.stats(peer.peerId);
      if (current !== room) return;
      Object.assign(peerMetrics(peer.peerId), { route: result.route, reportedRttMs: result.rttMs });
    } catch {
      if (current === room) Object.assign(peerMetrics(peer.peerId), { route: 'unknown', reportedRttMs: null });
    }
  }));
  if (current === room) renderPeers();
}

function addMessage(from: string, text: string) {
  const row = document.createElement('li');
  const label = document.createElement('strong');
  label.textContent = from;
  row.append(label, document.createTextNode(text));
  messages.append(row);
  if (messages.childElementCount > 40) messages.firstElementChild?.remove();
  messages.scrollTop = messages.scrollHeight;
}

function handleReceivedFile(offer: { name: string; size: number; peerId: string }) {
  if (receiving || offer.size > MAX_FILE) {
    status(receiveStatus, 'Declined a file. The demo accepts one incoming file at a time, up to 32 MiB.', true);
    return undefined;
  }
  receiving = true;
  savedFile = undefined;
  received.hidden = true;
  receiveProgress.hidden = false;
  receiveProgress.value = 0;
  let bytes = 0;
  const parts: BlobPart[] = [];
  status(receiveStatus, `Receiving ${formatBytes(offer.size)} from ${peerLabel(offer.peerId)}.`);
  return {
    write(chunk: Uint8Array, offset: number) {
      // Copy one chunk at a time so the sink never retains views into transport buffers.
      const copy = new Uint8Array(chunk);
      parts.push(copy);
      bytes = offset + copy.byteLength;
      receiveProgress.value = offer.size ? bytes / offer.size : 0;
    },
    close() {
      const name = offer.name.replace(/[\u0000-\u001f\\/]/g, '_').slice(0, 120) || 'received-file';
      savedFile = { blob: new Blob(parts), name };
      parts.length = 0;
      receiveProgress.value = 1;
      receiving = false;
      element('received-name').textContent = `${name} · ${formatBytes(bytes)}`;
      status(receiveStatus, 'File verified.');
      received.hidden = false;
    },
    abort() {
      parts.length = 0;
      receiving = false;
      status(receiveStatus, 'The incoming transfer was interrupted. Ask the sender to retry.', true);
    },
  };
}

function addRemoteAudio(id: string, stream: MediaStream) {
  const player = document.createElement('audio');
  player.controls = true;
  player.autoplay = true;
  player.setAttribute('playsinline', '');
  player.srcObject = stream;
  const item = document.createElement('li');
  const heading = document.createElement('label');
  heading.textContent = `${peerLabel(id)} audio`;
  heading.append(player);
  item.append(heading);
  remoteAudio.get(id)?.();
  const controller = new AbortController();
  const dispose = () => {
    controller.abort();
    player.pause();
    player.srcObject = null;
    item.remove();
    if (remoteAudio.get(id) === dispose) remoteAudio.delete(id);
    if (!remoteAudio.size && !stopAudio) status(audioStatus, 'Incoming audio stopped.');
  };
  remoteAudio.set(id, dispose);
  // A transient mute can recover. Only a removed or ended track retires the player.
  const checkTracks = () => {
    if (!stream.getAudioTracks().some(track => track.readyState === 'live')) dispose();
  };
  stream.addEventListener('removetrack', checkTracks, { signal: controller.signal });
  for (const track of stream.getAudioTracks()) {
    track.addEventListener('ended', checkTracks, { signal: controller.signal });
  }
  audioList.append(item);
  status(audioStatus, 'Incoming audio. Press Play if playback does not start.');
  checkTracks();
}

function addPcmMetric(id: string, timestamp: number) {
  const record = peerMetrics(id);
  const arrival = performance.now();
  const previous = pcmTracks.get(id);
  const expected = previous ? timestamp - previous.timestamp : 0;
  if (!previous || expected > 1000 || expected <= 0) {
    pcmTracks.set(id, { timestamp, arrival, deviations: [] });
    record.audio = { frames: 1, skips: 0, jitterP95Ms: null };
    return;
  }
  const metrics = record.audio;
  if (!metrics) return;
  previous.deviations.push(Math.abs(arrival - previous.arrival - expected));
  if (previous.deviations.length > 200) previous.deviations.shift();
  previous.timestamp = timestamp;
  previous.arrival = arrival;
  metrics.frames += 1;
  metrics.skips += Math.max(0, Math.round(expected / FRAME_MS) - 1);
  if (metrics.frames % 10 === 0) {
    metrics.jitterP95Ms = percentile(previous.deviations, .95);
    renderPeers();
  }
}

function subscribe(current: Room) {
  unsubscriptions.push(
    current.onPeer(({ type, peer }) => {
      const record = peerMetrics(peer.peerId);
      if (type === 'joined') record.joinedMs = performance.now() - joinedAt;
      if (type === 'reconnecting') record.reconnectingAt = performance.now();
      if (type === 'reconnected' && record.reconnectingAt !== undefined) {
        record.recoveredMs = performance.now() - record.reconnectingAt;
        delete record.reconnectingAt;
      }
      if (type === 'left' || type === 'reconnecting') {
        record.route = 'unknown';
        record.reportedRttMs = null;
      }
      if (type === 'left') {
        pcmTracks.delete(peer.peerId);
        if (!current.peers.length) stopAudio?.();
        remoteAudio.get(peer.peerId)?.();
      }
      if (type === 'joined' || type === 'reconnected') {
        void refreshStats(peer.peerId);
        if (answerVisible) clearOutgoing();
      }
      const eventLabel = { joined: 'connected', left: 'left', reconnecting: 'reconnecting', reconnected: 'reconnected' }[type];
      status(roomStatus, `${peerLabel(peer.peerId)} ${eventLabel}.`);
      renderPeers();
    }),
    current.onError(error => {
      status(roomStatus, describeError(error, 'A room error occurred. Try a fresh invitation.'), true);
    }),
    current.onMessage(({ peerId, topic, data }) => {
      if (topic === MESSAGE_TOPIC && typeof data === 'string') addMessage(peerLabel(peerId), data.slice(0, 512));
    }),
    current.handleRequest(CONTROL_TOPIC, () => true),
    current.onTransfer(handleReceivedFile),
    current.onAudioStream(({ peerId, stream }) => addRemoteAudio(peerId, stream)),
    current.onAudioFrame(({ peerId, timestamp, sampleRate, channels, data }) => {
      if (sampleRate === PCM_RATE && channels === 1 && data.byteLength === 640) addPcmMetric(peerId, timestamp);
    }),
  );
}

let answerVisible = false;
function clearOutgoing() {
  answerVisible = false;
  inviteFallback.hidden = true;
  inviteLink.value = '';
  qr.removeAttribute('src');
}

async function pair(action: 'create' | 'join' | 'finish') {
  if (joining || !rtcAvailable) return;
  joining = true;
  devices.abort();
  devices = new AbortController();
  const attempt = devices.signal;
  camera.hidden = true;
  updateControls();
  status(roomStatus, 'Preparing a local connection…');
  try {
    if (!room) {
      room = openRoom();
      joinedAt = performance.now();
      subscribe(room);
      roomState.dataset.state = 'active';
      roomState.textContent = 'In room';
      localPeer.textContent = 'This endpoint ' + room.peerId.slice(0, 8);
      localPeer.hidden = false;
    }
    const current = room;
    if (action !== 'finish') {
      current.cancelPairing();
      clearOutgoing();
    }
    const fragment = action === 'create' ? await current.createInvitation() :
      action === 'join' ? await current.acceptInvitation(incoming.value.trim()) :
      await current.acceptAnswer(incoming.value.trim());
    if (room !== current || attempt.aborted) return;
    incoming.value = '';
    if (fragment) {
      answerVisible = action === 'join';
      inviteLink.value = location.href.split('#')[0] + fragment;
      element('out-label').textContent = action === 'create' ? 'Share this invitation' : 'Return this answer to the first tab';
      inviteFallback.hidden = false;
      status(roomStatus, action === 'create' ? 'Waiting for an answer.' : 'Apply this answer on the original device.');
      qr.hidden = true;
      const image = await encodeQR(fragment);
      if (attempt.aborted || !inviteLink.value) return;
      qr.src = image;
      qr.hidden = false;
    } else {
      clearOutgoing();
      status(roomStatus, 'Answer applied. Waiting for the peer.');
    }
  } catch (e) {
    if (!attempt.aborted) status(roomStatus, describeError(e, 'Could not pair. Try a new invitation.'), true);
  } finally {
    joining = false;
    updateControls();
  }
}

function cancelPairing() {
  devices.abort();
  devices = new AbortController();
  room?.cancelPairing();
  camera.hidden = true;
  clearOutgoing();
  incoming.value = '';
  status(roomStatus, 'Pairing stopped.');
}

async function device(action: 'play' | 'listen' | 'scan') {
  devices.abort();
  devices = new AbortController();
  const {signal} = devices;
  camera.hidden = action !== 'scan';
  status(roomStatus, action === 'play' ? 'Playing…' : action === 'scan' ? 'Point the camera at the code.' : 'Listening. Play the sound now.');
  try {
    if (action === 'play') await playAudio(inviteLink.value, {signal});
    else incoming.value = action === 'scan' ? await scanQR(camera, {signal}) : await listenAudio({recordMs: 5000, signal});
    if (!signal.aborted) status(roomStatus, action === 'play' ? 'Sound played.' : 'Choose Answer invitation or Apply answer.');
  } catch (e) {
    if (!signal.aborted) status(roomStatus, describeError(e, 'Try again or paste the link.'), true);
  } finally {
    if (!signal.aborted) camera.hidden = true;
  }
}

async function disconnect() {
  const current = room;
  if (!current) return;
  cancelPairing();
  room = undefined;
  joining = true;
  benchController?.abort();
  fileController?.abort();
  stopAudio?.();
  for (const unsubscribe of unsubscriptions.splice(0)) unsubscribe();
  inviteFallback.hidden = true;
  inviteLink.value = '';
  messages.replaceChildren();
  received.hidden = true;
  savedFile = undefined;
  for (const dispose of remoteAudio.values()) dispose();
  pcmTracks.clear();
  receiving = false;
  receiveProgress.hidden = true;
  fileProgress.hidden = true;
  benchProgress.hidden = true;
  for (const target of [audioStatus, receiveStatus, fileStatus, benchStatus]) status(target, '');
  try {
    await current.leave();
    status(roomStatus, 'Left the room. Use a fresh invitation to reconnect.');
  } catch {
    status(roomStatus, 'Disconnected with a cleanup error. Reload if you have trouble rejoining.', true);
  } finally {
    joining = false;
    localPeer.hidden = true;
    roomState.dataset.state = 'idle';
    roomState.textContent = 'Disconnected';
    renderPeers();
  }
}

function loadInvitation() {
  if (!location.hash.startsWith('#hm3=')) return;
  incoming.value = location.hash;
  history.replaceState(null, '', location.pathname + location.search);
  status(roomStatus, 'Invitation loaded. Select Answer invitation.');
}
async function copyInvitation() {
  try {
    await navigator.clipboard.writeText(inviteLink.value);
    status(roomStatus, 'Link copied.');
  } catch {
    inviteLink.select();
    status(roomStatus, 'Copy the selected link manually.');
  }
}

function chooseFile(file?: File) {
  fileProgress.hidden = true;
  selectedFile = file?.size && file.size <= MAX_FILE ? file : undefined;
  element('file-selection').textContent = selectedFile
    ? `${selectedFile.name} · ${formatBytes(selectedFile.size)}`
    : 'Up to 32 MiB per file.';
  if (file && !selectedFile) status(fileStatus, 'Choose a non-empty file of at most 32 MiB.', true);
  else status(fileStatus, '');
  updateControls();
}

async function sendSelectedFile() {
  const current = room;
  const file = selectedFile;
  const target = fileTarget.value;
  if (!current || !file || !target || fileController) return;
  const controller = new AbortController();
  fileController = controller;
  fileProgress.hidden = false;
  fileProgress.value = 0;
  updateControls();
  status(fileStatus, `Sending ${formatBytes(file.size)} to ${peerLabel(target)}…`);
  try {
    await current.sendFile({
      name: file.name,
      size: file.size,
      async read(offset, length) {
        return new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
      },
    }, {
      target,
      signal: controller.signal,
      onProgress(bytes, total) {
        fileProgress.value = bytes / total;
        status(fileStatus, `Sent ${formatBytes(bytes)} of ${formatBytes(total)}.`);
      },
    });
    if (room === current) status(fileStatus, 'The receiver verified the file.');
  } catch (error) {
    if (room === current)
      status(fileStatus, `${describeError(error, 'The transfer was not verified.')} Select Send file to retry from the beginning.`, true);
  } finally {
    fileController = undefined;
    updateControls();
  }
}

async function shareAudio(microphone: boolean) {
  const current = room;
  if (!current || stopAudio || audioStarting) return;
  let track: MediaStreamTrack | undefined;
  let stopSource: (() => void) | undefined;
  let removeTrack: (() => void) | undefined;
  audioStarting = true;
  updateControls();
  try {
    if (microphone) {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      track = stream.getAudioTracks()[0];
      stopSource = () => stream.getTracks().forEach(item => item.stop());
    } else {
      ({ track, stop: stopSource } = await makeTestTrack());
    }
    if (!track || room !== current || !current.peers.some(peer => peer.state === 'connected')) return;
    removeTrack = await current.addAudioTrack(track, { metadata: { source: microphone ? 'microphone' : 'test-tone' } });
    if (room !== current || !current.peers.length) return;
    const source = track;
    stopAudio = () => {
      removeTrack?.();
      source.stop();
      stopSource?.();
      stopAudio = undefined;
      status(audioStatus, 'Audio sharing stopped.');
      updateControls();
    };
    source.addEventListener('ended', () => stopAudio?.(), { once: true });
    status(audioStatus, microphone ? 'Sharing microphone with connected peers.' : 'Sharing a synthetic 250 Hz tone.');
  } catch (error) {
    if (room === current) status(audioStatus, describeError(error, 'Could not share audio on this connection.'), true);
  } finally {
    if (!stopAudio) {
      removeTrack?.();
      track?.stop();
      stopSource?.();
    }
    audioStarting = false;
    updateControls();
  }
}

async function runMixed(
  current: Room,
  target: string,
  bytes: number,
  controller: AbortController,
  onProgress: (sent: number, total: number) => void,
) {
  const controls: number[] = [];
  const pcm = makeToneFrame();
  let frames = 0;
  const mixed = new AbortController();
  const signal = AbortSignal.any([controller.signal, mixed.signal]);
  const start = performance.now();

  const sendAudio = async () => {
    let last = -1;
    while (!signal.aborted) {
      const index = Math.floor((performance.now() - start) / FRAME_MS);
      if (index > last) {
        await current.sendAudioFrame({
          data: pcm, timestamp: index * FRAME_MS, sampleRate: PCM_RATE, channels: 1,
        }, { target, signal });
        frames++;
        last = index;
      }
      await sleep(Math.max(1, start + (index + 1) * FRAME_MS - performance.now()), signal);
    }
  };

  const sendControl = async () => {
    while (!signal.aborted) {
      const start = performance.now();
      await current.request(CONTROL_TOPIC, 'measure', { target, timeoutMs: 2000, signal });
      if (!signal.aborted) controls.push(performance.now() - start);
      await sleep(50, signal);
    }
  };

  let mixedError: unknown;
  const workers = [sendAudio(), sendControl()].map(worker => worker.catch(error => {
    if (!signal.aborted) {
      mixedError = error;
      controller.abort();
    }
  }));
  try {
    const probe = await current.probe(target, { bytes, onProgress, signal });
    // Keep at least a short control/audio window for small probes.
    await sleep(Math.max(0, 1000 - (performance.now() - start)), signal);
    return {
      probe,
      mixed: {
        controlSamples: controls.length,
        controlP95Ms: percentile(controls, .95),
        controlP99Ms: percentile(controls, .99),
        localAudioFrames: frames,
      },
    };
  } catch (error) {
    throw mixedError ?? error;
  } finally {
    mixed.abort();
    await Promise.all(workers);
  }
}

async function runTest(mode: 'ping' | 'binary' | 'mixed') {
  const current = room;
  const target = benchTarget.value;
  if (!current || !target || benchController) return;
  const record = peerMetrics(target);
  const controller = new AbortController();
  benchController = controller;
  const timeout = window.setTimeout(() => controller.abort(new Notice('The test exceeded 30 seconds.')), 30_000);
  benchProgress.hidden = mode === 'ping';
  benchProgress.value = 0;
  updateControls();
  status(benchStatus, `Testing ${peerLabel(target)}…`);
  try {
    if (mode === 'ping') {
      const start = performance.now();
      // This uses the room's cancellable request API and measures application echo RTT.
      await current.request(CONTROL_TOPIC, 'ping', { target, timeoutMs: 5000, signal: controller.signal });
      record.rttMs = performance.now() - start;
      if (room === current) status(benchStatus, `${peerLabel(target)} echo RTT ${formatMs(record.rttMs)}.`);
      return;
    }
    const bytes = Number(element<HTMLSelectElement>('bench-size').value);
    const onProgress = (sent: number, total: number) => {
      benchProgress.value = sent / total;
      status(benchStatus, `Transferred ${formatBytes(sent)} of ${formatBytes(total)}.`);
    };
    if (mode === 'mixed') {
      ({ probe: record.probe, mixed: record.mixed } = await runMixed(current, target, bytes, controller, onProgress));
    } else {
      record.probe = await current.probe(target, { bytes, signal: controller.signal, onProgress });
    }
    benchProgress.value = 1;
    const probe = record.probe;
    const detail = mode === 'mixed' && record.mixed
      ? ` Control RTT p95 ${formatMs(record.mixed.controlP95Ms)}, p99 ${formatMs(record.mixed.controlP99Ms)} (${record.mixed.controlSamples} samples). Sent ${record.mixed.localAudioFrames} audio frames.`
      : '';
    if (room === current)
      status(benchStatus, `${formatBytes(probe.bytes)} verified at ${probe.mbps.toFixed(1)} Mb/s. Probe RTT ${formatMs(probe.rttMs)}.${detail}`);
  } catch (error) {
    if (room === current)
      status(benchStatus, describeError(controller.signal.reason instanceof Notice ? controller.signal.reason : error,
        'Test failed. Check the peer connection and try again.'), true);
  } finally {
    clearTimeout(timeout);
    benchController = undefined;
    renderPeers();
  }
}

function exportResults() {
  const entries = Array.from(metrics.entries(), ([id, metric]) => ({
    peer: peerLabel(id),
    route: metric.route,
    joinedMs: metric.joinedMs,
    recoveredMs: metric.recoveredMs,
    echoRttMs: metric.rttMs,
    reportedIceRttMs: metric.reportedRttMs,
    probe: metric.probe && {
      bytes: metric.probe.bytes,
      elapsedMs: metric.probe.elapsedMs,
      mbps: metric.probe.mbps,
      rttMs: metric.probe.rttMs,
    },
    mixed: metric.mixed,
    audio: metric.audio,
  }));
  const report = {
    version: __DEMO_VERSION__,
    revision: __DEMO_BUILD__,
    pairing: 'local',
    secureContext: isSecureContext,
    webRTC: rtcAvailable,
    microphoneAvailable,
    peers: entries,
  };
  download(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }), 'peer-network-results.json');
}

// The default submit button answers a new invitation and cancels our own.
// Enter in the incoming field must apply a pending answer instead.
incoming.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing || !inviteLink.value || answerVisible) return;
  event.preventDefault();
  void pair('finish');
});
inviteLink.addEventListener('keydown', event => {
  if (event.key === 'Enter') event.preventDefault();
});
roomForm.addEventListener('submit', event => { event.preventDefault(); void pair('join'); });
buttons.create.addEventListener('click', () => void pair('create'));
element('finish').addEventListener('click', () => void pair('finish'));
element('cancel-pair').addEventListener('click', cancelPairing);
for (const action of ['scan', 'play', 'listen'] as const) {
  element(action).addEventListener('click', () => void device(action));
}
buttons.invite.addEventListener('click', () => { void copyInvitation(); });
buttons.leave.addEventListener('click', () => { void disconnect(); });
buttons.refresh.addEventListener('click', () => { void refreshStats(); });
fileTarget.addEventListener('change', updateControls);
benchTarget.addEventListener('change', updateControls);
fileInput.addEventListener('change', () => chooseFile(fileInput.files?.[0]));
buttons.sendFile.addEventListener('click', () => { void sendSelectedFile(); });
buttons.cancelFile.addEventListener('click', () => fileController?.abort());
element('save-file').addEventListener('click', () => {
  if (savedFile) download(savedFile.blob, savedFile.name);
});
const drop = element('drop');
drop.addEventListener('dragover', event => { event.preventDefault(); drop.dataset.over = 'true'; });
drop.addEventListener('dragleave', () => { drop.dataset.over = 'false'; });
drop.addEventListener('drop', event => {
  event.preventDefault();
  drop.dataset.over = 'false';
  chooseFile(event.dataTransfer?.files[0]);
});
buttons.mic.addEventListener('click', () => { void shareAudio(true); });
buttons.tone.addEventListener('click', () => { void shareAudio(false); });
buttons.stopAudio.addEventListener('click', () => stopAudio?.());
buttons.ping.addEventListener('click', () => { void runTest('ping'); });
buttons.binaryTest.addEventListener('click', () => { void runTest('binary'); });
buttons.mixedTest.addEventListener('click', () => { void runTest('mixed'); });
buttons.cancelTest.addEventListener('click', () => benchController?.abort());
element('export').addEventListener('click', exportResults);
element('message-form').addEventListener('submit', async event => {
  event.preventDefault();
  const current = room;
  if (!current) return;
  const field = element<HTMLInputElement>('message');
  const message = field.value.trim();
  if (!message) return;
  const target = messageTarget.value || undefined;
  try {
    await current.send(MESSAGE_TOPIC, message, { target });
    if (room === current) {
      addMessage(target ? `You → ${peerLabel(target)}` : 'You → everyone', message);
      if (field.value.trim() === message) field.value = '';
    }
  } catch (error) {
    if (room === current) addMessage('Send failed', describeError(error, 'Check the peer connection and retry.'));
  }
});

window.addEventListener('offline', () => {
  if (room) status(roomStatus, 'This device is offline. Established local connections may still work.');
});
window.addEventListener('online', () => {
  if (room) status(roomStatus, 'This device is online. Watch the peer list for recovery.');
});

element('version').textContent = `Peer Network ${__DEMO_VERSION__} · ${__DEMO_BUILD__}`;
loadInvitation();
window.addEventListener('hashchange', loadInvitation);
if (!rtcAvailable) status(roomStatus, 'This page needs a secure browser context with WebRTC and Web Crypto.', true);
updateControls();
