import AppKit
import HermesCore
import SwiftUI

// MARK: - Native macOS AppDelegate (Hide on Close, Dock Reopen, Sleep/Unlock Wake)

@MainActor
final class HermesAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    var onSystemWake: (() -> Void)?
    var onDidBecomeActive: (() -> Void)?
    var onWillTerminate: (() -> Void)?
    private var lastWakeAt: Date = .distantPast
    private var isQuitting = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Ensure standard foreground macOS app behavior even when launched via `swift run`.
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)

        NSWorkspace.shared.notificationCenter.addObserver(
            self,
            selector: #selector(handleWakeNotification),
            name: NSWorkspace.didWakeNotification,
            object: nil
        )
        DistributedNotificationCenter.default().addObserver(
            self,
            selector: #selector(handleWakeNotification),
            name: Notification.Name("com.apple.screenIsUnlocked"),
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleWindowDidBecomeMain(_:)),
            name: NSWindow.didBecomeMainNotification,
            object: nil
        )

        DispatchQueue.main.async { [weak self] in
            self?.attachCloseDelegateToMainWindow()
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        onDidBecomeActive?()
    }

    func applicationWillTerminate(_ notification: Notification) {
        isQuitting = true
        onWillTerminate?()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        // Stay alive in Dock so Hermes WebSocket sessions stay connected, matching Electron index.ts
        false
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            for window in sender.windows where window.canBecomeMain {
                window.makeKeyAndOrderFront(nil)
            }
        }
        sender.activate(ignoringOtherApps: true)
        return true
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if isQuitting { return true }
        // Hide window instead of destroying WebSocket state
        sender.orderOut(nil)
        return false
    }

    @objc private func handleWindowDidBecomeMain(_ notification: Notification) {
        if let window = notification.object as? NSWindow, window.canBecomeMain, window.delegate == nil {
            window.delegate = self
        }
    }

    private func attachCloseDelegateToMainWindow() {
        for window in NSApp.windows where window.canBecomeMain {
            if window.delegate == nil {
                window.delegate = self
            }
        }
    }

    @objc private func handleWakeNotification() {
        let now = Date()
        guard now.timeIntervalSince(lastWakeAt) >= 5.0 else { return }
        lastWakeAt = now
        onSystemWake?()
    }
}

// MARK: - Root Three-Pane macOS Window

struct MainWorkspaceView: View {
    @Bindable var store: WorkspaceStore
    @State private var columnVisibility: NavigationSplitViewVisibility = .all
    @State private var inspectorPresented: Bool = true
    @State private var showConnectSheet: Bool = false
    @State private var showCreateGroupSheet: Bool = false
    @State private var showCommandPalette: Bool = false
    @State private var showGatewayConfigSheet: Bool = false
    @State private var gatewayConfigInitialBotId: String?
    @State private var avatarEditorBot: BotProfile?

