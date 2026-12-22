import AppKit
import HermesCore
import SwiftUI

/// Renders Hermes Markdown AST blocks natively with selectable inline prose and copyable code blocks.
public struct HermesMarkdownView: View {
    public let text: String
    public let isUserBubble: Bool
    public let streaming: Bool
    public let iuiEnabled: Bool
    public let iuiHtmlEnabled: Bool
    public let onSendPrompt: ((String) -> Void)?

    public init(
        text: String,
        isUserBubble: Bool = false,
        streaming: Bool = false,
        iuiEnabled: Bool = true,
        iuiHtmlEnabled: Bool = true,
        onSendPrompt: ((String) -> Void)? = nil
    ) {
        self.text = text
        self.isUserBubble = isUserBubble
        self.streaming = streaming
        self.iuiEnabled = iuiEnabled
        self.iuiHtmlEnabled = iuiHtmlEnabled
        self.onSendPrompt = onSendPrompt
    }

    public var body: some View {
        let blocks = HermesMarkdownParser.parse(text)
        VStack(alignment: .leading, spacing: 9) {
            ForEach(blocks) { block in
                switch block {
                case .heading(_, let level, let content):
                    inlineMarkdown(content)
                        .font(headingFont(level))
                        .fontWeight(.semibold)
                        .padding(.top, level <= 2 ? 6 : 3)
                        .textSelection(.enabled)

                case .paragraph(_, let content):
                    inlineMarkdown(content)
                        .font(.system(size: 14.5))
                        .lineSpacing(3.5)
                        .textSelection(.enabled)

                case .codeBlock(_, let language, let code, let isClosed):
                    let lowerLang = language.lowercased()
                    if !isUserBubble && iuiEnabled && (lowerLang == "iui" || (lowerLang == "iui-html" && iuiHtmlEnabled)) {
                        if streaming && !isClosed {
                            IUIStreamingPlaceholderView(kind: lowerLang)
                        } else if lowerLang == "iui-html" {
                            IUIWebSandboxContainerView(htmlFragment: code, onSendPrompt: onSendPrompt)
                        } else {
                            IUINativeBlockView(source: code, onSendPrompt: onSendPrompt)
                        }
                    } else {
                        CodeBlockCard(language: language, code: code, isUserBubble: isUserBubble)
                    }

                case .mathBlock(_, let latex):
                    MathBlockCard(latex: latex, isUserBubble: isUserBubble)

                case .table(_, let headers, let alignments, let rows):
                    MarkdownTableCard(headers: headers, alignments: alignments, rows: rows, isUserBubble: isUserBubble)

                case .quote(_, let content):
                    HStack(alignment: .top, spacing: 8) {
                        RoundedRectangle(cornerRadius: 1.5)
                            .fill(isUserBubble ? Color.white.opacity(0.45) : Color.accentColor.opacity(0.6))
                            .frame(width: 3)
                        inlineMarkdown(content)
                            .font(.system(size: 13))
                            .foregroundStyle(isUserBubble ? Color.white.opacity(0.9) : Color.secondary)
                            .textSelection(.enabled)
                    }
                    .padding(.vertical, 2)

                case .list(_, let ordered, let items):
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(Array(items.enumerated()), id: \.offset) { idx, item in
                            HStack(alignment: .top, spacing: 6) {
                                Text(ordered ? "\(idx + 1)." : "•")
                                    .font(.system(size: 13, weight: .medium))
                                    .foregroundStyle(isUserBubble ? Color.white.opacity(0.85) : Color.secondary)
                                    .frame(minWidth: ordered ? 18 : 10, alignment: .trailing)
                                inlineMarkdown(item)
                                    .font(.system(size: 14.5))
                                    .lineSpacing(3)
                                    .textSelection(.enabled)
                            }
                        }
                    }

                case .divider:
                    Divider()
                        .opacity(isUserBubble ? 0.35 : 0.7)
                        .padding(.vertical, 2)
                }
            }
        }
    }

    private func headingFont(_ level: Int) -> Font {
        switch level {
        case 1: return .system(size: 18)
        case 2: return .system(size: 16)
        case 3: return .system(size: 14.5)
        default: return .system(size: 13.5)
        }
    }

    private func inlineMarkdown(_ raw: String) -> Text {
        let withMath = LaTeXFormatter.renderInlineMathInProse(raw)
        if let attributed = try? AttributedString(
            markdown: withMath,
            options: AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        ) {
            return Text(attributed)
        }
        return Text(withMath)
    }
}

