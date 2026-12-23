import Foundation
import Security

/// A saved way to reach LM. Secrets (the owner token, Google tokens) live in the Keychain, never here.
struct Connection: Codable, Identifiable, Hashable, Sendable {
    enum Kind: Codable, Hashable, Sendable {
        /// An LM host by URL with its owner token (this Mac on the LAN, or the Simulator's loopback).
        case direct(url: URL)
        /// LM's remote access, as the hosted page uses it.
        case remote(config: HostedConfig, iosClientID: String?)
    }
    var id: UUID
    var name: String
    var kind: Kind
    var account: String?

    var isRemote: Bool { if case .remote = kind { return true }; return false }
    var subtitle: String {
        switch kind {
        case .direct(let url): url.host.map { "\($0)\(url.port.map { ":\($0)" } ?? "")" } ?? url.absoluteString
        case .remote(let config, _): account ?? config.page.host ?? "Remote access"
        }
    }
    var symbol: String { isRemote ? "globe" : "network" }
}

/// Saved connections and the last one used, in UserDefaults.
enum ConnectionStore {
    private static let key = "lm.connections.v1"
    private static let lastKey = "lm.connections.last"

    static func load(_ defaults: UserDefaults = .standard) -> [Connection] {
        guard let data = defaults.data(forKey: key) else { return [] }
        return (try? JSONDecoder().decode([Connection].self, from: data)) ?? []
    }
    static func save(_ list: [Connection], _ defaults: UserDefaults = .standard) {
        defaults.set(try? JSONEncoder().encode(list), forKey: key)
    }
    static func last(_ defaults: UserDefaults = .standard) -> UUID? {
        defaults.string(forKey: lastKey).flatMap(UUID.init(uuidString:))
    }
    static func setLast(_ id: UUID?, _ defaults: UserDefaults = .standard) {
        defaults.set(id?.uuidString, forKey: lastKey)
    }
}

/// Generic-password items for this app only, readable after first unlock, never synced.
enum Keychain {
    static let service = "ai.secondaxis.lm"

    private static func query(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }

    static func set(_ data: Data, account: String) {
        SecItemDelete(query(account) as CFDictionary)
        var q = query(account)
        q[kSecValueData as String] = data
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(q as CFDictionary, nil)
    }
    static func get(account: String) -> Data? {
        var q = query(account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess else { return nil }
        return out as? Data
    }
    static func delete(account: String) { SecItemDelete(query(account) as CFDictionary) }

    static func write<T: Encodable>(_ value: T, account: String) {
        if let data = try? JSONEncoder().encode(value) { set(data, account: account) }
    }
    static func read<T: Decodable>(_ type: T.Type, account: String) -> T? {
        get(account: account).flatMap { try? JSONDecoder().decode(T.self, from: $0) }
    }

    static func token(for connection: UUID) -> String? {
        get(account: connection.uuidString + ".token").map { String(decoding: $0, as: UTF8.self) }
    }
    static func setToken(_ token: String, for connection: UUID) { set(Data(token.utf8), account: connection.uuidString + ".token") }
    static func forget(_ connection: UUID) {
        delete(account: connection.uuidString + ".token")
        delete(account: connection.uuidString + ".google")
    }
}

/// A host or page address as typed or pasted: a full URL pasted over the field's "http://" keeps
/// only the pasted one, and an address without a scheme gets one.
enum Address {
    static func parse(_ text: String, defaultScheme: String = "http") -> URL? {
        var s = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = s.lowercased()
        if let last = [lower.range(of: "http://", options: .backwards), lower.range(of: "https://", options: .backwards)]
            .compactMap({ $0 }).max(by: { $0.lowerBound < $1.lowerBound }), last.lowerBound != lower.startIndex,
           last.upperBound != lower.endIndex {
            s = String(s[last.lowerBound...])
        }
        if !s.contains("://") { s = defaultScheme + "://" + s }
        guard let url = URL(string: s), let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = url.host, !host.isEmpty else { return nil }
        return url
    }
}
