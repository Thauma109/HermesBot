import Foundation

// MARK: - Restricted Intelligent UI Value & AST Types

public enum IUITone: String, Equatable, Sendable {
    case neutral, accent, positive, warning, danger

    public static func normalize(_ raw: String?, fallback: IUITone = .neutral) -> IUITone {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "positive", "success", "green", "good": return .positive
        case "warning", "warn", "amber", "yellow", "caution": return .warning
        case "danger", "error", "destructive", "red", "negative": return .danger
        case "accent", "info", "primary", "blue": return .accent
        case "neutral", "default", "muted", "secondary": return .neutral
        default: return fallback
        }
    }
}

public enum IUIValue: Equatable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([IUIValue])
    case object([String: IUIValue])

    public var stringValue: String {
        switch self {
        case .null: return ""
        case .bool(let b): return b ? "true" : "false"
        case .number(let n):
            if n.isFinite && n.rounded() == n && abs(n) < 1e15 {
                return String(Int64(n))
            }
            return String(n)
        case .string(let s): return s
        case .array(let items): return items.map(\.stringValue).joined(separator: ", ")
        case .object: return "[Object]"
        }
    }

    public var doubleValue: Double? {
        switch self {
        case .number(let n): return n
        case .string(let s): return Double(s.trimmingCharacters(in: .whitespaces))
        case .bool(let b): return b ? 1 : 0
        default: return nil
        }
    }

    public var boolValue: Bool {
        switch self {
        case .null: return false
        case .bool(let b): return b
        case .number(let n): return n != 0 && !n.isNaN
        case .string(let s): return !s.isEmpty
        case .array(let a): return !a.isEmpty
        case .object(let o): return !o.isEmpty
        }
    }
}

public struct IUIStateDecl: Equatable, Sendable {
    public let name: String
    public let setter: String
    public let initialExpr: String
}

public struct IUIDerivedDecl: Equatable, Sendable {
    public let name: String
    public let expr: String
}

public enum IUIPropValue: Equatable, Sendable {
    case literal(IUIValue)
    case expression(String)
}

public indirect enum IUINode: Identifiable, Equatable, Sendable {
    case element(id: String, tag: String, props: [String: IUIPropValue], children: [IUINode])
    case text(id: String, value: String)
    case expr(id: String, expression: String)

    public var id: String {
        switch self {
        case .element(let id, _, _, _), .text(let id, _), .expr(let id, _):
            return id
        }
    }
}

public struct IUIDocument: Equatable, Sendable {
    public var stateDecls: [IUIStateDecl]
    public var derivedDecls: [IUIDerivedDecl]
    public var nodes: [IUINode]
    public var securityViolations: [String]
    public var warnings: [String]
}

// MARK: - Safe Expression Evaluator (Strict Sandbox: No Prototype/Global/Eval/Network Access)

public enum IUIEvaluatorError: LocalizedError, Equatable, Sendable {
    case forbiddenIdentifier(String)
    case forbiddenProperty(String)
    case syntaxError(String)
    case evaluationLimitExceeded

    public var errorDescription: String? {
        switch self {
        case .forbiddenIdentifier(let id): return "已拦截不安全的表达式标识符: \(id)"
        case .forbiddenProperty(let prop): return "已拦截不安全的属性访问: \(prop)"
        case .syntaxError(let msg): return "表达式语法错误: \(msg)"
        case .evaluationLimitExceeded: return "表达式求值超出安全步数上限"
        }
    }
}

public enum IUIExpressionEvaluator {
    public static let forbiddenIdentifiers: Set<String> = [
        "window", "document", "globalThis", "self", "top", "parent", "frames",
        "eval", "Function", "fetch", "XMLHttpRequest", "WebSocket", "Worker",
        "localStorage", "sessionStorage", "cookie", "indexedDB",
        "process", "require", "import", "module", "exports", "Buffer",
        "__proto__", "prototype", "constructor"
    ]

