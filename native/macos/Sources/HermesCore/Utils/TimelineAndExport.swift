import Foundation

// MARK: - Timeline Indexer & Formatter (mirrors HermesTimelineRail.tsx)

public struct TimelineAnchor: Identifiable, Equatable, Sendable {
    public var id: String { messageId }
    public let messageId: String
    public let rowId: Int?
    public let preview: String
    public let timestamp: Date

    public init(messageId: String, rowId: Int?, preview: String, timestamp: Date) {
        self.messageId = messageId
        self.rowId = rowId
        self.preview = preview
        self.timestamp = timestamp
    }
}

public enum TimelineRailHelper {
    public static func buildAnchors(from messages: [ChatMessage]) -> [TimelineAnchor] {
        messages.compactMap { msg in
            guard msg.role == .user, !msg.isSteer else { return nil }
            let trimmed = msg.text.trimmingCharacters(in: .whitespacesAndNewlines)
            let preview: String
            if !trimmed.isEmpty {
                preview = String(trimmed.replacingOccurrences(of: "\n", with: " ").prefix(80))
            } else if !msg.attachments.isEmpty {
                preview = "[\(msg.attachments.count) 个附件]"
            } else {
                return nil
            }
            return TimelineAnchor(
                messageId: msg.id,
                rowId: msg.storedRowId,
                preview: preview,
                timestamp: msg.createdAt
            )
        }
    }

    /// Compact Chinese/English timestamp matching `formatTimelineTimeZh` in `HermesTimelineRail.tsx`.
    public static func formatCompactTime(_ date: Date, now: Date = Date(), chinese: Bool = true) -> String {
        let cal = Calendar.current
        let comps = cal.dateComponents([.year, .month, .day, .hour, .minute], from: date)
        let nowComps = cal.dateComponents([.year, .month, .day], from: now)
        let clock = String(format: "%02d:%02d", comps.hour ?? 0, comps.minute ?? 0)

        if comps.year == nowComps.year && comps.month == nowComps.month && comps.day == nowComps.day {
            return clock
        }
        if let yesterday = cal.date(byAdding: .day, value: -1, to: now) {
            let yComps = cal.dateComponents([.year, .month, .day], from: yesterday)
            if comps.year == yComps.year && comps.month == yComps.month && comps.day == yComps.day {
                return chinese ? "昨天 \(clock)" : "Yesterday \(clock)"
            }
        }
        if comps.year == nowComps.year {
            let m = comps.month ?? 1
            let d = comps.day ?? 1
            return chinese ? "\(m)月\(d)日 \(clock)" : "\(m)/\(d) \(clock)"
        }
        return "\(comps.year ?? 2026)/\(comps.month ?? 1)/\(comps.day ?? 1) \(clock)"
    }

    public static func nextIndex(action: String, current: Int, count: Int, pageStep: Int = 5) -> Int? {
        guard count > 0 else { return nil }
        let clamped = max(0, min(count - 1, current))
        let step = max(1, pageStep)
        switch action {
        case "down": return current < 0 ? 0 : min(count - 1, clamped + 1)
        case "up": return current < 0 ? count - 1 : max(0, clamped - 1)
        case "pageDown": return current < 0 ? 0 : min(count - 1, clamped + step)
        case "pageUp": return current < 0 ? count - 1 : max(0, clamped - step)
        case "home": return 0
        case "end": return count - 1
        default: return nil
        }
    }
}

// MARK: - Conversation Exporter (Markdown & Standalone Safe HTML)

public enum ConversationExporter {
    public static func exportMarkdown(title: String, botTitle: String, messages: [ChatMessage]) -> String {
        var lines: [String] = []
        lines.append("# \(title)")
        lines.append("")
        lines.append("> Bot: \(botTitle) · Exported \(ISO8601DateFormatter().string(from: Date()))")
        lines.append("")

        let df = DateFormatter()
        df.dateFormat = "yyyy-MM-dd HH:mm"

        for msg in messages {
            let speaker = msg.role == .user ? "User" : (msg.role == .assistant ? botTitle : "System")
            lines.append("## \(speaker) · \(df.string(from: msg.createdAt))")
            lines.append("")
            if let quote = msg.replyQuote {
                lines.append("> \(quote.snippet)")
                lines.append("")
            }
            if !msg.text.isEmpty {
                lines.append(msg.text)
                lines.append("")
            }
            if !msg.attachments.isEmpty {
                let names = msg.attachments.map(\.name).joined(separator: ", ")
                lines.append("_Attachments: \(names)_")
                lines.append("")
            }
        }
        return lines.joined(separator: "\n")
    }

    /// Produces a standalone, offline-safe HTML export with strict HTML entity escaping (no XSS).
    public static func exportHTML(title: String, botTitle: String, messages: [ChatMessage]) -> String {
        let escapedTitle = escapeHTML(title)
        let escapedBot = escapeHTML(botTitle)
        let df = DateFormatter()
        df.dateFormat = "yyyy-MM-dd HH:mm"

        var bodyParts: [String] = []
        for msg in messages {
            let roleClass = msg.role == .user ? "user" : "assistant"
            let speaker = msg.role == .user ? "User" : (msg.role == .assistant ? escapedBot : "System")
            let time = escapeHTML(df.string(from: msg.createdAt))
            var contentHTML = ""
            if let quote = msg.replyQuote {
                contentHTML += "<blockquote>\(escapeHTML(quote.snippet))</blockquote>"
            }
            contentHTML += "<div class=\"body\">\(escapeHTML(msg.text).replacingOccurrences(of: "\n", with: "<br/>"))</div>"
            if !msg.attachments.isEmpty {
                let attList = msg.attachments.map { escapeHTML($0.name) }.joined(separator: ", ")
                contentHTML += "<div class=\"atts\">Attachments: \(attList)</div>"
            }
            bodyParts.append("""
            <article class="msg \(roleClass)">
              <header><strong>\(speaker)</strong><time>\(time)</time></header>
              \(contentHTML)
            </article>
            """)
        }

        return """
        <!doctype html>
        <html lang="zh-CN">
        <head>
          <meta charset="utf-8" />
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
          <title>\(escapedTitle)</title>
          <style>
            :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
            body { max-width: 780px; margin: 32px auto; padding: 0 20px; line-height: 1.6; }
            h1 { font-size: 20px; margin-bottom: 4px; }
            .meta { color: #888; font-size: 12px; margin-bottom: 24px; }
            .msg { border-radius: 12px; padding: 12px 16px; margin-bottom: 14px; border: 1px solid rgba(128,128,128,0.2); }
            .msg.user { background: rgba(0, 122, 255, 0.1); }
            .msg.assistant { background: rgba(128, 128, 128, 0.06); }
            .msg header { display: flex; justify-content: space-between; font-size: 12px; margin-bottom: 6px; opacity: 0.8; }
            blockquote { margin: 6px 0; padding-left: 10px; border-left: 3px solid rgba(128,128,128,0.4); opacity: 0.85; }
            .atts { font-size: 11px; opacity: 0.7; margin-top: 6px; }
          </style>
        </head>
        <body>
          <h1>\(escapedTitle)</h1>
          <div class="meta">Hermes Bot · \(escapedBot)</div>
          \(bodyParts.joined(separator: "\n"))
        </body>
        </html>
        """
    }

    public static func escapeHTML(_ raw: String) -> String {
        raw
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "'", with: "&#39;")
    }
}
