# AGENTS.md

Profile: own-service
Hermes Bot is an Electron desktop client for Hermes Agent (Electron + electron-vite + React + TypeScript + Tailwind + Zustand + Vitest, Node `>=22.19.0`; remote environment setup in `.agents/environment.json`).

## Repository Map (ignore `node_modules/`, `out/`, `release/`)

- `src/main/`: Electron main process (`index.ts`), proxy & network (`accountProxy.ts`, `proxyTransport.ts`, `proxyUrl.ts`), downloads/storage/security (`safeStorage.ts`, `secretRedaction.ts`, `iuiSandboxProtocol.ts`), `hermes/`
- `src/preload/`: Preload bridge (`index.ts`)
- `src/renderer/src/`: Renderer UI (`App.tsx`, `components/`, `hooks/`, `services/`, `store/`, `styles/`, `lib/`)
- `src/adapters/`: Platform & Hermes protocol adapters (`hermes/HermesAdapter.ts`, `hermes/events.ts`, `electronBridge.ts`, `sendFailure.ts`)
- `src/shared/`: Shared IPC & utilities (`ipc.ts`, `bridge.ts`, `hermes*.ts`, `iuiSandboxShell.ts`, `markdownSpans.ts`)
- `src/integration/`: Cross-module integration tests
- `docs/`: Architecture (`architecture.md`), product design (`product-design.md`), and settings docs

## Verification Commands

```bash
npx vitest run <test-file>   # Targeted test first
npm run typecheck            # Checks tsconfig.node.json & tsconfig.web.json
npm test                     # Full Vitest suite
npm run build                # typecheck + electron-vite build
npm run verify:local         # Local verification script
```

## Guardrails

- Check `git status -sb` before editing; reproduce bugs or define acceptance criteria first.
- Never log, hardcode, or commit secrets/tokens; preserve `secretRedaction` and IUI sandbox boundaries.
- Run affected tests and `npm run typecheck` before finishing; report verified vs unverified scope clearly.
- Keep edits narrow and context lean: locate symbols before reading files, summarize failing output instead of dumping full logs, and suggest `/compact` or a fresh session on long threads.
- Never run `git push`, tag, or publish releases without explicit user approval.
- Before committing or opening a PR, run `ship-gate` (fresh-context blind review + deterministic checks + local commit; push only after explicit approval).
