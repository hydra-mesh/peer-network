# Local connectivity

Provide application assets over HTTPS or localhost. To start without internet, the application must make its own assets available offline, including workers. A remote Pages URL may need an uplink on first load. The library never needs a publicly reachable discovery service.

The first offer and answer carry local ICE candidates, temporary credentials and DTLS fingerprints. An invitation is not a short lookup code. Use URL fragments, QR or sound in both directions. Keep the original tab open. Remove consumed fragments from browser history, avoid third-party scripts and do not log URLs, screenshots or recordings containing pairing data. In-band introductions share connection details with an existing participant. Trust all members and only introduce people you intend to include.

The library uses host ICE candidates and no external address discovery or traffic relay. A routable host or VPN address might still reach another network. WebRTC alone cannot prove physical proximity or a particular Wi-Fi network. WebRTC encrypts traffic between endpoints. The pairing exchange and the participants' application establish trust. There is no stable account identity or central access control.

## Troubleshooting

- Use the same LAN. Guest isolation or a firewall can block direct UDP traffic between two devices. A fresh invitation cannot fix a blocked path.
- Browsers may withhold candidates or obscure local IP addresses with mDNS. Some isolated interfaces lack a default route. A missing candidate yields an explicit error. Check browser permissions and network settings. The core never opens a microphone as a workaround.
- Keep device clocks approximately aligned and complete both halves promptly. For an expired or stale link create a new invitation.
- A tab may be suspended without warning. Wait for peer events, re-pair across split groups and explicitly reattach audio. See [recovery](mesh.md).
