# Cloudflare Worker source mirrors and candidates

The source under `hybrid-ai-hub/` mirrors the deployed Worker through v1.0.3. The other Worker modules below are audit candidates; their candidate changes are not deployed. No secret values are stored here.

| Worker | Deployed release | Source status |
|---|---|---|
| `hybrid-ai-bridge` | 0.2.1 | Source mirror |
| `hybrid-ai-hub` | 1.0.3 | Deployed Gemini v1beta path, Ollama resource-default context policy, Gemini 4 low-thinking default with per-task override, and five-attempt retry limit |
| `nest-ai-engine` | 0.2.0 | Candidate streams request bodies within the configured limit |
| `nest-ai-engine-stage` | 0.3.3-stage | Candidate streams request bodies within the configured limit |
| `nest-control-api` | 0.3.0 | Candidate health endpoint checks D1 |
| `nest-control-api-stage` | 0.5.15-stage | Candidate requires `NEST_STAGE_ACCESS_TOKEN` for non-health routes and checks D1 |
| `nest-device-api-stage` | 0.1.7-stage | Candidate streams request bodies and avoids false enrollment audit events |
| `nest-family-api-stage` | 0.1.4-stage | Candidate streams request bodies and allows clearing a child display label |

## Deployment notes

- The hybrid AI Hub v1.0.3 is live at 100% traffic. Its D1, queue, Gemini model, and secret bindings were preserved.
- Other audit candidates have not been deployed.
- `nest-control-api-stage` still needs a secret named `NEST_STAGE_ACCESS_TOKEN` provisioned outside Git and private ingress reconciled before deployment.
- Run staging checks and prepare rollback before deploying those candidates.
