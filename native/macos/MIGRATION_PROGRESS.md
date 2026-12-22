# macOS Native SwiftUI Migration Progress & Handoff

> **Last Updated**: 2026-12-22 (after completing & merging Phase 6A)
> **Scope Boundary**: All native macOS work stays strictly inside `native/macos/`. Do **NOT** modify Electron `src/`, `package.json`, `package-lock.json`, Electron packaging/CI scripts, or replace `/Applications/Hermes Bot.app` until Phase 7 Go/No-Go passes and the user explicitly approves replacement.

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
| **Phase 6A** | Shared `GatewaySettingsCache` (per-account `loginVersion` + per-section `writeVersion` read/write/rollback fencing), Models & Reasoning Effort (toolbar inline session picker + profile defaults), Auxiliary Models (always fresh), Fallback Chain, Model Aliases (comment-preserving raw YAML editor + base_url/api_key guard), Provider Env & Pools, Custom Endpoints + validate, Provider OAuth, Account Quota Overview, unified `GatewayConfigSheet` (`⌘⇧,`) | PR #14 | Merged | 56 passed |

---

## 2. Key Architecture Patterns Already in Place (Reuse for Phase 6B–7)

- **Shared HTTP/RPC helpers** in `Sources/HermesCore/Protocol/HermesDashboardClient.swift`:
  - `internal func dashboardRequest(...) -> [String: Any]` (401 dedup refresh + secret scrubbing via `redactSecrets`)
  - `internal func dashboardRequestAny(...) -> Any` (for endpoints returning JSON arrays)
  - `internal func dashboardBinaryRequest(...) -> (data, contentType, suggestedFilename)` (for file/backup downloads)
  - `internal static func profileQuery(_ profile: String, extra: [URLQueryItem] = []) -> String`
  - `internal func callSocketWithAuthRetry(...) -> [String: Any]`
- **Shared settings concurrency cache** in `Sources/HermesCore/Settings/GatewaySettingsCache.swift`:
  - `WorkspaceStore.gatewaySettingsCache` already defines `GatewaySettingsSection` cases for `.skills`, `.toolsets`, `.mcpServers`, `.memory`, `.approvals`, `.workspace`, `.cron`, `.channels`, `.webhooks`, `.moa`, `.operations`.
  - Automatically invalidated on `WorkspaceStore.bumpLoginVersion(for:)` and `deleteGateway(accountId:)`.
  - Use `read` / `beginRead` / `commitRead` / `beginWrite` / `completeWrite` / `rollbackWrite` across all Phase 6B–6D panes.
- **Unified Gateway Config UI** in `Sources/HermesBotMac/Views/GatewayConfigView.swift`:
  - `GatewayConfigSheet` uses a split sidebar (`GatewayConfigTab`). Add new tabs cleanly for 6B, 6C, and 6D inside this sheet.
- **Zero-warning & Zero-heavy-dependency standard**:
  - macOS 14+ native frameworks only (`SwiftUI`, `AppKit`, `Foundation`, `CryptoKit`, `Security`, `Network`, `WebKit`, `AVFoundation`, `Charts`, `UniformTypeIdentifiers`).
  - Every phase runs in its own git worktree & branch from `main`, must pass `cd native/macos && swift test && swift build -c debug --product HermesBotMac` with **0 errors and 0 warnings**, then opens a PR, squash-merges into `main`, syncs `main`, and removes its worktree & branch.

---

## 3. Remaining Phases (Exact Next Steps)

### Phase 6B · Skills, Toolsets & MCP (`feat/macos-phase6b-skills-tools-mcp`)
- **Electron truth**:
  - `src/main/hermes/hermesDashboardSkills.ts`
  - `src/main/hermes/hermesDashboardTools.ts`
  - `src/main/hermes/hermesMcpOAuth.ts`
  - `src/main/hermes/hermesDashboardWorkspace.ts` (`getSkillContent`, `saveSkillContent`, `createSkill`, `lockSkill`)
  - `src/main/hermes/hermesDashboardIntegrations.ts` (`addMcpServer`, `removeMcpServer`, `testMcpServer`, `updateMcpServerTools`)
  - `src/main/hermes/hermesDashboardSessionData.ts` (`listGatewayMcp`, `setProfileCapability`)
- **Deliverables**:
  1. Skills list/toggle/create/lock/`SKILL.md` editor + Skills Hub (sources, official, search, preview, security scan, install/uninstall/update + `/api/actions/:name/status` polling).
  2. Toolsets list/toggle + per-toolset config (provider, models, env vars, post-setup), terminal backends (`/api/tools/terminal/backends`), computer-use status (`/api/tools/computer-use/status`), delegation/runtime/browser settings.
  3. MCP servers list/toggle/add/test/remove/tool include-exclude filter. **Important**: Do NOT expose deprecated `/api/mcp/catalog/install` (HTTP 410 per `docs/hermes-desktop-settings.md`).
  4. Native **MCP OAuth local loopback callback** (`HermesCore/Auth/MCPOAuthLoopbackServer.swift`) using `Network.framework` `NWListener` bound strictly to `127.0.0.1` ephemeral port (`GET /callback`, static CSP `default-src 'none'; sandbox` HTML response, loginVersion fencing, 5-min TTL & deterministic cleanup on logout/cancel).
  5. Add Skills, Toolsets & MCP tabs to `GatewayConfigView.swift` + unit tests (`Phase6BSkillsToolsMCPTests.swift`).

