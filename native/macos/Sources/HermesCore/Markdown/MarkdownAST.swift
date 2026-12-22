import Foundation

public enum MarkdownTableAlignment: String, Equatable, Sendable {
    case leading
    case center
    case trailing
}

public enum MarkdownBlock: Identifiable, Equatable, Sendable {
    case heading(id: Int, level: Int, text: String)
    case paragraph(id: Int, text: String)
    case codeBlock(id: Int, language: String, code: String, isClosed: Bool = true)
    case mathBlock(id: Int, latex: String)
    case table(id: Int, headers: [String], alignments: [MarkdownTableAlignment], rows: [[String]])
    case quote(id: Int, text: String)
    case list(id: Int, ordered: Bool, items: [String])
    case divider(id: Int)

    public var id: Int {
        switch self {
        case .heading(let id, _, _),
             .paragraph(let id, _),
             .codeBlock(let id, _, _, _),
             .mathBlock(let id, _),
             .table(let id, _, _, _),
             .quote(let id, _),
             .list(let id, _, _),
             .divider(let id):
            return id
        }
    }
}

/// Fast, streaming-safe block Markdown parser for chat bubbles.
/// Supports headings, paragraphs, fenced code blocks, `$$ ... $$` LaTeX math blocks,
/// GFM pipe tables with column alignment, blockquotes, ordered/unordered lists, and horizontal rules.
/// Tolerates unclosed fences and math blocks gracefully while tokens arrive.
public enum HermesMarkdownParser {
    public static func parse(_ source: String) -> [MarkdownBlock] {
        let lines = source.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var blocks: [MarkdownBlock] = []
        var nextId = 0
        var i = 0

        func allocId() -> Int {
            defer { nextId += 1 }
            return nextId
        }

        while i < lines.count {
            let line = lines[i]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            if trimmed.isEmpty {
                i += 1
                continue
            }

            // Fenced code block (``` or ~~~)
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                let marker = String(trimmed.prefix(3))
                let lang = String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                var codeLines: [String] = []
                var closed = false
                i += 1
                while i < lines.count {
                    let candidate = lines[i].trimmingCharacters(in: .whitespaces)
                    if candidate.hasPrefix(marker) && candidate.dropFirst(3).trimmingCharacters(in: .whitespaces).isEmpty {
                        closed = true
                        i += 1
                        break
                    }
                    codeLines.append(lines[i])
                    i += 1
                }
                blocks.append(.codeBlock(id: allocId(), language: lang, code: codeLines.joined(separator: "\n"), isClosed: closed))
                continue
            }

            // Block LaTeX math: $$ ... $$ (single-line or multi-line; tolerates unclosed during streaming)
            if trimmed.hasPrefix("$$") {
                let afterOpen = String(trimmed.dropFirst(2))
                if afterOpen.hasSuffix("$$") && afterOpen.count >= 2 {
                    let body = String(afterOpen.dropLast(2)).trimmingCharacters(in: .whitespaces)
                    if !body.isEmpty {
                        blocks.append(.mathBlock(id: allocId(), latex: body))
                    }
                    i += 1
                    continue
                }
                var mathLines: [String] = []
                if !afterOpen.trimmingCharacters(in: .whitespaces).isEmpty {
                    mathLines.append(afterOpen)
                }
                i += 1
                while i < lines.count {
                    let candidate = lines[i].trimmingCharacters(in: .whitespaces)
                    if candidate == "$$" {
                        i += 1
                        break
                    }
                    if candidate.hasSuffix("$$") {
                        let prefix = String(candidate.dropLast(2)).trimmingCharacters(in: .whitespaces)
                        if !prefix.isEmpty { mathLines.append(prefix) }
                        i += 1
                        break
                    }
                    mathLines.append(lines[i])
                    i += 1
                }
                let latex = mathLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                if !latex.isEmpty {
                    blocks.append(.mathBlock(id: allocId(), latex: latex))
                }
                continue
            }

            // Horizontal rule
            if trimmed == "---" || trimmed == "***" || trimmed == "___" {
                blocks.append(.divider(id: allocId()))
                i += 1
                continue
            }

            // ATX Heading (# .. ######)
            if let heading = parseHeading(trimmed) {
                blocks.append(.heading(id: allocId(), level: heading.level, text: heading.text))
                i += 1
                continue
            }

            // GFM Pipe Table (header line + separator line + 0..N body rows)
            if i + 1 < lines.count,
               let tableHeader = splitTableRow(line),
               let alignments = parseTableSeparator(lines[i + 1], expectedColumns: tableHeader.count) {
                var bodyRows: [[String]] = []
                i += 2
                while i < lines.count {
                    let rowTrim = lines[i].trimmingCharacters(in: .whitespaces)
                    if rowTrim.isEmpty || !rowTrim.contains("|") { break }
                    if let cells = splitTableRow(lines[i]) {
                        var normalized = Array(cells.prefix(tableHeader.count))
                        while normalized.count < tableHeader.count { normalized.append("") }
                        bodyRows.append(normalized)
                        i += 1
                    } else {
                        break
                    }
                }
                blocks.append(.table(id: allocId(), headers: tableHeader, alignments: alignments, rows: bodyRows))
                continue
            }

            // Blockquote
            if trimmed.hasPrefix(">") {
                var quoteLines: [String] = []
                while i < lines.count {
                    let t = lines[i].trimmingCharacters(in: .whitespaces)
                    guard t.hasPrefix(">") else { break }
                    var content = String(t.dropFirst())
                    if content.hasPrefix(" ") { content.removeFirst() }
                    quoteLines.append(content)
                    i += 1
                }
                blocks.append(.quote(id: allocId(), text: quoteLines.joined(separator: "\n")))
                continue
            }

            // Unordered list
            if isUnorderedListItem(trimmed) {
                var items: [String] = []
                while i < lines.count {
                    let t = lines[i].trimmingCharacters(in: .whitespaces)
                    guard isUnorderedListItem(t) else { break }
                    items.append(String(t.dropFirst(2)).trimmingCharacters(in: .whitespaces))
                    i += 1
                }
                blocks.append(.list(id: allocId(), ordered: false, items: items))
                continue
            }

            // Ordered list
            if let firstOrdered = parseOrderedListItem(trimmed) {
                var items: [String] = [firstOrdered]
                i += 1
                while i < lines.count {
                    let t = lines[i].trimmingCharacters(in: .whitespaces)
                    guard let next = parseOrderedListItem(t) else { break }
                    items.append(next)
                    i += 1
                }
                blocks.append(.list(id: allocId(), ordered: true, items: items))
                continue
            }

            // Paragraph (accumulate until blank line or next block opener)
            var paraLines: [String] = [line]
            i += 1
            while i < lines.count {
                let nextLine = lines[i]
                let nextTrim = nextLine.trimmingCharacters(in: .whitespaces)
                if nextTrim.isEmpty ||
                   nextTrim.hasPrefix("```") ||
                   nextTrim.hasPrefix("~~~") ||
                   nextTrim.hasPrefix("$$") ||
                   nextTrim.hasPrefix(">") ||
                   parseHeading(nextTrim) != nil ||
                   isUnorderedListItem(nextTrim) ||
                   parseOrderedListItem(nextTrim) != nil ||
                   nextTrim == "---" || nextTrim == "***" || nextTrim == "___" {
                    break
                }
                if i + 1 < lines.count,
                   let header = splitTableRow(nextLine),
                   parseTableSeparator(lines[i + 1], expectedColumns: header.count) != nil {
                    break
                }
                paraLines.append(nextLine)
                i += 1
            }
            blocks.append(.paragraph(id: allocId(), text: paraLines.joined(separator: "\n")))
        }

