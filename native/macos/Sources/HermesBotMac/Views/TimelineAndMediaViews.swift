import AppKit
import HermesCore
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Minimal Right Timeline Rail (mirrors HermesTimelineRail.tsx)

public struct TimelineRailView: View {
    let anchors: [TimelineAnchor]
    let activeMessageId: String?
    let chinese: Bool
    let onJump: (TimelineAnchor) -> Void

    @State private var hoveredAnchor: TimelineAnchor?
    @State private var windowOffset: Int = 0

    private let maxVisible = 24

    private var visibleAnchors: [TimelineAnchor] {
        guard anchors.count > maxVisible else { return anchors }
        let clampedOffset = max(0, min(anchors.count - maxVisible, windowOffset))
        return Array(anchors[clampedOffset..<(clampedOffset + maxVisible)])
    }

    public var body: some View {
        HStack(alignment: .center, spacing: 6) {
            if let hovered = hoveredAnchor {
                VStack(alignment: .leading, spacing: 3) {
                    Text(hovered.preview)
                        .font(.system(size: 11.5, weight: .medium))
                        .lineLimit(2)
                        .foregroundStyle(.primary)
                    Text(TimelineRailHelper.formatCompactTime(hovered.timestamp, chinese: chinese))
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .frame(maxWidth: 210, alignment: .leading)
                .background(.ultraThickMaterial)
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay(
                    RoundedRectangle(cornerRadius: 8)
                        .stroke(Color.primary.opacity(0.1), lineWidth: 1)
                )
                .shadow(color: .black.opacity(0.12), radius: 8, y: 2)
                .transition(.opacity)
            }

            VStack(spacing: 4) {
                if anchors.count > maxVisible && windowOffset > 0 {
                    Button {
                        windowOffset = max(0, windowOffset - 4)
                    } label: {
                        Image(systemName: "chevron.up")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }

                ForEach(visibleAnchors) { anchor in
                    let isActive = anchor.messageId == activeMessageId
                    let isHovered = hoveredAnchor?.id == anchor.id
                    Button {
                        onJump(anchor)
                    } label: {
                        Capsule()
                            .fill(isActive || isHovered ? Color.accentColor : Color.primary.opacity(0.24))
                            .frame(width: isActive || isHovered ? 16 : 10, height: isActive || isHovered ? 3.5 : 2.5)
                            .frame(width: 22, height: 10, alignment: .trailing)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .onHover { hovering in
                        withAnimation(.easeInOut(duration: 0.12)) {
                            hoveredAnchor = hovering ? anchor : (hoveredAnchor?.id == anchor.id ? nil : hoveredAnchor)
                        }
                    }
                }

                if anchors.count > maxVisible && windowOffset + maxVisible < anchors.count {
                    Button {
                        windowOffset = min(anchors.count - maxVisible, windowOffset + 4)
                    } label: {
                        Image(systemName: "chevron.down")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.vertical, 6)
            .padding(.horizontal, 4)
        }
        .onChange(of: anchors.count) { _, newCount in
            if newCount > maxVisible {
                windowOffset = max(0, newCount - maxVisible)
            } else {
                windowOffset = 0
            }
        }
        .onAppear {
            if anchors.count > maxVisible {
                windowOffset = anchors.count - maxVisible
            }
        }
    }
}

// MARK: - Authenticated Image Thumbnail & Native Lightbox

public struct LightboxPayload: Identifiable {
    public let id = UUID()
    public let image: NSImage
    public let data: Data
    public let filename: String
}

public struct AuthenticatedImageThumbnail: View {
    @Bindable var store: WorkspaceStore
    let botId: String
    let attachment: AttachmentItem
    let onOpenLightbox: (LightboxPayload) -> Void

    @State private var imageData: Data?
    @State private var nsImage: NSImage?
    @State private var failed = false

    public var body: some View {
        Group {
            if let nsImage, let imageData {
                Button {
                    onOpenLightbox(LightboxPayload(image: nsImage, data: imageData, filename: attachment.name))
                } label: {
                    Image(nsImage: nsImage)
                        .resizable()
                        .scaledToFill()
                        .frame(maxWidth: 220, maxHeight: 160)
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10)
                                .stroke(Color.primary.opacity(0.12), lineWidth: 1)
                        )
                }
                .buttonStyle(.plain)
                .help(attachment.name)
            } else if failed {
                Label(attachment.name, systemImage: "photo.badge.exclamationmark")
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(Color.primary.opacity(0.06))
                    .clipShape(RoundedRectangle(cornerRadius: 8))
            } else {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.mini)
                    Text(attachment.name)
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(Color.primary.opacity(0.05))
                .clipShape(RoundedRectangle(cornerRadius: 8))
            }
        }
        .task(id: attachment.id) {
            await loadImage()
        }
    }

    private func loadImage() async {
        if let b64 = attachment.base64Data, let data = Data(base64Encoded: b64), let img = NSImage(data: data) {
            imageData = data
            nsImage = img
            return
        }
        if let local = attachment.localPath, let data = try? Data(contentsOf: URL(fileURLWithPath: local)), let img = NSImage(data: data) {
            imageData = data
            nsImage = img
            return
        }
        if let remote = attachment.remotePath, let data = await store.loadAuthenticatedImage(botId: botId, remotePath: remote), let img = NSImage(data: data) {
            imageData = data
            nsImage = img
            return
        }
        failed = true
    }
}

public struct ImageLightboxSheet: View {
    let payload: LightboxPayload
    let l10n: L10n
    @Environment(\.dismiss) private var dismiss
    @State private var scale: CGFloat = 1.0
    @State private var saveNotice: String?

    public var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Text(payload.filename)
                    .font(.system(size: 13, weight: .semibold))
                    .lineLimit(1)
                Spacer()
                Button { scale = max(0.5, scale - 0.25) } label: { Image(systemName: "minus.magnifyingglass") }
                    .buttonStyle(.borderless)
                Text("\(Int(scale * 100))%")
                    .font(.system(size: 11, design: .monospaced))
                    .frame(width: 42)
                Button { scale = min(3.0, scale + 0.25) } label: { Image(systemName: "plus.magnifyingglass") }
                    .buttonStyle(.borderless)
                Button(l10n.t("重置", "Reset")) { scale = 1.0 }
                    .controlSize(.small)
                Button {
                    saveImage()
                } label: {
                    Label(l10n.t("保存原图", "Save"), systemImage: "square.and.arrow.down")
                }
                .controlSize(.small)
                Button { dismiss() } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 16))
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(.bar)

