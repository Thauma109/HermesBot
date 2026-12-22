import Foundation

/// Thread-safe in-memory + disk cache for authenticated gateway media (e.g. `/api/chat/image`).
/// Cache keys are scoped by `(accountId, remotePath)` so images from different gateways or accounts never collide.
public actor AuthenticatedMediaStore {
    private let maxMemoryEntries: Int
    private var memoryCache: [String: Data] = [:]
    private var lruKeys: [String] = []
    private let diskDirectory: URL?

    public static func defaultDiskCacheDirectory() -> URL {
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Caches")
        return caches
            .appendingPathComponent("com.thauma109.hermesbot.native", isDirectory: true)
            .appendingPathComponent("media", isDirectory: true)
    }

    public init(maxMemoryEntries: Int = 64, diskDirectory: URL? = nil) {
        self.maxMemoryEntries = max(8, maxMemoryEntries)
        self.diskDirectory = diskDirectory
    }

    private func cacheKey(accountId: String, remotePath: String) -> String {
        "\(accountId)::\(remotePath)"
    }

    public func cachedData(accountId: String, remotePath: String) -> Data? {
        let key = cacheKey(accountId: accountId, remotePath: remotePath)
        if let hit = memoryCache[key] {
            touchLRU(key)
            return hit
        }
        if let dir = diskDirectory {
            let fileURL = diskFileURL(in: dir, key: key)
            if let data = try? Data(contentsOf: fileURL), !data.isEmpty {
                storeInMemory(key: key, data: data)
                return data
            }
        }
        return nil
    }

    public func store(data: Data, accountId: String, remotePath: String) {
        guard !data.isEmpty else { return }
        let key = cacheKey(accountId: accountId, remotePath: remotePath)
        storeInMemory(key: key, data: data)
        if let dir = diskDirectory {
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let fileURL = diskFileURL(in: dir, key: key)
            try? data.write(to: fileURL, options: [.atomic])
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fileURL.path)
        }
    }

    public func clearAccount(_ accountId: String) {
        let prefix = "\(accountId)::"
        for key in Array(memoryCache.keys) where key.hasPrefix(prefix) {
            memoryCache.removeValue(forKey: key)
        }
        lruKeys.removeAll { $0.hasPrefix(prefix) }
    }

    private func storeInMemory(key: String, data: Data) {
        memoryCache[key] = data
        touchLRU(key)
        while lruKeys.count > maxMemoryEntries {
            let evicted = lruKeys.removeFirst()
            memoryCache.removeValue(forKey: evicted)
        }
    }

    private func touchLRU(_ key: String) {
        lruKeys.removeAll { $0 == key }
        lruKeys.append(key)
    }

    private func diskFileURL(in dir: URL, key: String) -> URL {
        // Stable FNV-1a hex filename (no path traversal possible)
        var hash: UInt64 = 14_695_981_039_346_656_037
        for byte in key.utf8 {
            hash ^= UInt64(byte)
            hash &*= 1_099_511_628_211
        }
        return dir.appendingPathComponent(String(format: "media-%016llx.bin", hash))
    }

    /// Atomically writes downloaded bytes to a user-selected destination path.
    public static func writeAtomically(data: Data, to destinationURL: URL) throws {
        let dir = destinationURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let tempURL = dir.appendingPathComponent(".hermes-dl-\(UUID().uuidString).tmp")
        try data.write(to: tempURL, options: [.atomic])
        if FileManager.default.fileExists(atPath: destinationURL.path) {
            _ = try FileManager.default.replaceItemAt(destinationURL, withItemAt: tempURL)
        } else {
            try FileManager.default.moveItem(at: tempURL, to: destinationURL)
        }
    }
}
