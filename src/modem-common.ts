import {assertActive, bounded, integerIn, isRecord} from './protocol.js'
import {NetworkError} from './types.js'

export interface DeviceOptions {
  /** Deadline for the whole operation, including the permission prompt. Defaults to 30 seconds. */
  timeoutMs?: number
  signal?: AbortSignal
}

export function deadline(options: DeviceOptions): AbortSignal {
  if (!isRecord(options) || (options.signal !== undefined && !(options.signal instanceof AbortSignal))) {
    throw new NetworkError('invalid', 'Expected device options and an optional AbortSignal')
  }
  const {timeoutMs = 30_000, signal} = options
  if (!integerIn(timeoutMs, 1, 120_000)) throw new NetworkError('invalid', 'Expected a deadline of 1–120000 ms')
  const timer = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, timer]) : timer
  assertActive(combined)
  return combined
}

export {fragment, payload} from './codec.js'

export function stop(stream: MediaStream) {
  for (const track of stream.getTracks()) track.stop()
}

export async function acquire(constraints: MediaStreamConstraints, signal: AbortSignal): Promise<MediaStream> {
  const devices = globalThis.navigator?.mediaDevices
  if (!devices?.getUserMedia) throw new NetworkError('unsupported', 'Media capture requires a secure browser context')
  // getUserMedia cannot be cancelled. A permission prompt can resolve after the deadline.
  return bounded(devices.getUserMedia(constraints).then(stream => {
    if (signal.aborted) {
      stop(stream)
      assertActive(signal)
    }
    return stream
  }), signal)
}

export function mediaError(cause: unknown): NetworkError {
  if (cause instanceof NetworkError) return cause
  return new NetworkError('rejected', 'Media unavailable. Check device access or use the pairing URL.', {cause})
}