### Phase 6C · Memory, Persona, Approvals & Workspace Files (`feat/macos-phase6c-memory-approvals-workspace`)
- **Electron truth**:
  - `src/main/hermes/hermesDashboardMemory.ts`
  - `src/main/hermes/hermesDashboardWorkspace.ts` (`listWorkspaceFiles`, `readWorkspaceFile`, `writeWorkspaceFile`, `createWorkspaceDir`, `deleteWorkspaceFile`, `renameWorkspacePath`, `listCheckpoints`, `pruneCheckpoints`, `checkpointPruneStatus`)
  - `src/main/hermes/hermesProfileSettings.ts`
- **Deliverables**:
  1. Memory & Persona (`SOUL.md`, memory files editor, learning nodes CRUD, reset, profile rename/export/import, memory provider switch + declared config fields with `when` conditional visibility + setup/dependency output viewer).
  2. Approvals & Security (approval policy & timeout, permanent `command_allowlist` editor, `security.redact_secrets` / `security.allow_private_urls`, file checkpoints list/prune/status).
  3. Managed & Workspace Files browser (strict path normalization rejecting traversal/encoded segments/schemes, list dir, read/optimistic-CAS write text files, mkdir, rename, delete, atomic `NSSavePanel` binary download).
  4. Add Memory/Persona, Approvals/Security & Workspace Files tabs to `GatewayConfigView.swift` + unit tests (`Phase6CMemoryApprovalsWorkspaceTests.swift`).

### Phase 6D · Cron, Channels, Webhooks, MoA & Operations (`feat/macos-phase6d-cron-channels-ops`)
- **Electron truth**:
  - `src/main/hermes/hermesDashboardCron.ts` & `hermesCronJobState.ts`
  - `src/main/hermes/hermesDashboardIntegrations.ts` (channels, QR onboarding, pairings)
  - `src/main/hermes/hermesDashboardOps.ts` (system stats, config issues, curator, doctor, security audit, backup, restart, online update lifecycle, webhooks)
  - `src/main/hermes/hermesDashboardProviders.ts` (`getMoaConfig`, `saveMoaConfig`, `getAnalytics`)
  - `src/main/hermes/hermesDashboardWorkspace.ts` (`readGatewayLogs`)
- **Deliverables**:
  1. Cron jobs CRUD (including v1.0.0 fields `model`, `provider`, `skills`, `workdir`, `timezone`, `script`, `no_agent`, `enabled_toolsets`), pause/resume/run/cancel, job runs history, automation blueprints instantiation.
  2. Messaging channels list, credential config (hot-reload/restart feedback), connection test + `deny_all` security warning, WhatsApp/Telegram QR onboarding, pairings approve/revoke.
  3. Webhooks CRUD & MoA presets editor.
  4. Operations: system resource monitor, `/api/config/issues` validation alerts, Curator status/pause/run, Doctor, Security Audit, Log Viewer (source/level/component/keyword filters), Backup create & download, Gateway Restart, Online Update lifecycle (check, start, wait for `active-work`, safe cancel, `receipt`).
  5. Add Cron, Channels, Webhooks/MoA & Operations tabs to `GatewayConfigView.swift` + unit tests (`Phase6DCronChannelsOpsTests.swift`).

### Phase 7 · Bilingual Polish, Release DMG & Baseline Benchmarks (`feat/macos-phase7-release-polish`)
- **Deliverables**:
  1. Audit & complete Chinese/English bilingual UI strings across all views, verify full macOS menus & keyboard shortcuts (`⌘N`, `⌘K`, `⌘,`, `⌘⇧,`, `⌘⇧G`, `⌘⇧I`, `⌘⇧N`, `⌘⇧E`), verify hide-on-close & Dock reopen behavior.
  2. Run full `cd native/macos && swift test` (0 errors, 0 warnings) and `./scripts/build-app.sh --dmg` to produce Release `native/macos/dist/Hermes Bot.app` and `.dmg` (`com.thauma109.hermesbot.native`).
  3. Measure & record real macOS benchmarks on this machine vs `/Applications/Hermes Bot.app` (Electron):
     - Release `.app` & `.dmg` size (target ≤ 30 MB)
     - Cold launch time (target ≤ 0.5 s) & resident memory RSS (target ≤ 100 MB) via `open -n -g` smoke test
     - Verify zero crash reports in `~/Library/Logs/DiagnosticReports`, then quit native test process cleanly (keeping Electron `/Applications/Hermes Bot.app` untouched).
  4. Merge Phase 7 PR to `main` and present Go/No-Go report to the user before touching `/Applications/Hermes Bot.app`.