    var body: some View {
        let l = store.l10n
        NavigationSplitView(columnVisibility: $columnVisibility) {
            SidebarView(
                store: store,
                showConnectSheet: $showConnectSheet,
                showCreateGroupSheet: $showCreateGroupSheet,
                avatarEditorBot: $avatarEditorBot
            )
            .navigationSplitViewColumnWidth(min: 210, ideal: 250, max: 340)
        } detail: {
            if let room = store.selectedGroupRoom {
                GroupChatView(
                    store: store,
                    room: room,
                    inspectorPresented: $inspectorPresented
                )
                .inspector(isPresented: $inspectorPresented) {
                    GroupInspectorView(store: store, room: room)
                }
            } else if let bot = store.selectedBot {
                ChatView(
                    store: store,
                    bot: bot,
                    inspectorPresented: $inspectorPresented,
                    avatarEditorBot: $avatarEditorBot
                )
                .inspector(isPresented: $inspectorPresented) {
                    InspectorView(
                        store: store,
                        bot: bot,
                        avatarEditorBot: $avatarEditorBot
                    )
                }
            } else {
                VStack(spacing: 16) {
                    HermesFaceView(
                        avatar: BotAvatarConfig(shape: "squircle", color: "violet", eyes: .auto),
                        state: .idle,
                        size: 78
                    )
                    Text("Hermes Bot")
                        .font(.system(size: 22, weight: .bold))
                    Text(l.t("轻快克制的原生 macOS Hermes Agent 客户端", "Lightweight native macOS desktop client for Hermes Agent"))
                        .font(.system(size: 13.5))
                        .foregroundStyle(.secondary)
                    Button {
                        showConnectSheet = true
                    } label: {
                        Label(l.t("接入 Hermes 网关", "Connect Hermes Gateway"), systemImage: "plus.circle.fill")
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.large)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(minWidth: 920, minHeight: 620)
        .sheet(isPresented: $showConnectSheet) {
            ConnectGatewaySheet(store: store)
        }
        .sheet(isPresented: $showCreateGroupSheet) {
            CreateGroupChatSheet(store: store)
        }
        .sheet(isPresented: $showCommandPalette) {
            CommandPaletteSheet(store: store, showConnectSheet: $showConnectSheet)
        }
        .sheet(isPresented: $showGatewayConfigSheet) {
            GatewayConfigSheet(store: store, initialBotId: gatewayConfigInitialBotId ?? store.selectedBot?.id)
        }
        .sheet(item: $avatarEditorBot) { bot in
            BotAvatarStudioSheet(store: store, bot: bot)
        }
        .onReceive(NotificationCenter.default.publisher(for: .hermesOpenCommandPalette)) { _ in
            showCommandPalette.toggle()
        }
        .onReceive(NotificationCenter.default.publisher(for: .hermesOpenConnectGateway)) { _ in
            showConnectSheet = true
        }
        .onReceive(NotificationCenter.default.publisher(for: .hermesToggleInspector)) { _ in
            inspectorPresented.toggle()
        }
        .onReceive(NotificationCenter.default.publisher(for: .hermesOpenGatewayConfig)) { note in
            gatewayConfigInitialBotId = note.object as? String
            showGatewayConfigSheet = true
        }
        .onReceive(NotificationCenter.default.publisher(for: .hermesOpenCreateGroup)) { _ in
            showCreateGroupSheet = true
        }
    }
}

extension Notification.Name {
    static let hermesOpenCommandPalette = Notification.Name("hermes.openCommandPalette")
    static let hermesOpenConnectGateway = Notification.Name("hermes.openConnectGateway")
    static let hermesToggleInspector = Notification.Name("hermes.toggleInspector")
    static let hermesOpenGatewayConfig = Notification.Name("hermes.openGatewayConfig")
    static let hermesOpenCreateGroup = Notification.Name("hermes.openCreateGroup")
    static let hermesExportCurrentChat = Notification.Name("hermes.exportCurrentChat")
}

// MARK: - App Entry Point

@main
struct HermesBotMacApp: App {
    @NSApplicationDelegateAdaptor(HermesAppDelegate.self) private var appDelegate
    @State private var store = WorkspaceStore()

    var body: some Scene {
        WindowGroup("Hermes Bot") {
            MainWorkspaceView(store: store)
                .task {
                    appDelegate.onSystemWake = { [store] in
                        Task { await store.handleSystemWake() }
                    }
                    appDelegate.onDidBecomeActive = { [store] in
                        Task { await store.handleAppDidBecomeActive() }
                    }
                    appDelegate.onWillTerminate = { [store] in
                        store.flushSaveNow()
                    }
                    await store.hydrate()
                }
        }
        .windowStyle(.hiddenTitleBar)
        .windowToolbarStyle(.unified)
        .defaultSize(width: 1120, height: 740)
        .commands {
            CommandGroup(replacing: .newItem) {
                Button(store.l10n.t("新建对话", "New Chat")) {
                    if let bot = store.selectedBot {
                        store.createNewSession(for: bot.id)
                    }
                }
                .keyboardShortcut("n", modifiers: .command)

                Button(store.l10n.t("新建多 Bot 群聊…", "New Multi-Bot Group Chat…")) {
                    NotificationCenter.default.post(name: .hermesOpenCreateGroup, object: nil)
                }
                .keyboardShortcut("n", modifiers: [.command, .shift])

                Button(store.l10n.t("接入网关…", "Connect Gateway…")) {
                    NotificationCenter.default.post(name: .hermesOpenConnectGateway, object: nil)
                }
                .keyboardShortcut("g", modifiers: [.command, .shift])

                Divider()

                Button(store.l10n.t("同步当前对话", "Sync Current Chat")) {
                    Task { await store.syncActiveConversation() }
                }
                .keyboardShortcut("r", modifiers: .command)

                Button(store.l10n.t("导出当前对话…", "Export Current Chat…")) {
                    NotificationCenter.default.post(name: .hermesExportCurrentChat, object: nil)
                }
                .keyboardShortcut("e", modifiers: [.command, .shift])

                Button(store.l10n.t("网关配置…", "Gateway Configuration…")) {
                    NotificationCenter.default.post(name: .hermesOpenGatewayConfig, object: nil)
                }
                .keyboardShortcut(",", modifiers: [.command, .shift])

                Button(store.l10n.t("命令面板", "Command Palette")) {
                    NotificationCenter.default.post(name: .hermesOpenCommandPalette, object: nil)
                }
                .keyboardShortcut("k", modifiers: .command)
            }

            CommandGroup(after: .sidebar) {
                Button(store.l10n.t("切换详情与进度栏", "Toggle Inspector")) {
                    NotificationCenter.default.post(name: .hermesToggleInspector, object: nil)
                }
                .keyboardShortcut("i", modifiers: [.command, .shift])
            }
        }

        Settings {
            HermesSettingsView(store: store)
        }
    }
}