    public static let forbiddenProperties: Set<String> = [
        "__proto__", "prototype", "constructor", "__defineGetter__", "__defineSetter__"
    ]

    public static func evaluate(_ raw: String, scope: [String: IUIValue]) throws -> IUIValue {
        let tokens = try tokenize(raw)
        var parser = ExprParser(tokens: tokens, scope: scope)
        let result = try parser.parseTernary()
        return result
    }

    // MARK: Tokenizer

    enum Token: Equatable {
        case number(Double)
        case string(String)
        case template(String)
        case ident(String)
        case op(String)
        case lparen, rparen, lbracket, rbracket, lbrace, rbrace, comma, colon, question, dot, arrow
        case eof
    }

    private static func tokenize(_ source: String) throws -> [Token] {
        let chars = Array(source)
        var i = 0
        var out: [Token] = []

        while i < chars.count {
            let ch = chars[i]
            if ch.isWhitespace { i += 1; continue }

            // Multi-char operators
            if i + 2 < chars.count {
                let three = String(chars[i..<(i + 3)])
                if three == "===" || three == "!==" {
                    out.append(.op(three)); i += 3; continue
                }
            }
            if i + 1 < chars.count {
                let two = String(chars[i..<(i + 2)])
                if two == "=>" { out.append(.arrow); i += 2; continue }
                if ["==", "!=", "<=", ">=", "&&", "||", "??", "**", "?."].contains(two) {
                    out.append(.op(two)); i += 2; continue
                }
            }

            switch ch {
            case "(": out.append(.lparen); i += 1
            case ")": out.append(.rparen); i += 1
            case "[": out.append(.lbracket); i += 1
            case "]": out.append(.rbracket); i += 1
            case "{": out.append(.lbrace); i += 1
            case "}": out.append(.rbrace); i += 1
            case ",": out.append(.comma); i += 1
            case ":": out.append(.colon); i += 1
            case "?": out.append(.question); i += 1
            case ".": out.append(.dot); i += 1
            case "+", "-", "*", "/", "%", "<", ">", "!":
                out.append(.op(String(ch))); i += 1
            case "\"", "'":
                let quote = ch
                i += 1
                var str = ""
                while i < chars.count && chars[i] != quote {
                    if chars[i] == "\\" && i + 1 < chars.count {
                        i += 1
                        switch chars[i] {
                        case "n": str.append("\n")
                        case "t": str.append("\t")
                        default: str.append(chars[i])
                        }
                    } else {
                        str.append(chars[i])
                    }
                    i += 1
                }
                guard i < chars.count else { throw IUIEvaluatorError.syntaxError("未闭合的字符串") }
                i += 1
                out.append(.string(str))
            case "`":
                i += 1
                var tpl = ""
                while i < chars.count && chars[i] != "`" {
                    if chars[i] == "\\" && i + 1 < chars.count {
                        i += 1
                        tpl.append(chars[i])
                    } else {
                        tpl.append(chars[i])
                    }
                    i += 1
                }
                guard i < chars.count else { throw IUIEvaluatorError.syntaxError("未闭合的模板字符串") }
                i += 1
                out.append(.template(tpl))
            default:
                if ch.isNumber {
                    var numStr = ""
                    while i < chars.count && (chars[i].isNumber || chars[i] == ".") {
                        numStr.append(chars[i]); i += 1
                    }
                    guard let val = Double(numStr) else {
                        throw IUIEvaluatorError.syntaxError("无效数字: \(numStr)")
                    }
                    out.append(.number(val))
                } else if ch.isLetter || ch == "_" || ch == "$" {
                    var id = ""
                    while i < chars.count && (chars[i].isLetter || chars[i].isNumber || chars[i] == "_" || chars[i] == "$") {
                        id.append(chars[i]); i += 1
                    }
                    out.append(.ident(id))
                } else {
                    throw IUIEvaluatorError.syntaxError("非法字符: \(ch)")
                }
            }
        }
        out.append(.eof)
        return out
    }

