# Cloudflare Worker source candidates

These modules were retrieved from the connected Cloudflare account on 2026-12-17. The files are candidate source for review; entries marked as patched differ from the currently deployed script. No secret values are stored here.

| Worker | Deployed release | Candidate changes |
|---|---|---|
| `hybrid-ai-bridge` | 0.2.1 | Source mirror |
| `hybrid-ai-hub` | 1.0.0 | Stream request and Gemini response bodies within limits; cap aggregate continuation result |
| `nest-ai-engine` | 0.2.0 | Stream request body within limit |
| `nest-ai-engine-stage` | 0.3.3-stage | Stream request body within limit |
| `nest-control-api` | 0.3.0 | Health endpoint checks D1 |
| `nest-control-api-stage` | 0.5.15-stage | Require `NEST_STAGE_ACCESS_TOKEN` for non-health API paths; health checks D1 |
| `nest-device-api-stage` | 0.1.7-stage | Stream request bodies; write enrollment audit event only for a created device |
| `nest-family-api-stage` | 0.1.4-stage | Stream request bodies; allow clearing a child display label |

The deployed `hybrid-ai-hub` is v1.0.0, while a local v1.0.2 copy exists under Downloads. Reconcile those copies before deploying this candidate.

## Deployment notes

- Do not upload candidate source until this change is reviewed.
- `nest-control-api-stage` expects a Cloudflare Worker secret named `NEST_STAGE_ACCESS_TOKEN`. Set it with Wrangler before deploying. No token is stored in Git.
- The live staging control Worker currently has its `workers.dev` subdomain enabled. The repository policy says staging should be private; verify and correct its ingress setting before any staging deployment.
- Run the project’s staging runtime checks and prepare rollback before production changes. This candidate has not been deployed or runtime-tested.
