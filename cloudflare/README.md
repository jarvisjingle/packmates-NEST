# Cloudflare environment

This folder contains the Cloudflare Worker source candidate, D1 schema and migration planning, Wrangler configuration, and deployment automation. The code under `workers/` was retrieved on 2026-12-17; audit fixes are proposed in the open source-control change and are not deployed.

## Live resource snapshot

Re-query Cloudflare before deployment. The list and versions below are an engineering snapshot.

| Resource | Role | Deployed release | workers.dev |
|---|---|---:|---|
| `hybrid-ai-bridge` | Hybrid AI bridge | 0.2.1 | enabled |
| `hybrid-ai-hub` | Hybrid AI hub | 1.0.0 | enabled |
| `nest-ai-engine` | Production classifier | 0.2.0 | disabled |
| `nest-ai-engine-stage` | Staging classifier | 0.3.3-stage | disabled |
| `nest-control-api` | Production control API | 0.3.0 | enabled |
| `nest-control-api-stage` | Staging control API | 0.5.15-stage | enabled |
| `nest-device-api-stage` | Staging device API | 0.1.7-stage | enabled |
| `nest-family-api-stage` | Staging family API | 0.1.4-stage | enabled |
| `nest-policy-registry` | D1 policy registry | Existing | N/A |

The source and settings are reviewed before any deployment. In particular, staging Workers must remain private, and the staging control Worker currently has a public `workers.dev` hostname that conflicts with that rule.

## Environment rules

- Keep production, staging, and development isolated.
- Keep staging Workers private; do not enable public ingress merely to make testing easier.
- Do not deploy from an unreviewed working tree.
- Never store API tokens, account credentials, private keys, or secrets in Git.
- Use Wrangler secrets or the appropriate managed secret store.
- Do not apply destructive D1 changes without an explicit migration, backup/recovery plan, and approval.
- Do not change production traffic until staging runtime tests and rollback are ready.
- Do not add optional Cloudflare products until a concrete workload requires them.

## Next work

1. Review `workers/AUDIT.md` and the source candidate.
2. Reconcile the staging control ingress setting and provision `NEST_STAGE_ACCESS_TOKEN` outside Git.
3. Run staging runtime checks and prepare rollback.
4. Deploy staging only after review and access setup.
5. Consider production changes only after staging passes its release gate.

## Local prerequisites

Install a supported Node.js LTS release and Wrangler in the developer environment. Pin exact versions in project configuration once the source is ready. Do not run `wrangler deploy` from this repository until the source, bindings, secret names, and target environment have been reviewed.