    // MARK: Recursive Descent Evaluator

    private struct ExprParser {
        let tokens: [Token]
        let scope: [String: IUIValue]
        var pos: Int = 0
        var steps: Int = 0
        let maxSteps: Int = 2000

        mutating func tick() throws {
            steps += 1
            if steps > maxSteps { throw IUIEvaluatorError.evaluationLimitExceeded }
        }

        var current: Token { pos < tokens.count ? tokens[pos] : .eof }
        mutating func advance() { if pos < tokens.count { pos += 1 } }

        mutating func parseTernary() throws -> IUIValue {
            try tick()
            let cond = try parseNullishOr()
            if current == .question {
                advance()
                let consequent = try parseTernary()
                guard current == .colon else { throw IUIEvaluatorError.syntaxError("三元表达式缺少 :") }
                advance()
                let alternate = try parseTernary()
                return cond.boolValue ? consequent : alternate
            }
            return cond
        }

        mutating func parseNullishOr() throws -> IUIValue {
            var left = try parseAnd()
            while current == .op("||") || current == .op("??") {
                let op = current
                advance()
                let right = try parseAnd()
                if op == .op("??") {
                    left = (left == .null) ? right : left
                } else {
                    left = left.boolValue ? left : right
                }
            }
            return left
        }

        mutating func parseAnd() throws -> IUIValue {
            var left = try parseEquality()
            while current == .op("&&") {
                advance()
                let right = try parseEquality()
                left = left.boolValue ? right : left
            }
            return left
        }

        mutating func parseEquality() throws -> IUIValue {
            var left = try parseComparison()
            while case .op(let op) = current, ["===", "!==", "==", "!="].contains(op) {
                advance()
                let right = try parseComparison()
                let eq = valuesEqual(left, right)
                left = .bool((op == "===" || op == "==") ? eq : !eq)
            }
            return left
        }

        mutating func parseComparison() throws -> IUIValue {
            var left = try parseAdditive()
            while case .op(let op) = current, ["<", "<=", ">", ">="].contains(op) {
                advance()
                let right = try parseAdditive()
                let l = left.doubleValue ?? 0
                let r = right.doubleValue ?? 0
                switch op {
                case "<": left = .bool(l < r)
                case "<=": left = .bool(l <= r)
                case ">": left = .bool(l > r)
                case ">=": left = .bool(l >= r)
                default: break
                }
            }
            return left
        }

        mutating func parseAdditive() throws -> IUIValue {
            var left = try parseMultiplicative()
            while case .op(let op) = current, op == "+" || op == "-" {
                advance()
                let right = try parseMultiplicative()
                if op == "+" {
                    if case .string(let ls) = left {
                        left = .string(ls + right.stringValue)
                    } else if case .string(let rs) = right {
                        left = .string(left.stringValue + rs)
                    } else {
                        left = .number((left.doubleValue ?? 0) + (right.doubleValue ?? 0))
                    }
                } else {
                    left = .number((left.doubleValue ?? 0) - (right.doubleValue ?? 0))
                }
            }
            return left
        }

        mutating func parseMultiplicative() throws -> IUIValue {
            var left = try parseUnary()
            while case .op(let op) = current, ["*", "/", "%", "**"].contains(op) {
                advance()
                let right = try parseUnary()
                let l = left.doubleValue ?? 0
                let r = right.doubleValue ?? 0
                switch op {
                case "*": left = .number(l * r)
                case "/": left = .number(r == 0 ? 0 : l / r)
                case "%": left = .number(r == 0 ? 0 : l.truncatingRemainder(dividingBy: r))
                case "**": left = .number(pow(l, r))
                default: break
                }
            }
            return left
        }

        mutating func parseUnary() throws -> IUIValue {
            try tick()
            if case .op("!") = current {
                advance()
                return .bool(!(try parseUnary()).boolValue)
            }
            if case .op("-") = current {
                advance()
                return .number(-(try parseUnary().doubleValue ?? 0))
            }
            if case .op("+") = current {
                advance()
                return .number(try parseUnary().doubleValue ?? 0)
            }
            return try parsePostfix()
        }

