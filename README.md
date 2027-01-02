<div align="center">
  <img src="build/hermes-face.png" alt="Hermes Bot" width="88" height="88" />
  <h1>Hermes Bot</h1>
  <p><strong>A lightweight, Grok-Bot-inspired macOS desktop client for Hermes Agent</strong></p>
  <p>
    <a href="https://github.com/Thauma109/HermesBot/releases/latest"><img src="https://img.shields.io/github/v/release/Thauma109/HermesBot?label=release&amp;style=flat-square" alt="Latest Release" /></a>
    <a href="https://github.com/Thauma109/HermesBot/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Thauma109/HermesBot/ci.yml?branch=main&amp;label=CI&amp;style=flat-square" alt="CI Status" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/github/license/Thauma109/HermesBot?style=flat-square" alt="MIT License" /></a>
    <a href="#download--install-macos"><img src="https://img.shields.io/badge/macOS-Apple%20Silicon%20%26%20Intel-111111?logo=apple&amp;style=flat-square" alt="macOS Apple Silicon &amp; Intel" /></a>
  </p>
  <p>
    <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
  </p>
</div>

---

**Hermes Bot** is a fast, local-first macOS desktop client designed for everyday **Hermes Agent** users. It focuses on a clean multi-bot sidebar, responsive streaming chat, and practical gateway controls — intentionally keeping the interface calm and lightweight instead of crowding it with heavy engineering views like session branch trees.

<p align="center">
  <img src="docs/assets/demo-preview.gif" alt="Hermes Bot — Multi-Bot Sidebar, Side Chat (⌘L), and Live Hybrid IUI" width="100%" />
</p>

<details>
  <summary><strong>More screenshots (Light &amp; Dark UI · 42 Original Bot Silhouettes)</strong></summary>
  <br />
  <p align="center">
    <img src="docs/screenshots/chat-light-en.png" alt="Hermes Bot — Light Mode (English)" width="100%" />
  </p>
  <p align="center">
    <img src="docs/screenshots/chat-dark-zh.png" alt="Hermes Bot — Dark Mode (Chinese)" width="100%" />
  </p>
  <p align="center">
    <img src="docs/screenshots/avatar-studio-light.png" alt="Hermes Bot — 42 Original Pure-Color Bot Silhouettes" width="100%" />
  </p>
</details>

## Why Hermes Bot

- **Built for lightweight daily use**: Connect once to your Hermes Dashboard (or API Server) and chat across all your bots in a focused three-column layout.
- **Multi-bot sidebar with expressive avatars**: Auto-syncs every visible profile and sidebar section from your Hermes Dashboard, discovers new bots automatically, and lets you pick from 42 original pure-color bot silhouettes, 11 palettes, and independent eye colors (respects macOS *Reduce Motion*).
- **Clean, dependable chat**: Smooth streaming replies with automatic reconnect recovery, split **Side Chat (`⌘L`)** & text-selection follow-ups, **Hybrid Intelligent UI (IUI)** inline widgets (native JSX + live in-place DOM-morphing HTML sandboxes), dedicated Hermes system notice UI, side tool-progress rail, inline approval & clarify cards, Steer / Queue / Stop-and-Send while busy, minimal 1:1 side timeline, Markdown + LaTeX rendering, inline images, and file/attachment previews.
- **Multi-bot group chats**: View and chat in Hermes Agent multi-bot rooms directly from the sidebar, with member management and history loading.
- **Practical gateway management**: Switch session or default/auxiliary models and reasoning effort, configure providers, fallback chains, model aliases, Skills, toolsets, MCP servers, messaging channels, scheduled tasks, memory/persona files, and workspace files.
- **Full English & Chinese UI**: Automatically follows your macOS language on first launch and can be switched anytime in **Settings**.
- **Local-first privacy**: Zero telemetry, renderer `contextIsolation` + `sandbox`, and credentials encrypted in macOS Keychain via Electron `safeStorage`.

## Hermes Bot vs. Official Hermes Desktop — Who Is It For?

