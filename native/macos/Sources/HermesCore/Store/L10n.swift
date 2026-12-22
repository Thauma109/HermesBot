import Foundation

public struct L10n: Sendable {
    public let isChinese: Bool

    public init(language: AppLanguage) {
        switch language {
        case .zhHans:
            self.isChinese = true
        case .english:
            self.isChinese = false
        case .system:
            let preferred = Locale.preferredLanguages.first ?? "en"
            self.isChinese = preferred.lowercased().hasPrefix("zh")
        }
    }

    public func t(_ zh: String, _ en: String) -> String {
        isChinese ? zh : en
    }
}
