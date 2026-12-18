# Cloudflare environment

This folder contains Cloudflare Worker source mirrors, D1 schema and migration planning, Wrangler configuration, and deployment notes. The hybrid AI Hub fixes are deployed through v1.0.3; fixes for the other audited Workers remain source candidates.

## Live resource snapshot

Re-query Cloudflare before any further deployment. This is an engineering snapshot from 2026-12-18.

| Resource | Role | Deployed release | workers.dev |
|---|---|---:|---|
| `hybrid-ai-bridge` | Hybrid AI bridge | 0.2.1 | enabled |
| `hybrid-ai-hub` | Hybrid AI hub | 1.0.3 | enabled |
| `nest-ai-engine` | Production classifier | 0.2.0 | disabled |
| `nest-ai-engine-stage` | Staging classifier | 0.3.3-stage | disabled |
| `nest-control-api` | Production control API | 0.3.0 | enabled |
| `nest-control-api-stage` | Staging control API | 0.5.15-stage | enabled |
| `nest-device-api-stage` | Staging device API | 0.1.7-stage | enabled |
| `nest-family-api-stage` | Staging family API | 0.1.4-stage | enabled |
| `nest-policy-registry` | D1 policy registry | Existing | N/A |

The staging control Worker still has a public `workers.dev` hostname, which conflicts with the repository's private-staging policy. Resolve that finding before deploying its candidate.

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

1. Review the remaining audit candidates in `workers/AUDIT.md`.
2. Reconcile the staging control ingress setting and provision `NEST_STAGE_ACCESS_TOKEN` outside Git.
3. Run staging runtime checks and prepare rollback for those candidates.
4. Consider production changes only after staging passes its release gate.

## Local prerequisites

Install a supported Node.js LTS release and Wrangler in the developer environment. Pin exact versions in project configuration once the source is ready. Do not run `wrangler deploy` from this repository until the source, bindings, secret names, and target environment have been reviewed.
