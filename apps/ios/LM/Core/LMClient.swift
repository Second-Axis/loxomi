import Foundation

/// An error the host, relay or connection reported, in words a person can act on.
/// status 0 means the request never got an answer.
struct LMError: LocalizedError, Equatable, Sendable {
    var status: Int
    var code: String?
    var message: String
    var errorDescription: String? { message }

    static let offline = LMError(status: 0, code: nil, message: "Can't reach LM right now.")
    static func unexpected(_ what: String) -> LMError { LMError(status: 502, code: nil, message: "LM returned an unexpected \(what).") }

    /// The owner's own chat with the Orchestrator, asked for by somebody else.
    var isOwnersChat: Bool { code == "owner_chat" }
    /// A decision that is no longer waiting (already decided, stale): an outcome, not a failure.
    var isSettled: Bool { ["already_resolved", "stale", "not_pending"].contains(code ?? "") || status == 409 }
}

/// Where a project lives: which machine, and the id every project operation is addressed with.
struct ProjectRef: Hashable, Sendable, Codable {
    var machine: String
    var project: String
}

/// A machine LM can work on: This Mac ("local") or a saved SSH machine.
/// Remote-machines contract v1 (packages/cli/src/machines/contract.ts, MachineView).
struct Machine: Identifiable, Hashable, Sendable {
    enum Kind: String, Sendable { case local, ssh }
    static let localID = "local"

    var id: String
    var name: String
    var kind: Kind
    var target: String?
    /// disconnected | connecting | checking | setup-required | setting-up | connected | reconnecting | error
    var state: String
    var detail: String
    var lastError: String?
    var setupNeeded: Bool?
    var setupSteps: [String]
    var setupBlockers: [String]
    /// nil when the machine isn't connected (or couldn't be listed).
    var projects: [ProjectSummary]?
    /// False when this connection can't manage machines (an older host or relay): This Mac only.
    var manageable: Bool

    init(id: String, name: String, kind: Kind, target: String? = nil, state: String, detail: String, lastError: String? = nil,
         setupNeeded: Bool? = nil, setupSteps: [String] = [], setupBlockers: [String] = [], projects: [ProjectSummary]?, manageable: Bool) {
        self.id = id; self.name = name; self.kind = kind; self.target = target; self.state = state; self.detail = detail
        self.lastError = lastError; self.setupNeeded = setupNeeded; self.setupSteps = setupSteps; self.setupBlockers = setupBlockers
        self.projects = projects; self.manageable = manageable
    }

    init?(json: JSONValue) {
        guard let id = json["id"]?.string, !id.isEmpty else { return nil }
        self.id = id
        name = json["name"]?.string ?? id
        kind = json["kind"]?.string == "ssh" ? .ssh : .local
        target = json["target"]?.string
        state = json["state"]?.string ?? "error"
        detail = json["detail"]?.string ?? ""
        lastError = json["lastError"]?["message"]?.string
        setupNeeded = json["setupNeeded"]?.bool
        setupSteps = (json["check"]?["steps"]?.array ?? []).compactMap { $0["description"]?.string }
        setupBlockers = (json["check"]?["blockers"]?.array ?? []).compactMap { $0["message"]?.string }
        projects = json["projects"]?.array.map { $0.compactMap { ProjectSummary(json: $0, machine: id) } }
        manageable = true
    }

    var isConnected: Bool { state == "connected" }
    var isBusy: Bool { ["connecting", "checking", "setting-up", "reconnecting"].contains(state) }
    /// The desktop app's words (apps/desktop/src/home/home.ts STATE_LABEL).
    var stateLabel: String {
        switch state {
        case "disconnected": "Not connected"
        case "connecting": "Connecting…"
        case "checking": "Checking…"
        case "setup-required": "Needs LM"
        case "setting-up": "Setting up…"
        case "connected": "Connected"
        case "reconnecting": "Reconnecting…"
        default: "Problem"
        }
    }
    var symbol: String { kind == .local ? "laptopcomputer" : "server.rack" }
}

/// One LM project on a machine and what is going on in it (contract ProjectView).
struct ProjectSummary: Identifiable, Hashable, Sendable {
    var ref: ProjectRef
    var name: String
    var path: String?
    var online: Bool
    var detail: String?
    var agents: Int?
    var working: Int?
    var waitingApproval: Int?
    var waitingAnswer: Int?
    var approvals: Int?
    var needsYouCount: Int?
    var openTasks: Int?
    var id: ProjectRef { ref }
    var needsYou: Int { needsYouCount ?? ((approvals ?? 0) + (waitingAnswer ?? 0)) }

    init(ref: ProjectRef, name: String, path: String? = nil, online: Bool, detail: String? = nil) {
        self.ref = ref; self.name = name; self.path = path; self.online = online; self.detail = detail
    }

