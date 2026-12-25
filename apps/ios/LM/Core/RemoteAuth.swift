import Foundation
import CryptoKit

/// The hosted page's public configuration (packages/remote/scripts/build-web.mjs writes config.js):
///   window.LOXOMI_REMOTE = Object.freeze({"relayUrl":"https://relay…","clientId":"…","domain":"…"});
/// The relay requires the hosted page's exact origin on every request, so it is kept with the config.
struct HostedConfig: Codable, Hashable, Sendable {
    var page: URL
    var relay: URL
    var webClientID: String
    var domain: String
    var origin: String

    private static let unconfigured = LMError(status: 0, code: "unconfigured", message: "That page isn't a configured LM remote-access page.")

    /// The values in config.js.
    private static func values(_ configJS: String) throws -> JSONValue {
        guard let start = configJS.range(of: "Object.freeze("),
              let end = configJS.range(of: ")", options: .backwards, range: start.upperBound..<configJS.endIndex),
              let json = try? JSONValue.decode(Data(configJS[start.upperBound..<end.lowerBound].utf8)) else { throw unconfigured }
        return json
    }

    static func parse(configJS: String, page: URL) throws -> HostedConfig {
        let json = try values(configJS)
        guard let relayText = json["relayUrl"]?.string, let relay = URL(string: relayText),
              let clientID = json["clientId"]?.string, let domain = json["domain"]?.string else { throw unconfigured }
        guard let origin = Self.origin(of: page) else { throw LMError(status: 0, code: "invalid", message: "Enter the page's full address.") }
        return HostedConfig(page: page, relay: relay, webClientID: clientID, domain: domain, origin: origin)
    }

    /// The team's address in a code for LM.app, or nil when this page has no Google sign-in for LM.app.
    static func joinPage(configJS: String, origin: String) throws -> String? {
        try values(configJS)["nativeClientId"]?.string.flatMap { $0.isEmpty ? nil : origin }
    }

    static func origin(of url: URL) -> String? {
        guard let scheme = url.scheme, let host = url.host else { return nil }
        let defaultPort = (scheme == "https" && url.port == 443) || (scheme == "http" && url.port == 80)
        return scheme + "://" + host + (url.port.map { defaultPort ? "" : ":\($0)" } ?? "")
    }

    /// Reads config.js beside the hosted page.
    static func load(page: URL) async throws -> HostedConfig { try parse(configJS: try await script(page: page), page: page) }

    func joinPage() async throws -> String? { try Self.joinPage(configJS: try await Self.script(page: page), origin: origin) }

    private static func script(page: URL) async throws -> String {
        var dir = page
        if !page.path.hasSuffix("/") && !page.path.isEmpty { dir = page.deletingLastPathComponent() }
        let url = dir.appendingPathComponent("config.js")
        var r = URLRequest(url: url)
        r.cachePolicy = .reloadIgnoringLocalCacheData
        let data: Data, response: URLResponse
        do { (data, response) = try await HTTP.session.data(for: r) } catch { throw LMError.offline }
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw unconfigured }
        return String(decoding: data, as: UTF8.self)
    }
}

/// Claims of a Google ID token, read without verifying it: the relay and connector verify.
struct IDTokenClaims: Sendable {
    var email: String?
    var expiresAt: Date?
    init(_ token: String) {
        let parts = token.split(separator: ".")
        guard parts.count == 3 else { return }
        var b64 = String(parts[1]).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        b64 += String(repeating: "=", count: (4 - b64.count % 4) % 4)
        guard let data = Data(base64Encoded: b64), let json = try? JSONValue.decode(data) else { return }
        email = json["email"]?.string
        expiresAt = json["exp"]?.double.map(Date.init(timeIntervalSince1970:))
    }
}

/// Native Google sign-in for remote access: OAuth 2.0 authorization code with PKCE for an iOS OAuth client,
/// with audience set to the hosted page's web client, so the ID token's aud is the web client the relay
/// and connector already verify. The iOS client must be in the same Google Cloud project as the web client.
enum GoogleOAuth {
    static let authEndpoint = URL(string: "https://accounts.google.com/o/oauth2/v2/auth")!
    static let tokenEndpoint = URL(string: "https://oauth2.googleapis.com/token")!

    /// The iOS client ID configured in Info.plist (LMGoogleIOSClientID), if any.
    static var configuredClientID: String? {
        let v = (Bundle.main.object(forInfoDictionaryKey: "LMGoogleIOSClientID") as? String)?.trimmingCharacters(in: .whitespaces) ?? ""
        return v.isEmpty || v.hasPrefix("$(") ? nil : v
    }

    static func isClientID(_ s: String) -> Bool { s.wholeMatch(of: /[A-Za-z0-9-]+\.apps\.googleusercontent\.com/) != nil }

    /// com.googleusercontent.apps.<prefix>, the redirect scheme Google assigns an iOS client.
    static func scheme(for clientID: String) -> String {
        "com.googleusercontent.apps." + clientID.replacingOccurrences(of: ".apps.googleusercontent.com", with: "")
    }
    static func redirectURI(for clientID: String) -> String { scheme(for: clientID) + ":/oauth2redirect/google" }