        return blocks
    }

    private static func parseHeading(_ trimmed: String) -> (level: Int, text: String)? {
        var level = 0
        for ch in trimmed {
            if ch == "#" { level += 1 } else { break }
        }
        guard (1...6).contains(level) else { return nil }
        let rest = trimmed.dropFirst(level)
        guard rest.first == " " else { return nil }
        return (level, String(rest.dropFirst()).trimmingCharacters(in: .whitespaces))
    }

    private static func isUnorderedListItem(_ trimmed: String) -> Bool {
        trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") || trimmed.hasPrefix("+ ")
    }

    private static func parseOrderedListItem(_ trimmed: String) -> String? {
        var digits = 0
        for ch in trimmed {
            if ch.isNumber { digits += 1 } else { break }
        }
        guard digits > 0, digits <= 4 else { return nil }
        let rest = trimmed.dropFirst(digits)
        guard rest.hasPrefix(". ") else { return nil }
        return String(rest.dropFirst(2)).trimmingCharacters(in: .whitespaces)
    }

    private static func splitTableRow(_ line: String) -> [String]? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.contains("|") else { return nil }
        var body = trimmed
        if body.hasPrefix("|") { body.removeFirst() }
        if body.hasSuffix("|") && !body.hasSuffix("\\|") { body.removeLast() }

        var cells: [String] = []
        var current = ""
        var escaped = false
        for ch in body {
            if escaped {
                current.append(ch)
                escaped = false
            } else if ch == "\\" {
                escaped = true
            } else if ch == "|" {
                cells.append(current.trimmingCharacters(in: .whitespaces))
                current = ""
            } else {
                current.append(ch)
            }
        }
        cells.append(current.trimmingCharacters(in: .whitespaces))
        return cells.count >= 2 ? cells : nil
    }

    private static func parseTableSeparator(_ line: String, expectedColumns: Int) -> [MarkdownTableAlignment]? {
        guard let cells = splitTableRow(line), cells.count == expectedColumns else { return nil }
        var alignments: [MarkdownTableAlignment] = []
        for cell in cells {
            let trimmed = cell.trimmingCharacters(in: .whitespaces)
            guard trimmed.count >= 3 else { return nil }
            let startsColon = trimmed.hasPrefix(":")
            let endsColon = trimmed.hasSuffix(":")
            let core = trimmed.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
            guard core.count >= 1, core.allSatisfy({ $0 == "-" }) else { return nil }
            if startsColon && endsColon {
                alignments.append(.center)
            } else if endsColon {
                alignments.append(.trailing)
            } else {
                alignments.append(.leading)
            }
        }
        return alignments
    }
}