            Divider()

            ScrollView([.horizontal, .vertical]) {
                Image(nsImage: payload.image)
                    .resizable()
                    .scaledToFit()
                    .scaleEffect(scale)
                    .frame(minWidth: 520, minHeight: 400)
                    .padding(24)
            }

            if let saveNotice {
                Text(saveNotice)
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 6)
            }
        }
        .frame(minWidth: 680, minHeight: 500)
    }

    private func saveImage() {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = HermesValidation.sanitizeDownloadFilename(payload.filename)
        panel.canCreateDirectories = true
        guard panel.runModal() == .OK, let dest = panel.url else { return }
        do {
            try AuthenticatedMediaStore.writeAtomically(data: payload.data, to: dest)
            saveNotice = l10n.t("已保存到 \(dest.lastPathComponent)", "Saved to \(dest.lastPathComponent)")
        } catch {
            saveNotice = error.localizedDescription
        }
    }
}

public struct AttachmentDownloadCard: View {
    @Bindable var store: WorkspaceStore
    let botId: String
    let attachment: AttachmentItem
    let l10n: L10n
    @State private var isDownloading = false

    public var body: some View {
        Button {
            downloadFile()
        } label: {
            HStack(spacing: 6) {
                if isDownloading {
                    ProgressView().controlSize(.mini)
                } else {
                    Image(systemName: "doc.fill")
                        .font(.system(size: 11.5))
                }
                Text(attachment.name)
                    .font(.system(size: 11.5))
                    .lineLimit(1)
                Image(systemName: "arrow.down.circle")
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(Color.primary.opacity(0.08))
            .clipShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(isDownloading)
        .help(l10n.t("点击下载附件", "Click to download attachment"))
    }

    private func downloadFile() {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = HermesValidation.sanitizeDownloadFilename(attachment.name)
        panel.canCreateDirectories = true
        guard panel.runModal() == .OK, let dest = panel.url else { return }
        isDownloading = true
        Task {
            do {
                try await store.downloadAttachment(botId: botId, attachment: attachment, to: dest)
            } catch {
                store.bannerError = error.localizedDescription
            }
            isDownloading = false
        }
    }
}

// MARK: - Subagent Progress Banner (mirrors HermesSubagentPanel.tsx)

public struct SubagentProgressBanner: View {
    let subagents: [SubagentView]
    let l10n: L10n
    @State private var expanded = false

    public var body: some View {
        let running = subagents.filter(\.isRunning).count
        let completed = subagents.filter { $0.status.lowercased() == "completed" }.count
        let failed = subagents.filter { $0.status.lowercased() == "failed" || $0.status.lowercased() == "error" }.count

        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(.easeInOut(duration: 0.16)) { expanded.toggle() }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: failed > 0 ? "exclamationmark.circle.fill" : (running > 0 ? "arrow.triangle.branch" : "checkmark.circle.fill"))
                        .foregroundStyle(failed > 0 ? .red : (running > 0 ? Color.accentColor : .green))
                        .font(.system(size: 12))
                    Text(l10n.t(
                        "子代理进度：共 \(subagents.count) · 运行 \(running) · 完成 \(completed)" + (failed > 0 ? " · 失败 \(failed)" : ""),
                        "Subagents: \(subagents.count) total · \(running) running · \(completed) done" + (failed > 0 ? " · \(failed) failed" : "")
                    ))
                    .font(.system(size: 12, weight: .medium))
                    Spacer()
                    Image(systemName: expanded ? "chevron.up" : "chevron.down")
                        .font(.system(size: 10.5))
                        .foregroundStyle(.secondary)
                }
            }
            .buttonStyle(.plain)