        mutating func parsePostfix() throws -> IUIValue {
            var target = try parsePrimary()
            while true {
                if current == .dot || current == .op("?.") {
                    advance()
                    guard case .ident(let prop) = current else {
                        throw IUIEvaluatorError.syntaxError("成员访问后需要属性名")
                    }
                    if forbiddenProperties.contains(prop) {
                        throw IUIEvaluatorError.forbiddenProperty(prop)
                    }
                    advance()
                    if current == .lparen {
                        let args = try parseCallArgs()
                        target = try callMethod(on: target, method: prop, args: args)
                    } else {
                        target = accessProperty(on: target, property: prop)
                    }
                } else if current == .lbracket {
                    advance()
                    let indexVal = try parseTernary()
                    guard current == .rbracket else { throw IUIEvaluatorError.syntaxError("缺少 ]") }
                    advance()
                    if case .string(let key) = indexVal {
                        if forbiddenProperties.contains(key) {
                            throw IUIEvaluatorError.forbiddenProperty(key)
                        }
                        target = accessProperty(on: target, property: key)
                    } else if case .array(let items) = target, let idx = indexVal.doubleValue.map(Int.init), idx >= 0, idx < items.count {
                        target = items[idx]
                    } else {
                        target = .null
                    }
                } else {
                    break
                }
            }
            return target
        }

        mutating func parsePrimary() throws -> IUIValue {
            try tick()
            switch current {
            case .number(let n):
                advance(); return .number(n)
            case .string(let s):
                advance(); return .string(s)
            case .template(let tpl):
                advance(); return .string(try evalTemplate(tpl))
            case .ident(let name):
                if forbiddenIdentifiers.contains(name) {
                    throw IUIEvaluatorError.forbiddenIdentifier(name)
                }
                advance()
                switch name {
                case "true": return .bool(true)
                case "false": return .bool(false)
                case "null", "undefined": return .null
                case "Math":
                    // Math is only valid with dot method call
                    if current == .dot {
                        advance()
                        guard case .ident(let fn) = current else {
                            throw IUIEvaluatorError.syntaxError("Math 后需要方法名")
                        }
                        advance()
                        if fn == "PI" { return .number(.pi) }
                        if fn == "E" { return .number(M_E) }
                        let args = try parseCallArgs()
                        return evalMath(fn: fn, args: args)
                    }
                    return .null
                case "Number":
                    if current == .lparen {
                        let args = try parseCallArgs()
                        return .number(args.first?.doubleValue ?? 0)
                    }
                    return .null
                case "String":
                    if current == .lparen {
                        let args = try parseCallArgs()
                        return .string(args.first?.stringValue ?? "")
                    }
                    return .null
                default:
                    if current == .lparen {
                        // Reject arbitrary unknown global function calls
                        throw IUIEvaluatorError.forbiddenIdentifier(name)
                    }
                    return scope[name] ?? .null
                }
            case .lparen:
                advance()
                let inner = try parseTernary()
                guard current == .rparen else { throw IUIEvaluatorError.syntaxError("缺少 )") }
                advance()
                return inner
            case .lbracket:
                advance()
                var items: [IUIValue] = []
                while current != .rbracket && current != .eof {
                    items.append(try parseTernary())
                    if current == .comma { advance() } else { break }
                }
                guard current == .rbracket else { throw IUIEvaluatorError.syntaxError("数组缺少 ]") }
                advance()
                return .array(items)
            case .lbrace:
                advance()
                var dict: [String: IUIValue] = [:]
                while current != .rbrace && current != .eof {
                    let key: String
                    switch current {
                    case .ident(let k): key = k; advance()
                    case .string(let k): key = k; advance()
                    default: throw IUIEvaluatorError.syntaxError("对象键无效")
                    }
                    if forbiddenProperties.contains(key) {
                        throw IUIEvaluatorError.forbiddenProperty(key)
                    }
                    if current == .colon {
                        advance()
                        dict[key] = try parseTernary()
                    } else {
                        dict[key] = scope[key] ?? .null
                    }
                    if current == .comma { advance() } else { break }
                }
                guard current == .rbrace else { throw IUIEvaluatorError.syntaxError("对象缺少 }") }
                advance()
                return .object(dict)
            default:
                throw IUIEvaluatorError.syntaxError("意外的表达式记号")
            }
        }

