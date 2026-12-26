# Security Policy

We take security reports seriously and appreciate responsible disclosure.

## Supported Versions

Security fixes are applied to the latest release on the `main` branch and published to `ghcr.io/arcolabs/arcops:latest`.

| Version        | Supported |
| -------------- | --------- |
| `2.x` (`main`) | Yes       |
| `< 2.0`        | No        |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, discussions, or pull requests.**

Instead, report vulnerabilities privately through one of these channels:

1. **GitHub Private Vulnerability Reporting** (preferred): Use the **Security -> Advisories -> Report a vulnerability** flow on the `arcolabs/arcops` repository.
2. **Email**: Send a detailed report to [`security@arcops.cc`](mailto:security@arcops.cc).

### What to Include

- A clear description of the vulnerability and its potential impact.
- Step-by-step reproduction instructions, proof-of-concept request/payload, or affected file paths.
- Any relevant environment details (self-hosted Docker version, Node/Bun version, configuration flags).

### Response Process

- We aim to acknowledge receipt within **48 hours**.
- We will investigate, confirm severity, and keep you updated as a fix is prepared.
- Once a patch is released, we will coordinate public disclosure and credit reporters who wish to be acknowledged.

## Out of Scope

- Automated scanner output without a concrete exploit path or impact.
- Rate-limiting or brute-force findings against third-party services not controlled by Arcops.
- Vulnerabilities requiring physical access or already-compromised host root credentials.
