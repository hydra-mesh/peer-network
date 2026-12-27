# Security policy

Fixes currently target the latest main commit. There is no maintained stable release line yet. Pin a reviewed commit and follow the [changelog](CHANGELOG.md).

## Reporting

Use **Security → Report a vulnerability** on GitHub if available. If unavailable, open a [public issue](https://github.com/hydra-mesh/peer-network/issues/new) with only the component and affected version and ask for a private channel. Share reproduction details privately with maintainers. Replace real credentials, addresses, invites, files and recordings with synthetic fixtures.

## Integration checklist

- Serve over HTTPS. Exchange invitation and answer over a trusted channel. Treat all invite holders as potential participants. Enforce individual identity and authorization in the application.
- Treat RPC payloads, names, sizes and metadata as untrusted. Validate schemas, bound storage and concurrency, stage downloads outside executable paths and publish only after verification. Deduplicate non-idempotent operations after uncertain results.
- Obtain consent for capture and stop local tracks. Avoid logging invitations, SDP, ICE candidates or media. Direct peers may learn each other's addresses.
- Trust only intended participants, including peers they introduce. Review [network boundaries](docs/connectivity.md).
- Review dependency updates and generated output. CI checks the lockfile with npm audit and fails on high or critical findings. A clean audit does not establish protocol security.
