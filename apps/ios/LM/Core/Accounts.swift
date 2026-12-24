import Foundation

// Settings › Accounts (task 370): the accounts the Mac lists, with the plan usage its host already keeps. The phone
// only reads: a team read from here starts no usage check. The web reference is apps/factory-ui/lib/settings.ts
// (`account`, `windowLabels`, `usageView`), whose words these are.

/// One plan window, such as the 5-hour or the weekly limit.
struct UsageWindow: Equatable, Sendable {
    /// The provider's own status from a run, on observed windows only.
    enum RunStatus: String, Sendable { case ok, warning, limited }

    var name: String
    /// Which limit it is: five_hour, seven_day, seven_day_<model>.
    var kind: String?
    /// nil is "not reported". It is never shown as 0% or 100%.
    var usedPercent: Double?
    var minutes: Int?
    var resetsAt: Date?
    var limitReached = false
    var runStatus: RunStatus?

    /// What is left, in percent. Only exactly 0 used is 100 left and only exactly 100 used is 0 left.
    var remaining: Int? {
        guard let used = usedPercent else { return nil }
        if used <= 0 { return 100 }
        if used >= 100 { return 0 }
        return min(99, max(1, Int((100 - used).rounded())))
    }

    /// What a window without a number says: only what the host said.
    var unmeasuredWords: String {
        if limitReached { return "Limited" }
        switch runStatus {
        case .limited: return "Limited"
        case .warning: return "Near limit"
        case .ok: return "OK"
        case nil: return "Usage not reported"
        }
    }

    /// "Resets 2:30 PM" within a day, "Resets Mon 9:00 AM" within a week, otherwise with the date. Device time and format.
    func resetText(now: Date, locale: Locale = .autoupdatingCurrent, timeZone: TimeZone = .autoupdatingCurrent) -> String? {
        guard let at = resetsAt, at > now else { return nil }
        var style = Date.FormatStyle(locale: locale, timeZone: timeZone).hour().minute()
        let away = at.timeIntervalSince(now)
        if away >= 7 * 86_400 { style = style.day().month(.abbreviated) } else if away >= 86_400 { style = style.weekday(.abbreviated) }
        return "Resets " + at.formatted(style)
    }

    /// Window names for one account. Without a kind, two windows of the same length keep apart by the host's own name.
    static func labels(_ windows: [UsageWindow]) -> [String] {
        let base = windows.map { w -> String in
            if let kind = w.kind {
                if let known = kindLabel(kind) { return known }
                if w.minutes == nil { return capital(kind.replacingOccurrences(of: "_", with: " ")) }
            }
            return w.spanLabel
        }
        return zip(windows, base).map { w, label in
            guard w.kind == nil, base.filter({ $0 == label }).count > 1 else { return label }
            let extra = w.name.replacing(/[_-]+/, with: " ").trimmingCharacters(in: .whitespaces)
            return extra.isEmpty || extra == label ? label : label + " · " + extra
        }
    }

    private static func kindLabel(_ kind: String) -> String? {
        if kind == "five_hour" { return "5-hour" }
        if kind == "seven_day" { return "This week" }
        guard let model = kind.wholeMatch(of: /seven_day_([a-z0-9_]+)/)?.1 else { return nil }
        return "This week · " + capital(model.replacingOccurrences(of: "_", with: " "))
    }

    private var spanLabel: String {
        guard let m = minutes, m > 0 else { return name == "observed" ? "Last run" : name }
        if m == 300 { return "5-hour" }
        if m == 10_080 { return "This week" }
        if m % 1440 == 0 { return "\(m / 1440)-day" }
        if m % 60 == 0 { return "\(m / 60)-hour" }
        return "\(m)-minute"
    }

    private static func capital(_ s: String) -> String { s.prefix(1).uppercased() + s.dropFirst() }

    init(name: String, kind: String? = nil, usedPercent: Double? = nil, minutes: Int? = nil, resetsAt: Date? = nil,
         limitReached: Bool = false, runStatus: RunStatus? = nil) {
        self.name = name; self.kind = kind; self.usedPercent = usedPercent; self.minutes = minutes
        self.resetsAt = resetsAt; self.limitReached = limitReached; self.runStatus = runStatus
    }

    init(json: JSONValue) {
        name = json["name"]?.string.flatMap { AccountText.line($0, 40) } ?? "window"
        kind = json["kind"]?.string.flatMap { $0.wholeMatch(of: /[a-z0-9_]{1,40}/) != nil ? $0 : nil }
        usedPercent = json["usedPercent"]?.double.flatMap { $0.isFinite ? $0 : nil }
        minutes = json["windowMinutes"]?.int
        resetsAt = AccountText.instant(json["resetsAt"])
        limitReached = json["limitReached"]?.bool == true
        runStatus = name == "observed" ? json["runStatus"]?.string.flatMap(RunStatus.init(rawValue:)) : nil
    }
}

