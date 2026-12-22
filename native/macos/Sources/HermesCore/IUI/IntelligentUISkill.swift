import Foundation

/// Mirrors `src/shared/intelligentUiSkill.ts` so the native macOS client can detect and sync
/// the built-in `intelligent-ui` SKILL.md to connected Hermes Dashboard gateways.
public enum IntelligentUISkill {
    public static let name = "intelligent-ui"
    public static let version = "1.1.0"

    public static let content: String = """
    ---
    name: intelligent-ui
    description: "Render inline `iui` UI cards, charts, and calculators."
    version: "\(version)"
    author: hermes-bot
    license: MIT
    metadata:
      hermes:
        tags: [ui, interactive, charts]
      client: "hermes-bot"
    ---

    # Intelligent UI for Hermes Bot

    ## IMPORTANT: How to Render (Read First)

    - Emit fenced Markdown blocks directly in your reply text: ```iui``` (preferred) or ```iui-html```.
    - NEVER call `render_ui` or emit `MEDIA:*.iui.json` paths — Hermes Bot natively renders ```iui``` and ```iui-html``` blocks inline inside the message bubble.
    - No React boilerplate: write `const [x, setX] = useState(...)` and derived `const` lines directly at the top, followed immediately by JSX (`<Card>...</Card>`).
    """

    public static func extractVersion(from skillContent: String?) -> String? {
        guard let skillContent, !skillContent.isEmpty else { return nil }
        for line in skillContent.components(separatedBy: .newlines) {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("version:") {
                let raw = String(trimmed.dropFirst(8)).trimmingCharacters(in: CharacterSet(charactersIn: " \"'"))
                return raw.isEmpty ? nil : raw
            }
        }
        return nil
    }
}