        mutating func parseCallArgs() throws -> [IUIValue] {
            guard current == .lparen else { throw IUIEvaluatorError.syntaxError("缺少 (") }
            advance()
            var args: [IUIValue] = []
            while current != .rparen && current != .eof {
                args.append(try parseTernary())
                if current == .comma { advance() } else { break }
            }
            guard current == .rparen else { throw IUIEvaluatorError.syntaxError("参数列表缺少 )") }
            advance()
            return args
        }

        func evalTemplate(_ tpl: String) throws -> String {
            let chars = Array(tpl)
            var i = 0
            var out = ""
            while i < chars.count {
                if chars[i] == "$" && i + 1 < chars.count && chars[i + 1] == "{" {
                    i += 2
                    var depth = 1
                    var exprStr = ""
                    while i < chars.count && depth > 0 {
                        if chars[i] == "{" { depth += 1 }
                        else if chars[i] == "}" {
                            depth -= 1
                            if depth == 0 { break }
                        }
                        exprStr.append(chars[i])
                        i += 1
                    }
                    guard depth == 0 else { throw IUIEvaluatorError.syntaxError("模板插值未闭合") }
                    i += 1
                    let evaluated = try IUIExpressionEvaluator.evaluate(exprStr, scope: scope)
                    out.append(evaluated.stringValue)
                } else {
                    out.append(chars[i])
                    i += 1
                }
            }
            return out
        }

        func accessProperty(on target: IUIValue, property: String) -> IUIValue {
            switch target {
            case .object(let dict): return dict[property] ?? .null
            case .array(let arr): return property == "length" ? .number(Double(arr.count)) : .null
            case .string(let str): return property == "length" ? .number(Double(str.count)) : .null
            default: return .null
            }
        }

        func callMethod(on target: IUIValue, method: String, args: [IUIValue]) throws -> IUIValue {
            switch (target, method) {
            case (.number(let n), "toFixed"):
                let digits = max(0, min(8, Int(args.first?.doubleValue ?? 0)))
                return .string(String(format: "%.\(digits)f", n))
            case (.number(let n), "toLocaleString"):
                let fmt = NumberFormatter()
                fmt.numberStyle = .decimal
                return .string(fmt.string(from: NSNumber(value: n)) ?? target.stringValue)
            case (.string(let s), "toLowerCase"): return .string(s.lowercased())
            case (.string(let s), "toUpperCase"): return .string(s.uppercased())
            case (.string(let s), "trim"): return .string(s.trimmingCharacters(in: .whitespacesAndNewlines))
            case (.string(let s), "includes"):
                return .bool(s.contains(args.first?.stringValue ?? ""))
            case (.array(let arr), "slice"):
                let start = max(0, Int(args.first?.doubleValue ?? 0))
                let end = args.count > 1 ? min(arr.count, Int(args[1].doubleValue ?? Double(arr.count))) : arr.count
                guard start <= end, start < arr.count else { return .array([]) }
                return .array(Array(arr[start..<end]))
            case (.array(let arr), "join"):
                let sep = args.first?.stringValue ?? ","
                return .string(arr.map(\.stringValue).joined(separator: sep))
            default:
                throw IUIEvaluatorError.forbiddenProperty(method)
            }
        }