// MARK: - Zero-Dependency LaTeX Unicode Typesetter

/// Converts inline `$...$` / `\(...\)` and display LaTeX expressions into clean readable
/// Unicode mathematical notation without pulling in heavy WebView or third-party math engines.
public enum LaTeXFormatter {
    private static let commandMap: [(String, String)] = [
        ("\\Rightarrow", "⇒"), ("\\Leftarrow", "⇐"), ("\\Leftrightarrow", "⇔"),
        ("\\rightarrow", "→"), ("\\leftarrow", "←"), ("\\leftrightarrow", "↔"),
        ("\\mapsto", "↦"), ("\\to", "→"),
        ("\\approx", "≈"), ("\\equiv", "≡"), ("\\neq", "≠"), ("\\ne", "≠"),
        ("\\leq", "≤"), ("\\le", "≤"), ("\\geq", "≥"), ("\\ge", "≥"),
        ("\\pm", "±"), ("\\mp", "∓"), ("\\times", "×"), ("\\div", "÷"), ("\\cdot", "·"),
        ("\\infty", "∞"), ("\\partial", "∂"), ("\\nabla", "∇"),
        ("\\sum", "∑"), ("\\prod", "∏"), ("\\int", "∫"), ("\\oint", "∮"),
        ("\\forall", "∀"), ("\\exists", "∃"), ("\\notin", "∉"), ("\\in", "∈"),
        ("\\subseteq", "⊆"), ("\\subset", "⊂"), ("\\supseteq", "⊇"), ("\\supset", "⊃"),
        ("\\cup", "∪"), ("\\cap", "∩"), ("\\emptyset", "∅"), ("\\varnothing", "∅"),
        ("\\land", "∧"), ("\\lor", "∨"), ("\\lnot", "¬"), ("\\neg", "¬"),
        ("\\alpha", "α"), ("\\beta", "β"), ("\\gamma", "γ"), ("\\delta", "δ"),
        ("\\epsilon", "ε"), ("\\varepsilon", "ε"), ("\\zeta", "ζ"), ("\\eta", "η"),
        ("\\theta", "θ"), ("\\iota", "ι"), ("\\kappa", "κ"), ("\\lambda", "λ"),
        ("\\mu", "μ"), ("\\nu", "ν"), ("\\xi", "ξ"), ("\\pi", "π"),
        ("\\rho", "ρ"), ("\\sigma", "σ"), ("\\tau", "τ"), ("\\upsilon", "υ"),
        ("\\phi", "φ"), ("\\varphi", "φ"), ("\\chi", "χ"), ("\\psi", "ψ"), ("\\omega", "ω"),
        ("\\Gamma", "Γ"), ("\\Delta", "Δ"), ("\\Theta", "Θ"), ("\\Lambda", "Λ"),
        ("\\Xi", "Ξ"), ("\\Pi", "Π"), ("\\Sigma", "Σ"), ("\\Phi", "Φ"),
        ("\\Psi", "Ψ"), ("\\Omega", "Ω"),
        ("\\ldots", "…"), ("\\cdots", "⋯"), ("\\dots", "…"),
        ("\\left", ""), ("\\right", ""), ("\\quad", "  "), ("\\,", " "), ("\\;", " ")
    ]

