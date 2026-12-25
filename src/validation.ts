import {integerIn, isRecord} from './protocol.js'
import {NetworkError, type FileSource, type JoinOptions} from './types.js'

/** Fail before registering a handler or submitting work to the transport. */
export function assertCallback(value: unknown) {
  if (typeof value !== 'function') throw new NetworkError('invalid', 'Expected a callback function')
}

/** Check the JavaScript options bag before using defaults or composing deadlines. */
export function assertOptions(value: unknown) {
  if (!isRecord(value) || Object.prototype.toString.call(value) !== '[object Object]') {
    throw new NetworkError('invalid', 'Expected an options object')
  }
  if (value.signal !== undefined && !(value.signal instanceof AbortSignal)) {
    throw new NetworkError('invalid', 'Expected an AbortSignal')
  }
  if (value.onProgress !== undefined) assertCallback(value.onProgress)
}

/** A missing ID must never turn a directed operation into a broadcast. */
export function assertPeerId(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw new NetworkError('invalid', 'Expected a peer ID')
}

/** Validate the source before the receiver allocates a sink. */
export function assertSource(source: FileSource, limit: number) {
  if (!source || typeof source.name !== 'string' || source.name.length > 256 ||
    !integerIn(source.size, 0, limit) || typeof source.read !== 'function') {
    throw new NetworkError('invalid', 'Expected a file name, size in bytes and range reader')
  }
}

/** Accept one or more ICE URLs per server. The RTC implementation checks connectivity. */
function validIceServer(server: RTCIceServer) {
  const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls]
  return urls.length > 0 && urls.every(url => typeof url === 'string' && /^(stuns?|turns?):\S+$/i.test(url))
}

/** Validate relay and RTC configuration before constructing the signalling transport. */
export function signallingEndpoints(options: JoinOptions) {
  const {signallingUrls, iceServers, rtcPolyfill} = options
  if (rtcPolyfill !== undefined && typeof rtcPolyfill !== 'function') {
    throw new NetworkError('invalid', 'Expected a WebRTC constructor')
  }
  if (iceServers !== undefined && (!Array.isArray(iceServers) || !iceServers.every(validIceServer))) {
    throw new NetworkError('invalid', 'Expected an array of STUN or TURN servers')
  }
  if (signallingUrls === undefined) return undefined
  const urls = Array.isArray(signallingUrls) ? [...new Set(signallingUrls)] : []
  if (!urls.length || urls.length > 8 || urls.some(url =>
    typeof url !== 'string' || !/^wss?:\/\//i.test(url) || url.includes('#') || !URL.canParse(url))) {
    throw new NetworkError('invalid', 'Provide one to eight WebSocket signalling URLs')
  }
  return urls
}
