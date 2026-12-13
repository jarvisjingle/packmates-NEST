# Contributing to NEST

NEST is an early-stage safety-sensitive project. Correctness, privacy and honest capability boundaries take priority over shipping speed.

## Before opening a change

- Explain the problem and the deployment profile affected.
- Identify privacy, security and child-safety implications.
- Add tests for behaviour changes.
- Document platform limitations and failure behaviour.
- Avoid adding dependencies without a clear reason.

## Engineering rules

1. AI classification must never directly override deterministic policy.
2. Policy changes require rationale codes, versioning and regression tests.
3. Uncertain or unavailable classification must follow explicit safe fallback rules.
4. Do not log submitted page text, images, messages or browsing histories.
5. Do not add covert microphone, camera, message or location collection.
6. Do not claim universal inspection or guaranteed prevention.
7. Keep mobile, router and server resource budgets separate.
8. Keep the mobile installed-footprint target at or below 500 MB; provide measurements rather than estimates.
9. Never commit secrets, credentials, private keys, real child data or sensitive diagnostic captures.

## Pull requests

- Use small, reviewable changes.
- Include tests and operational notes.
- State whether the change affects production, staging, clients, policy or data.
- Do not merge or deploy a production change solely because CI passes; runtime and release checks are also required.

## Reporting security issues

Follow [SECURITY.md](SECURITY.md). Do not publish exploitable details before maintainers have had a reasonable opportunity to respond.