    private static let superscripts: [Character: Character] = [
        "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴",
        "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
        "+": "⁺", "-": "⁻", "=": "⁼", "(": "⁽", ")": "⁾",
        "n": "ⁿ", "i": "ⁱ", "x": "ˣ", "T": "ᵀ"
    ]

    private static let subscripts: [Character: Character] = [
        "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄",
        "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉",
        "+": "₊", "-": "₋", "=": "₌", "(": "₍", ")": "₎",
        "a": "ₐ", "e": "ₑ", "i": "ᵢ", "j": "ⱼ", "k": "ₖ",
        "m": "ₘ", "n": "ₙ", "o": "ₒ", "p": "ₚ", "r": "ᵣ",
        "s": "ₛ", "t": "ₜ", "u": "ᵤ", "v": "ᵥ", "x": "ₓ"
    ]

    public static func renderMath(_ raw: String) -> String {
        var out = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        out = expandFractions(out)
        out = expandSqrt(out)
        out = stripTextCommand(out)

        // Replace longer commands first so prefixes like \le don't clobber \leq
        for (cmd, sym) in commandMap {
            out = replaceCommand(out, command: cmd, replacement: sym)
        }
        out = applyScripts(out)
        out = out.replacingOccurrences(of: "{", with: "").replacingOccurrences(of: "}", with: "")
        return out
    }

    /// Transforms inline `$...$` and `\(...\)` math segments inside prose while skipping inline code spans.
    public static func renderInlineMathInProse(_ prose: String) -> String {
        guard prose.contains("$") || prose.contains("\\(") else { return prose }
        var result = ""
        let chars = Array(prose)
        var i = 0
        var inBacktick = false

        while i < chars.count {
            let ch = chars[i]
            if ch == "`" {
                inBacktick.toggle()
                result.append(ch)
                i += 1
                continue
            }
            if !inBacktick && ch == "\\" && i + 1 < chars.count && chars[i + 1] == "(" {
                if let endIdx = findClosingParenMath(chars, from: i + 2) {
                    let body = String(chars[(i + 2)..<endIdx])
                    result.append(renderMath(body))
                    i = endIdx + 2
                    continue
                }
            }
            if !inBacktick && ch == "$" && (i == 0 || chars[i - 1] != "\\") {
                if i + 1 < chars.count && chars[i + 1] != "$" && chars[i + 1] != " " {
                    if let endIdx = findClosingDollar(chars, from: i + 1) {
                        let body = String(chars[(i + 1)..<endIdx])
                        result.append(renderMath(body))
                        i = endIdx + 1
                        continue
                    }
                }
            }
            result.append(ch)
            i += 1
        }
        return result
    }

    private static func findClosingParenMath(_ chars: [Character], from start: Int) -> Int? {
        var j = start
        while j + 1 < chars.count {
            if chars[j] == "\\" && chars[j + 1] == ")" { return j }
            j += 1
        }
        return nil
    }

