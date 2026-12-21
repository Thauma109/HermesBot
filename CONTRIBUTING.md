# Contributing to Hermes Bot

Thanks for helping make **Hermes Bot** better!

---

## Quick Local Setup

1. **Prerequisites**: Use Node.js 24 (see `.nvmrc`) and npm.
2. **Install & start hot reload**:

```bash
git clone https://github.com/Thauma109/HermesBot.git
cd HermesBot
npm ci
npm run dev
```

3. **Before opening a pull request** run the complete local check from a clean checkout of the final commit.

```sh
npm run verify:local
```

This runs all Vitest tests with one worker, then `npm run build` for both TypeScript checks and the Electron bundles. A failing step stops the run. Record the commit, platform, Node version and result in the [PR template](.github/PULL_REQUEST_TEMPLATE.md). A dirty working tree or missing Git metadata only qualifies for development feedback. Verify again if the head changes. Check macOS packaging and desktop behavior separately for desktop changes.

CI workflows can be run manually via **Actions → CI → Run workflow** when needed (Ubuntu verification by default, with an optional `package_macos` input for unsigned macOS builds). Releases are published separately from version tags (`v*`).

---

## Product and architecture decisions

Use the [product design guide](docs/product-design.md) to check where an action belongs and what users should see across entry points. Use the [architecture guide](docs/architecture.md) to identify the state owner and decide which asynchronous results can still be applied. Review both against the same success and failure cases when a change spans layers.

## Architecture at a Glance

| Directory | Responsibility |
| :--- | :--- |
| `src/adapters/hermes/` | Renderer-side Hermes `PlatformAdapter` bridge and event projection |
| `src/main/hermes/` | Electron main process: Dashboard WebSocket/HTTP, SSE streaming, proxy routing, and Keychain credential storage |
| `src/preload/` | Minimal, strictly typed `window.electron` bridge (`contextIsolation: true`, `sandbox: true`) |
| `src/shared/` | Shared IPC channel contracts and TypeScript types |
| `src/renderer/` | React 19 + Tailwind CSS v4 + Zustand UI (`Sidebar`, `ChatArea`, `GroupChatArea`, `InfoPanel`, `SettingsView`) |
| `docs/` | Product design, architecture, and technical guides |

---

## Development Rules

1. **Keep secrets in Main**: Never expose raw OAuth refresh tokens, passwords, or API keys to the renderer process, and never commit real tokens, cookies, gateway URLs, or personal identifiers in code or tests.
2. **Design & Architecture Alignment**: Scope each change to one clear user outcome, follow the [Product Design Guide](docs/product-design.md) for cross-entry UI consistency and the [Architecture Guide](docs/architecture.md) for state ownership and stale async response handling, and include regression tests and verification results in your pull request.
