import Foundation

/// Read-only importer for non-sensitive account metadata stored by the Electron client at
/// `~/Library/Application Support/Hermes Bot/hermes-accounts.json`.
///
/// Privacy invariant: Never reads, decodes, or surfaces encrypted credential fields
/// (`apiKeyEnc`, `dashboardAuthEnc`) or deletion checkpoint metadata (`:gateway-deletions`).
public enum ElectronMetadataImporter {
    public static func defaultAccountsFileURL() -> URL {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support")
        return appSupport
            .appendingPathComponent("Hermes Bot", isDirectory: true)
            .appendingPathComponent("hermes-accounts.json")
    }

    public static func loadGateways(from fileURL: URL = defaultAccountsFileURL()) -> [ElectronImportedGateway] {
        guard let data = try? Data(contentsOf: fileURL) else { return [] }
        return parseGateways(from: data)
    }

    public static func parseGateways(from data: Data) -> [ElectronImportedGateway] {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return []
        }

        var rawEntries: [(key: String, dict: [String: Any])] = []
        for (key, value) in root {
            if key.hasPrefix(":") || key == "*" { continue }
            guard let dict = value as? [String: Any] else { continue }
            rawEntries.append((key, dict))
        }
        let byId = Dictionary(uniqueKeysWithValues: rawEntries.map { ($0.key, $0.dict) })

        var dedupe: [String: ElectronImportedGateway] = [:]

        for (accountId, rec) in rawEntries {
            let credentialOnly = (rec["credentialOnly"] as? Bool) ?? false
            let rawBaseURL = (rec["baseUrl"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !rawBaseURL.isEmpty else { continue }

            let credRef = (rec["credentialRef"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let owner = credRef.flatMap { byId[$0] }

            // Infer auth mode solely from presence of non-empty marker keys without exposing ciphertext.
            let hasDashboardAuth = ((rec["dashboardAuthEnc"] as? String)?.isEmpty == false)
                || ((owner?["dashboardAuthEnc"] as? String)?.isEmpty == false)
                || (credRef?.isEmpty == false)
            let authMode: AuthMode = hasDashboardAuth ? .dashboard : .apiKey

            // Skip pure credential-owner records when child profile records exist, unless it is the only Dashboard entry.
            if credentialOnly && authMode == .apiKey { continue }

            let normalizedURL: String
            if authMode == .dashboard {
                guard let valid = try? HermesValidation.normalizeDashboardURL(rawBaseURL) else { continue }
                normalizedURL = valid
            } else {
                guard let valid = try? HermesValidation.normalizeAPIBaseURL(rawBaseURL) else { continue }
                normalizedURL = valid
            }

            let dashboardUser = nonEmpty(owner?["dashboardUser"] as? String)
                ?? nonEmpty(rec["dashboardUser"] as? String)
            let dashboardProfile = nonEmpty(rec["dashboardProfile"] as? String)
            let displayName = nonEmpty(owner?["displayName"] as? String)
                ?? nonEmpty(rec["displayName"] as? String)
                ?? URL(string: normalizedURL)?.host
                ?? normalizedURL
            let model = nonEmpty(rec["model"] as? String)
            let modelProvider = nonEmpty(rec["modelProvider"] as? String)
            let updatedAt: Date? = (rec["updatedAtMs"] as? Double).flatMap { ms in
                ms > 0 ? Date(timeIntervalSince1970: ms / 1000.0) : nil
            } ?? (rec["updatedAtMs"] as? Int).flatMap { ms in
                ms > 0 ? Date(timeIntervalSince1970: Double(ms) / 1000.0) : nil
            }

            let dedupeKey: String
            if authMode == .dashboard {
                dedupeKey = "dashboard::\(normalizedURL.lowercased())::\((dashboardUser ?? "").lowercased())"
            } else {
                dedupeKey = "api::\(normalizedURL.lowercased())::\(displayName.lowercased())"
            }

            let candidate = ElectronImportedGateway(
                id: accountId,
                authMode: authMode,
                baseURL: normalizedURL,
                displayName: displayName,
                dashboardUser: authMode == .dashboard ? dashboardUser : nil,
                dashboardProfile: authMode == .dashboard ? dashboardProfile : nil,
                model: model,
                modelProvider: modelProvider,
                updatedAt: updatedAt
            )

            if let existing = dedupe[dedupeKey] {
                let existingDate = existing.updatedAt ?? .distantPast
                let candidateDate = candidate.updatedAt ?? .distantPast
                if candidateDate > existingDate || (existing.dashboardUser == nil && candidate.dashboardUser != nil) {
                    dedupe[dedupeKey] = candidate
                }
            } else {
                dedupe[dedupeKey] = candidate
            }
        }

        return dedupe.values.sorted { lhs, rhs in
            let lDate = lhs.updatedAt ?? .distantPast
            let rDate = rhs.updatedAt ?? .distantPast
            if lDate != rDate { return lDate > rDate }
            return lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) == .orderedAscending
        }
    }

    private static func nonEmpty(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}
