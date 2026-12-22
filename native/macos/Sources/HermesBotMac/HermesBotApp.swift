import AppKit
import HermesCore
import SwiftUI

// MARK: - Native macOS AppDelegate (Frameless Electron-parity Window, Hide on Close, Shortcuts, Wake & Focus Sync)

@MainActor
final class HermesAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    var onSystemWake: (() -> Void)?
    var onDidBecomeActive: (() -> Void)?
    var onWillTerminate: (() -> Void)?
    var onKeyEvent: ((NSEvent) -> Bool)?

    private var lastWakeAt: Date = .distantPast
    private var isQuitting = false
    private var keyMonitor: Any?

    func applicationDidFinishLaunching(_ notification: Notification) {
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

        // Local shortcut monitor for ⌘1-9, ⌥↑/⌥↓ (mirrors Electron src/renderer/src/lib/shortcuts.ts)
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self else { return event }
            if self.onKeyEvent?(event) == true {
                return nil
            }
            return event
        }

        DispatchQueue.main.async { [weak self] in
            self?.configureMainWindows()
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        onDidBecomeActive?()
    }

    func applicationWillTerminate(_ notification: Notification) {
        isQuitting = true
        if let keyMonitor {
            NSEvent.removeMonitor(keyMonitor)
            self.keyMonitor = nil
        }
        onWillTerminate?()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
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
        sender.orderOut(nil)
        return false
    }

    @objc private func handleWindowDidBecomeMain(_ notification: Notification) {
        if let window = notification.object as? NSWindow, window.canBecomeMain {
            configureWindowChrome(window)
        }
    }

    private func configureMainWindows() {
        for window in NSApp.windows where window.canBecomeMain {
            configureWindowChrome(window)
        }
    }

    private func configureWindowChrome(_ window: NSWindow) {
        if window.delegate == nil {
            window.delegate = self
        }
        // Match Electron hiddenInset frameless macOS chrome
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.styleMask.insert(.fullSizeContentView)
        window.isMovableByWindowBackground = false
        window.toolbar = nil
    }

    @objc private func handleWakeNotification() {
        let now = Date()
        guard now.timeIntervalSince(lastWakeAt) >= 5.0 else { return }
        lastWakeAt = now
        onSystemWake?()
    }
}

// MARK: - Root Three-Pane Frameless AppShell (1:1 Parity with Electron src/renderer/src/components/layout/AppShell.tsx)

struct MainWorkspaceView: View {
    @Bindable var store: WorkspaceStore
    @State private var sidebarWidth: CGFloat = HermesTheme.sidebarDefaultWidth
    @State private var sidebarCollapsed: Bool = false
    @State private var sidebarDragStartWidth: CGFloat?
    @State private var infoPanelWidth: CGFloat = HermesTheme.infoPanelDefaultWidth
    @State private var infoDragStartWidth: CGFloat?
    @State private var inspectorPresented: Bool = false

    @State private var showConnectSheet: Bool = false
    @State private var showCreateGroupSheet: Bool = false
    @State private var showCommandPalette: Bool = false
    @State private var showSettingsSheet: Bool = false
    @State private var showGatewayConfigSheet: Bool = false
    @State private var gatewayConfigInitialBotId: String?
    @State private var gatewayConfigInitialTab: GatewayConfigTab = .models
    @State private var avatarEditorBot: BotProfile?

    private var effectiveSidebarWidth: CGFloat {
        sidebarCollapsed ? HermesTheme.sidebarCollapsedWidth : sidebarWidth
    }

    var body: some View {
        let l = store.l10n
        HStack(spacing: 0) {
            // Left Pane — Sidebar (#F5F5F5 light / #0E0E0E dark)
            ZStack(alignment: .trailing) {
                SidebarView(
                    store: store,
                    collapsed: sidebarCollapsed,
                    showConnectSheet: $showConnectSheet,
                    showCreateGroupSheet: $showCreateGroupSheet,
                    showCommandPalette: $showCommandPalette,
                    showSettingsSheet: $showSettingsSheet,
                    avatarEditorBot: $avatarEditorBot
                )
                .frame(width: effectiveSidebarWidth)
                .background(HermesTheme.canvas)

                // Hairline right divider + drag resize handle (captures start width cleanly, no compounding!)
                PaneResizeHandle(side: .right) { totalDelta in
                    let start = sidebarDragStartWidth ?? effectiveSidebarWidth
                    if sidebarDragStartWidth == nil { sidebarDragStartWidth = start }
                    let candidate = start + totalDelta
                    if candidate < HermesTheme.sidebarCollapseThreshold {
                        sidebarCollapsed = true
                    } else {
                        sidebarCollapsed = false
                        sidebarWidth = min(max(candidate, HermesTheme.sidebarMinWidth), HermesTheme.sidebarMaxWidth)
                    }
                } onDragEnd: {
                    sidebarDragStartWidth = nil
                } onDoubleClick: {
                    sidebarDragStartWidth = nil
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.84)) {
                        sidebarCollapsed = false
                        sidebarWidth = HermesTheme.sidebarDefaultWidth
                    }
                }
            }
            .frame(width: effectiveSidebarWidth)