    private static func findClosingDollar(_ chars: [Character], from start: Int) -> Int? {
        var j = start
        while j < chars.count {
            if chars[j] == "\n" { return nil }
            if chars[j] == "$" && chars[j - 1] != "\\" && chars[j - 1] != " " {
                return j
            }
            j += 1
        }
        return nil
    }

    private static func expandFractions(_ input: String) -> String {
        var s = input
        while let range = s.range(of: "\\frac") {
            let after = range.upperBound
            guard let (num, afterNum) = extractBraceGroup(s, from: after),
                  let (den, afterDen) = extractBraceGroup(s, from: afterNum) else {
                break
            }
            let numStr = num.count > 1 ? "(\(num))" : num
            let denStr = den.count > 1 ? "(\(den))" : den
            s.replaceSubrange(range.lowerBound..<afterDen, with: "\(numStr)/\(denStr)")
        }
        return s
    }

    private static func expandSqrt(_ input: String) -> String {
        var s = input
        while let range = s.range(of: "\\sqrt") {
            let after = range.upperBound
            guard let (inner, afterInner) = extractBraceGroup(s, from: after) else { break }
            let formatted = inner.count > 1 ? "√(\(inner))" : "√\(inner)"
            s.replaceSubrange(range.lowerBound..<afterInner, with: formatted)
        }
        return s
    }

    private static func stripTextCommand(_ input: String) -> String {
        var s = input
        for cmd in ["\\text", "\\mathrm", "\\mathbf", "\\mathit"] {
            while let range = s.range(of: cmd) {
                guard let (inner, afterInner) = extractBraceGroup(s, from: range.upperBound) else { break }
                s.replaceSubrange(range.lowerBound..<afterInner, with: inner)
            }
        }
        return s
    }

    private static func extractBraceGroup(_ s: String, from start: String.Index) -> (String, String.Index)? {
        var idx = start
        while idx < s.endIndex && s[idx].isWhitespace { idx = s.index(after: idx) }
        guard idx < s.endIndex && s[idx] == "{" else { return nil }
        var depth = 0
        let contentStart = s.index(after: idx)
        var cursor = idx
        while cursor < s.endIndex {
            let ch = s[cursor]
            if ch == "{" { depth += 1 }
            else if ch == "}" {
                depth -= 1
                if depth == 0 {
                    return (String(s[contentStart..<cursor]), s.index(after: cursor))
                }
            }
            cursor = s.index(after: cursor)
        }
        return nil
    }

    private static func replaceCommand(_ input: String, command: String, replacement: String) -> String {
        var result = ""
        var cursor = input.startIndex
        while let range = input.range(of: command, range: cursor..<input.endIndex) {
            // Ensure command boundary isn't part of a longer alphabetic command
            let after = range.upperBound
            let isAlphabeticCmd = command.dropFirst().allSatisfy(\.isLetter)
            if isAlphabeticCmd && after < input.endIndex && input[after].isLetter {
                result.append(contentsOf: input[cursor..<after])
                cursor = after
                continue
            }
            result.append(contentsOf: input[cursor..<range.lowerBound])
            result.append(replacement)
            cursor = after
        }
        result.append(contentsOf: input[cursor..<input.endIndex])
        return result
    }

    private static func applyScripts(_ input: String) -> String {
        let chars = Array(input)
        var out = ""
        var i = 0
        while i < chars.count {
            let ch = chars[i]
            if (ch == "^" || ch == "_") && i + 1 < chars.count {
                let table = ch == "^" ? superscripts : subscripts
                if chars[i + 1] == "{" {
                    var j = i + 2
                    var group: [Character] = []
                    while j < chars.count && chars[j] != "}" {
                        group.append(chars[j])
                        j += 1
                    }
                    if j < chars.count && !group.isEmpty && group.allSatisfy({ table[$0] != nil }) {
                        for g in group { out.append(table[g]!) }
                        i = j + 1
                        continue
                    }
                } else if let mapped = table[chars[i + 1]] {
                    out.append(mapped)
                    i += 2
                    continue
                }
            }
            out.append(ch)
            i += 1
        }
        return out
    }
}
