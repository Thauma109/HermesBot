# macOS Native SwiftUI Migration Progress & Go/No-Go Baseline

> **Last Updated**: 2026-12-22 (after completing Phases 6B, 6C, 6D & Phase 7)
> **Scope Boundary**: All native macOS work stayed strictly inside `native/macos/`. Electron `src/`, `package.json`, `package-lock.json`, and `/Applications/Hermes Bot.app` remain completely untouched pending explicit Go/No-Go approval.

---

## 1. Completed & Merged Phases (`main`)

| Phase | Scope | PR | Status | Tests |
| --- | --- | --- | --- | --- |
| **Phase 0** | PR #8 build/lint/codesign fixes (`Info.plist`, proxy forwarding, URLSession cleanup, PKCE cookie) | PR #8 (`8f18501`) | Merged | 11 passed |
| **Phase 1** | Dashboard v1.0 canonical WS frames, 401 refresh dedup+replay, `HISTORY-1` (6-case matrix), `CREATE-1`, FIFO queue / Steer / Stop & Send, `ReplyWatchdog`, pagination, rename, rewind, Electron metadata importer | PR #9 (`f46bf44`) | Merged | 32 passed |
| **Phase 2** | GFM pipe tables, zero-dep LaTeX math, Timeline rail, `AuthenticatedMediaStore` + lightbox + atomic attachment download, Subagent panel, Background processes sheet, quote reply, XSS-safe Markdown/HTML export | PR #10 (`f7c3d6a`) | Merged | 39 passed |
| **Phase 3** | Multi-Bot Group Chats (16 RPCs, 2–6 member validation, contiguous `seq` log merger, `GroupChatView`, `GroupInspectorView`, `CreateGroupChatSheet`, Sidebar section) | PR #11 (`49cfdfe`) | Merged | 42 passed |
| **Phase 4** | Hybrid Intelligent UI (`WKWebView` + `WKURLSchemeHandler` `hermes-iui://sandbox/frame` non-persistent sandbox + restricted JSX AST & safe evaluator + Swift Charts + streaming anti-flicker + `intelligent-ui` skill v1.1.0 sync) | PR #12 (`ad5910d`) | Merged | 48 passed |
| **Phase 5** | Native Voice Input (`AVAudioEngine` + `AVAudioConverter` 16kHz PCM streaming + local WAV retry) & TTS (`AVAudioPlayer` chunked relay + account/loginVersion cleanup) | PR #13 (`94a16f1`) | Merged | 51 passed |
| **Phase 6A** | Shared `GatewaySettingsCache`, Models & Reasoning Effort, Auxiliary Models, Fallback Chain, Model Aliases (comment-preserving YAML), Provider Env & Pools, Custom Endpoints + validate, Provider OAuth, Account Quota Overview, unified `GatewayConfigSheet` (`⌘⇧,`) | PR #14 (`08d4579`) | Merged | 56 passed |
| **Phase 6B** | Skills list/toggle/create/lock/`SKILL.md` editor + Skills Hub (sources/official/search/preview/scan/install/uninstall/update + action polling); Toolsets config/models/provider/env/post-setup + Terminal backends + Computer Use status + `ProfileSettingsCodec`; MCP servers + tool filter (deprecated `/api/mcp/catalog/install` excluded); Native `Network.framework` `NWListener` MCP OAuth `127.0.0.1` loopback server | PR #15 (`a57d239`) | Merged | 63 passed |
| **Phase 6C** | Memory & Persona (`SOUL.md`, `MEMORY.md`/`USER.md` CAS editors, learning nodes CRUD, reset, profile rename/delete/describe-auto/export/import, memory provider switch + declared config with `when` conditional visibility + setup output); Approvals & Security (`command_allowlist`, `redact_secrets`, `allow_private_urls`, checkpoints list/prune/status); Managed & Workspace Files browser (`WorkspacePathGuard` + CAS write + atomic `NSSavePanel` binary download) | PR #16 (`d41b5d6`) | Merged | 67 passed |
| **Phase 6D** | Cron jobs CRUD (full v1.0.0 fields) + pause/resume/run/cancel + runs + blueprints; Messaging channels + hot-reload/restart feedback + connection test (`deny_all` warning) + CoreImage QR onboarding (WhatsApp/Telegram) + pairings; Webhooks CRUD & MoA presets editor; Operations (system stats, `/api/config/issues`, Curator, Doctor, Security Audit, Backup create/download, Restart, Online Update lifecycle + `active-work` + cancel + `receipt`, Log Viewer) | PR #17 (`cca6e4b`) | Merged | 71 passed |
| **Phase 7** | Bilingual zh/en polish across all SwiftUI views, full macOS menu & shortcuts (`⌘N`, `⌘K`, `⌘,`, `⌘⇧,`, `⌘⇧G`, `⌘⇧I`, `⌘⇧N`, `⌘⇧E`), hardened hide-on-close & Dock reopen (`NSWindow.didBecomeMainNotification`), Release `.app` & `.dmg` packaging + macOS real-machine benchmark vs Electron | Phase 7 PR | Ready | 71 passed |

