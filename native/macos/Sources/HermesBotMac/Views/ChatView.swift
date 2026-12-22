import AppKit
import HermesCore
import SwiftUI
import UniformTypeIdentifiers

public struct ChatView: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    @Binding var inspectorPresented: Bool
    @Binding var avatarEditorBot: BotProfile?

    @State private var draftText: String = ""
    @State private var pendingAttachments: [AttachmentItem] = []
    @State private var pendingQuote: ReplyQuote?
    @State private var lightboxPayload: LightboxPayload?
    @State private var showExportSheet = false
    @State private var showBackgroundProcesses = false
    @State private var showModelPicker = false
    @State private var showTimelineRail = true
    @State private var focusedMessageId: String?

    private var messages: [ChatMessage] { store.currentMessages(for: bot) }
    private var timelineAnchors: [TimelineAnchor] { TimelineRailHelper.buildAnchors(from: messages) }
    private var subagents: [SubagentView] { store.subagentsByBot[bot.id] ?? [] }
    private var backgroundProcesses: [BackgroundProcessView] { store.backgroundProcessesByBot[bot.id] ?? [] }
    private var pagination: SessionPaginationState? { store.currentPagination(for: bot) }
    private var queuedSends: [QueuedSendItem] { store.queuedSends(for: bot.id) }
    private var isStreaming: Bool { store.streamingBotIds.contains(bot.id) }
    private var isLoadingEarlier: Bool {
        store.loadingEarlierScopes.contains(store.conversationScope(botId: bot.id, sessionId: bot.activeSessionId))
    }
    private var pendingApprovals: [ApprovalRequest] { store.approvalsByBot[bot.id] ?? [] }
    private var pendingClarifies: [ClarifyRequest] { store.clarifiesByBot[bot.id] ?? [] }
    private var account: AccountRecord? { store.account(for: bot) }
    private var canRewindMessages: Bool {
        account?.authMode == .dashboard
            && !isStreaming
            && bot.activeSessionId != nil
            && !(bot.activeSessionId?.hasPrefix("draft-") ?? true)
    }

    public var body: some View {
        let l = store.l10n
        VStack(spacing: 0) {
            // Optional error banner
            if let error = store.bannerError, !error.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.orange)
                    Text(error)
                        .font(.system(size: 12))
                        .lineLimit(2)
                    Spacer()
                    Button {
                        store.bannerError = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 11, weight: .semibold))
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(Color.orange.opacity(0.12))
                Divider()
            }

            if !subagents.isEmpty {
                SubagentProgressBanner(subagents: subagents, l10n: l)
                Divider()
            }

            // Message feed or welcoming empty state
            if messages.isEmpty {
                emptyState(l: l)
            } else {
                ScrollViewReader { proxy in
                    ZStack(alignment: .trailing) {
                        ScrollView {
                            LazyVStack(alignment: .leading, spacing: 14) {
                                if pagination?.hasMore == true {
                                    HStack {
                                        Spacer()
                                        Button {
                                            Task { await store.loadEarlierMessages(botId: bot.id) }
                                        } label: {
                                            if isLoadingEarlier {
                                                HStack(spacing: 6) {
                                                    ProgressView().controlSize(.mini)
                                                    Text(l.t("正在加载更早历史…", "Loading earlier messages…"))
                                                }
                                            } else {
                                                Label(l.t("加载更早历史", "Load Earlier Messages"), systemImage: "clock.arrow.circlepath")
                                            }
                                        }
                                        .buttonStyle(.bordered)
                                        .controlSize(.small)
                                        .disabled(isLoadingEarlier)
                                        Spacer()
                                    }
                                    .padding(.bottom, 4)
                                }

                                ForEach(messages) { message in
                                    let rewindRowId: Int? = {
                                        guard canRewindMessages,
                                              case .ready(let rowId, _) = HermesRewindHelper.targetRow(for: message) else {
                                            return nil
                                        }
                                        return rowId
                                    }()
                                    MessageRowView(
                                        store: store,
                                        message: message,
                                        bot: bot,
                                        bubbleStyle: store.preferences.bubbleStyle,
                                        smoothStreaming: store.preferences.smoothStreaming,
                                        activityText: message.delivery == .streaming ? store.activityTextByBot[bot.id] : nil,
                                        isHighlighted: focusedMessageId == message.id,
                                        l10n: l,
                                        onOpenLightbox: { payload in lightboxPayload = payload },
                                        onQuote: !message.text.isEmpty ? {
                                            pendingQuote = ReplyQuote(
                                                messageId: message.id,
                                                role: message.role,
                                                snippet: String(message.text.trimmingCharacters(in: .whitespacesAndNewlines).prefix(160))
                                            )
                                        } : nil,
                                        onRetry: (message.delivery == .failed || message.delivery == .noReply)
                                            ? { _ = store.retryMessage(botId: bot.id, messageId: message.id) }
                                            : nil,
                                        onRewind: rewindRowId.map { rowId in
                                            { Task { await store.rewindSession(botId: bot.id, targetMessageId: rowId) } }
                                        }
                                    )
                                    .id(message.id)
                                }

                                // Inline approval cards
                                ForEach(pendingApprovals) { approval in
                                    ApprovalCardView(approval: approval, l10n: l) { decision in
                                        Task { await store.respondToApproval(botId: bot.id, approval: approval, decision: decision) }
                                    }
                                    .id("approval-\(approval.id)")
                                }

                                // Inline clarify cards
                                ForEach(pendingClarifies) { clarify in
                                    ClarifyCardView(clarify: clarify, l10n: l) { answer in
                                        Task { await store.respondToClarify(botId: bot.id, clarify: clarify, answer: answer) }
                                    }
                                    .id("clarify-\(clarify.id)")
                                }

                                Color.clear
                                    .frame(height: 6)
                                    .id("chat-bottom-anchor")
                            }
                            .padding(.leading, 20)
                            .padding(.trailing, showTimelineRail && timelineAnchors.count >= 2 ? 34 : 20)
                            .padding(.vertical, 16)
                        }

                        if showTimelineRail && timelineAnchors.count >= 2 {
                            TimelineRailView(
                                anchors: timelineAnchors,
                                activeMessageId: focusedMessageId ?? timelineAnchors.last?.messageId,
                                chinese: store.preferences.language != .english
                            ) { anchor in
                                focusedMessageId = anchor.messageId
                                withAnimation(.easeInOut(duration: 0.22)) {
                                    proxy.scrollTo(anchor.messageId, anchor: .top)
                                }
                                DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) {
                                    if focusedMessageId == anchor.messageId {
                                        focusedMessageId = nil
                                    }
                                }
                            }
                            .padding(.trailing, 4)
                        }
                    }
                    .onChange(of: messages.count) { _, _ in
                        withAnimation(.easeOut(duration: 0.18)) {
                            proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
                        }
                    }
                    .onChange(of: messages.last?.text.count ?? 0) { _, _ in
                        proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
                    }
                }
            }

            Divider()

            // Composer
            composerArea(l: l)
        }
        .toolbar {
            ToolbarItem(placement: .navigation) {
                HStack(spacing: 8) {
                    Button {
                        avatarEditorBot = bot
                    } label: {
                        HermesFaceView(
                            avatar: bot.avatar,
                            state: store.faceState(for: bot),
                            size: 26,
                            animated: true,
                            followCursor: true
                        )
                    }
                    .buttonStyle(.plain)
                    .help(l.t("点击更换造型与配色", "Customize bot shape & color"))

                    VStack(alignment: .leading, spacing: 1) {
                        Text(bot.title)
                            .font(.system(size: 13.5, weight: .semibold))
                        HStack(spacing: 5) {
                            if let model = bot.model ?? account?.model {
                                if account?.authMode == .dashboard {
                                    Button {
                                        showModelPicker.toggle()
                                    } label: {
                                        HStack(spacing: 3) {
                                            Text(model)
                                                .font(.system(size: 11))
                                            if let effort = store.sessionModelByBot[bot.id]?.reasoningEffort {
                                                Text("· \(effort.displayName)")
                                                    .font(.system(size: 10.5))
                                            }
                                            Image(systemName: "chevron.down")
                                                .font(.system(size: 8.5, weight: .semibold))
                                        }
                                        .foregroundStyle(.secondary)
                                    }
                                    .buttonStyle(.plain)
                                    .popover(isPresented: $showModelPicker, arrowEdge: .bottom) {
                                        SessionModelPickerPopover(store: store, bot: bot)
                                    }
                                    .help(l.t("切换会话模型与推理强度", "Switch session model & reasoning effort"))
                                } else {
                                    Text(model)
                                        .font(.system(size: 11))
                                        .foregroundStyle(.secondary)
                                }
                            }
                            if isStreaming, let activity = store.activityTextByBot[bot.id] {
                                Text("· \(activity)")
                                    .font(.system(size: 11))
                                    .foregroundStyle(Color.accentColor)
                            }
                        }
                    }
                }
            }

            ToolbarItemGroup(placement: .primaryAction) {
                Button {
                    store.createNewSession(for: bot.id)
                } label: {
                    Label(l.t("新建对话", "New Chat"), systemImage: "square.and.pencil")
                }
                .disabled(store.sessionCreationBlockedReason(for: bot.id) != nil)
                .help(store.sessionCreationBlockedReason(for: bot.id) ?? l.t("新建对话 (⌘N)", "New Chat (⌘N)"))

                Button {
                    showExportSheet = true
                } label: {
                    Label(l.t("导出对话", "Export Chat"), systemImage: "square.and.arrow.up")
                }
                .disabled(messages.isEmpty)
                .help(l.t("导出为 Markdown / HTML (⌘⇧E)", "Export as Markdown / HTML (⌘⇧E)"))

                Button {
                    inspectorPresented.toggle()
                } label: {
                    Label(l.t("详情与进度", "Inspector"), systemImage: "sidebar.right")
                }
                .help(l.t("切换右栏详情 (⌘⇧I)", "Toggle Inspector (⌘⇧I)"))
            }
        }
        .sheet(item: $lightboxPayload) { payload in
            ImageLightboxSheet(payload: payload, l10n: l)
        }
        .sheet(isPresented: $showExportSheet) {
            let currentSessionTitle = store.currentSessions(for: bot).first(where: { $0.id == bot.activeSessionId })?.title ?? bot.title
            ExportConversationSheet(title: currentSessionTitle, botTitle: bot.title, messages: messages, l10n: l)
        }
        .sheet(isPresented: $showBackgroundProcesses) {
            BackgroundProcessSheet(store: store, botId: bot.id, l10n: l)
        }
        .onReceive(NotificationCenter.default.publisher(for: .hermesExportCurrentChat)) { _ in
            if !messages.isEmpty {
                showExportSheet = true
            }
        }
    }

    @ViewBuilder
    private func emptyState(l: L10n) -> some View {
        VStack(spacing: 14) {
            Spacer()
            Button {
                avatarEditorBot = bot
            } label: {
                HermesFaceView(
                    avatar: bot.avatar,
                    state: store.faceState(for: bot),
                    size: 72,
                    animated: true,
                    followCursor: true
                )
            }
            .buttonStyle(.plain)
            .help(l.t("点击更换造型与配色", "Customize avatar"))

            Text(bot.title)
                .font(.system(size: 18, weight: .semibold))

            if let model = bot.model ?? account?.model {
                Text(model)
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 3)
                    .background(Color.primary.opacity(0.06))
                    .clipShape(Capsule())
            }

            Text(l.t("输入任何消息开始对话，支持流式输出、工具进度追踪与内联审批。", "Start a conversation with streaming replies, tool tracking, and inline approvals."))
                .font(.system(size: 12.5))
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 380)

            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    @ViewBuilder
    private func composerArea(l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            let runningProcs = backgroundProcesses.filter { $0.status.lowercased() == "running" }
            if !runningProcs.isEmpty {
                Button {
                    showBackgroundProcesses = true
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "terminal")
                            .font(.system(size: 11))
                        Text(l.t("后台脚本运行中 · \(runningProcs.count)", "Background scripts running · \(runningProcs.count)"))
                            .font(.system(size: 11.5))
                        Image(systemName: "chevron.right")
                            .font(.system(size: 10))
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                    .background(Color.primary.opacity(0.06))
                    .clipShape(Capsule())
                }
                .buttonStyle(.plain)
            }

            if let quote = pendingQuote {
                HStack(spacing: 8) {
                    RoundedRectangle(cornerRadius: 1.5)
                        .fill(Color.accentColor)
                        .frame(width: 3, height: 22)
                    Text(quote.snippet)
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                    Spacer()
                    Button {
                        pendingQuote = nil
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(Color.primary.opacity(0.05))
                .clipShape(RoundedRectangle(cornerRadius: 8))
            }

            if !queuedSends.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Image(systemName: "text.badge.plus")
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary)
                        Text(l.t("待发送队列 (\(queuedSends.count))", "Queued (\(queuedSends.count))"))
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(.secondary)
                        Spacer()
                    }
                    ForEach(queuedSends) { item in
                        HStack(spacing: 6) {
                            Text(item.text.isEmpty ? l.t("[\(item.attachments.count) 附件]", "[\(item.attachments.count) attachments]") : item.text)
                                .font(.system(size: 11.5))
                                .lineLimit(1)
                                .foregroundStyle(.primary)
                            Spacer()
                            Button {
                                store.cancelQueuedSend(botId: bot.id, itemId: item.id)
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                            .help(l.t("取消排队", "Remove from queue"))
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(Color.primary.opacity(0.05))
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                    }
                }
            }

            if isStreaming {
                HStack(spacing: 8) {
                    Text(l.t("回复中发送方式", "While replying"))
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                    Picker("", selection: Binding(
                        get: { store.preferences.busySendMode },
                        set: { newMode in
                            store.preferences.busySendMode = newMode
                            store.scheduleSave()
                        }
                    )) {
                        Text(l.t("排队", "Queue")).tag(BusySendMode.queue)
                        if account?.authMode == .dashboard {
                            Text(l.t("插话 Steer", "Steer")).tag(BusySendMode.steer)
                        }
                        Text(l.t("停止并发送", "Stop & Send")).tag(BusySendMode.stopAndSend)
                    }
                    .pickerStyle(.segmented)
                    .controlSize(.mini)
                    .frame(maxWidth: 260)
                    Spacer()
                }
            }

            if !pendingAttachments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(pendingAttachments) { att in
                            HStack(spacing: 5) {
                                Image(systemName: att.isImage ? "photo" : "doc")
                                    .font(.system(size: 11))
                                Text(att.name)
                                    .font(.system(size: 11.5))
                                    .lineLimit(1)
                                Button {
                                    pendingAttachments.removeAll { $0.id == att.id }
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.system(size: 11))
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Color.primary.opacity(0.07))
                            .clipShape(Capsule())
                        }
                    }
                }
            }

            if store.voiceController.isRecording || store.voiceController.isTranscribing || store.voiceController.cachedRetryWAVData != nil {
                HStack(spacing: 8) {
                    if store.voiceController.isRecording {
                        Circle().fill(.red).frame(width: 8, height: 8)
                        Text(store.voiceController.partialTranscript.isEmpty
                             ? l.t("正在聆听…", "Listening…")
                             : store.voiceController.partialTranscript)
                            .font(.system(size: 12))
                            .lineLimit(2)
                        Spacer()
                        ProgressView(value: Double(store.voiceController.audioLevel))
                            .frame(width: 54)
                        Button(l.t("完成", "Done")) {
                            store.toggleVoiceInput(botId: bot.id) { text in
                                draftText = draftText.isEmpty ? text : "\(draftText) \(text)"
                            }
                        }
                        .controlSize(.small)
                        Button(l.t("取消", "Cancel")) {
                            store.voiceController.cancel()
                        }
                        .controlSize(.small)
                    } else if store.voiceController.isTranscribing {
                        ProgressView().controlSize(.mini)
                        Text(l.t("正在转写语音…", "Transcribing voice…"))
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                        Spacer()
                    } else if store.voiceController.cachedRetryWAVData != nil {
                        Image(systemName: "waveform.badge.exclamationmark").foregroundStyle(.orange)
                        Text(store.voiceController.errorMessage ?? l.t("语音转写失败", "Voice transcription failed"))
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                        Spacer()
                        Button(l.t("重试转写", "Retry")) {
                            store.retryCachedVoiceTranscription()
                        }
                        .controlSize(.small)
                        Button {
                            store.voiceController.cachedRetryWAVData = nil
                        } label: {
                            Image(systemName: "xmark")
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Color.accentColor.opacity(0.08))
                .clipShape(RoundedRectangle(cornerRadius: 8))
            }

            HStack(alignment: .bottom, spacing: 8) {
                Button {
                    pickAttachments()
                } label: {
                    Image(systemName: "paperclip")
                        .font(.system(size: 14))
                        .frame(width: 28, height: 28)
                }
                .buttonStyle(.borderless)
                .help(l.t("添加图片或文件", "Attach image or file"))

                if account?.authMode == .dashboard {
                    Button {
                        store.toggleVoiceInput(botId: bot.id) { text in
                            draftText = draftText.isEmpty ? text : "\(draftText) \(text)"
                        }
                    } label: {
                        Image(systemName: store.voiceController.isRecording ? "mic.circle.fill" : "mic")
                            .font(.system(size: 14))
                            .foregroundStyle(store.voiceController.isRecording ? .red : .primary)
                            .frame(width: 28, height: 28)
                    }
                    .buttonStyle(.borderless)
                    .help(store.voiceController.isRecording ? l.t("停止录音并转写", "Stop & transcribe") : l.t("语音输入", "Voice input"))
                }

                ZStack(alignment: .topLeading) {
                    if draftText.isEmpty {
                        Text(isStreaming
                             ? l.t("回复中：输入内容可中途追加引导 (Steer)…", "Streaming: type to steer mid-turn…")
                             : l.t("给 \(bot.title) 发消息… (⏎ 发送，⇧⏎ 换行)", "Message \(bot.title)… (⏎ send, ⇧⏎ newline)"))
                            .font(.system(size: 13.5))
                            .foregroundStyle(.tertiary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 6)
                            .allowsHitTesting(false)
                    }
                    TextEditor(text: $draftText)
                        .font(.system(size: 13.5))
                        .scrollContentBackground(.hidden)
                        .frame(minHeight: 34, maxHeight: 130)
                        .fixedSize(horizontal: false, vertical: true)
                        .onKeyPress(.return) {
                            let shiftPressed = NSEvent.modifierFlags.contains(.shift)
                            if store.preferences.sendOnEnter && !shiftPressed {
                                submitDraft()
                                return .handled
                            }
                            return .ignored
                        }
                }
                .padding(.horizontal, 6)
                .padding(.vertical, 4)
                .background(Color(nsColor: .textBackgroundColor))
                .clipShape(RoundedRectangle(cornerRadius: 10))
                .overlay(
                    RoundedRectangle(cornerRadius: 10)
                        .stroke(Color.primary.opacity(0.12), lineWidth: 1)
                )

                if isStreaming {
                    if canSend {
                        Button {
                            submitDraft()
                        } label: {
                            Image(systemName: store.preferences.busySendMode == .stopAndSend ? "arrow.clockwise.circle.fill" : "arrow.up.circle.fill")
                                .font(.system(size: 22))
                                .foregroundStyle(Color.accentColor)
                        }
                        .buttonStyle(.plain)
                        .help(busySendTooltip(l: l))
                    }
                    Button {
                        store.stopGeneration(botId: bot.id)
                    } label: {
                        Image(systemName: "stop.circle.fill")
                            .font(.system(size: 22))
                            .foregroundStyle(.red)
                    }
                    .buttonStyle(.plain)
                    .help(l.t("停止生成", "Stop generation"))
                } else {
                    Button {
                        submitDraft()
                    } label: {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.system(size: 22))
                            .foregroundStyle(canSend ? Color.accentColor : Color.secondary.opacity(0.4))
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSend)
                    .help(l.t("发送消息", "Send message"))
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(.bar)
    }

    private var canSend: Bool {
        !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !pendingAttachments.isEmpty
    }

    private func busySendTooltip(l: L10n) -> String {
        switch store.preferences.busySendMode {
        case .queue: return l.t("加入发送队列", "Add to send queue")
        case .steer: return l.t("追加引导 (Steer)", "Steer turn")
        case .stopAndSend: return l.t("停止当前回复并立即发送", "Stop reply and send now")
        }
    }

    private func submitDraft() {
        guard canSend else { return }
        let text = draftText
        let atts = pendingAttachments
        let quote = pendingQuote
        draftText = ""
        pendingAttachments = []
        pendingQuote = nil
        store.sendMessage(botId: bot.id, rawText: text, attachments: atts, replyQuote: quote)
    }

    private func pickAttachments() {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        guard panel.runModal() == .OK else { return }

        for url in panel.urls {
            guard let data = try? Data(contentsOf: url), data.count <= 12 * 1024 * 1024 else { continue }
            let utType = UTType(filenameExtension: url.pathExtension)
            let mime = utType?.preferredMIMEType ?? "application/octet-stream"
            let isImage = utType?.conforms(to: .image) ?? false
            let item = AttachmentItem(
                name: HermesValidation.sanitizeDownloadFilename(url.lastPathComponent),
                mimeType: mime,
                isImage: isImage,
                localPath: url.path,
                byteSize: data.count,
                base64Data: data.base64EncodedString()
            )
            pendingAttachments.append(item)
        }
    }
}

// MARK: - Message Bubble

private struct MessageRowView: View {
    @Bindable var store: WorkspaceStore
    let message: ChatMessage
    let bot: BotProfile
    let bubbleStyle: BubbleStylePreset
    let smoothStreaming: Bool
    let activityText: String?
    var isHighlighted: Bool = false
    let l10n: L10n
    var onOpenLightbox: ((LightboxPayload) -> Void)? = nil
    var onQuote: (() -> Void)? = nil
    var onRetry: (() -> Void)? = nil
    var onRewind: (() -> Void)? = nil

    @State private var showReasoning = false
    @State private var copied = false

    private var isUser: Bool { message.role == .user }

    private var userBubbleColor: Color {
        switch bubbleStyle {
        case .classic: return Color.accentColor
        case .ocean: return Color(red: 0.08, green: 0.45, blue: 0.85)
        case .graphite: return Color(red: 0.24, green: 0.25, blue: 0.28)
        case .forest: return Color(red: 0.14, green: 0.55, blue: 0.38)
        }
    }

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            if isUser {
                Spacer(minLength: 64)
            } else {
                HermesFaceView(
                    avatar: bot.avatar,
                    state: message.delivery == .streaming ? .streaming : .idle,
                    size: 26,
                    animated: message.delivery == .streaming,
                    followCursor: false
                )
                .padding(.top, 2)
            }

            VStack(alignment: isUser ? .trailing : .leading, spacing: 6) {
                if let reasoning = message.reasoning, !reasoning.isEmpty {
                    DisclosureGroup(isExpanded: $showReasoning) {
                        Text(reasoning)
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.top, 4)
                    } label: {
                        Label(l10n.t("思考过程", "Reasoning"), systemImage: "sparkles")
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(.secondary)
                    }
                    .padding(8)
                    .background(Color.primary.opacity(0.04))
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                }

                if let quote = message.replyQuote {
                    HStack(spacing: 6) {
                        RoundedRectangle(cornerRadius: 1)
                            .fill(Color.accentColor.opacity(0.7))
                            .frame(width: 2.5)
                        Text(quote.snippet)
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Color.primary.opacity(0.05))
                    .clipShape(RoundedRectangle(cornerRadius: 6))
                }

                if !message.attachments.isEmpty {
                    let images = message.attachments.filter(\.isImage)
                    let files = message.attachments.filter { !$0.isImage }
                    if !images.isEmpty {
                        HStack(spacing: 8) {
                            ForEach(images) { att in
                                AuthenticatedImageThumbnail(store: store, botId: bot.id, attachment: att) { payload in
                                    onOpenLightbox?(payload)
                                }
                            }
                        }
                    }
                    if !files.isEmpty {
                        HStack(spacing: 6) {
                            ForEach(files) { att in
                                AttachmentDownloadCard(store: store, botId: bot.id, attachment: att, l10n: l10n)
                            }
                        }
                    }
                }

                // Bubble body
                Group {
                    if isUser {
                        HermesMarkdownView(text: message.text, isUserBubble: true)
                            .foregroundStyle(.white)
                            .padding(.horizontal, 13)
                            .padding(.vertical, 9)
                            .background(userBubbleColor)
                            .clipShape(RoundedRectangle(cornerRadius: 14))
                    } else if message.text.isEmpty && message.delivery == .streaming {
                        HStack(spacing: 8) {
                            ProgressView()
                                .controlSize(.small)
                            Text(activityText ?? l10n.t("思考中…", "Thinking…"))
                                .font(.system(size: 12.5))
                                .foregroundStyle(.secondary)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 9)
                        .background(Color.primary.opacity(0.05))
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                    } else {
                        StreamingRevealMarkdownView(
                            fullText: message.text,
                            streaming: message.delivery == .streaming,
                            smoothEnabled: smoothStreaming,
                            iuiEnabled: store.preferences.intelligentUIEnabled,
                            iuiHtmlEnabled: store.preferences.intelligentUIHtmlSandboxEnabled,
                            onSendPrompt: { prompt in
                                store.sendMessage(botId: bot.id, rawText: prompt)
                            }
                        )
                        .padding(.horizontal, 13)
                        .padding(.vertical, 10)
                        .background(Color.primary.opacity(0.045))
                        .clipShape(RoundedRectangle(cornerRadius: 14))
                    }
                }

                // Inline tool execution chips
                if !message.tools.isEmpty {
                    HStack(spacing: 6) {
                        ForEach(message.tools.suffix(4)) { tool in
                            HStack(spacing: 4) {
                                switch tool.status {
                                case .running:
                                    ProgressView().controlSize(.mini)
                                case .completed:
                                    Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                                case .errored:
                                    Image(systemName: "xmark.circle.fill").foregroundStyle(.red)
                                case .unknown:
                                    Image(systemName: "wrench").foregroundStyle(.secondary)
                                }
                                Text(tool.name)
                                    .font(.system(size: 11, design: .monospaced))
                                    .lineLimit(1)
                            }
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(Color.primary.opacity(0.05))
                            .clipShape(Capsule())
                        }
                    }
                }

                if let err = message.errorDetail, !err.isEmpty {
                    HStack(spacing: 8) {
                        Label(err, systemImage: "exclamationmark.circle.fill")
                            .font(.system(size: 11.5))
                            .foregroundStyle(.red)
                        if let onRetry {
                            Button(l10n.t("重试", "Retry")) {
                                onRetry()
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.mini)
                        }
                    }
                } else if let onRetry, (message.delivery == .failed || message.delivery == .noReply) {
                    Button(l10n.t("重试发送", "Retry")) {
                        onRetry()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                }

                // Subtle action footer
                if (!message.text.isEmpty || message.delivery == .queued) && message.delivery != .streaming {
                    HStack(spacing: 8) {
                        if message.delivery == .queued {
                            Label(l10n.t("排队中", "Queued"), systemImage: "clock")
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(.secondary)
                        }
                        if message.isSteer {
                            Text("Steer")
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(.secondary)
                        }
                        if !message.text.isEmpty {
                            if !isUser && store.account(for: bot)?.authMode == .dashboard {
                                let speaking = store.speechController.isActive(for: message.id)
                                Button {
                                    store.toggleSpeakMessage(botId: bot.id, message: message)
                                } label: {
                                    Image(systemName: speaking ? "stop.circle.fill" : "speaker.wave.2")
                                        .font(.system(size: 10.5))
                                        .foregroundStyle(speaking ? Color.accentColor : Color.secondary.opacity(0.6))
                                }
                                .buttonStyle(.plain)
                                .help(speaking ? l10n.t("停止朗读", "Stop speaking") : l10n.t("朗读此回复", "Read aloud"))
                            }

                            Button {
                                NSPasteboard.general.clearContents()
                                NSPasteboard.general.setString(message.text, forType: .string)
                                copied = true
                                DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) { copied = false }
                            } label: {
                                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                                    .font(.system(size: 10.5))
                                    .foregroundStyle(.tertiary)
                            }
                            .buttonStyle(.plain)
                            .help(l10n.t("复制全文", "Copy message"))
                        }
                    }
                }
            }

            if !isUser {
                Spacer(minLength: 48)
            }
        }
        .padding(.vertical, isHighlighted ? 4 : 0)
        .background(isHighlighted ? Color.accentColor.opacity(0.1) : Color.clear)
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .contextMenu {
            if !message.text.isEmpty {
                Button(l10n.t("复制全文", "Copy")) {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(message.text, forType: .string)
                }
            }
            if let onQuote {
                Button(l10n.t("引用回复", "Quote Reply")) {
                    onQuote()
                }
            }
            if let onRetry {
                Button(l10n.t("重试发送", "Retry")) {
                    onRetry()
                }
            }
            if let onRewind {
                Divider()
                Button(l10n.t("回退到此条消息之前", "Rewind Before This Message"), role: .destructive) {
                    onRewind()
                }
            }
        }
    }
}

