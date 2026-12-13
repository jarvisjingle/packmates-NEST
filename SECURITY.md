# Security policy

NEST is not yet a production child-safety product. Do not deploy it to protect children or rely on it as the only safety control.

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting feature if it is enabled for this repository. If it is unavailable, contact the repository maintainer privately through a verified channel. Do not include children's personal data in a report.

Include:
- affected component and version/commit;
- impact and realistic attack conditions;
- minimal reproduction steps;
- suggested mitigation, if known.

Do not publicly disclose an exploitable issue before a fix or mitigation can be prepared.

## Security expectations

- No secrets or credentials in source control.
- Authenticated and least-privilege access for management operations.
- Private staging AI ingress.
- Signed and versioned policy distribution.
- Minimal, non-content-bearing telemetry.
- Explicit failure and rollback behaviour.
- Dependency and build provenance checks before releases.

A security report must never contain real children's browsing histories, private messages, identifying screenshots or other unnecessary personal information.