| | **Hermes Bot** | **Official Hermes Desktop** |
| :--- | :--- | :--- |
| **Best for** | Everyday multi-bot chatting, quick switching, and a calm macOS-native feel | Heavy engineering workflows, deep session graph inspection, and full admin ops |
| **Conversation UX** | Linear chat + 1:1 side timeline + split **Side Chat (`⌘L`)** for quick follow-ups | Full session branch tree and multi-branch graph controls |
| **Sidebar & Identity** | Grok-Bot-inspired multi-bot sidebar, bidirectional gateway section sync, 42 original silhouettes | Standard workspace & session-centric navigation |
| **Gateway Config Parity** | Covers daily essentials: models/providers, fallback chains, Skills & Hub, MCP, cron jobs, channels, memory/persona, workspace files, doctor/backup/updates | Full upstream settings surface including remote terminal credentials & custom deny rules |

For the complete feature-by-feature settings comparison, see [docs/hermes-desktop-settings.md](docs/hermes-desktop-settings.md).

## Platform & Compatibility

- **OS**: macOS (Apple Silicon `arm64` & Intel `x64`).
- **Gateway**: Compatible with **Hermes Agent v1.0.0+** (Hermes Dashboard over HTTPS, or Hermes API Server via API Key; HTTP allowed only for local `127.0.0.1` / `[::1]`).

## Download & Install (macOS)

1. Download the latest `.dmg` for your Mac (`arm64` for Apple Silicon, `x64` for Intel) from [GitHub Releases](https://github.com/Thauma109/HermesBot/releases/latest) and verify against `SHA256SUMS.txt` if desired.
2. Drag **Hermes Bot.app** into `/Applications`.
3. **First launch (unsigned open-source build)**: Because this community build is not Apple-notarized, macOS Gatekeeper will warn on first launch. You can allow it in either of two ways:
   - **Terminal (fastest)**:
     ```sh
     xattr -cr "/Applications/Hermes Bot.app"
     ```
     Then open **Hermes Bot** normally.
   - **System Settings**: Try opening the app once, dismiss the prompt, then go to **System Settings → Privacy & Security → Security** and click **Open Anyway**.

## Getting Started

1. Launch **Hermes Bot** and click **Connect Gateway**.
2. Choose **Hermes Dashboard** (enter your HTTPS Dashboard URL and login credentials) to automatically sync all bots on that gateway, or choose **API Key (Hermes API Server)** for a single endpoint.
3. Click any bot in the sidebar to resume its `Bot Chat` or pick another session from the right-hand details panel.
4. Manage gateways anytime in **Settings → Gateways** (re-authenticate, re-sync, disconnect, or remove) and per-bot settings in **Settings → Gateway Config**.

## Scope & Known Boundaries

Hermes Bot intentionally stays lightweight:

- **No session branch tree UI**: Optimized for linear everyday conversations, Side Chat follow-ups, and quick side-timeline navigation rather than complex branching graphs.
- **macOS focused**: Currently built and verified for macOS (`arm64` & `x64` `.dmg` / `.zip` releases).
- **Upstream gateway boundaries**: Single-message server-side history deletion and real-time voice calls are not included.

## Build & Verify from Source

Requires **Node.js 24** and `npm`.

```sh
npm ci
npm run dev
```

Run the full local verification suite (all Vitest tests, Node & Web TypeScript checks, and production bundle):

```sh
npm run verify:local
```

Build a local unsigned macOS Apple Silicon app bundle (`release/mac-arm64/Hermes Bot.app`):

```sh
npm run dist:dir -- --publish never
```

## Contributing & Security

- Contribution workflow & architecture overview: [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/README.md](docs/README.md)
- Support & troubleshooting: [SUPPORT.md](SUPPORT.md)
- Security & privacy policy: [SECURITY.md](SECURITY.md)
- Release history: [CHANGELOG.md](CHANGELOG.md)

## License & Attribution

Licensed under the [MIT License](LICENSE). Third-party notices are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
Hermes Bot is based on [BotArk](https://github.com/qybaihe/botark) (MIT).