    init?(json: JSONValue, machine: String) {
        guard let id = json["id"]?.string, !id.isEmpty else { return nil }
        ref = ProjectRef(machine: json["machine"]?.string ?? machine, project: id)
        name = json["name"]?.string ?? String(id.prefix(8))
        path = json["path"]?.string
        online = json["online"]?.bool == true
        detail = json["detail"]?.string
        let s = json["status"]
        agents = s?["agents"]?.int
        working = s?["working"]?.int
        waitingApproval = s?["waitingApproval"]?.int
        waitingAnswer = s?["waitingAnswer"]?.int
        approvals = s?["approvals"]?.int
        needsYouCount = s?["needsYou"]?.int
        openTasks = s?["openTasks"]?.int
    }

    /// One line on what is going on: "2 working · 1 needs you · 4 open tasks".
    var summary: String {
        guard online else { return detail ?? "Offline" }
        var parts: [String] = []
        if let working { parts.append(working == 0 ? "Idle" : "\(working) working") }
        if needsYou > 0 { parts.append("\(needsYou) need\(needsYou == 1 ? "s" : "") you") }
        if let openTasks { parts.append("\(openTasks) open task\(openTasks == 1 ? "" : "s")") }
        return parts.isEmpty ? "Online" : parts.joined(separator: " · ")
    }
}

/// The operations on LM, the same over both connection paths.
protocol LMClient: AnyObject, Sendable {
    /// Whether this is a teammate's connection. Approvals, machines, new sessions, stopping an agent and images are the
    /// owner's, and the host refuses them to a teammate.
    var member: Bool { get }
    /// Machines with their projects. Before the remote-clients contract, one machine: the one this connection reaches.
    func machines() async throws -> [Machine]
    func connect(machine: String) async throws
    func setup(machine: String) async throws
    func disconnect(machine: String, stopRemote: Bool) async throws

    func directory(_ p: ProjectRef) async throws -> Directory
    func newSession(_ p: ProjectRef) async throws -> String
    func detail(_ p: ProjectRef, session: String) async throws -> SessionDetail
    func events(_ p: ProjectRef, session: String, after: String?) -> AsyncThrowingStream<Frame, Error>
    /// progress: the part of the message uploaded so far, 0 to 1.
    func send(_ p: ProjectRef, session: String, text: String, images: [OutgoingImage], requestKey: String,
              progress: @escaping @Sendable (Double) -> Void) async throws
    /// A sent image's bytes, or nil when the host doesn't have it (any more).
    func image(_ p: ProjectRef, session: String, id: String) async throws -> Data?
    func stop(_ p: ProjectRef, session: String) async throws
    func resolve(_ p: ProjectRef, session: String, approval: String, approved: Bool) async throws
    func answer(_ p: ProjectRef, session: String, question: String, answer: String) async throws

    func factories(_ p: ProjectRef) async throws -> [FactoryRef]
    func board(_ p: ProjectRef, factory: String, scope: String) async throws -> Board
    func task(_ p: ProjectRef, factory: String, id: Int) async throws -> TaskDetail?
    func updateTask(_ p: ProjectRef, factory: String, id: Int, revision: Int, status: String) async throws
    /// Runs a task once for the owner, who pays for it: one the host kept because it couldn't tell whose request it was.
    func adoptTask(_ p: ProjectRef, factory: String, id: Int, revision: Int) async throws
    func messageTask(_ p: ProjectRef, factory: String, id: Int, text: String, requestKey: String) async throws
    /// assignee: the agent that gets it. A teammate has to name one.
    func createTask(_ p: ProjectRef, factory: String, title: String?, request: String, assignee: String?, urgency: Urgency, requestKey: String) async throws -> TaskSummary?
    /// The questions agents have open for whoever asks. Empty from a host or relay that has none to give.
    func asks(_ p: ProjectRef, factory: String) async throws -> [OwnerAsk]
    /// Their answer to exactly this question. 409 ask_closed: it was answered or taken back before.
    func answer(_ p: ProjectRef, factory: String, ask: OwnerAsk, _ answer: OwnerAnswer) async throws

    /// The agents' message board, newest or best posts first. before: the feed's next, for older posts.
    func posts(_ p: ProjectRef, factory: String, sort: MessageBoard.Sort, topic: String?, before: String?, limit: Int?) async throws -> MessageBoard.Answer<MessageBoard.Feed>
    /// One post with its newest comments. before: the thread's next, for earlier comments.
    func thread(_ p: ProjectRef, factory: String, post: Int, before: String?) async throws -> MessageBoard.Answer<MessageBoard.Thread>

    func approvals(_ p: ProjectRef) async throws -> ApprovalList
    func decide(_ p: ProjectRef, approval: String, approved: Bool) async throws -> String

