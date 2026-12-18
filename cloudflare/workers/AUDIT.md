# Cloudflare Worker audit — 2026-12-17

## Scope

Reviewed all eight Worker modules returned by the connected Cloudflare account. Source snapshots are in this directory. Binding names and secret values were not copied into source files.

## Confirmed defects and candidate fixes

- **Unbounded request buffering:** `hybrid-ai-hub`, both `nest-ai-engine` Workers, `nest-device-api-stage`, and `nest-family-api-stage` buffered request bodies before checking byte limits. Candidate code reads streams and stops at the configured cap. The device API also returns 413 for oversized route bodies.
- **Unbounded Gemini response buffering:** `hybrid-ai-hub` used `response.text()` before checking the stored result size. Candidate code limits each upstream response while streaming and checks total continuation size before persisting another segment.
- **Child label could not be cleared:** the family API accepted `displayLabel: null`, but `COALESCE` kept the old value. Candidate SQL now stores null when the field is explicitly cleared.
- **False enrollment audit event on a consumed-code race:** the device API inserted an audit event even when a concurrent enrollment lost the one-time challenge. The candidate inserts that event only when the device row exists.
- **Health false positive:** both control API health endpoints said the D1 store was connected without querying it. Candidate code checks D1 and returns 503 when unavailable.
- **Gemini API path:** the Hub used `/v1beta1/`; it now calls the documented `/v1beta/` `generateContent` endpoint.
- **Fixed context target:** the Hub reported a fixed 100k context target even though local Ollama selects context based on model/runtime settings. The live Hub now reports `ollama-resource-default`; the local client leaves `num_ctx` unset unless the user requests an override.
- **Gemini latency and retry bound:** Gemini 4 defaults to low thinking for the fast path, with per-task model/thinking overrides and an optional output cap in the local client. The Hub now honors its configured five-attempt retry limit; a previous hardcoded value allowed twenty attempts.

## Security finding requiring gated rollout

The staging control Worker has its `workers.dev` subdomain enabled, while the source comment and repository policy describe staging access as private. Its publish, revoke, self-test, and classification routes had no authentication. In particular, a public caller could revoke a published policy bundle.

The staging candidate requires a bearer token stored as the `NEST_STAGE_ACCESS_TOKEN` Worker secret for every route except `/health`. The secret must be provisioned outside Git before deployment. The live worker.dev ingress setting also needs to be reconciled with the private-staging policy before the candidate is deployed.

## Deployment and verification status

On 2026-12-18, `hybrid-ai-hub` v1.0.3 was deployed to 100% traffic. The D1 database, Gemini queue, Gemini model setting, and both Worker secrets were preserved. The local Python 3.14 client passed syntax and CLI-help checks; the live `ask` flow ran local `qwen3.5:4b` and Gemini 4 Hydrogen in parallel, both returned `42` in one attempt, and Gemini synthesized `42`.

The Gemini 4 Neon override was tested but returned a Google API 429 stating that Neon has zero free-tier request and input-token quota for this key. Hydrogen remains the default; the client does not switch models silently. A Gemini 3.8 Flash speed check remained queued for more than five minutes and was canceled, so no speed advantage is verified.

The other audit candidates are not deployed. The staging access and release gates above still apply to them.