            if expanded {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(subagents) { item in
                        HStack(alignment: .top, spacing: 8) {
                            Group {
                                if item.isRunning {
                                    ProgressView().controlSize(.mini)
                                } else if item.status.lowercased() == "completed" {
                                    Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                                } else if item.status.lowercased() == "failed" {
                                    Image(systemName: "xmark.circle.fill").foregroundStyle(.red)
                                } else {
                                    Image(systemName: "clock").foregroundStyle(.secondary)
                                }
                            }
                            .padding(.top, 2)

                            VStack(alignment: .leading, spacing: 2) {
                                Text(item.goal)
                                    .font(.system(size: 12, weight: .medium))
                                if let result = item.result, !result.isEmpty {
                                    Text(result)
                                        .font(.system(size: 11.5))
                                        .foregroundStyle(.secondary)
                                        .lineLimit(3)
                                }
                                HStack(spacing: 8) {
                                    if let tool = item.lastTool {
                                        Text(l10n.t("工具: \(tool)", "Tool: \(tool)"))
                                    }
                                    if let cnt = item.toolCount {
                                        Text(l10n.t("\(cnt) 次调用", "\(cnt) calls"))
                                    }
                                    if let model = item.model {
                                        Text(model)
                                    }
                                }
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(.tertiary)
                            }
                        }
                        .padding(8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.primary.opacity(0.035))
                        .clipShape(RoundedRectangle(cornerRadius: 8))
                    }
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Color.accentColor.opacity(0.06))
    }
}

// MARK: - Background Process Status Sheet (mirrors BackgroundProcessStatus.tsx)

public struct BackgroundProcessSheet: View {
    @Bindable var store: WorkspaceStore
    let botId: String
    let l10n: L10n
    @Environment(\.dismiss) private var dismiss
    @State private var refreshing = false

