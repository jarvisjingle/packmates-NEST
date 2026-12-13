# NEST

NEST is an open-source, privacy-first content-safety platform designed to help families apply age-appropriate policies across supported devices and networks.

The project is being developed around one non-negotiable architectural principle:

> AI may classify content and provide context. Deterministic, testable code makes the policy decision and controls enforcement.

NEST is not intended to be a universal surveillance system, and it cannot inspect every app, encrypted conversation, video stream, or HTTPS page on every platform. Capabilities will be documented by deployment target and tested before being advertised.

## Project status

**Early engineering prototype — not ready for family use.**

The current Cloudflare prototype includes a production control API, private staging control and AI Workers, and a D1 policy registry. The deployed Worker code has not yet been mirrored into this repository. The AI inference path still requires live runtime and accuracy testing.

See:
- [Current implementation status](docs/STATUS.md)
- [Architecture and trust boundaries](docs/ARCHITECTURE.md)
- [Development roadmap](docs/ROADMAP.md)
- [Cloudflare environment notes](cloudflare/README.md)
- [Security policy](SECURITY.md)

## Design principles

- Local-first classification and enforcement wherever practical.
- Deterministic policy decisions; AI is advisory, never authoritative.
- Offline-safe behaviour and explicit failure handling.
- Data minimisation: do not collect or retain children's browsing content by default.
- No sale of children's browsing histories and no behavioural advertising based on them.
- Preserve legitimate educational, health, scientific, artistic and news content through contextual review.
- Transparent, age-appropriate controls rather than covert monitoring.
- Separate mobile, router/gateway and server deployment profiles.

## Resource budget

The mobile application has a **500 MB maximum installed-footprint target**. This is a design constraint, not a measured result. Model sizes, memory, battery use and latency must be benchmarked on representative devices. Mobile, router and server deployments will use different model and runtime configurations.

## Planned project areas

- `core/` — deterministic policy engine and shared contracts
- `services/` — backend service source
- `cloudflare/` — Workers, D1 schema and deployment configuration
- `clients/` — browser, Android and future iOS clients
- `gateway/` — Linux and router enforcement
- `models/` — model manifests, evaluation harnesses and approved artifacts (not model weights in Git)
- `docs/` — architecture, security, privacy, decisions and operations

Directories will be added with working implementations, not empty placeholder claims.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before proposing changes. Do not submit real children's browsing data, credentials, API tokens, private keys or sensitive screenshots.

## License

No open-source licence has been selected or applied yet. Until a licence is added, standard copyright restrictions apply. See [LICENSE-DECISION.md](LICENSE-DECISION.md).