/// One account agents can run on: a Claude setup token, a Sign in with Claude account or a Codex account.
/// Only these fields are read. A row never carries a token.
struct ConnectedAccount: Equatable, Sendable, Identifiable {
    /// The host's own statement about this account's usage.
    enum Statement: String, Sendable { case reported, notReported = "not_reported", unsupported }
    enum CheckCode: String, Sendable { case signedOut = "signed_out", rateLimited = "rate_limited", probeFailed = "probe_failed", permission, unsupported }
    struct Check: Equatable, Sendable { var at: Date?; var ok: Bool; var code: CheckCode?; var detail: String? }

    var id: String
    var provider: String
    var label: String
    var holder: String
    var mine: Bool
    var source: String
    var connected: Bool
    var reason: String?
    var poolReason: String?
    /// nil: the host has no usage record. The last good windows stay after a failed check.
    var windows: [UsageWindow]?
    var checkedAt: Date?
    var statement: Statement?
    var lastCheck: Check?
    var checking: Bool
    /// Whether the host can read this account's usage on request. nil on older hosts.
    var live: Bool?

    init?(json: JSONValue) {
        guard let id = json["id"]?.string, SigninRules.isSafeID(id),
              let provider = json["provider"]?.string, SigninRules.isSafeID(provider),
              let label = json["label"]?.string.flatMap({ AccountText.line($0, 80) }),
              let holder = json["holder"]?.string.flatMap({ AccountText.line($0, 200) }),
              let source = json["source"]?.string, SigninRules.isSafeID(source) else { return nil }
        self.id = id; self.provider = provider; self.label = label; self.holder = holder; self.source = source
        mine = json["mine"]?.bool == true
        connected = json["state"]?.string == "connected"
        reason = json["reason"]?.string
        poolReason = json["pool"]?["reason"]?.string
        windows = json["windows"]?.array.map { $0.prefix(6).map(UsageWindow.init(json:)) }
        checkedAt = AccountText.instant(json["checkedAt"])
        statement = json["usage"]?.string.flatMap(Statement.init(rawValue:))
        lastCheck = json["lastCheck"].flatMap { c in
            c["ok"]?.bool.map { ok in
                Check(at: AccountText.instant(c["at"]), ok: ok, code: c["code"]?.string.flatMap(CheckCode.init(rawValue:)),
                      detail: ok ? nil : c["detail"]?.string.flatMap { AccountText.line($0, 160) })
            }
        }
        checking = json["checking"]?.bool == true
        live = json["live"]?.bool
    }

    /// The Mac lists these among the agents' accounts. It keeps the others apart (sign-ins that only read usage, and
    /// what it found on the host that agents never use), and Claude Code's own sign-in isn't listed anywhere.
    var isListed: Bool {
        !["usage-signin", "claude-code-login"].contains(source) && reason != "not_used_by_agents" && poolReason != "not_used_by_agents"
    }

    /// "Connected", or why it isn't, in the Mac's words.
    var statusText: String { connected ? "Connected" : reason.flatMap { Self.reasons[$0] } ?? "Unavailable" }

    /// Whose account it is, when it isn't the viewer's own.
    var holderText: String? { mine ? nil : holder.hasPrefix("user:") ? String(holder.dropFirst(5)) : holder }

    /// Claude setup-token figures come from runs, so their age is the last run's.
    var isRunObserved: Bool { source == "setup-token" || (windows ?? []).contains { $0.name == "observed" } }

    static let reasons = [
        "missing_secret": "Token missing on the host", "signed_out": "Signed out", "probe_failed": "Couldn't check this account",
        "not_checked": "Not checked yet", "duplicate": "Same account as another row", "disabled": "Turned off", "removed": "Holder removed",
        "not_used_by_agents": "Not used by agents", "managed_on_host": "Managed on the host", "unavailable": "Account unavailable",
        "capacity_not_team": "Team jobs are off in this Factory", "usage_only": "Usage only",
        "sign_in_again": "Login ended", "refresh_failing": "Can't refresh right now",
        "api_keys_not_used": "Not used: Factory jobs run on connected accounts",
        "subscriptions_only": "Factory jobs run on connected accounts only, so API keys can't be added",
    ]
}

/// What one account's row says about usage: its windows with a freshness note, or one message without them.
struct AccountUsage: Equatable, Sendable {
    var windows: [UsageWindow] = []
    /// The one message when there are no windows.
    var empty: String?
    /// Freshness or progress.
    var note: String?
    /// A standing fact above the windows: the host can't read this account on request.
    var statement: String?

    static let liveUnavailable = "Live usage isn't available for this account"

