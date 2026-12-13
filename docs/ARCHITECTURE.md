# NEST architecture

## Core decision principle

The system is divided into classification, policy and enforcement. AI does not get authority to change policy or directly override enforcement.

```text
Supported content source
        |
        v
Local / optional cloud classification
        |
        v
Structured classification result
        |
        v
Deterministic policy engine <--- signed, parent-approved policy
        |
        v
ALLOW / RESTRICT / BLOCK / REVIEW
        |
        v
Supported enforcement point
```

## Logical components

### 1. Classification

Specialised text, image and context classifiers produce structured signals such as category, confidence, uncertainty, context and model version. Classification should be local by default when practical. Cloud inference is optional and must have explicit privacy, retention, cost and failure controls.

A classifier result is evidence, not a policy decision. Low confidence, uncertainty, conflicting signals or unavailable models must use explicit fallback behaviour.

### 2. Deterministic policy engine

The policy engine evaluates a classification result against a versioned policy selected by the parent or administrator. It is the authority for the final action.

Expected actions:
- `ALLOW`
- `RESTRICT`
- `BLOCK`
- `REVIEW`

Policy evaluation must be deterministic, testable, explainable through stable rationale codes and independent of model availability.

### 3. Enforcement

Enforcement occurs only at supported integration points: browser extension, device APIs, DNS/network gateway or managed server. Each integration must document what it can and cannot observe. No universal inspection claim is permitted.

### 4. Cloud control plane

The cloud control plane is responsible for account and device management, policy authoring/versioning, signed policy distribution, optional inference, synchronisation and minimal operational telemetry.

Cloudflare currently hosts a prototype control API, D1 policy registry and private staging AI/control Workers. These services are not yet a complete authenticated control plane.

## Deployment profiles

| Profile | Primary constraints | Expected approach |
|---|---|---|
| Mobile | 500 MB installed-footprint target, battery, memory and platform policy | Small specialised quantised models; native platform APIs |
| Router/gateway | Low RAM/CPU, throughput and reliability | DNS/reputation plus compact local policy/classification |
| Server | Throughput, concurrency and operational cost | Optional larger models and central services |

The profiles must share policy and classification contracts, not necessarily identical model binaries.

## Privacy and trust boundaries

- Never send page text, images or browsing histories to cloud services by default.
- Do not persist submitted content in the classification service.
- Keep operational telemetry minimal and avoid content-bearing logs.
- Parent and device identities must be authenticated and separately authorised.
- Devices must verify policy signatures and reject malformed, stale or unauthorised bundles.
- AI service compromise must not grant policy-authoring or device-administration authority.
- A cloud outage must not silently disable local protections or create an unrestricted bypass.
- Child-facing explanations and transparent controls are part of the product design.

## Known visibility limits

- DNS sees domain-level requests, not the full contents of HTTPS pages.
- Browser extensions only inspect content available through supported browser APIs and permissions.
- OS-level controls differ by platform and require platform-specific approvals.
- Encrypted messages, many third-party app feeds and unsupported video streams cannot be universally inspected.

## Security boundaries

The public production API and private staging services are distinct environments. Staging AI must remain private. Production changes require tested source, review, runtime verification and a rollback path. Secrets must be stored in managed secret stores and never committed to Git.
