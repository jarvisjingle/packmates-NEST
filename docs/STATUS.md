# NEST implementation status

Last reconciled: 2026-12-13

This document distinguishes deployed infrastructure, tested database behaviour and work that has not yet been verified. It must be updated when deployment or test evidence changes.

## Cloudflare resources recorded as deployed

| Resource | Recorded version/state | Notes |
|---|---|---|
| `nest-control-api` | v0.2.2, production | Existing public control API; do not replace until staging verification |
| `nest-control-api-stage` | v0.4.7, staging | Private Worker; service-bound to AI staging |
| `nest-ai-engine-stage` | v0.3.1, staging | Private Worker; Cloudflare AI binding |
| `nest-ai-engine` | v0.2.0, existing | Older Worker retained; not assumed to be in current staging path |
| `nest-policy-registry` | D1 database | Policy registry and schema safeguards |

These are deployment records from the engineering session. Re-query Cloudflare before making operational changes.

## Implemented in the recorded staging code

- Versioned policy registry with four age bands: 6–9, 10–12, 13–15 and 16–17.
- Seven baseline content categories and 28 age/category rules.
- 24 contextual overrides for education, health and art across the protected categories and age bands.
- D1 migration ledger and database integrity safeguards.
- Activation checks for complete rule and exact contextual-override coverage.
- Non-empty rationale requirements and retired-policy immutability safeguards.
- Staging API contract, health and self-test endpoints.
- Text and image classification request paths.
- Image MIME/signature validation for PNG, JPEG and WebP; decoded image limit of 2 MiB.
- Private service binding from staging control API to staging AI Worker.
- Request validation and rate limiting.

## Tests recorded as passed

- 12 policy regression scenarios against the D1 policy data.
- Six retired-policy immutability negative tests.
- Database foreign-key check returned no violations.
- Temporary test records were cleaned up.
- Staging self-test includes policy and invalid-input checks.

These tests do **not** prove the deployed Worker HTTP runtime or AI model inference path works end to end.

## Not yet verified

- Real text inference against the deployed AI Worker.
- Real image inference against the deployed AI Worker.
- End-to-end classify → policy evaluate behaviour over authenticated runtime requests.
- Classifier precision/recall, false-positive and false-negative rates.
- Latency, throughput, cost and rate-limit behaviour under load.
- Production observability configuration.
- Backup/restore and migration rollback procedures.

No model inference was intentionally run during the recorded deployment work.

## Not yet built

- GitHub-to-Cloudflare controlled CI/CD.
- Parent identity, authentication and authorization.
- Family/profile and device enrollment services.
- Signed policy bundle distribution and device-side verification.
- Parent dashboard.
- Browser extension, Android/iOS apps and Linux/router gateway.
- Local/offline classifier packaging and measured 500 MB mobile budget.
- Production security, privacy and child-safety audits.

## Important limitations

- The current AI service accepts caller-supplied content and classification requests; it is not a universal browser or network inspector.
- DNS filtering cannot see full HTTPS page content.
- Encrypted messaging and unsupported applications are outside the current inspection capability.
- Policy rules are an initial engineering baseline, not validated child-development or legal policy.
- NEST is not ready for deployment to families.

## Source-code provenance

The Workers are deployed in Cloudflare, but their complete source has not yet been committed here. Do not describe this repository as containing the deployed Worker source until it has been retrieved, reviewed, tested and committed.