private struct MathBlockCard: View {
    let latex: String
    let isUserBubble: Bool
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("LaTeX")
                    .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                    .foregroundStyle(.secondary)
                Spacer()
                Button {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(latex, forType: .string)
                    copied = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) { copied = false }
                } label: {
                    Label(copied ? "Copied" : "Copy TeX", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.system(size: 10.5))
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
            }
            ScrollView(.horizontal, showsIndicators: false) {
                Text(LaTeXFormatter.renderMath(latex))
                    .font(.system(size: 15, design: .serif))
                    .italic()
                    .foregroundStyle(isUserBubble ? Color.white : Color.primary)
                    .textSelection(.enabled)
                    .padding(.vertical, 4)
                    .frame(maxWidth: .infinity, alignment: .center)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(isUserBubble ? Color.black.opacity(0.2) : Color.primary.opacity(0.04))
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .stroke(Color.primary.opacity(0.08), lineWidth: 1)
        )
    }
}

private struct MarkdownTableCard: View {
    let headers: [String]
    let alignments: [MarkdownTableAlignment]
    let rows: [[String]]
    let isUserBubble: Bool

    var body: some View {
        ScrollView(.horizontal, showsIndicators: true) {
            Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                GridRow {
                    ForEach(Array(headers.enumerated()), id: \.offset) { colIdx, header in
                        tableCell(header, colIdx: colIdx, isHeader: true)
                    }
                }
                .background(Color.primary.opacity(isUserBubble ? 0.16 : 0.06))

                ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, row in
                    Divider()
                    GridRow {
                        ForEach(Array(row.enumerated()), id: \.offset) { colIdx, cell in
                            tableCell(cell, colIdx: colIdx, isHeader: false)
                        }
                    }
                    .background(rowIdx % 2 == 1 ? Color.primary.opacity(0.025) : Color.clear)
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .overlay(
                RoundedRectangle(cornerRadius: 8)
                    .stroke(Color.primary.opacity(0.12), lineWidth: 1)
            )
        }
    }

    private func tableCell(_ raw: String, colIdx: Int, isHeader: Bool) -> some View {
        let align = colIdx < alignments.count ? alignments[colIdx] : .leading
        let frameAlign: Alignment = align == .center ? .center : (align == .trailing ? .trailing : .leading)
        let formatted = LaTeXFormatter.renderInlineMathInProse(raw)
        let textView: Text = {
            if let attr = try? AttributedString(markdown: formatted, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)) {
                return Text(attr)
            }
            return Text(formatted)
        }()
        return textView
            .font(.system(size: 12.5, weight: isHeader ? .semibold : .regular))
            .foregroundStyle(isUserBubble ? Color.white : Color.primary)
            .textSelection(.enabled)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(minWidth: 68, alignment: frameAlign)
    }
}

private struct CodeBlockCard: View {
    let language: String
    let code: String
    let isUserBubble: Bool
    @State private var copied = false
    @State private var copyHovered = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language.isEmpty ? "code" : language)
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .foregroundStyle(HermesTheme.inkMuted)
                Spacer()
                Button {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(code, forType: .string)
                    copied = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                        copied = false
                    }
                } label: {
                    Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(copied ? HermesTheme.statusOnline : (copyHovered ? HermesTheme.ink : HermesTheme.inkMuted))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2.5)
                        .background(copyHovered ? HermesTheme.hover : Color.clear, in: RoundedRectangle(cornerRadius: 5))
                }
                .buttonStyle(HermesPressButtonStyle(pressedScale: 0.94))
                .onHover { copyHovered = $0 }
                .hermesPointerCursor()
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(Color.primary.opacity(0.05))

            ScrollView(.horizontal, showsIndicators: true) {
                Text(code)
                    .font(.system(size: 12.5, design: .monospaced))
                    .foregroundStyle(isUserBubble ? Color.white : Color.primary)
                    .textSelection(.enabled)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .background(isUserBubble ? Color.black.opacity(0.22) : Color(nsColor: .textBackgroundColor).opacity(0.92))
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(Color.primary.opacity(0.09), lineWidth: 1)
        )
    }
}

