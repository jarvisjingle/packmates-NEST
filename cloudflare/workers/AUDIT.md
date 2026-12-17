# Cloudflare Worker audit — 2026-12-17

## Scope

Reviewed all eight Worker modules returned by the connected Cloudflare account. Source snapshots are in this directory. Binding names and secret values were not copied into source files. No Cloudflare deployment or live setting was changed.

## Confirmed defects and candidate fixes

- **Unbounded request buffering:** `hybrid-ai-hub`, both `nest-ai-engine` Workers, `nest-device-api-stage`, and `nest-family-api-stage` buffered request bodies before checking byte limits. Candidate code reads streams and stops at the configured cap. The device API now also returns 413 for oversized route bodies.
- **Unbounded Gemini response buffering:** `hybrid-ai-hub` used `response.text()` before checking the stored result size. Candidate code limits each upstream response while streaming and checks total continuation size before persisting another segment.
- **Child label could not be cleared:** the family API accepted `displayLabel: null`, but `COALESCE` kept the old value. Candidate SQL now stores null when the field is explicitly cleared.
- **False enrollment audit event on a consumed-code race:** the device API inserted an audit event even when a concurrent enrollment lost the one-time challenge. The candidate inserts that event only when the device row exists.
- **Health false positive:** both control API health endpoints said the D1 store was connected without querying it. Candidate code checks D1 and returns 503 when unavailable.

## Security finding requiring gated rollout

The staging control Worker has its `workers.dev` subdomain enabled, while the source comment and repository policy describe staging access as private. Its publish, revoke, self-test, and classification routes had no authentication. In particular, a public caller could revoke a published policy bundle.

The staging candidate requires a bearer token stored as the `NEST_STAGE_ACCESS_TOKEN` Worker secret for every route except `/health`. The secret must be provisioned outside Git before deployment. The live worker.dev ingress setting also needs to be reconciled with the private-staging policy before the candidate is deployed.

## Deployment and verification status

This is a source-control candidate only. No Cloudflare Worker was changed, no secret was provisioned, and no runtime tests were run. The source mirror and fixes must be reviewed first; then staging access, runtime checks, and rollback should be completed before any production deployment.