            // Center + Right Panes (#FCFCFC light / #121212 dark)
            HStack(spacing: 0) {
                Group {
                    if let room = store.selectedGroupRoom {
                        GroupChatView(
                            store: store,
                            room: room,
                            inspectorPresented: $inspectorPresented
                        )
                    } else if let bot = store.selectedBot {
                        ChatView(
                            store: store,
                            bot: bot,
                            inspectorPresented: $inspectorPresented,
                            avatarEditorBot: $avatarEditorBot
                        )
                    } else {
                        welcomeEmptyView(l: l)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(HermesTheme.main)

                if inspectorPresented && (store.selectedBot != nil || store.selectedGroupRoom != nil) {
                    ZStack(alignment: .leading) {
                        Group {
                            if let room = store.selectedGroupRoom {
                                GroupInspectorView(store: store, room: room)
                            } else if let bot = store.selectedBot {
                                InspectorView(
                                    store: store,
                                    bot: bot,
                                    isPresented: $inspectorPresented,
                                    avatarEditorBot: $avatarEditorBot
                                )
                            }
                        }
                        .frame(width: infoPanelWidth)
                        .background(HermesTheme.main)

                        PaneResizeHandle(side: .left) { totalDelta in
                            let start = infoDragStartWidth ?? infoPanelWidth
                            if infoDragStartWidth == nil { infoDragStartWidth = start }
                            let candidate = start - totalDelta
                            infoPanelWidth = min(max(candidate, HermesTheme.infoPanelMinWidth), HermesTheme.infoPanelMaxWidth)
                        } onDragEnd: {
                            infoDragStartWidth = nil
                        } onDoubleClick: {
                            infoDragStartWidth = nil
                            withAnimation(.spring(response: 0.28, dampingFraction: 0.84)) {
                                infoPanelWidth = HermesTheme.infoPanelDefaultWidth
                            }
                        }
                    }
                    .frame(width: infoPanelWidth)
                    .transition(.opacity)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(HermesTheme.main)
        }
        .ignoresSafeArea(.container, edges: .top)
        .frame(minWidth: 960, minHeight: 620)
        .sheet(isPresented: $showConnectSheet) {
            ConnectGatewaySheet(store: store)
        }
        .sheet(isPresented: $showCreateGroupSheet) {
            CreateGroupChatSheet(store: store)
        }
        .sheet(isPresented: $showCommandPalette) {
            CommandPaletteSheet(store: store, showConnectSheet: $showConnectSheet)
        }
        .sheet(isPresented: $showSettingsSheet) {
            HermesSettingsSheet(store: store, showConnectSheet: $showConnectSheet)
        }
        .sheet(isPresented: $showGatewayConfigSheet) {
            GatewayConfigSheet(
                store: store,
                initialBotId: gatewayConfigInitialBotId ?? store.selectedBot?.id,
                initialTab: gatewayConfigInitialTab
            )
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
            withAnimation(.easeOut(duration: 0.16)) {
                inspectorPresented.toggle()
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .hermesOpenGatewayConfig)) { note in
            if let payload = note.object as? GatewayConfigLaunchPayload {
                gatewayConfigInitialBotId = payload.botId
                gatewayConfigInitialTab = payload.tab
            } else {
                gatewayConfigInitialBotId = note.object as? String
                gatewayConfigInitialTab = .models
            }
            showGatewayConfigSheet = true
        }
        .onReceive(NotificationCenter.default.publisher(for: .hermesOpenCreateGroup)) { _ in
            showCreateGroupSheet = true
        }
        .onReceive(NotificationCenter.default.publisher(for: .hermesOpenSettings)) { _ in
            showSettingsSheet = true
        }
    }

    @ViewBuilder
    private func welcomeEmptyView(l: L10n) -> some View {
        VStack(spacing: 16) {
            WindowDragArea().frame(height: HermesTheme.headerHeight)
            Spacer()
            HermesFaceView(
                avatar: BotAvatarConfig(shape: "squircle", color: "violet", eyes: .auto),
                state: .idle,
                size: 72
            )
            Text("Hermes Bot")
                .font(.system(size: 19, weight: .semibold))
                .foregroundStyle(HermesTheme.ink)
            Text(l.t("接入 Hermes Dashboard 或 API Server 开始对话", "Connect a Hermes Dashboard or API Server to start chatting"))
                .font(.system(size: 13))
                .foregroundStyle(HermesTheme.inkMuted)
            HermesSurfaceButton(variant: .primary) {
                showConnectSheet = true
            } label: {
                Text(l.t("连接 Hermes", "Connect Hermes"))
                    .font(.system(size: 13.5, weight: .medium))
                    .padding(.horizontal, 18)
                    .padding(.vertical, 8)
            }
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

public struct GatewayConfigLaunchPayload {
    public let botId: String?
    public let tab: GatewayConfigTab
    public init(botId: String?, tab: GatewayConfigTab = .models) {
        self.botId = botId
        self.tab = tab
    }
}

private struct PaneResizeHandle: View {
    enum Side { case left, right }
    let side: Side
    let onDragDelta: (CGFloat) -> Void
    let onDragEnd: () -> Void
    let onDoubleClick: () -> Void

    @State private var isHovered = false
    @State private var isDragging = false

    var body: some View {
        ZStack {
            Rectangle()
                .fill(HermesTheme.line)
                .frame(width: 0.5)
            Rectangle()
                .fill(isDragging ? HermesTheme.accent600 : (isHovered ? HermesTheme.lineStrong : Color.clear))
                .frame(width: 2)
                .clipShape(Capsule())
                .animation(.easeOut(duration: 0.14), value: isHovered)
        }
        .frame(width: 8)
        .contentShape(Rectangle())
        .onHover { hovering in
            if hovering && !isHovered {
                isHovered = true
                NSCursor.resizeLeftRight.push()
            } else if !hovering && isHovered {
                isHovered = false
                NSCursor.pop()
            }
        }
        .onDisappear {
            if isHovered {
                isHovered = false
                NSCursor.pop()
            }
        }
        .gesture(
            DragGesture(minimumDistance: 1, coordinateSpace: .global)
                .onChanged { value in
                    isDragging = true
                    onDragDelta(value.translation.width)
                }
                .onEnded { _ in
                    isDragging = false
                    onDragEnd()
                }
        )
        .onTapGesture(count: 2) {
            onDoubleClick()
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
    static let hermesFocusComposer = Notification.Name("hermes.focusComposer")
    static let hermesOpenSettings = Notification.Name("hermes.openSettings")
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
                    // Global shortcuts matching Electron src/renderer/src/lib/shortcuts.ts:
                    // ⌘1–⌘9 switch bots + focus composer, ⌥↑/⌥↓ adjacent bot, ⌘I toggle details
                    appDelegate.onKeyEvent = { [store] event in
                        // Ignore while a modal sheet is open
                        if let keyWin = NSApp.keyWindow, keyWin.isSheet || keyWin.sheetParent != nil {
                            return false
                        }
                        let mods = event.modifierFlags.intersection([.command, .option, .control, .shift])
                        if mods == .command, let chars = event.charactersIgnoringModifiers, chars.count == 1,
                           let digit = Int(chars), digit >= 1, digit <= 9 {
                            if store.selectBot(atSidebarIndex: digit - 1) {
                                NotificationCenter.default.post(name: .hermesFocusComposer, object: nil)
                                return true
                            }
                        }
                        if mods == .option {
                            // Avoid intercepting Option+Up/Down inside editable text views
                            let isEditingText = (NSApp.keyWindow?.firstResponder as? NSTextView)?.isEditable == true
                            if !isEditingText {
                                if event.keyCode == 126 { // Up Arrow
                                    if store.selectAdjacentBot(delta: -1) { return true }
                                } else if event.keyCode == 125 { // Down Arrow
                                    if store.selectAdjacentBot(delta: 1) { return true }
                                }
                            }
                        }
                        return false
                    }
                    await store.hydrate()
                }
        }
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1120, height: 740)
        .commands {
            CommandGroup(replacing: .appSettings) {
                Button(store.l10n.t("设置…", "Settings…")) {
                    NotificationCenter.default.post(name: .hermesOpenSettings, object: nil)
                }
                .keyboardShortcut(",", modifiers: .command)
            }

            CommandGroup(replacing: .newItem) {
                Button(store.l10n.t("新建对话", "New Chat")) {
                    if let bot = store.selectedBot {
                        store.createNewSession(for: bot.id)
                        NotificationCenter.default.post(name: .hermesFocusComposer, object: nil)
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
            }

            CommandMenu(store.l10n.t("导航", "Navigate")) {
                Button(store.l10n.t("快速搜索与切换 Bot", "Quick Search & Switch Bot")) {
                    NotificationCenter.default.post(name: .hermesOpenCommandPalette, object: nil)
                }
                .keyboardShortcut("k", modifiers: .command)

                Button(store.l10n.t("显示 / 隐藏详情栏", "Toggle Details Panel")) {
                    NotificationCenter.default.post(name: .hermesToggleInspector, object: nil)
                }
                .keyboardShortcut("i", modifiers: .command)

                Button(store.l10n.t("Hermes 网关配置…", "Hermes Gateway Configuration…")) {
                    NotificationCenter.default.post(name: .hermesOpenGatewayConfig, object: store.selectedBot?.id)
                }
                .keyboardShortcut(",", modifiers: [.command, .shift])

                Divider()

                ForEach(1...9, id: \.self) { num in
                    Button(store.l10n.t("切换到第 \(num) 个 Bot", "Switch to Bot \(num)")) {
                        if store.selectBot(atSidebarIndex: num - 1) {
                            NotificationCenter.default.post(name: .hermesFocusComposer, object: nil)
                        }
                    }
                    .keyboardShortcut(KeyEquivalent(Character("\(num)")), modifiers: .command)
                }
            }
        }

        Settings {
            HermesSettingsView(store: store)
        }
    }
}