        func evalMath(fn: String, args: [IUIValue]) -> IUIValue {
            let nums = args.compactMap(\.doubleValue)
            switch fn {
            case "abs": return .number(abs(nums.first ?? 0))
            case "round": return .number((nums.first ?? 0).rounded())
            case "floor": return .number(floor(nums.first ?? 0))
            case "ceil": return .number(ceil(nums.first ?? 0))
            case "sqrt": return .number(sqrt(max(0, nums.first ?? 0)))
            case "min": return .number(nums.min() ?? 0)
            case "max": return .number(nums.max() ?? 0)
            case "pow": return .number(pow(nums.first ?? 0, nums.count > 1 ? nums[1] : 1))
            default: return .null
            }
        }

        func valuesEqual(_ a: IUIValue, _ b: IUIValue) -> Bool {
            switch (a, b) {
            case (.null, .null): return true
            case (.bool(let x), .bool(let y)): return x == y
            case (.number(let x), .number(let y)): return x == y
            case (.string(let x), .string(let y)): return x == y
            default: return a.stringValue == b.stringValue
            }
        }
    }
}

// MARK: - Restricted JSX Document Parser

public enum IUIParser {
    public static func parse(_ source: String) -> IUIDocument {
        var stateDecls: [IUIStateDecl] = []
        var derivedDecls: [IUIDerivedDecl] = []
        var securityViolations: [String] = []
        var warnings: [String] = []

        let lines = source.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var jsxStartLine = 0

        let stateRegex = try? NSRegularExpression(
            pattern: #"^\s*const\s*\[\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*,\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\]\s*=\s*useState\s*\((.+)\)\s*;?\s*$"#
        )
        let derivedRegex = try? NSRegularExpression(
            pattern: #"^\s*const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(.+?)\s*;?\s*$"#
        )

        for (idx, line) in lines.enumerated() {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty || trimmed.hasPrefix("//") {
                jsxStartLine = idx + 1
                continue
            }
            if trimmed.hasPrefix("<") {
                jsxStartLine = idx
                break
            }
            let nsRange = NSRange(trimmed.startIndex..., in: trimmed)
            if let match = stateRegex?.firstMatch(in: trimmed, range: nsRange),
               let r1 = Range(match.range(at: 1), in: trimmed),
               let r2 = Range(match.range(at: 2), in: trimmed),
               let r3 = Range(match.range(at: 3), in: trimmed) {
                stateDecls.append(IUIStateDecl(
                    name: String(trimmed[r1]),
                    setter: String(trimmed[r2]),
                    initialExpr: String(trimmed[r3]).trimmingCharacters(in: .whitespaces)
                ))
                jsxStartLine = idx + 1
                continue
            }
            if let match = derivedRegex?.firstMatch(in: trimmed, range: nsRange),
               let r1 = Range(match.range(at: 1), in: trimmed),
               let r2 = Range(match.range(at: 2), in: trimmed) {
                derivedDecls.append(IUIDerivedDecl(
                    name: String(trimmed[r1]),
                    expr: String(trimmed[r2]).trimmingCharacters(in: .whitespaces)
                ))
                jsxStartLine = idx + 1
                continue
            }
            // Reject import/fetch/eval/etc.
            if trimmed.hasPrefix("import ") || trimmed.hasPrefix("export ") {
                securityViolations.append("不允许在 IUI 中使用模块导入/导出语句")
            }
            jsxStartLine = idx + 1
        }

        let jsxSource = lines.dropFirst(jsxStartLine).joined(separator: "\n")
        var reader = JSXReader(source: jsxSource)
        let nodes = reader.parseNodes(closingTag: nil)
        warnings.append(contentsOf: reader.warnings)

        // Probe declarations for forbidden identifiers immediately
        var probeScope: [String: IUIValue] = [:]
        for s in stateDecls {
            do {
                probeScope[s.name] = try IUIExpressionEvaluator.evaluate(s.initialExpr, scope: probeScope)
            } catch let err as IUIEvaluatorError {
                securityViolations.append(err.localizedDescription)
                probeScope[s.name] = .null
            } catch {}
        }
        for d in derivedDecls {
            do {
                probeScope[d.name] = try IUIExpressionEvaluator.evaluate(d.expr, scope: probeScope)
            } catch let err as IUIEvaluatorError {
                securityViolations.append(err.localizedDescription)
                probeScope[d.name] = .null
            } catch {}
        }

        return IUIDocument(
            stateDecls: stateDecls,
            derivedDecls: derivedDecls,
            nodes: nodes,
            securityViolations: securityViolations,
            warnings: warnings
        )
    }

