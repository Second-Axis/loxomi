import Foundation

// Settings › Teammates (task 1338): Capacity, the people of this project's Factory, and adding, changing and removing one.
// The web reference is apps/factory-ui/app/teammates.tsx, whose words these are, and apps/factory-ui/lib/team/invite.ts.

enum TeamRole: String, Sendable {
    case owner, admin, user
    var label: String {
        switch self {
        case .owner: "Owner"
        case .admin: "Admin"
        case .user: "Member"
        }
    }
    /// What the role is for, where a person chooses one.
    var purpose: String {
        switch self {
        case .admin: "Also manage teammates"
        case .owner, .user: "Connect own accounts, run team jobs"
        }
    }
    static let choices: [TeamRole] = [.user, .admin]
}

enum Capacity: String, Sendable {
    /// pooled is no longer offered. A stored one behaves exactly like Personal at the host.
    case personal, team, pooled

    static let choices: [Capacity] = [.personal, .team]
    static let pooledNote = "Same as Personal: members' work does not run, and owner work uses only the owner's accounts."
    var shown: Capacity { self == .team ? .team : .personal }
    var label: String { shown == .team ? "Team" : "Personal" }
    var detail: String {
        shown == .team ? "Team jobs run on the requester's own connected accounts, then on accounts shared with the team."
            : "Each person's jobs use only their own sign-ins. Team jobs are off."
    }
}

struct Teammate: Equatable, Sendable, Identifiable {
    /// "user:" and the email address or user name.
    var principal: String
    var role: TeamRole
    var active: Bool
    var id: String { principal }
    /// What the host's member operations take.
    var member: String { Self.plain(principal) }

    static func plain(_ principal: String) -> String { principal.hasPrefix("user:") ? String(principal.dropFirst(5)) : principal }

    init(principal: String, role: TeamRole, active: Bool) { self.principal = principal; self.role = role; self.active = active }

    init?(json: JSONValue) {
        guard let principal = json["principal"]?.string.flatMap({ AccountText.line($0, 259) }),
              let role = json["role"]?.string.flatMap(TeamRole.init(rawValue:)),
              let status = json["status"]?.string, status == "active" || status == "removed" else { return nil }
        self.init(principal: principal, role: role, active: status == "active")
    }
}

/// Who is in the Factory and what the viewer may do there, from the team answer.
struct TeamPeople: Equatable, Sendable {
    var viewer: String
    var role: TeamRole
    var capacity: Capacity
    var revision: Int?
    var members: [Teammate]

    /// nil: this host doesn't list its people. The bridge sends capacity beside the list, the host's own answer inside settings.
    init?(json: JSONValue) {
        guard let members = json["members"]?.array, let viewer = json["viewer"]?["principal"]?.string else { return nil }
        self.viewer = viewer
        role = json["viewer"]?["role"]?.string.flatMap(TeamRole.init(rawValue:)) ?? .user
        capacity = (json["capacity"] ?? json["settings"]?["capacity"])?.string.flatMap(Capacity.init(rawValue:)) ?? .personal
        revision = (json["revision"] ?? json["settings"]?["revision"])?.int
        self.members = members.compactMap(Teammate.init(json:))
    }

    /// The owner and admins add people. Only the owner sets Capacity.
    var canManage: Bool { role != .user }
    var active: Int { members.filter(\.active).count }

    func name(_ m: Teammate) -> String { m.principal == viewer ? "You" : m.member }
    /// Nobody changes the owner, themselves, or someone who is removed.
    func canEdit(_ m: Teammate) -> Bool { canManage && m.role != .owner && m.principal != viewer && m.active }

    /// "Member · 2 accounts"
    func line(_ m: Teammate, accounts: [ConnectedAccount]?) -> String {
        let count = accounts.map { $0.filter { $0.holder == m.principal }.count }
        return [m.role.label, m.active ? nil : "removed",
                count.map { $0 == 0 ? "No accounts" : "\($0) account\($0 == 1 ? "" : "s")" }].compactMap { $0 }.joined(separator: " · ")
    }

