import Foundation

// Sign in with Claude (task 38's flow, opened to the relayed owner by task 33): a named Claude sign-in that LM
// keeps and refreshes on the Mac, so agents there and on its SSH machines can use it. The phone runs the sign-in
// itself through Claude's page that ends with a code to paste. Accounts lists the sign-ins; only the Mac removes them.
// The web reference is apps/factory-ui/app/usage-signin-dialog.tsx and lib/settings.ts.

enum SigninState: String, Sendable {
    case waiting
    case signedIn = "signed_in"
    case failed
    case cancelled
}

enum SigninFailure: String, Sendable, CaseIterable {
    case didNotStart = "did_not_start"
    case loginFailed = "login_failed"
    case notSignedIn = "not_signed_in"
    case expired
    /// A code from another sign-in (task 38).
    case invalidCode = "invalid_code"
    /// Another Claude account on Sign in again (task 38).
    case conflict
}

/// One sign-in's progress, allowlisted as lib/settings.ts `usageSignin` does.
struct ClaudeSignin: Equatable, Sendable {
    var id: String
    var label: String
    var state: SigninState
    /// Claude's page that ends with a code to paste. Only while waiting, and only on a Claude or Anthropic host.
    var url: URL?
    /// The host sent a link that isn't on an allowed host: said as an error, never opened.
    var badURL = false
    /// Only when failed.
    var error: SigninFailure?
    /// Only when signed in: the Claude sign-in it made.
    var account: String?

    init(id: String, label: String, state: SigninState, url: URL? = nil, badURL: Bool = false, error: SigninFailure? = nil, account: String? = nil) {
        self.id = id; self.label = label; self.state = state; self.url = url; self.badURL = badURL; self.error = error; self.account = account
    }

    /// An answer from either path: the console bridge (POST /factory, the relay) sends the view itself;
    /// the host's own routes wrap it in `signin`.
    init?(answer: JSONValue) {
        self.init(json: answer["signin"] ?? answer)
    }

    init?(json: JSONValue) {
        guard let id = json["id"]?.string, SigninRules.isSafeID(id),
              let label = json["label"]?.string, (1...SigninRules.maxLabel).contains(label.utf16.count),
              let state = json["state"]?.string.flatMap(SigninState.init(rawValue:)) else { return nil }
        self.id = id
        self.label = label
        self.state = state
        // A relayed answer never has localUrl, and the phone never uses one: only the code page.
        url = state == .waiting ? SigninRules.page(json["url"]?.string) : nil
        badURL = state == .waiting && url == nil && (json["url"] != nil || json["badUrl"]?.bool == true)
        error = state == .failed ? json["error"]?.string.flatMap(SigninFailure.init(rawValue:)) : nil
        account = state == .signedIn ? json["account"]?.string.flatMap { $0.wholeMatch(of: /signin-[0-9a-f]{16}/) != nil ? $0 : nil } : nil
    }
}

/// What a team read says about this project's Factory, for Settings › Accounts and Teammates.
enum TeamAnswer: Equatable, Sendable {
    /// canSignIn: the team answer has canAdd.usageSignin, so the owner can Sign in with Claude here.
    /// accounts: the agent accounts the Mac lists; nil when this host version doesn't report accounts.
    /// people: who is in the Factory; nil when this host version doesn't list them.
    case ok(canSignIn: Bool, accounts: [ConnectedAccount]?, people: TeamPeople? = nil)
    case unauthorized(String)
    case unsupported(String)

    static let unsupportedText = "This Factory's host does not offer team settings yet."

    /// The bridge's TeamState (status ok | unauthorized | unsupported) or the host's own team view.
    init(json: JSONValue) {
        switch json["status"]?.string {
        case "unauthorized": self = .unauthorized(json["message"]?.string ?? "You don't have access to this Factory's settings.")
        case "unsupported": self = .unsupported(json["message"]?.string ?? Self.unsupportedText)
        default:
            // Presence only (#2442 r11): the bridge passes `true`, the host `{method: "signin"}`.
            let offer = json["canAdd"]?["usageSignin"]
            self = .ok(canSignIn: offer?.bool == true || offer?.object != nil,
                       accounts: json["accounts"]?.array.map { $0.compactMap(ConnectedAccount.init(json:)).filter(\.isListed) },
                       people: TeamPeople(json: json))
        }
    }
}

