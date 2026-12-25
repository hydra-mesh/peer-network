export const KIB = 1024;
export const MIB = 1024 * KIB;

export function element<T extends HTMLElement>(id: string): T {
  const match = document.getElementById(id);
  if (!match) throw new Error(`Missing demo element ${id}`);
  return match as T;
}

export class Notice extends Error {}

export function status(target: HTMLElement, message: string, error = false) {
  target.textContent = message;
  target.dataset.error = String(error);
}

const errorMessages: Record<string, string> = {
  ABORTED: 'Cancelled.',
  BUSY: 'This peer is busy. Try again after the current operation finishes.',
  CLOSED: 'The room is closed. Join again to continue.',
  INDETERMINATE: 'The peer disconnected or the request timed out. Its outcome is unknown.',
  INTEGRITY: 'Received bytes failed verification. Retry after reconnecting.',
  INVALID_ARGUMENT: 'Check the room credentials and selected options.',
  NO_PEER: 'This peer is no longer connected.',
  NOT_CONNECTED: 'This peer is no longer connected.',
  TIMEOUT: 'The operation timed out. Check that the peer is still connected.',
  UNSUPPORTED: 'This browser does not support a required feature.',
};

export function describeError(error: unknown, fallback: string) {
  if (error instanceof Notice) return error.message;
  if (error instanceof Error && error.name === 'AbortError') return 'Cancelled.';
  if (error instanceof Error && error.name === 'NotAllowedError') return 'Permission was denied.';
  if (typeof error === 'object' && error && 'code' in error && typeof error.code === 'string') {
    return Object.hasOwn(errorMessages, error.code) ? errorMessages[error.code] : fallback;
  }
  return fallback;
}

export function asId(bytes: number) {
  const random = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...random)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function formatBytes(bytes: number) {
  if (bytes >= MIB) return `${(bytes / MIB).toFixed(2)} MiB`;
  if (bytes >= KIB) return `${(bytes / KIB).toFixed(1)} KiB`;
  return `${bytes} B`;
}

export function formatMs(ms: number | null | undefined) {
  return typeof ms === 'number' && Number.isFinite(ms) ? `${ms.toFixed(1)} ms` : 'unavailable';
}

export function percentile(samples: readonly number[], p: number) {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * p) - 1] ?? null;
}

export function download(blob: Blob, name: string) {
  const link = document.createElement('a');
  const url = URL.createObjectURL(blob);
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  // Give mobile browsers time to finish opening the object URL.
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export function sleep(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
