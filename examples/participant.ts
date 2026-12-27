import {connect, type PeerEvent, type Room} from '@hydra-mesh/peer-network'
import {encodeQR, scanQR} from '@hydra-mesh/peer-network/qr'
import {listenAudio, playAudio} from '@hydra-mesh/peer-network/acoustic'

/** One instance per page. Bind methods to your application's controls. */
export function participant(onPeer: (event: PeerEvent) => void, onChat: (text: string) => void) {
  const room: Room = connect()
  let devices = new AbortController()
  const unsubscribe = [
    room.onPeer(onPeer),
    room.onMessage(({topic, data}) => {
      if (topic === 'chat' && typeof data === 'string') onChat(data)
    }),
    room.handleRequest('echo', ({data}) => data),
    room.onError(error => console.warn(error.code))
  ]

  function cancel() {
    devices.abort()
    devices = new AbortController()
    room.cancelPairing()
  }

  return {
    // Repeat this exchange with any connected participant to add another member.
    invite: () => room.createInvitation(),
    answer: (invitation: string) => room.acceptInvitation(invitation),
    finish: (answer: string) => room.acceptAnswer(answer),
    // A fragment or answer can travel via any of these methods.
    link: (fragment: string) => new URL(fragment, location.href).href,
    qr: (fragment: string) => encodeQR(fragment),
    scan: (preview: HTMLVideoElement) => scanQR(preview, {signal: devices.signal}),
    play: (fragment: string) => playAudio(fragment, {signal: devices.signal}),
    listen: () => listenAudio({signal: devices.signal}),
    cancel,
    peers: () => room.peers,
    chat: (text: string) => room.send('chat', text),
    echo: (target: string, value: string) => room.request('echo', value, {target, timeoutMs: 3000}),
    async close() {
      cancel()
      for (const stop of unsubscribe) stop()
      await room.leave()
    }
  }
}