/// The host's rules and the dialog's sentences, as the web dialog has them.
enum SigninRules {
    static let maxLabel = 60
    static let maxCode = 2048
    /// A sign-in left waiting this long is stopped on the host.
    static let ttl: TimeInterval = 10 * 60
    static let pollInterval: TimeInterval = 2

    static let labelHelp = "Name this sign-in (up to 60 characters)."
    static let labelHint = "For example, Personal Max. Only you see it."
    static let codeHelp = "Paste the code exactly as Claude shows it: no spaces, up to 2,048 characters."
    static let badURL = "The host sent a sign-in link that isn't on claude.ai, claude.com or anthropic.com, so it isn't shown. Cancel and try again."
    static let stillWaiting = " Still waiting. You can cancel and start again."
    static let remoteUnavailable = "Remote access can't run Sign in with Claude yet. Sign in from LM on your Mac, or try again after remote access is updated."

    static func failureText(_ f: SigninFailure) -> String {
        switch f {
        case .didNotStart: "The sign-in didn't start."
        case .loginFailed: "The sign-in didn't finish."
        case .notSignedIn: "Claude didn't report a completed sign-in."
        case .expired: "The sign-in expired after 10 minutes."
        case .invalidCode: "That code isn't from this sign-in. Try again and paste the code Claude shows at the end."
        case .conflict: "That's a different Claude account. Sign in as the same account, or add the other one as a new sign-in."
        }
    }

    /// What a failed or cancelled sign-in says.
    static func endedText(_ s: ClaudeSignin) -> String {
        s.state == .cancelled ? "Sign-in cancelled. Nothing was added." : failureText(s.error ?? .loginFailed)
    }

    /// The host's id alphabet.
    static func isSafeID(_ s: String) -> Bool { s.wholeMatch(of: /[A-Za-z0-9_-]{1,160}/) != nil }

    /// A name as the host accepts it: 1 to 60 characters after trimming, no control characters.
    static func label(_ text: String) -> String? {
        let s = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (1...maxLabel).contains(s.utf16.count), !s.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f }) else { return nil }
        return s
    }

    /// The code Claude's page shows: trimmed, then 1 to 2,048 printable ASCII characters with no spaces.
    static func code(_ text: String) -> String? {
        let s = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (1...maxCode).contains(s.unicodeScalars.count), s.unicodeScalars.allSatisfy({ (0x21...0x7e).contains($0.value) }) else { return nil }
        return s
    }

    /// A Claude sign-in page: https on claude.ai, claude.com or anthropic.com (or a subdomain), default port,
    /// no credentials in the URL. Anything else is never opened.
    static func page(_ text: String?) -> URL? {
        guard let text, text.utf16.count <= 4096, let c = URLComponents(string: text), c.scheme?.lowercased() == "https",
              let host = c.host?.lowercased(), c.port == nil, c.user == nil, c.password == nil,
              host.wholeMatch(of: /(?:[a-z0-9-]+\.)*(?:claude\.ai|claude\.com|anthropic\.com)/) != nil else { return nil }
        return c.url
    }
}

/// Where the app opens Claude's page. Debug builds started with -LMSigninBrowser (UI tests) open it through that
/// local fake page instead, so a test never loads Claude itself.
enum SigninLink {
    static func target(_ page: URL) -> URL {
        #if DEBUG
        if let fake = LaunchOptions.signinBrowser, var c = URLComponents(url: fake, resolvingAgainstBaseURL: false) {
            let strict = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
            let value = page.absoluteString.addingPercentEncoding(withAllowedCharacters: strict) ?? ""
            c.percentEncodedQuery = [c.percentEncodedQuery, "url=" + value].compactMap { $0 }.joined(separator: "&")
            if let url = c.url { return url }
        }
        #endif
        return page
    }
}