    private var processes: [BackgroundProcessView] {
        store.backgroundProcessesByBot[botId] ?? []
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Label(l10n.t("后台脚本详情", "Background Scripts"), systemImage: "terminal")
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                Button {
                    refreshing = true
                    Task {
                        await store.refreshBackgroundProcesses(botId: botId)
                        refreshing = false
                    }
                } label: {
                    Label(l10n.t("刷新", "Refresh"), systemImage: "arrow.clockwise")
                }
                .controlSize(.small)
                .disabled(refreshing)

                Button { dismiss() } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 16))
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
            }

            Divider()

            if processes.isEmpty {
                Text(l10n.t("当前会话已无运行中的后台脚本。", "No running background scripts in this conversation."))
                    .font(.system(size: 13))
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, minHeight: 120)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(processes) { proc in
                            VStack(alignment: .leading, spacing: 6) {
                                HStack {
                                    Text(proc.command)
                                        .font(.system(size: 12.5, weight: .medium, design: .monospaced))
                                        .lineLimit(2)
                                    Spacer()
                                    if proc.status.lowercased() == "running" {
                                        Button(l10n.t("停止", "Stop"), role: .destructive) {
                                            Task { await store.stopBackgroundProcess(botId: botId, processId: proc.id) }
                                        }
                                        .controlSize(.small)
                                    }
                                }
                                if let tail = proc.logTail, !tail.isEmpty {
                                    Text(tail)
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundStyle(.secondary)
                                        .textSelection(.enabled)
                                        .padding(8)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .background(Color.black.opacity(0.06))
                                        .clipShape(RoundedRectangle(cornerRadius: 6))
                                }
                            }
                            .padding(10)
                            .background(Color.primary.opacity(0.04))
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                        }
                    }
                }
            }
        }
        .padding(16)
        .frame(width: 560, height: 400)
    }
}

// MARK: - Conversation Export Sheet (Markdown & Standalone HTML)

public struct ExportConversationSheet: View {
    let title: String
    let botTitle: String
    let messages: [ChatMessage]
    let l10n: L10n
    @Environment(\.dismiss) private var dismiss
    @State private var format: ExportFormat = .markdown
    @State private var statusMessage: String?

    private enum ExportFormat: String, CaseIterable, Identifiable {
        case markdown
        case html
        var id: String { rawValue }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Label(l10n.t("导出与分享对话", "Export & Share Conversation"), systemImage: "square.and.arrow.up")
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                Button { dismiss() } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 16))
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
            }

            Picker(l10n.t("格式", "Format"), selection: $format) {
                Text("Markdown (.md)").tag(ExportFormat.markdown)
                Text("Offline HTML (.html)").tag(ExportFormat.html)
            }
            .pickerStyle(.segmented)

            Text(l10n.t("共 \(messages.count) 条消息，离线安全导出，不包含任何网关凭据。", "\(messages.count) messages · offline export without gateway credentials."))
                .font(.system(size: 12))
                .foregroundStyle(.secondary)

            if let statusMessage {
                Text(statusMessage)
                    .font(.system(size: 12))
                    .foregroundStyle(.green)
            }

            HStack {
                Button(l10n.t("复制 Markdown", "Copy Markdown")) {
                    let md = ConversationExporter.exportMarkdown(title: title, botTitle: botTitle, messages: messages)
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(md, forType: .string)
                    statusMessage = l10n.t("已复制 Markdown 到剪贴板", "Copied Markdown to clipboard")
                }
                Spacer()
                Button(l10n.t("取消", "Cancel")) { dismiss() }
                Button(l10n.t("保存文件…", "Save File…")) {
                    saveToDisk()
                }
                .buttonStyle(.borderedProminent)
            }
        }
        .padding(18)
        .frame(width: 420)
    }

    private func saveToDisk() {
        let content: String
        let ext: String
        switch format {
        case .markdown:
            content = ConversationExporter.exportMarkdown(title: title, botTitle: botTitle, messages: messages)
            ext = "md"
        case .html:
            content = ConversationExporter.exportHTML(title: title, botTitle: botTitle, messages: messages)
            ext = "html"
        }
        let panel = NSSavePanel()
        let baseName = HermesValidation.sanitizeDownloadFilename(title.isEmpty ? "hermes-chat" : title)
        panel.nameFieldStringValue = "\(baseName).\(ext)"
        panel.canCreateDirectories = true
        guard panel.runModal() == .OK, let dest = panel.url else { return }
        do {
            try AuthenticatedMediaStore.writeAtomically(data: Data(content.utf8), to: dest)
            statusMessage = l10n.t("已导出到 \(dest.lastPathComponent)", "Exported to \(dest.lastPathComponent)")
        } catch {
            statusMessage = error.localizedDescription
        }
    }
}