    private struct JSXReader {
        let chars: [Character]
        var pos: Int = 0
        var nextId: Int = 0
        var warnings: [String] = []

        init(source: String) {
            self.chars = Array(source)
        }

        mutating func allocId() -> String {
            defer { nextId += 1 }
            return "iui-\(nextId)"
        }

        mutating func skipWhitespace() {
            while pos < chars.count && chars[pos].isWhitespace { pos += 1 }
        }

        mutating func parseNodes(closingTag: String?) -> [IUINode] {
            var nodes: [IUINode] = []
            while pos < chars.count {
                if let closingTag, startsWith("</\(closingTag)") {
                    while pos < chars.count && chars[pos] != ">" { pos += 1 }
                    if pos < chars.count { pos += 1 }
                    break
                }
                if startsWith("</") {
                    // Unmatched closing tag; consume and stop
                    while pos < chars.count && chars[pos] != ">" { pos += 1 }
                    if pos < chars.count { pos += 1 }
                    break
                }
                if chars[pos] == "<" {
                    if let el = parseElement() {
                        nodes.append(el)
                    } else {
                        pos += 1
                    }
                } else if chars[pos] == "{" {
                    let expr = consumeBracedExpression()
                    if !expr.isEmpty {
                        nodes.append(.expr(id: allocId(), expression: expr))
                    }
                } else {
                    var text = ""
                    while pos < chars.count && chars[pos] != "<" && chars[pos] != "{" {
                        text.append(chars[pos])
                        pos += 1
                    }
                    let cleaned = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !cleaned.isEmpty {
                        nodes.append(.text(id: allocId(), value: cleaned))
                    }
                }
            }
            return nodes
        }

        mutating func parseElement() -> IUINode? {
            guard pos < chars.count && chars[pos] == "<" else { return nil }
            pos += 1
            skipWhitespace()
            var tag = ""
            while pos < chars.count && (chars[pos].isLetter || chars[pos].isNumber || chars[pos] == "_" || chars[pos] == "-") {
                tag.append(chars[pos])
                pos += 1
            }
            guard !tag.isEmpty else { return nil }

            var props: [String: IUIPropValue] = [:]
            var selfClosing = false

            while pos < chars.count {
                skipWhitespace()
                if startsWith("/>") {
                    pos += 2
                    selfClosing = true
                    break
                }
                if pos < chars.count && chars[pos] == ">" {
                    pos += 1
                    break
                }
                var propName = ""
                while pos < chars.count && (chars[pos].isLetter || chars[pos].isNumber || chars[pos] == "_" || chars[pos] == "-") {
                    propName.append(chars[pos])
                    pos += 1
                }
                guard !propName.isEmpty else { pos += 1; continue }
                skipWhitespace()
                if pos < chars.count && chars[pos] == "=" {
                    pos += 1
                    skipWhitespace()
                    if pos < chars.count && (chars[pos] == "\"" || chars[pos] == "'") {
                        let q = chars[pos]
                        pos += 1
                        var val = ""
                        while pos < chars.count && chars[pos] != q {
                            val.append(chars[pos])
                            pos += 1
                        }
                        if pos < chars.count { pos += 1 }
                        props[propName] = .literal(.string(val))
                    } else if pos < chars.count && chars[pos] == "{" {
                        let expr = consumeBracedExpression()
                        props[propName] = .expression(expr)
                    }
                } else {
                    props[propName] = .literal(.bool(true))
                }
            }

            let children = selfClosing ? [] : parseNodes(closingTag: tag)
            return .element(id: allocId(), tag: tag, props: props, children: children)
        }