    struct Request: Sendable {
        var url: URL
        var verifier: String
        var state: String
        var scheme: String
        var redirectURI: String
    }

    static func randomURLSafe(_ bytes: Int = 32) -> String {
        var data = Data(count: bytes)
        _ = data.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, bytes, $0.baseAddress!) }
        return base64url(data)
    }
    static func base64url(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
    static func challenge(_ verifier: String) -> String { base64url(Data(SHA256.hash(data: Data(verifier.utf8)))) }

    static func authorization(iosClientID: String, config: HostedConfig) -> Request {
        let verifier = randomURLSafe(48), state = randomURLSafe(16)
        var c = URLComponents(url: authEndpoint, resolvingAgainstBaseURL: false)!
        c.queryItems = [
            URLQueryItem(name: "client_id", value: iosClientID),
            URLQueryItem(name: "redirect_uri", value: redirectURI(for: iosClientID)),
            URLQueryItem(name: "response_type", value: "code"),
            URLQueryItem(name: "scope", value: "openid email profile"),
            URLQueryItem(name: "code_challenge", value: challenge(verifier)),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "audience", value: config.webClientID),
            URLQueryItem(name: "hd", value: config.domain),
            URLQueryItem(name: "prompt", value: "select_account"),
        ]
        return Request(url: c.url!, verifier: verifier, state: state, scheme: scheme(for: iosClientID), redirectURI: redirectURI(for: iosClientID))
    }

    struct Tokens: Codable, Sendable { var idToken: String; var refreshToken: String? }

    /// The callback's code, after checking state.
    static func code(from callback: URL, state: String) throws -> String {
        let items = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems ?? []
        if let error = items.first(where: { $0.name == "error" })?.value {
            throw LMError(status: 401, code: error, message: error == "access_denied" ? "Sign-in was cancelled." : "Google sign-in failed (\(error)).")
        }
        guard items.first(where: { $0.name == "state" })?.value == state, let code = items.first(where: { $0.name == "code" })?.value else {
            throw LMError(status: 401, code: "state", message: "Google sign-in didn't complete. Try again.")
        }
        return code
    }

    private static func form(_ fields: [String: String]) -> Data {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return Data(fields.map { "\($0.key)=\($0.value.addingPercentEncoding(withAllowedCharacters: allowed) ?? "")" }
            .sorted().joined(separator: "&").utf8)
    }

    private static func tokenCall(_ fields: [String: String]) async throws -> Tokens {
        var r = URLRequest(url: tokenEndpoint)
        r.httpMethod = "POST"
        r.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        r.httpBody = form(fields)
        let json = try await HTTP.perform(r)
        guard let id = json["id_token"]?.string else { throw LMError(status: 401, code: nil, message: "Google didn't return an ID token.") }
        return Tokens(idToken: id, refreshToken: json["refresh_token"]?.string)
    }

    static func exchange(code: String, request: Request, iosClientID: String, config: HostedConfig) async throws -> Tokens {
        try await tokenCall(["code": code, "client_id": iosClientID, "redirect_uri": request.redirectURI,
                             "grant_type": "authorization_code", "code_verifier": request.verifier, "audience": config.webClientID])
    }

    static func refresh(_ refreshToken: String, iosClientID: String, config: HostedConfig) async throws -> Tokens {
        var t = try await tokenCall(["refresh_token": refreshToken, "client_id": iosClientID, "grant_type": "refresh_token",
                                     "audience": config.webClientID])
        if t.refreshToken == nil { t.refreshToken = refreshToken }
        return t
    }
}

/// Keeps one remote connection's Google tokens. Hands out a token with at least a minute left,
/// refreshing through Google when it can.
actor RemoteSession {
    let connectionID: UUID
    let config: HostedConfig
    let iosClientID: String?
    private var tokens: GoogleOAuth.Tokens?

    init(connectionID: UUID, config: HostedConfig, iosClientID: String?) {
        self.connectionID = connectionID
        self.config = config
        self.iosClientID = iosClientID
        tokens = Keychain.read(GoogleOAuth.Tokens.self, account: connectionID.uuidString + ".google")
    }

    func store(_ t: GoogleOAuth.Tokens) {
        tokens = t
        Keychain.write(t, account: connectionID.uuidString + ".google")
    }

    var email: String? { tokens.flatMap { IDTokenClaims($0.idToken).email } }
    var signedIn: Bool { tokens != nil }

    func token(force: Bool) async throws -> String {
        if let t = tokens, !force, let exp = IDTokenClaims(t.idToken).expiresAt, exp.timeIntervalSinceNow > 60 { return t.idToken }
        guard let t = tokens else { throw LMError(status: 401, code: nil, message: "Sign in to continue.") }
        guard let refresh = t.refreshToken, let iosClientID else {
            if !force, let exp = IDTokenClaims(t.idToken).expiresAt, exp > .now { return t.idToken }
            throw LMError(status: 401, code: nil, message: "Sign in again to continue.")
        }
        let fresh = try await GoogleOAuth.refresh(refresh, iosClientID: iosClientID, config: config)
        store(fresh)
        return fresh.idToken
    }

    func signOut() {
        tokens = nil
        Keychain.delete(account: connectionID.uuidString + ".google")
    }
}
