import {NetworkError, type Payload} from './types.js'

export const maxMessageBytes = 128 * 1024
export const chunkBytes = 256 * 1024
export const maxFileBytes = 8 * 1024 ** 3
export const maxProbeBytes = 16 * 1024 ** 2

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const isTopic = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,95}$/.test(value)

export function assertTopic(value: string) {
  if (!isTopic(value)) throw new NetworkError('invalid', 'Invalid message topic')
}

export function asBytes(payload: unknown): Uint8Array | undefined {
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload)
  if (payload instanceof Uint8Array) return payload
  return undefined
}

export function messageSize(payload: Payload): number {
  const bytes = asBytes(payload)
  if (bytes) return bytes.byteLength
  if (ArrayBuffer.isView(payload) || (typeof Blob !== 'undefined' && payload instanceof Blob)) {
    throw new NetworkError('invalid', 'Expected Uint8Array or ArrayBuffer for binary payload')
  }
  try {
    const json = JSON.stringify(payload, (_, value: unknown) => {
      if (typeof value === 'undefined' || typeof value === 'function' ||
        typeof value === 'symbol' || (typeof value === 'number' && !Number.isFinite(value))) {
        throw new TypeError('Expected JSON')
      }
      return value
    })
    return new TextEncoder().encode(json).length
  } catch {
    throw new NetworkError('invalid', 'Expected JSON or binary payload')
  }
}

export function expectSize(payload: Payload, max = maxMessageBytes): number {
  const size = messageSize(payload)
  if (size > max) throw new NetworkError('invalid', 'Payload exceeds the size limit')
  return size
}

export function receivedPayload(value: Payload): Payload {
  return asBytes(value) ?? value
}

export function integerIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

export function assertActive(signal: AbortSignal) {
  if (signal.aborted) {
    const timedOut = signal.reason?.name === 'TimeoutError'
    throw new NetworkError(timedOut ? 'timeout' : 'aborted', timedOut ? 'Operation timed out' : 'Operation aborted')
  }
}

export function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      try {
        assertActive(signal)
      } catch (error) {
        reject(error)
      }
    }
    signal.addEventListener('abort', abort, {once: true})
    if (signal.aborted) abort()
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