    /// An email address as the host takes it: lowercase, as in lib/settings.ts. nil: it isn't one.
    static func email(_ text: String) -> String? {
        let s = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard s.utf16.count <= 254,
              s.wholeMatch(of: /[a-z0-9._%+\-]{1,64}@(?:[a-z0-9](?:[a-z0-9\-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}/) != nil else { return nil }
        return s
    }
}

/// Why a code can't be used in LM.app: Remote access is off, it has no Google sign-in for LM.app, or the person has no email here.
enum InviteProblem: String, Sendable {
    case noEmail = "no_email", remoteOff = "remote_off", notSetUp = "not_set_up"

    /// What is missing and what to do about it, which stands first. nil: the phone reached the Mac without the team's page, and
    /// the host says nothing about it.
    static func missing(_ problem: InviteProblem?, _ who: String) -> String {
        switch problem {
        case .noEmail: "\(who) can't join from their own Mac. That takes a Google account, and this is only a name. Add them again with their Google email address, and remove \(who) from the list."
        case .remoteOff: "\(who) can't join from their own Mac yet. Remote access is off. Turn it on at the bottom of Settings in LM on the Mac that runs this project. Then choose New Sign-In Code for them, and LM gives you the message to send."
        case .notSetUp: "\(who) can't join in LM on their own Mac yet. Remote access has no Google sign-in for LM.app. Set it up on the Mac that runs this project. Then choose New Sign-In Code for them, and LM gives you the message to send."
        case nil: "This phone can't make the message that lets \(who) join from their own Mac. Choose New sign-in code for them in LM on the Mac that runs this project. It gives you the message, or says what is missing."
        }
    }

    /// What the plain code is good for today. page: the team's, which takes it as it is.
    static func goodFor(_ problem: InviteProblem?, page: String?) -> String {
        problem == .notSetUp || problem == nil && page != nil
            ? "Until then they can join in a browser. At \(page ?? "your team's page") they sign in with Google, then enter this code once. Send it to them privately."
            : "This code works only on the Mac that runs this project. There they choose Sign in as a member at the bottom of Settings and enter it once."
    }
}

/// What the host answers when somebody is added or gets a new code. The code works once and comes only in this answer. It
/// stays in memory until its sheet closes: it is never stored or logged.
struct IssuedCode: Equatable, Sendable {
    /// nil: the person was enrolled already, so only their role changed.
    var token: String?
    /// The code as LM.app takes it, with the team's address in it.
    var invite: String?
    var problem: InviteProblem?

    init(token: String?, invite: String? = nil, problem: InviteProblem? = nil) { self.token = token; self.invite = invite; self.problem = problem }

    init(json: JSONValue) {
        token = json["enrollmentToken"]?.string.flatMap { $0.wholeMatch(of: Invite.codeForm) != nil ? $0 : nil }
        invite = token == nil ? nil : json["invite"]?.string.flatMap { $0.wholeMatch(of: /lm1_[A-Za-z0-9_\-]{1,4000}/) != nil ? $0 : nil }
        problem = invite == nil ? json["inviteProblem"]?.string.flatMap(InviteProblem.init(rawValue:)) : nil
    }
}

/// What the owner sends a new person (apps/factory-ui/lib/team/invite.ts).
enum Invite {
    static var codeForm: Regex<Substring> { /[\x21-\x7e]{8,512}/ }
    /// Where a new person gets LM.app.
    static let download = "https://github.com/Second-Axis/loxomi/releases/latest"

    /// The whole message. LM.app takes all of it, or only the code.
    static func message(project: String, email: String, invite: String) -> String {
        """
        Join \(project) in LM:

        1. Get LM for Mac: \(download)
        2. Open LM and choose "Join a Team".
        3. Paste this message there and sign in with Google as \(email).

        Your code (it works once, so keep it to yourself):
        \(invite)
        """
    }

    /// The code as LM.app takes it. The owner's Mac makes it for the owner. An admin who isn't the owner gets the bare code
    /// from the host, and the app makes it, as LM.app does there. nil: LM.app can't use this one.
    static func encode(page: String, workspace: String, code: String, email: String) -> String? {
        guard let url = URL(string: page), let host = url.host, url.user == nil, url.password == nil, HostedConfig.origin(of: url) == page,
              url.scheme == "https" || url.scheme == "http" && host.wholeMatch(of: /127(?:\.\d{1,3}){3}/) != nil,
              workspace.wholeMatch(of: /[A-Za-z0-9_\-]{1,160}/) != nil, code.wholeMatch(of: codeForm) != nil,
              email.wholeMatch(of: /[^\s@]{1,64}@[^\s@]{1,190}/) != nil else { return nil }
        let four: JSONValue = [.string(page), .string(workspace), .string(code), .string(email.lowercased())]
        return "lm1_" + HTTP.encode(four).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}
