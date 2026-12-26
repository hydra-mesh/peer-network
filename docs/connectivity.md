# How peers connect

| Service | When it matters | Traffic |
| --- | --- | --- |
| Signalling | Discovery, initial negotiation, renegotiation and rediscovery | Invitations to connect, session descriptions and ICE candidates |
| STUN | Discovering a public address and port behind NAT | Small connectivity messages |
| TURN | When ICE selects a relayed path, often because firewalls or NAT prevent direct connectivity | Encrypted WebRTC traffic, including files and audio |

An established direct connection can survive a signalling outage. A new peer may fail to join during the same outage. A lost TURN allocation can interrupt an active relayed session. TURN adds bandwidth costs and can add latency. It cannot guarantee delivery or repair a congested last mile.

## Public or managed signalling

Omit `signallingUrls` for the public Trystero Nostr strategy. Public relays can rate-limit, change policies or disappear. They see metadata. For predictable service, operate redundant compatible relays and monitor join success, time to first peer and reconnect failures. Supply the same strategy and overlapping relay URLs to both peers. A custom URL selects the Trystero WebSocket relay protocol. An arbitrary WebSocket endpoint or Nostr URL cannot substitute for it.

The [Node relay](../tests/relay.mjs) is a starting point for local use. A Cloudflare Worker can accept WebSockets and route clients to a [Durable Object](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) to coordinate subscriptions across connections. Implement Trystero's subscribe, unsubscribe and publish messages with topic and payload delivery. Handle disconnects, hibernation, quotas and access control. A single in-memory map in a Worker cannot coordinate multiple isolates. Test compatibility against the pinned relay client before switching. Never send the invitation secret to choose a shard.

## Cloudflare Realtime TURN

Use a Worker as an authenticated credential endpoint. Use Cloudflare Realtime TURN or another TURN server for the actual relay. Keep the TURN key API token in a Worker secret. After checking session authorization, request origin and rate limits, POST to the [credential API](https://developers.cloudflare.com/realtime/turn/generate-credentials/) with a server-selected TTL covering the intended session. Return only the iceServers array in a JSON object with Cache-Control set to no-store. Never expose the provider token or cache credentials across users.

In the browser, call this before joining or explicitly rejoining.

```js
import {joinRoom} from '@hydra-mesh/peer-network'

export async function connectWithTurn({roomId, secret}) {
  const response = await fetch('/api/ice', {method: 'POST', cache: 'no-store'})
  if (!response.ok) throw new Error('Cannot obtain ICE credentials')
  const {iceServers} = await response.json()
  if (!Array.isArray(iceServers) || !iceServers.length) throw new Error('Missing ICE servers')
  return joinRoom({roomId, secret, iceServers})
}
```

This keeps public signalling. Add signallingUrls for your own compatible relay. Explicit ICE servers replace the defaults, so include STUN as well. The room has no live credential refresh API. Plan a controlled rejoin before expiry for longer sessions. Inspect `(await room.stats(peerId)).route` when available. Configuring TURN alone does not prove that the relay carried traffic.

The [local TURN test](testing.md) forces relay-only ICE on one host. Before field testing, isolate peers in separate network namespaces, block direct traffic and verify a relay route, bidirectional RPC and verified file delivery. Repeat with expired credentials and a signalling outage. These are deployment checks still to run.
