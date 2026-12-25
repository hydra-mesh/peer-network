import {sha256} from '@noble/hashes/sha2.js'
import {bytesToHex} from '@noble/hashes/utils.js'
import type {RequestAction} from '@trystero-p2p/ws-relay'
import {
  asBytes, assertActive, bounded, chunkBytes, integerIn, isRecord, maxFileBytes, maxProbeBytes
} from './protocol.js'
import {
  NetworkError, type FileSource, type Json, type Payload, type TransferOffer,
  type TransferOptions, type TransferSink, type Unsubscribe
} from './types.js'

const idleMs = 30_000
const maxTransfers = 4
type OfferHandler = (offer: TransferOffer) => TransferSink | undefined | Promise<TransferSink | undefined>
type Incoming = {
  id: string
  size: number
  offset: number
  hash: ReturnType<typeof sha256.create>
  sink?: TransferSink
  timer?: ReturnType<typeof setTimeout>
  busy: boolean
}

export class Transfers {
  private incoming = new Map<string, Incoming>()
  private outgoing = new Set<string>()
  private accept?: OfferHandler

  constructor(private readonly action: RequestAction<Payload, Json>, private readonly signal: AbortSignal) {
    action.onReceive(({byteLength, metadata, kind}) => {
      if (kind === 'response') return byteLength <= 1024
      return isRecord(metadata) && (
        metadata.op === 'chunk' ? byteLength > 0 && byteLength <= chunkBytes : byteLength <= 1024
      )
    }, {signal})
    action.onRequest((data, {metadata, peerId, signal}) => this.receive(peerId, metadata, data, signal), {signal})
  }

  onTransfer(accept: OfferHandler): Unsubscribe {
    assertActive(this.signal)
    if (this.accept) throw new NetworkError('busy', 'A transfer receiver already exists')
    this.accept = accept
    return () => {
      if (this.accept === accept) this.accept = undefined
    }
  }

  private finish(peer: string, transfer: Incoming, error?: Error) {
    if (this.incoming.get(peer) !== transfer) return
    this.incoming.delete(peer)
    clearTimeout(transfer.timer)
    if (error && transfer.sink?.abort) {
      void Promise.resolve().then(() => transfer.sink?.abort?.(error)).catch(() => {})
    }
  }

  private arm(peer: string, transfer: Incoming) {
    clearTimeout(transfer.timer)
    transfer.timer = setTimeout(() => this.finish(peer, transfer,
      new NetworkError('transfer-interrupted', 'Transfer expired. Restart required.')), idleMs)
  }

  private async receive(peer: string, metadata: unknown, data: Payload, signal: AbortSignal): Promise<Json> {
    if (!isRecord(metadata) || typeof metadata.id !== 'string' || !/^[a-f0-9-]{36}$/.test(metadata.id)) {
      throw new NetworkError('invalid', 'Invalid transfer command')
    }
    const {id, op} = metadata
    const current = this.incoming.get(peer)
    if (op === 'begin') {
      const probe = metadata.probe === true
      const {name, size} = metadata
      if (current || this.incoming.size >= maxTransfers) throw new NetworkError('busy', 'Receiver is busy')
      if (typeof name !== 'string' || name.length > 256 || !integerIn(size, 0, probe ? maxProbeBytes : maxFileBytes)) {
        throw new NetworkError('invalid', 'Invalid transfer size or name')
      }
      const transfer: Incoming = {id, size, offset: 0, busy: true, hash: sha256.create()}
      this.incoming.set(peer, transfer)
      this.arm(peer, transfer)
      try {
        const sink = probe ? {write() {}, close() {}} : await this.accept?.({peerId: peer, id, name, size})
        if (!sink) throw new NetworkError('rejected', 'Transfer declined')
        if (this.incoming.get(peer) !== transfer) {
          await sink.abort?.(new NetworkError('transfer-interrupted', 'Transfer expired'))
          throw new NetworkError('timeout', 'Transfer expired')
        }
        transfer.sink = sink
        assertActive(signal)
        this.arm(peer, transfer)
        return 0
      } catch (error) {
        this.finish(peer, transfer, new NetworkError('transfer-interrupted', 'Transfer could not start'))
        throw error
      } finally {
        transfer.busy = false
      }
    }

    if (current?.id !== id) {
      if (op === 'cancel') return null
      throw new NetworkError('rejected', 'Unknown transfer')
    }
    if (op === 'cancel') {
      this.finish(peer, current, new NetworkError('transfer-interrupted', 'Transfer cancelled'))
      return null
    }
    if (current.busy || !current.sink) throw new NetworkError('busy', 'Transfer operation in progress')

    const sink = current.sink
    current.busy = true
    try {
      if (op === 'chunk') {
        const bytes = asBytes(data)
        if (!bytes || metadata.offset !== current.offset ||
          bytes.length !== Math.min(chunkBytes, current.size - current.offset) || bytes.length === 0) {
          throw new NetworkError('invalid', 'Invalid transfer chunk')
        }
        current.hash.update(bytes)
        await sink.write(bytes, current.offset)
        assertActive(signal)
        if (this.incoming.get(peer) !== current) throw new NetworkError('timeout', 'Transfer expired')
        current.offset += bytes.length
        this.arm(peer, current)
        return current.offset
      }
      if (op === 'end' && current.offset === current.size && data === bytesToHex(current.hash.digest())) {
        await sink.close()
        this.finish(peer, current)
        return current.offset
      }
      throw new NetworkError('rejected', 'Transfer integrity check failed')
    } catch (error) {
      this.finish(peer, current, new NetworkError('transfer-interrupted', 'Transfer interrupted. Restart required.'))
      throw error
    } finally {
      current.busy = false
    }
  }

