# Security Policy

## Local-First Privacy Model

Hermes Bot is a local-only desktop client for Hermes Agent:

- **Zero Telemetry**: Hermes Bot runs no backend servers and collects no analytics, crash dumps, or usage metrics.
- **OS Keychain Protection**: Account credentials and proxy passwords are encrypted locally via Electron `safeStorage` (macOS Keychain / Windows DPAPI) with owner-only (`0600`) file permissions.
- **Process Isolation**: Renderer windows run with `contextIsolation: true` and `sandbox: true`.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities (such as credential leakage, sandbox escapes, or proxy bypass bugs).

Instead, use [**GitHub Private Vulnerability Reporting**](https://github.com/Thauma109/HermesBot/security/advisories/new) on this repository so we can investigate and fix it promptly.