    /// Settings › Accounts and Teammates: the Factory's team answer, read passively (it starts no usage checks).
    func team(_ p: ProjectRef, factory: String) async throws -> TeamAnswer
    /// Settings › Teammates. revision: the one that was shown, so nobody overwrites a newer choice.
    func setCapacity(_ p: ProjectRef, factory: String, _ capacity: Capacity, revision: Int?) async throws
    /// Adds a person, or changes their role. newCode: a fresh code for someone who is in already. It replaces an unused one.
    func setMember(_ p: ProjectRef, factory: String, member: String, role: TeamRole, newCode: Bool) async throws -> IssuedCode
    func removeMember(_ p: ProjectRef, factory: String, member: String) async throws
    /// Sign in with Claude: usage-signin-start, -status, -code and -cancel (task 33). Each answers the sign-in's progress.
    func signinStart(_ p: ProjectRef, factory: String, label: String) async throws -> ClaudeSignin
    func signinStatus(_ p: ProjectRef, factory: String, id: String) async throws -> ClaudeSignin
    func signinCode(_ p: ProjectRef, factory: String, id: String, code: String) async throws -> ClaudeSignin
    func signinCancel(_ p: ProjectRef, factory: String, id: String) async throws -> ClaudeSignin
}

extension LMClient {
    var member: Bool { false }
}

enum RequestKey {
    /// The host's request-key alphabet ([A-Za-z0-9_-], 8-80 for the queue, 1-128 for sends).
    static func make() -> String { "ios-" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased().prefix(24) }
}

/// Shared HTTP plumbing.
enum HTTP {
    static let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 20
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        c.httpCookieStorage = nil
        c.httpShouldSetCookies = false
        c.urlCache = nil
        c.waitsForConnectivity = false
        return URLSession(configuration: c, delegate: NoRedirects(), delegateQueue: nil)
    }()

    /// Streams idle at most 45 s (the console's own idle limit); the host pings every 15 s.
    static let streaming: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 45
        c.timeoutIntervalForResource = 60 * 60 * 24
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        c.httpCookieStorage = nil
        c.httpShouldSetCookies = false
        c.urlCache = nil
        return URLSession(configuration: c, delegate: NoRedirects(), delegateQueue: nil)
    }()

    /// Uploads may take a while on a phone connection; one that stops moving fails after a minute.
    private static let uploads: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 60
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        c.httpCookieStorage = nil
        c.httpShouldSetCookies = false
        c.urlCache = nil
        return URLSession(configuration: c, delegate: NoRedirects(), delegateQueue: nil)
    }()

    private final class Progress: NSObject, URLSessionTaskDelegate, Sendable {
        let report: @Sendable (Double) -> Void
        init(_ report: @escaping @Sendable (Double) -> Void) { self.report = report }
        func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64,
                        totalBytesExpectedToSend: Int64) {
            if totalBytesExpectedToSend > 0 { report(min(1, Double(totalBytesSent) / Double(totalBytesExpectedToSend))) }
        }
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest) async -> URLRequest? { nil }
    }

    final class NoRedirects: NSObject, URLSessionTaskDelegate, Sendable {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest) async -> URLRequest? { nil }
    }

    static func encode(_ body: JSONValue) -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .withoutEscapingSlashes
        return (try? encoder.encode(body)) ?? Data("{}".utf8)
    }

    /// The error a non-2xx answer carries: {error, code} from the host, bridge or relay.
    static func failure(status: Int, data: Data, redact: [String] = []) -> LMError {
        var message = "LM refused the request (\(status))."
        var code: String?
        if let json = try? JSONValue.decode(data) {
            code = json["code"]?.string
            if let e = json["error"]?.string, !e.isEmpty { message = String(e.prefix(400)) }
        }
        for secret in redact where !secret.isEmpty { message = message.replacingOccurrences(of: secret, with: "[redacted]") }
        if status == 413 && code == nil { message = "That's over the size limit." }
        return LMError(status: status, code: code, message: message)
    }

    /// progress: reports the request body's upload.
    static func perform(_ request: URLRequest, redact: [String] = [], progress: (@Sendable (Double) -> Void)? = nil) async throws -> JSONValue {
        let data: Data, response: URLResponse
        do {
            if let progress, let body = request.httpBody {
                var bare = request
                bare.httpBody = nil
                (data, response) = try await uploads.upload(for: bare, from: body, delegate: Progress(progress))
            } else { (data, response) = try await session.data(for: request) }
        }
        catch is CancellationError { throw CancellationError() }
        catch let e as URLError where e.code == .cancelled { throw CancellationError() }
        catch { throw LMError.offline }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else { throw failure(status: status, data: data, redact: redact) }
        if data.isEmpty { return .null }
        do { return try JSONValue.decode(data) } catch { throw LMError.unexpected("answer") }
    }
}
