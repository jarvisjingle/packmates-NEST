# Cloudflare environment

This folder will contain reviewed Worker source, D1 schema/migrations, Wrangler configuration and deployment automation. At repository creation, the deployed Worker source has not yet been mirrored here.

## Recorded resources

| Resource | Role | Recorded state |
|---|---|---|
| `nest-control-api` | Public production control API | v0.2.2 |
| `nest-control-api-stage` | Private staging control API | v0.4.7 |
| `nest-ai-engine-stage` | Private staging classifier | v0.3.1 |
| `nest-ai-engine` | Older AI Worker | v0.2.0 |
| `nest-policy-registry` | D1 policy registry | Existing |

Re-query Cloudflare before deployment. Names and versions in this document are an engineering snapshot, not a live inventory.

## Environment rules

- Keep production, staging and development isolated.
- Keep staging Workers private; do not enable public ingress merely to make testing easier.
- Do not deploy from an unreviewed working tree.
- Never store API tokens, account credentials, private keys or secrets in Git.
- Use Wrangler secrets or the appropriate managed secret store.
- Do not apply destructive D1 changes without an explicit migration, backup/recovery plan and approval.
- Do not change production traffic until staging runtime tests and rollback are ready.
- Do not add optional Cloudflare products until a concrete workload requires them.

## Next work

1. Retrieve and review the deployed Worker source.
2. Commit the source and exact D1 schema/migrations.
3. Add Wrangler configuration with non-secret environment bindings.
4. Add CI checks and controlled staging deployment.
5. Establish authenticated staging access.
6. Add production deployment only after a release gate.

## Local prerequisites

Install a supported Node.js LTS release and Wrangler in the developer environment. Exact versions should be pinned in project configuration once the source is imported. Do not run `wrangler deploy` from this repository until the source, bindings and target environment have been reviewed.