    /// stalled: the screen stopped following a check that the host still calls running.
    init(_ a: ConnectedAccount, now: Date, stalled: Bool = false) {
        if a.statement == .unsupported { empty = "Usage isn't reported for this account"; return }
        windows = a.windows ?? []
        let unavailable = a.live == false
        if unavailable { statement = Self.liveUnavailable }
        let failed = !a.checking && (a.lastCheck.map { !$0.ok } ?? (a.reason == "probe_failed"))
        let age = a.checkedAt.map { AccountText.ago($0, now: now) }
        if !windows.isEmpty {
            if a.checking {
                note = stalled ? "Check still running" : "Checking…"
            } else if failed {
                let what = a.lastCheck?.detail ?? ((age == nil ? "Latest check " : "latest check ") + Self.failedAs(a.lastCheck?.code))
                note = age.map { "Checked " + $0 + " · " + what } ?? what
            } else if let age {
                note = (a.isRunObserved ? "Last run " : unavailable ? "Last reported " : "As of ") + age
            }
            return
        }
        if a.checking {
            empty = stalled ? "Check still running" : "Checking…"
        } else if failed {
            let short = Self.failedShort(a.lastCheck?.code)
            empty = a.lastCheck?.detail ?? "Couldn't check usage" + (short.map { ": " + $0 } ?? "")
        } else if unavailable {
            empty = "Usage not reported"
            note = age.map { (a.isRunObserved ? "Last run " : "Last reported ") + $0 }
        } else if a.statement == .notReported {
            empty = a.windows == nil && a.lastCheck == nil ? "Not checked yet" : "No usage reported yet"
        } else if a.statement == .reported || a.windows != nil {
            empty = "Usage unavailable"
        } else {
            empty = a.isRunObserved ? "No usage reported yet" : "Not checked yet"
        }
    }

    private static func failedAs(_ code: ConnectedAccount.CheckCode?) -> String {
        switch code {
        case .signedOut: "found it signed out"
        case .rateLimited: "was rate limited"
        case .permission: "was refused"
        case .unsupported: "isn't supported for this account"
        case .probeFailed, nil: "failed"
        }
    }

    private static func failedShort(_ code: ConnectedAccount.CheckCode?) -> String? {
        switch code {
        case .signedOut: "signed out"
        case .rateLimited: "rate limited"
        case .permission: "refused"
        case .unsupported: "not supported for this account"
        case .probeFailed, nil: nil
        }
    }
}

/// The accounts of one provider, as the Mac groups them.
struct AccountGroup: Equatable, Sendable, Identifiable {
    var provider: String
    var accounts: [ConnectedAccount]
    var id: String { provider }

    var title: String { Self.title(provider) }
    var emptyText: String { "No \(title) accounts yet." }

    /// Why Claude setup tokens may have no figures, once per group and only when it applies.
    var note: String? {
        guard provider == "claude", accounts.contains(where: { a in
            a.live != true && (a.statement == .notReported || (a.statement == nil && a.windows == nil && a.source == "setup-token"))
        }) else { return nil }
        return "Claude Code accounts don't report usage on request. Figures appear here if a run reports them."
    }

    static func title(_ provider: String) -> String { provider == "claude" ? "Claude Code" : provider == "codex" ? "Codex" : "Other provider" }

    /// Claude Code and Codex always, then any other provider that has accounts. Rows keep the host's order.
    static func groups(_ accounts: [ConnectedAccount]) -> [AccountGroup] {
        var order = ["claude", "codex"]
        for a in accounts where !order.contains(a.provider) { order.append(a.provider) }
        return order.map { p in AccountGroup(provider: p, accounts: accounts.filter { $0.provider == p }) }
    }
}

enum AccountText {
    static let unreported = "Account reporting isn't available from this host version yet. Your existing sign-ins and jobs are unaffected."

    /// One plain line of host text, or nil.
    static func line(_ s: String, _ max: Int) -> String? {
        let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty, !t.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f }) else { return nil }
        return String(t.prefix(max))
    }

    /// Epoch milliseconds (the bridge) or an ISO time (the host's own route).
    static func instant(_ v: JSONValue?) -> Date? {
        if let ms = v?.double { return ms.isFinite && ms > 0 ? Date(timeIntervalSince1970: ms / 1000) : nil }
        return v?.string.flatMap(ISO8601.parse)
    }

    static func ago(_ at: Date, now: Date) -> String {
        let s = max(0, now.timeIntervalSince(at))
        if s < 60 { return "just now" }
        if s < 3600 { return "\(Int(s / 60))m ago" }
        if s < 48 * 3600 { return "\(Int(s / 3600))h ago" }
        return "\(Int(s / 86_400))d ago"
    }
}