// MARK: - Inline Approval & Clarify Cards

private struct ApprovalCardView: View {
    let approval: ApprovalRequest
    let l10n: L10n
    let onDecide: (ApprovalDecision) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "shield.lefthalf.filled.badge.checkmark")
                    .foregroundStyle(.orange)
                Text(l10n.t("需要审批：\(approval.toolName)", "Approval Required: \(approval.toolName)"))
                    .font(.system(size: 13, weight: .semibold))
                Spacer()
                if let risk = approval.riskLevel {
                    Text(risk.uppercased())
                        .font(.system(size: 10, weight: .bold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.orange.opacity(0.18))
                        .foregroundStyle(.orange)
                        .clipShape(Capsule())
                }
            }

            if let desc = approval.description, !desc.isEmpty {
                Text(desc)
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
            }

            if !approval.command.isEmpty {
                Text(approval.command)
                    .font(.system(size: 12, design: .monospaced))
                    .textSelection(.enabled)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color(nsColor: .textBackgroundColor))
                    .clipShape(RoundedRectangle(cornerRadius: 6))
            }

            HStack(spacing: 8) {
                Button(l10n.t("允许本次", "Allow Once")) { onDecide(.allowOnce) }
                    .buttonStyle(.borderedProminent)
                Button(l10n.t("本会话允许", "Allow Session")) { onDecide(.allowSession) }
                    .buttonStyle(.bordered)
                Spacer()
                Button(l10n.t("拒绝", "Deny"), role: .destructive) { onDecide(.deny) }
                    .buttonStyle(.bordered)
            }
            .controlSize(.small)
        }
        .padding(12)
        .background(Color.orange.opacity(0.08))
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .stroke(Color.orange.opacity(0.35), lineWidth: 1)
        )
    }
}

private struct ClarifyCardView: View {
    let clarify: ClarifyRequest
    let l10n: L10n
    let onAnswer: (String) -> Void
    @State private var customAnswer = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(l10n.t("Bot 需要你确认", "Clarification Needed"), systemImage: "questionmark.circle.fill")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Color.accentColor)

            Text(clarify.question)
                .font(.system(size: 13))

            if !clarify.options.isEmpty {
                HStack(spacing: 8) {
                    ForEach(clarify.options, id: \.self) { option in
                        Button(option) { onAnswer(option) }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                    }
                }
            }

            if clarify.allowCustom {
                HStack(spacing: 6) {
                    TextField(l10n.t("或输入自定义回复…", "Or type a custom answer…"), text: $customAnswer)
                        .textFieldStyle(.roundedBorder)
                        .controlSize(.small)
                    Button(l10n.t("提交", "Submit")) {
                        let trimmed = customAnswer.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !trimmed.isEmpty else { return }
                        onAnswer(trimmed)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                }
            }
        }
        .padding(12)
        .background(Color.accentColor.opacity(0.08))
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .stroke(Color.accentColor.opacity(0.3), lineWidth: 1)
        )
    }
}
