# NEST engineering roadmap

This roadmap is ordered by dependency. A phase is complete only when implementation and test evidence exist.

## Phase 0 — Repository and provenance

- [x] Create public GitHub repository.
- [x] Establish initial project documentation and directory conventions.
- [ ] Retrieve deployed Cloudflare Worker source and commit reviewed source.
- [ ] Record exact D1 schema and migrations in source control.
- [ ] Add reproducible local development instructions.
- [ ] Decide and apply an open-source licence after review.

## Phase 1 — Verify existing Cloudflare prototype

- [ ] Establish secure, temporary staging test access.
- [ ] Test staging health, contract and self-test endpoints over HTTP.
- [ ] Run real text inference.
- [ ] Run real image inference with representative safe and restricted test samples.
- [ ] Verify classify → deterministic policy → response end to end.
- [ ] Test AI timeout, malformed response, unavailable binding and rate-limit behaviour.
- [ ] Measure latency, cost and classifier quality.
- [ ] Keep production unchanged until staging evidence passes.

## Phase 2 — NEST Core

- [ ] Define versioned language-neutral contracts.
- [ ] Implement deterministic policy evaluation as a reusable library.
- [ ] Add comprehensive unit, property and regression tests.
- [ ] Implement explicit offline and AI-unavailable behaviour.
- [ ] Implement signed policy bundle format and verification.
- [ ] Add reproducible builds and software supply-chain checks.

## Phase 3 — Secure cloud control plane

- [ ] Select custom domain and authentication design.
- [ ] Implement parent accounts, sessions and authorization.
- [ ] Implement family profiles and device enrollment/revocation.
- [ ] Implement policy authoring, review and version activation.
- [ ] Implement signed policy distribution and device acknowledgement.
- [ ] Add minimal status/health reporting without browsing-content collection.
- [ ] Define retention, deletion, backup and recovery procedures.

## Phase 4 — First usable client

- [ ] Choose first target: Linux gateway or browser extension.
- [ ] Implement policy enforcement and safe failure behaviour.
- [ ] Connect authenticated device enrollment.
- [ ] Add parent-configured age profile and policy sync.
- [ ] Test real-world bypasses and supported-content boundaries.

## Phase 5 — Mobile and deployment profiles

- [ ] Android application using supported platform APIs.
- [ ] Browser extension.
- [ ] Linux gateway and selected router integration.
- [ ] iOS feasibility and entitlement validation.
- [ ] Separate mobile, router and server model packages.
- [ ] Verify mobile installed size remains below 500 MB.
- [ ] Benchmark RAM, CPU, battery, latency and offline behaviour.

## Phase 6 — Release readiness

- [ ] Independent security review and threat modelling.
- [ ] Child-safety and policy evaluation with qualified reviewers.
- [ ] Privacy/legal review for launch jurisdictions.
- [ ] Accessibility and child-facing transparency review.
- [ ] Public documentation, support and incident response.
- [ ] Community beta and measured rollout.
- [ ] App-store submission after platform compliance checks.

## Release gate

Do not describe NEST as production-ready or suitable for family protection until a supported client has been tested end to end, policy enforcement is reliable offline, security/privacy controls are reviewed, and known coverage limitations are clearly disclosed.
