# Changelog

All notable changes to **Hermes Bot** are documented in this file.
Older pre-fork entries below cover upstream BotArk/BotHub releases.

## [0.3.0] - 2027-01-02

### Added

- **Live in-place DOM morphing for Hybrid Intelligent UI (IUI)** (#32): Stream `iui-html` sandboxed widgets incrementally via `hermes-iui:stream-patch` without reloading iframes or flashing white, activating inline scripts cleanly in-place once the code fence closes.
- **Dedicated Hermes system notice UI** (#33): Distinguish Hermes-authored system notices, failure boundaries, and timeline events from regular assistant turns across transcripts, Side Chat, and the side timeline rail, rendering dedicated system rows.
- **Open-source documentation & visual showcase** (#30): Standardized MIT license and third-party notices, added repository social preview, and refreshed the bilingual READMEs (with an animated walkthrough preview added in this release).

### Fixed

- **Large attachment uploads & connection resilience** (#28): Hardened large attachment uploads, WebSocket keepalive handling, and heartbeat recovery against transient disconnects.
- **Sidebar latest chat preview accuracy** (#29): Prevented gateway opener previews from overwriting a Bot's latest active chat preview.
- **Completed todo progress bar cleanup** (#31): Kept previously completed todo progress bars hidden when starting a new turn.

## [0.2.0] - 2026-12-23

### Added

- **Side Chat pane (`⌘L`) & text-selection follow-up** (#27): Highlight any text in a message or toggle the split Side Chat pane to ask isolated follow-up questions without polluting the main thread, with scroll-preserving streaming, saved sub-chats, Command Palette entry, and one-click "Open in main chat".
- **Gateway Bot sidebar section sync** (#27): Bidirectional Bot section synchronization with Hermes Gateway via `ui_meta['hermes-bots']` (`sectionId`/`sectionName`), plus a redesigned **Configure Sections** dialog with inline Bot assignment.
- **Hybrid Intelligent UI (IUI)** (#6): Render interactive native JSX primitives and sandboxed HTML widgets inline inside messages, paired with hardened sandbox protocols and automatic gateway skill sync.
- **Smooth downward-feather streaming text reveal** (#7): Fluid progressive reveal animation for incoming streaming replies.

### Fixed

- **Canonical main chat creation & reliable return-to-main** (#26): Create a Bot's initial main conversation and post-deletion replacement draft with `title: 'Bot Chat'`, remember the pre-switch session across new-chat / history / Side Chat switches, fall back cleanly on legacy Bots without a `'Bot Chat'` title, and exit empty temporary drafts without spurious errors.
- **Intelligent UI iframe reload & live theme sync** (#25): Prevent blank iframes after sandbox reload and keep embedded sandboxes synced with live system theme changes.
- **Streaming reveal RAF scheduling & around-view scroll lock** (#24): Prevent animation frame starvation during fast streaming bursts and clear scroll locks cleanly after exiting around-view.
- **Narrow ChatHeader workspace label overlap** (#27): Responsive container-query layout prevents header workspace badges from overlapping controls on narrow windows.

## [0.1.0] - 2026-12-21

### Added

- Initial open-source macOS desktop release of **Hermes Bot**, a lightweight Grok-Bot-style desktop client for **Hermes Agent v1.0.0+**.
- **Dashboard & API Key login**: Sign in via Hermes Dashboard (WebSocket/HTTP with automatic profile discovery) or standalone API Key (OpenAI-compatible SSE).
- **Multi-bot sidebar & 42 original avatars**: Organize bots across multiple gateways with working/unread indicators, keyboard navigation, and 42 original customizable face avatars.
- **Streaming chat experience**: Real-time SSE/WebSocket streaming with inline tool progress, command approvals, interactive clarify prompts, LaTeX/Markdown rendering, file/image attachments, and a side-rail conversation timeline.
- **Multi-bot group chats**: Collaborate with multiple bots in a unified group workspace with relay tracking and `@mention` routing.
- **Bilingual Chinese / English UI**: Full Simplified Chinese and English interface localization.
- **Gateway management panels**: Manage models & providers, skills & Skills Hub, MCP servers & tool filtering, cron jobs, workspace files, memory/persona, messaging channels, and gateway diagnostics.
- **Security & privacy by default**: macOS Keychain credential protection (`safeStorage`), strict renderer sandboxing (`contextIsolation: true`, `sandbox: true`), and zero telemetry.

## [0.15.1] - 2026-11-25

### Added

- Antigravity universal credential paste import (Cookie header, Bash / Windows cURL, and Cookie-Editor JSON) with verification and rollback on failure.
- Incremental 80-message windowing in long chats with scroll preservation and automatic search expansion.
- Collaboration room search in Command Palette (`⌘K`) with pinned rooms prioritized first.

### Fixed

- Hardened Google OAuth desktop browser fingerprinting across Windows, macOS, and Linux (`window.chrome`, PDF plugins/MIME types, full high-entropy `Sec-CH-UA-*` / `userAgentData`, native `Function.prototype.toString` masking, synchronous iframe realm patching, and Firefox compatibility fingerprint with stale rejection cookie cleanup) to resolve Antigravity Windows login blocks and recognition (#63).
- Persisted verified Antigravity Google `authuser` indices across restarts and kept compatibility mode intact during sign-in polling.
- Used plain-language collaboration room framing for Hark members and allowed `blob:`/`data:` media playback in renderer CSP.

### Changed

- Refactored major monoliths (`SettingsView`, `muse-native/chat`, `MessageBubble`, `dotClient`, `RoomView`, `botStore`), deduplicated inspector parsers into shared helpers, removed unused `AddAccountsDialog`, and code-split non-startup panels into `React.lazy` chunks (−15.6% initial web JS).

## [0.15.0] - 2026-11-24

### Added

- Pin group chats and administrator dispatch rooms to the top of the sidebar.
- Preview Muse browser activity inline in native chat.

### Fixed

- Room handoffs resolve full `@mentions`, survive member renames, and recover when a direct request is mislabeled `[FINAL]`. Bots can also hand off explicitly by ID, and queued members receive the original assigning message.
- Slack replies stay in their original thread, and workspace tool arguments stay local.
- Reduced background work from inspector polling, workspace saves, and idle mobile sync. Hardened account proxy routing and vault writes.

## [0.14.1] - 2026-11-23

### Fixed

- Kept selected workspace excerpts separate from room routing and delivered them to late participants.
- Recovered interrupted handoffs and isolated Hermes sessions across Slack threads.

## [0.14.0] - 2026-11-23

### Added

- Native administrator dispatch with revocable permissions, delegation to room members, and review of their replies.
- Scoped Hark browser previews with refresh in native conversations.
- MCP setup for connecting authorized DS Bot teams to native rooms.

### Fixed

- Discarded pending turns when a room member changes account or agent.

## [0.13.2] - 2026-11-23

### Fixed

- Corrected Muse `session.start` requests and recovered stale gateway routes after HTTP 404 or 400 responses.
- Let room turns fall back to session creation during chat when the Muse session endpoint fails.

## [0.13.1] - 2026-11-23

### Fixed

- Parsed Muse Sentinel approval snapshots and scopes correctly and recovered subscriptions interrupted mid-reply.

## [0.13.0] - 2026-11-23

### Added

- Native Cue streaming chat, agent discovery, full history sync, and an inspector for credits, files, scheduled tasks, skills, and cloud computers.
- Drag and drop bots into and between rooms, and configure workspace MCP tools from the room.
- Recognized Cue bots in iOS and Android workspace sync.

### Fixed

- Improved Cue sign-in and macOS `cuedev://` handoff, Google OAuth popups, and Windows startup.
- Kept Hark projects in sync across windows and restored automatic conversation titles.

## [0.12.1] - 2026-11-22

### Added

- Photo and video attachments in the mobile sync apps, with fullscreen image previews and native video playback.
- Hermes model presets and a persistent custom model ID.

### Fixed

- Migrated Muse session calls to `/api/session/*` and repaired avatar, persona, memory, and quota sync.
- Added HTTPS and authenticated proxy support, and improved Google OAuth in embedded login windows.

## [0.12.0] - 2026-11-22

### Added

- Sand desktop redesign with updated room controls, a room inspector, and a workspace MCP panel.
- Quote replies across six platforms, HTML and Markdown conversation sharing, and in-app Cloud Browser, Cloud Computer, and Credential Vault views.

### Changed

- Reduced desktop memory use by starting native Muse sessions without a WebView and suspending idle embedded views.

## [0.11.1] - 2026-11-22

### Fixed

- Native rooms run independently of the optional Slack bridge.

## [0.11.0] - 2026-11-22

### Added

- Native collaboration rooms with bounded mention-based turns, scoped workspaces, and approval-based local MCP tools.
- Optional Slack Socket Mode bridge for routing channels and threads into rooms.
- Hark project selection and conversation-scoped history, with live subscriptions between sends.

### Fixed

- Reconciled queued mobile messages with desktop acknowledgments and kept reconnect and export snapshots current.
- Kept Hermes approvals and activity with the current run and waited for gateway acceptance before acknowledging a send.

## [0.10.1] - 2026-11-21

### Added

- Standalone iOS and Android bot sessions with a platform picker and isolated sign-ins.
- Expanded image, video, and audio attachments across Hark, Dot, Grok, Hermes, and Muse, and polished PDF previews and the image lightbox.

### Fixed

- Assembled and previewed Muse-generated images reliably and kept old history from appearing beneath new replies.

## [0.10.0] - 2026-11-20

### Added

- Google Antigravity Cloud Agents with native chat and a dedicated inspector.

### Changed

- Refreshed the mobile interface and improved Muse sign-in and Google SSO popups.

## [0.9.0] - 2026-11-19

### Added

- Native Jetpack Compose Android companion with QR pairing, live desktop sync, and direct Hermes access.

### Changed

- Updated the native Android and iOS companion interfaces.

## [0.8.0] - 2026-11-19

### Added

- Native SwiftUI iOS companion with direct QR pairing to BotArk Desktop, live chat and approvals, and encrypted offline export for direct Hermes access.

## [0.7.0] - 2026-11-19

### Added

- Nous Research Hermes Agent integration for local and remote servers, with streaming chat, tool approvals, persistent sessions, scheduled jobs, and skills.
- Public BotArk website on GitHub Pages.

### Fixed

- Restored Hark session and artifact handling.

## [0.6.0] - 2026-11-18

### Changed
- **Rebranded to BotArk**: Official project, repository (`qybaihe/botark`), macOS signed & notarized `.dmg`/`.zip`, and Windows NSIS installer renamed to **BotArk** — with automatic local `userData` migration so existing accounts and sessions carry over seamlessly.
- **Flagship Documentation Overhaul**: Upgraded all 16 localized READMEs with visual Bento workflow galleries, inline platform icons, streamlined quick-start guides, and updated `1280×640` social preview cards.

## [0.5.1] - 2026-11-17

### Changed
- **Redesigned Flagship 3D App Icon ("The Living Nexus")**: Brand-new macOS continuous-curvature squircle `.icns` (10-layer Retina iconset) and Windows `1024×1024` installer icon crafted with dark anodized titanium, four refractive dichroic glass petals, and a sculpted 3D ceramic Bot core.
- **Refreshed Brand Assets & Documentation**: Updated README brand emblem, `1280×640` GitHub social preview card, 16-language README guides, and repository community health templates.

## [0.5.0] - 2026-11-16

### Added
- **Official Apple Developer ID Signed & Notarized macOS Builds**: Both `arm64` (Apple Silicon) and `x64` (Intel) `.dmg` & `.zip` installers open directly without Gatekeeper warnings and support 1-click in-app updates.
- **Grok Bot 1-Account → Multi-Bot Sidebar Sync**: Signing into or importing a single Grok Bot account automatically populates every agent and group room under that account as an individual Bot in the left sidebar. Create new bots on an existing account without re-authenticating.
- **Zero-Bounce Grok Sign-In & Universal Credential Import**: Keeps OAuth popups (Google, X, Apple, GitHub) inside the login partition, blocks external deep-link app hijacking, honors OS system proxies (e.g. Clash / Surge), supports **1-click default browser authorization**, and imports Access Tokens, Cookies, JSON, or API Keys directly.
- **Tailored Right-Side Workbench (`⌘I`)**: Product-specific panels for **Grok Bot**, **ChatGPT Dot**, **Meta Muse**, and **Hark** covering sessions, subagent tasks, memories, skills, schedules, cloud sandboxes, and file libraries.
- **Full-Screen Interactive Quick Guide**: Step-by-step visual walkthrough of the three-column layout, account import entry points, and right-side workbench.

## [0.4.0] - 2026-11-09

### Added
- Multi-platform workspace uniting **Meta Muse**, **Grok Bot**, **Hark**, and **ChatGPT Dot** in one Electron + React desktop client.
- Per-account isolated partitions, Keychain-encrypted token storage, and 1-to-1 HTTP / SOCKS5 proxy pool routing.
- Streaming chat with tool-call traces, interactive approvals, document canvas, and animated `GrokBotMark` avatars.