        mutating func consumeBracedExpression() -> String {
            guard pos < chars.count && chars[pos] == "{" else { return "" }
            pos += 1
            var depth = 1
            var out = ""
            var quote: Character? = nil
            while pos < chars.count && depth > 0 {
                let ch = chars[pos]
                if let q = quote {
                    out.append(ch)
                    if ch == "\\" && pos + 1 < chars.count {
                        pos += 1
                        out.append(chars[pos])
                    } else if ch == q {
                        quote = nil
                    }
                    pos += 1
                    continue
                }
                if ch == "\"" || ch == "'" || ch == "`" {
                    quote = ch
                    out.append(ch)
                } else if ch == "{" {
                    depth += 1
                    out.append(ch)
                } else if ch == "}" {
                    depth -= 1
                    if depth == 0 { pos += 1; break }
                    out.append(ch)
                } else {
                    out.append(ch)
                }
                pos += 1
            }
            return out.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        func startsWith(_ prefix: String) -> Bool {
            let p = Array(prefix)
            guard pos + p.count <= chars.count else { return false }
            for i in 0..<p.count {
                if chars[pos + i] != p[i] { return false }
            }
            return true
        }
    }
}

/// Evaluates state + derived variables and parses simple state setter/prompt actions in interactive IUI blocks.
public enum IUIActionInterpreter {
    public enum ActionResult: Equatable, Sendable {
        case setState(name: String, value: IUIValue)
        case sendPrompt(String)
        case none
    }

    public static func computeScope(document: IUIDocument, overrides: [String: IUIValue]) -> [String: IUIValue] {
        var scope: [String: IUIValue] = [:]
        for decl in document.stateDecls {
            if let existing = overrides[decl.name] {
                scope[decl.name] = existing
            } else {
                scope[decl.name] = (try? IUIExpressionEvaluator.evaluate(decl.initialExpr, scope: scope)) ?? .null
            }
        }
        for derived in document.derivedDecls {
            scope[derived.name] = (try? IUIExpressionEvaluator.evaluate(derived.expr, scope: scope)) ?? .null
        }
        return scope
    }

    /// Interprets arrow handlers such as `(v) => setMonths(v)`, `() => setStep(step + 1)`, or `() => sendPrompt("...")`.
    public static func evaluateHandler(
        expression: String,
        argValue: IUIValue? = nil,
        document: IUIDocument,
        scope: [String: IUIValue]
    ) -> ActionResult {
        var body = expression.trimmingCharacters(in: .whitespacesAndNewlines)
        var localScope = scope
        if let arrowRange = body.range(of: "=>") {
            let paramRaw = String(body[..<arrowRange.lowerBound])
                .trimmingCharacters(in: CharacterSet(charactersIn: " ()"))
            if !paramRaw.isEmpty, let argValue {
                localScope[paramRaw] = argValue
            }
            body = String(body[arrowRange.upperBound...]).trimmingCharacters(in: CharacterSet(charactersIn: " {}\n\t;"))
        }

        if body.hasPrefix("sendPrompt(") && body.hasSuffix(")") {
            let inner = String(body.dropFirst(11).dropLast())
            if let val = try? IUIExpressionEvaluator.evaluate(inner, scope: localScope) {
                let prompt = val.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
                if !prompt.isEmpty { return .sendPrompt(String(prompt.prefix(2000))) }
            }
            return .none
        }

        for decl in document.stateDecls {
            let prefix = "\(decl.setter)("
            if body.hasPrefix(prefix) && body.hasSuffix(")") {
                let inner = String(body.dropFirst(prefix.count).dropLast())
                if let val = try? IUIExpressionEvaluator.evaluate(inner, scope: localScope) {
                    return .setState(name: decl.name, value: val)
                }
            }
        }
        return .none
    }
}