/// Smooth downward-feather streaming text reveal (ported from PR #7 `StreamingTextReveal.tsx`).
/// Historical messages (`streaming == false`) and reduced-motion users render instantaneously with zero timer overhead.
public struct StreamingRevealMarkdownView: View {
    public let fullText: String
    public let streaming: Bool
    public let smoothEnabled: Bool
    public let iuiEnabled: Bool
    public let iuiHtmlEnabled: Bool
    public let onSendPrompt: ((String) -> Void)?

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var displayedLength: Int
    @State private var hasStreamed: Bool
    @State private var lastTick: Date = Date()

    public init(
        fullText: String,
        streaming: Bool,
        smoothEnabled: Bool,
        iuiEnabled: Bool = true,
        iuiHtmlEnabled: Bool = true,
        onSendPrompt: ((String) -> Void)? = nil
    ) {
        self.fullText = fullText
        self.streaming = streaming
        self.smoothEnabled = smoothEnabled
        self.iuiEnabled = iuiEnabled
        self.iuiHtmlEnabled = iuiHtmlEnabled
        self.onSendPrompt = onSendPrompt
        let instant = !streaming || !smoothEnabled || fullText.count > StreamingRevealEngine.mountInstantThreshold
        _displayedLength = State(initialValue: instant ? fullText.count : min(fullText.count, 2))
        _hasStreamed = State(initialValue: streaming)
    }

    private var shouldPace: Bool {
        hasStreamed && smoothEnabled && !reduceMotion && (streaming || displayedLength < fullText.count)
    }

    private var visibleText: String {
        if !shouldPace || displayedLength >= fullText.count {
            return fullText
        }
        return String(fullText.prefix(displayedLength))
    }

    public var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 60.0, paused: !shouldPace)) { timeline in
            HermesMarkdownView(
                text: visibleText,
                isUserBubble: false,
                streaming: streaming,
                iuiEnabled: iuiEnabled,
                iuiHtmlEnabled: iuiHtmlEnabled,
                onSendPrompt: onSendPrompt
            )
                .mask(alignment: .top) {
                    if shouldPace && streaming && visibleText.count > 12 {
                        VStack(spacing: 0) {
                            Color.black
                            LinearGradient(
                                stops: [
                                    .init(color: .black, location: 0.0),
                                    .init(color: .black.opacity(0.25), location: 1.0)
                                ],
                                startPoint: .top,
                                endPoint: .bottom
                            )
                            .frame(height: 22)
                        }
                    } else {
                        Color.black
                    }
                }
                .onChange(of: timeline.date) { _, now in
                    let dtMs = now.timeIntervalSince(lastTick) * 1000.0
                    lastTick = now
                    stepReveal(dtMs: dtMs)
                }
        }
        .onAppear {
            if !streaming || !smoothEnabled || reduceMotion || fullText.count > StreamingRevealEngine.mountInstantThreshold {
                displayedLength = fullText.count
            }
            lastTick = Date()
        }
        .onChange(of: streaming) { _, isNowStreaming in
            if isNowStreaming {
                hasStreamed = true
            }
        }
        .onChange(of: fullText.count) { _, newCount in
            if !hasStreamed || newCount < displayedLength || !smoothEnabled || reduceMotion {
                displayedLength = newCount
            }
        }
    }

    private func stepReveal(dtMs: Double) {
        let target = fullText.count
        guard displayedLength < target else { return }
        let candidate = StreamingRevealEngine.stepSmoothStreamLength(
            displayed: displayedLength,
            target: target,
            dtMs: dtMs,
            finalizing: !streaming
        )
        displayedLength = StreamingRevealEngine.alignStreamBoundary(
            text: fullText,
            current: displayedLength,
            candidate: candidate
        )
    }
}