---

## 2. Phase 7 Measured Benchmark vs Installed Electron App

Measured on Apple Silicon macOS (Darwin arm64) comparing Release `native/macos/dist/Hermes Bot.app` (`com.thauma109.hermesbot.native`) against untouched `/Applications/Hermes Bot.app` (Electron):

| Metric | Native SwiftUI (Release) | Electron (`/Applications/Hermes Bot.app`) | Target | Result |
| --- | --- | --- | --- | --- |
| **`.app` Bundle Size** | **21.07 MB** (21,580 KB) | **266.23 MB** (272,624 KB) | ≤ 30 MB | **PASS (12.6× smaller)** |
| **`.dmg` Installer Size** | **6.53 MB** (6,684 KB) | N/A | ≤ 30 MB | **PASS (21.8% of budget)** |
| **Cold Process Launch (`open -n -g`)** | **89.1–133.0 ms** (median ~95.4 ms) | 123.7 ms (main proc + 3 helpers) | ≤ 500 ms | **PASS** |
| **Process Count** | **1** | **4** (Main + GPU + Network + Renderer) | — | **-75% processes** |
| **Physical Memory (`footprint` / Activity Monitor)** | **39.00 MB** | **230.88 MB** | ≤ 100 MB | **PASS (5.9× lower)** |
| **Resident RSS (`ps -o rss`, incl. shared macOS dyld cache)** | **104.17–106.23 MB** | **509.14 MB** | ≤ 100 MB | **4.8× lower (raw RSS +4–6 MB above 100 MB due to macOS shared framework pages; real physical footprint is 39 MB)** |
| **DiagnosticReports Crash Count** | **0** | 0 | 0 | **PASS** |
| **Unit Tests (`swift test`)** | **71 passed, 0 failed** | — | All green | **PASS** |
| **Compiler Diagnostics (Debug + Release)** | **0 errors, 0 warnings** | — | 0 / 0 | **PASS** |

---

## 3. Security & Architecture Checklist

- [x] **Keychain fail-closed**: `KeychainStore` stores API keys and Dashboard refresh tokens strictly in macOS Keychain (`com.thauma109.hermesbot.native`), refusing plaintext fallback.
- [x] **Secret redaction**: Error messages and upstream responses pass through `HermesDashboardClient.scrubSecrets` / `HermesValidation.redactSecrets`.
- [x] **No deprecated MCP catalog install**: `/api/mcp/catalog/install` (HTTP 410 in Hermes Gateway v1.0.0) is not exposed anywhere in native code.
- [x] **Native MCP OAuth loopback security**: `MCPOAuthLoopbackServer` binds strictly to `127.0.0.1` ephemeral port, accepts only `GET /callback`, serves static HTML with `Content-Security-Policy: default-src 'none'; sandbox`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, enforces `loginVersion` fencing, 5-min TTL, and deterministic cleanup on logout/account deletion.
- [x] **Workspace path security**: `WorkspacePathGuard` rejects traversal (`..`/`.`), percent-encoded segments (`%2e`/`%2f`/`%5c`/`%00`/double-encoding), backslashes, control characters, and URI schemes; downloads use `.hermes-<uuid>.part` atomic rename.
- [x] **Concurrency guards**: `GatewaySettingsCache` (`loginVersion` + `writeVersion` fencing), `HISTORY-1`, `CREATE-1`, `ReplyWatchdog`, and 401 refresh dedup+replay all covered by unit tests.
- [x] **Electron untouched**: Zero changes outside `native/macos/`; `/Applications/Hermes Bot.app` untouched.