  disconnect(peer: string) {
    const transfer = this.incoming.get(peer)
    if (transfer) this.finish(peer, transfer, new NetworkError('transfer-interrupted', 'Peer disconnected. Restart required.'))
  }

  close() {
    this.accept = undefined
    for (const peer of this.incoming.keys()) this.disconnect(peer)
  }

  async send(source: FileSource, options: TransferOptions, probe = false): Promise<void> {
    const {target, onProgress} = options
    const {name, size} = source
    if (typeof name !== 'string' || name.length > 256 || !integerIn(size, 0, probe ? maxProbeBytes : maxFileBytes)) {
      throw new NetworkError('invalid', 'Invalid transfer size or name')
    }
    if (this.outgoing.has(target) || this.outgoing.size >= maxTransfers) {
      throw new NetworkError('busy', 'Sender is busy')
    }
    const lifetime = AbortSignal.any([this.signal, ...(options.signal ? [options.signal] : [])])
    assertActive(lifetime)
    const id = crypto.randomUUID()
    const command = (metadata: Record<string, Json>, data: Payload = null) =>
      this.action.request(data, {target, timeoutMs: idleMs, signal: lifetime, metadata: {...metadata, id}})

    this.outgoing.add(target)
    try {
      if (await command({op: 'begin', name, size, probe}) !== 0) throw new Error('Invalid begin acknowledgement')
      onProgress?.(0, size)
      const hash = sha256.create()
      for (let offset = 0; offset < size;) {
        const length = Math.min(chunkBytes, size - offset)
        const readSignal = AbortSignal.any([lifetime, AbortSignal.timeout(idleMs)])
        assertActive(readSignal)
        const chunk = await bounded(Promise.resolve(source.read(offset, length)), readSignal)
        if (!(chunk instanceof Uint8Array) || chunk.length !== length) throw new Error('Invalid source chunk length')
        hash.update(chunk)
        if (await command({op: 'chunk', offset}, chunk) !== offset + length) throw new Error('Invalid chunk acknowledgement')
        offset += length
        onProgress?.(offset, size)
      }
      if (await command({op: 'end'}, bytesToHex(hash.digest())) !== size) throw new Error('Invalid end acknowledgement')
    } catch {
      if (!this.signal.aborted) {
        void this.action.request(null, {
          target, timeoutMs: 2000, signal: this.signal, metadata: {op: 'cancel', id}
        }).catch(() => {})
      }
      throw new NetworkError('transfer-interrupted', 'Transfer did not receive verified completion. Restart required.')
    } finally {
      this.outgoing.delete(target)
    }
  }
}
