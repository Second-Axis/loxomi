import Foundation

/// Where a `{op, project, ...}` body goes. Both answer with the console bridge's shapes; "events" is NDJSON.
protocol OpsTransport: Sendable {
    func post(_ body: JSONValue, progress: (@Sendable (Double) -> Void)?) async throws -> JSONValue
    func lines(_ body: JSONValue) -> AsyncThrowingStream<String, Error>
}

extension OpsTransport {
    func post(_ body: JSONValue) async throws -> JSONValue { try await post(body, progress: nil) }
}

/// LM's remote-access relay, as the hosted page uses it (packages/remote/hosted):
///   GET  <relay>/v1/session   -> { email, workspaces: [{ id, name, online }] }
///   POST <relay>/v1/factory   -> { op, project: <workspace id>, target?, ... }
/// Every request carries the Google ID token as the bearer and the hosted page's exact origin,
/// which the relay requires. The home connector re-verifies the token.
final class RelayTransport: OpsTransport {
    typealias TokenProvider = @Sendable (_ forceRefresh: Bool) async throws -> String
    let relay: URL
    let origin: String
    private let token: TokenProvider

    init(relay: URL, origin: String, token: @escaping TokenProvider) {
        self.relay = relay
        self.origin = origin
        self.token = token
    }

    private func request(_ path: String, body: JSONValue?, bearer: String) -> URLRequest {
        var r = URLRequest(url: relay.appendingPathComponent(path))
        r.httpMethod = body == nil ? "GET" : "POST"
        r.setValue("Bearer " + bearer, forHTTPHeaderField: "Authorization")
        r.setValue(origin, forHTTPHeaderField: "Origin")
        if let body {
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
            r.httpBody = HTTP.encode(body)
        }
        return r
    }

    /// A 401 renews the token once; a second 401 is final.
    private func call(_ path: String, _ body: JSONValue?, progress: (@Sendable (Double) -> Void)? = nil) async throws -> JSONValue {
        let bearer = try await token(false)
        do { return try await HTTP.perform(request(path, body: body, bearer: bearer), redact: [bearer], progress: progress) }
        catch let e as LMError where e.status == 401 {
            let fresh = try await token(true)
            guard fresh != bearer else { throw LMError(status: 401, code: e.code, message: "Sign in again to continue.") }
            return try await HTTP.perform(request(path, body: body, bearer: fresh), redact: [fresh], progress: progress)
        }
    }

    func post(_ body: JSONValue, progress: (@Sendable (Double) -> Void)?) async throws -> JSONValue {
        try await call("v1/factory", body, progress: progress)
    }

    func lines(_ body: JSONValue) -> AsyncThrowingStream<String, Error> {
        StreamLines.open { force in
            let bearer = try await self.token(force)
            return (self.request("v1/factory", body: body, bearer: bearer), bearer)
        }
    }

    struct Workspace: Hashable, Sendable { var id: String; var name: String; var online: Bool }
    struct SessionInfo: Sendable { var email: String; var workspaces: [Workspace] }

    func session() async throws -> SessionInfo {
        let r = try await call("v1/session", nil)
        let spaces = (r["workspaces"]?.array ?? []).compactMap { w -> Workspace? in
            guard let id = w["id"]?.string, let name = w["name"]?.string else { return nil }
            return Workspace(id: id, name: name, online: w["online"]?.bool == true)
        }
        return SessionInfo(email: r["email"]?.string ?? "", workspaces: spaces)
    }

    enum Access: Equatable, Sendable {
        case owner
        case member
        /// Not the bound owner. pending: an owner request waits on the Mac.
        case signedOut(pending: Bool)
    }

    func access(_ workspace: String) async throws -> Access {
        let r = try await post(["op": "session", "project": .string(workspace)])
        switch r["mode"]?.string {
        case "owner": return .owner
        case "member": return .member
        default: return .signedOut(pending: r["owner"]?.string == "pending")
        }
    }

    /// Asks the Mac's owner to approve this Google account as owner. Returns the check code both screens show.
    func requestOwner(_ workspace: String) async throws -> String {
        try await post(["op": "owner-request", "project": .string(workspace)])["check"]?.string ?? ""
    }
}

/// POST <host>/factory with the owner bearer: the relay's body and answers, on this Mac's host.
final class HostOpsTransport: OpsTransport {
    let base: URL
    let token: String
    init(base: URL, token: String) { self.base = base; self.token = token }

    private func request(_ body: JSONValue) -> URLRequest {
        var r = URLRequest(url: URL(string: base.absoluteString.trimmingSuffix("/") + "/factory")!)
        r.httpMethod = "POST"
        r.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = HTTP.encode(body)
        return r
    }

    func post(_ body: JSONValue, progress: (@Sendable (Double) -> Void)?) async throws -> JSONValue {
        try await HTTP.perform(request(body), redact: [token], progress: progress)
    }

    func lines(_ body: JSONValue) -> AsyncThrowingStream<String, Error> {
        let token = token
        return StreamLines.open { _ in (self.request(body), token) }
    }
}

enum StreamLines {
    /// NDJSON lines of one streamed answer. A 401 asks the opener once more with force = true.
    static func open(_ make: @escaping @Sendable (_ force: Bool) async throws -> (URLRequest, String)) -> AsyncThrowingStream<String, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    var (request, secret) = try await make(false)
                    var (bytes, response) = try await HTTP.streaming.bytes(for: request)
                    var status = (response as? HTTPURLResponse)?.statusCode ?? 0
                    if status == 401 {
                        (request, secret) = try await make(true)
                        (bytes, response) = try await HTTP.streaming.bytes(for: request)
                        status = (response as? HTTPURLResponse)?.statusCode ?? 0
                    }
                    guard (200..<300).contains(status) else {
                        var data = Data()
                        for try await b in bytes { data.append(b); if data.count > 65_536 { break } }
                        throw HTTP.failure(status: status, data: data, redact: [secret])
                    }
                    for try await line in bytes.lines {
                        if Task.isCancelled { break }
                        if !line.isEmpty { continuation.yield(line) }
                    }
                    continuation.finish()
                } catch let e as LMError {
                    continuation.finish(throwing: e)
                } catch {
                    continuation.finish(throwing: Task.isCancelled ? CancellationError() : LMError.offline)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}

/// The owner's or a teammate's operations as `{op, project, target?, ...}` bodies (apps/factory-ui/lib/bridge.ts ops,
/// plus the remote-machines contract's machine ops and `target` routing).
final class OpsClient: LMClient {
    let transport: OpsTransport
    /// The workspace the gateway serves requests for: the relay's workspace, or nil on a direct host (its own).
    let gateway: String?
    /// Workspaces the relay serves directly (they need no target).
    let served: Set<String>
    /// Shown for This Mac's projects when the connection can't list machines.
    let fallbackProjects: [ProjectSummary]
    let member: Bool
    /// The team's page as LM.app joins through it, read when an admin who isn't the owner makes a code. nil: LM.app can't.
    let joinPage: @Sendable () async throws -> String?

    init(transport: OpsTransport, gateway: String?, served: Set<String> = [], fallbackProjects: [ProjectSummary] = [], member: Bool = false,
         joinPage: @escaping @Sendable () async throws -> String? = { nil }) {
        self.member = member
        self.joinPage = joinPage
        self.transport = transport
        self.gateway = gateway
        self.served = served
        self.fallbackProjects = fallbackProjects
    }

    // MARK: Bodies

    /// The body for an op on a project. A project the gateway serves itself is addressed directly;
    /// any other one goes through the gateway with target.
    func body(_ op: String, _ p: ProjectRef?, _ fields: [String: JSONValue] = [:]) -> JSONValue {
        var b = fields
        b["op"] = .string(op)
        if let p, p.machine == Machine.localID, served.contains(p.project) || (gateway == nil && served.isEmpty && p.project == "host") {
            if p.project != "host" { b["project"] = .string(p.project) }
        } else {
            if let gateway { b["project"] = .string(gateway) }
            if let p { b["target"] = ["machine": .string(p.machine), "project": .string(p.project)] }
        }
        return .object(b)
    }

    @discardableResult
    func op(_ name: String, _ p: ProjectRef?, _ fields: [String: JSONValue] = [:]) async throws -> JSONValue {
        try await transport.post(body(name, p, fields))
    }

    /// An op name this gateway doesn't know: an older relay policy (403 "isn't available remotely"),
    /// an older connector or host (400 "Unknown operation.", 404).
    static func unknownOp(_ e: LMError) -> Bool {
        (e.status == 403 && e.code == nil && e.message.contains("available remotely")) || (e.status == 400 && e.code == nil) || (e.status == 404 && e.code == nil)
    }

    // MARK: Machines

    func machines() async throws -> [Machine] {
        if member { return await [reached(Machine(id: Machine.localID, name: "Team project", kind: .local, state: "", detail: "On the owner's Mac", projects: nil, manageable: false))] }
        do {
            let r = try await op("machines", nil)
            guard let list = r["machines"]?.array else { throw LMError.unexpected("machine list") }
            return list.compactMap(Machine.init(json:))
        } catch let e as LMError where Self.unknownOp(e) && gateway != nil {
            // Through a relay without the machine ops: This Mac with the projects the relay lists.
            // A direct host without POST /factory rethrows, and the app uses the host's own routes.
            return await [reached(Machine(id: Machine.localID, name: "This Mac", kind: .local, state: "", detail: "Reached through remote access", projects: nil, manageable: false))]
        }
    }

    /// The machine behind the relay with the projects that the relay lists.
    private func reached(_ machine: Machine) async -> Machine {
        var projects = fallbackProjects
        for i in projects.indices where projects[i].online {
            if let dir = try? await directory(projects[i].ref) { Summaries.fill(&projects[i], directory: dir) }
            // Whose answer an agent waits for isn't in the list, so a teammate isn't told that it is theirs.
            if member { projects[i].waitingAnswer = nil } else { projects[i].approvals = try? await approvals(projects[i].ref).approvals.count }
        }
        var m = machine
        m.projects = projects
        let online = projects.contains(where: \.online)
        m.state = online ? "connected" : "disconnected"
        if !online { m.detail = "Offline" }
        return m
    }

    func connect(machine: String) async throws { try await op("machine-connect", nil, ["machine": .string(machine)]) }
    func setup(machine: String) async throws { try await op("machine-setup", nil, ["machine": .string(machine), "confirm": true]) }
    func disconnect(machine: String, stopRemote: Bool) async throws {
        var f: [String: JSONValue] = ["machine": .string(machine)]
        if stopRemote { f["stopRemote"] = true }
        try await op("machine-disconnect", nil, f)
    }

    // MARK: Sessions

    func directory(_ p: ProjectRef) async throws -> Directory { Directory(json: try await op("directory", p)) }

    func newSession(_ p: ProjectRef) async throws -> String {
        guard let id = try await op("new", p)["sessionId"]?.string else { throw LMError.unexpected("session") }
        return id
    }

    func detail(_ p: ProjectRef, session: String) async throws -> SessionDetail {
        let r = try await op("detail", p, ["session": .string(session)])
        return SessionDetail(role: r["role"]?.string ?? "viewer",
                             questions: (r["questions"]?.array ?? []).compactMap(Question.init(json:)),
                             approvals: (r["approvals"]?.array ?? []).compactMap(SessionApproval.init(json:)),
                             you: r["you"]?.string, images: ImageLimits(json: r["attachments"]))
    }

    func events(_ p: ProjectRef, session: String, after: String?) -> AsyncThrowingStream<Frame, Error> {
        var fields: [String: JSONValue] = ["session": .string(session)]
        if let after, !after.isEmpty { fields["after"] = .string(after) }
        let lines = transport.lines(body("events", p, fields))
        return AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    for try await line in lines {
                        guard let json = try? JSONValue.decode(Data(line.utf8)), let frame = Frame(json: json) else { continue }
                        continuation.yield(frame)
                    }
                    continuation.finish()
                } catch { continuation.finish(throwing: error) }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    func send(_ p: ProjectRef, session: String, text: String, images: [OutgoingImage], requestKey: String,
              progress: @escaping @Sendable (Double) -> Void) async throws {
        var fields: [String: JSONValue] = ["session": .string(session), "text": .string(text), "requestKey": .string(requestKey)]
        if !images.isEmpty { fields["images"] = .array(images.map(\.json)) }
        _ = try await transport.post(body("send", p, fields), progress: images.isEmpty ? nil : progress)
    }

    /// Read through `detail`, which every released relay passes on. An older host answers with the chat's details and no data.
    func image(_ p: ProjectRef, session: String, id: String) async throws -> Data? {
        do { return try await op("detail", p, ["session": .string(session), "image": .string(id)])["data"]?.string.flatMap { Data(base64Encoded: $0) } }
        catch let e as LMError where e.status == 404 && e.code == "image_not_found" || e.status == 410 { return nil }
    }

    func stop(_ p: ProjectRef, session: String) async throws {
        try await op("stop", p, ["session": .string(session)])
    }

    func resolve(_ p: ProjectRef, session: String, approval: String, approved: Bool) async throws {
        try await op("resolve", p, ["session": .string(session), "id": .string(approval), "resolution": .string(approved ? "approved" : "denied")])
    }

    func answer(_ p: ProjectRef, session: String, question: String, answer: String) async throws {
        try await op("answer", p, ["session": .string(session), "id": .string(question), "answer": .string(answer)])
    }

    // MARK: Queue

    func factories(_ p: ProjectRef) async throws -> [FactoryRef] {
        let r = try await op("factories", p)
        // A teammate gets the host's own answer, which has no status.
        guard r["status"] == nil || r["status"]?.string == "ok" else { return [] }
        return (r["factories"]?.array ?? []).compactMap { f in
            guard let id = f["id"]?.string else { return nil }
            return FactoryRef(id: id, role: f["role"]?.string ?? "user")
        }
    }

    func board(_ p: ProjectRef, factory: String, scope: String) async throws -> Board {
        Board(json: try await op("tasks", p, ["factory": .string(factory), "scope": .string(scope)]))
    }

    func task(_ p: ProjectRef, factory: String, id: Int) async throws -> TaskDetail? {
        let r = try await op("task", p, ["factory": .string(factory), "id": .number(Double(id))])
        if r["gone"]?.bool == true { return nil }
        guard let d = TaskDetail(json: r) else { throw LMError.unexpected("task") }
        return d
    }

    func updateTask(_ p: ProjectRef, factory: String, id: Int, revision: Int, status: String) async throws {
        try await change(p, factory: factory, id: id, revision: revision, ["status": .string(status)])
    }

    func adoptTask(_ p: ProjectRef, factory: String, id: Int, revision: Int) async throws {
        try await change(p, factory: factory, id: id, revision: revision, ["adopt": .bool(true)])
    }

    private func change(_ p: ProjectRef, factory: String, id: Int, revision: Int, _ fields: [String: JSONValue]) async throws {
        let r = try await op("task-update", p, ["factory": .string(factory), "id": .number(Double(id)),
                                                 "revision": .number(Double(revision))].merging(fields) { _, new in new })
        if r["conflict"]?.bool == true {
            throw LMError(status: 409, code: "conflict", message: r["message"]?.string ?? "Someone else changed this task.")
        }
        if r["gone"]?.bool == true { throw LMError(status: 404, code: "task_not_found", message: r["message"]?.string ?? "This task isn't available.") }
    }

    func messageTask(_ p: ProjectRef, factory: String, id: Int, text: String, requestKey: String) async throws {
        try await op("task-message", p, ["factory": .string(factory), "id": .number(Double(id)),
                                          "text": .string(text), "requestKey": .string(requestKey)])
    }

    func createTask(_ p: ProjectRef, factory: String, title: String?, request: String, assignee: String?, urgency: Urgency, requestKey: String) async throws -> TaskSummary? {
        var fields: [String: JSONValue] = ["factory": .string(factory), "request": .string(request),
                                           "urgency": .string(urgency.rawValue), "requestKey": .string(requestKey)]
        if let title, !title.isEmpty { fields["title"] = .string(title) }
        if let assignee { fields["assignee"] = .string(assignee) }
        return TaskSummary(json: try await op("task-create", p, fields))
    }

    func asks(_ p: ProjectRef, factory: String) async throws -> [OwnerAsk] {
        do { return OwnerAsks.list(try await op("task-asks", p, ["factory": .string(factory)])) }
        catch let e as LMError where Self.unknownOp(e) || e.status == 403 { return [] }
    }

    func answer(_ p: ProjectRef, factory: String, ask: OwnerAsk, _ answer: OwnerAnswer) async throws {
        do {
            try await op("task-answer", p, answer.fields.merging(["factory": .string(factory), "id": .number(Double(ask.task)), "ask": .string(ask.id)]) { a, _ in a })
        } catch let e as LMError where Self.unknownOp(e) { throw LMError(status: e.status, code: nil, message: OwnerAsks.unsupported) }
    }

    // MARK: Message board (one read-only op, apps/factory-ui/lib/message-board-bridge.ts)

    private func messageBoard<T>(_ p: ProjectRef, _ factory: String, _ fields: [String: JSONValue], _ decode: (JSONValue) -> T?) async throws -> MessageBoard.Answer<T> {
        do { return try .init(json: try await op("message-board", p, fields.merging(["factory": .string(factory)]) { a, _ in a }), decode) }
        catch let e as LMError where Self.unknownOp(e) || e.status == 403 { return .unsupported }
    }

    func posts(_ p: ProjectRef, factory: String, sort: MessageBoard.Sort, topic: String?, before: String?, limit: Int?) async throws -> MessageBoard.Answer<MessageBoard.Feed> {
        var fields: [String: JSONValue] = ["sort": .string(sort.rawValue)]
        if let topic { fields["topic"] = .string(topic) }
        if let before { fields["before"] = .string(before) }
        if let limit { fields["limit"] = .number(Double(limit)) }
        return try await messageBoard(p, factory, fields, MessageBoard.Feed.init(json:))
    }

    func thread(_ p: ProjectRef, factory: String, post: Int, before: String?) async throws -> MessageBoard.Answer<MessageBoard.Thread> {
        var fields: [String: JSONValue] = ["post": .number(Double(post))]
        if let before { fields["before"] = .string(before) }
        return try await messageBoard(p, factory, fields, MessageBoard.Thread.init(json:))
    }

    // MARK: Approvals

    func approvals(_ p: ProjectRef) async throws -> ApprovalList { ApprovalList(json: try await op("approvals", p)) }

    func decide(_ p: ProjectRef, approval: String, approved: Bool) async throws -> String {
        let r = try await op("approval-decide", p, ["id": .string(approval), "resolution": .string(approved ? "approved" : "denied")])
        return r["resolved"]?.string ?? (approved ? "approved" : "denied")
    }

    // MARK: Settings › Accounts

    func team(_ p: ProjectRef, factory: String) async throws -> TeamAnswer {
        // Only the owner's read has the field.
        do { return TeamAnswer(json: try await op("team", p, member ? ["factory": .string(factory)] : ["factory": .string(factory), "passive": true])) }
        catch let e as LMError where Self.unknownOp(e) { return .unsupported(TeamAnswer.unsupportedText) }
    }

    // MARK: Settings › Teammates

    func setCapacity(_ p: ProjectRef, factory: String, _ capacity: Capacity, revision: Int?) async throws {
        var fields: [String: JSONValue] = ["factory": .string(factory), "capacity": .string(capacity.rawValue)]
        if let revision { fields["revision"] = .number(Double(revision)) }
        try await op("capacity", p, fields)
    }

    func setMember(_ p: ProjectRef, factory: String, member who: String, role: TeamRole, newCode: Bool) async throws -> IssuedCode {
        var fields: [String: JSONValue] = ["factory": .string(factory), "member": .string(who), "role": .string(role.rawValue)]
        if newCode { fields["reissue"] = true }
        // Read first: a code that is made and then can't be shown would be lost.
        let page = member ? try await joinPage() : nil
        let r: JSONValue
        do { r = try await op("member-set", p, fields) }
        catch let e as LMError where newCode && member && Self.unknownOp(e) {
            throw LMError(status: e.status, code: nil, message: "LM on the owner's Mac is too old to make a new code for you. The owner can make one.")
        }
        var issued = IssuedCode(json: r)
        // The owner's answer has the code for LM.app, or why there is none. A teammate gets the host's own answer.
        if member, let token = issued.token {
            issued.invite = page.flatMap { Invite.encode(page: $0, workspace: p.project, code: token, email: who) }
            issued.problem = issued.invite != nil ? nil : who.contains("@") ? .notSetUp : .noEmail
        }
        return issued
    }

    func removeMember(_ p: ProjectRef, factory: String, member who: String) async throws {
        try await op("member-remove", p, ["factory": .string(factory), "member": .string(who), "confirm": .string(who)])
    }

    private func signin(_ name: String, _ p: ProjectRef, _ fields: [String: JSONValue], redact: String? = nil) async throws -> ClaudeSignin {
        let r: JSONValue
        do { r = try await op(name, p, fields) }
        catch var e as LMError {
            // The bridge already keeps a pasted code out of what the host says; so does the phone.
            if let redact, !redact.isEmpty { e.message = e.message.replacingOccurrences(of: redact, with: "[redacted]") }
            throw e
        }
        guard let s = ClaudeSignin(answer: r) else { throw LMError.unexpected("sign-in") }
        return s
    }

    func signinStart(_ p: ProjectRef, factory: String, label: String) async throws -> ClaudeSignin {
        try await signin("usage-signin-start", p, ["factory": .string(factory), "label": .string(label)])
    }

    func signinStatus(_ p: ProjectRef, factory: String, id: String) async throws -> ClaudeSignin {
        try await signin("usage-signin-status", p, ["factory": .string(factory), "id": .string(id)])
    }

    func signinCode(_ p: ProjectRef, factory: String, id: String, code: String) async throws -> ClaudeSignin {
        try await signin("usage-signin-code", p, ["factory": .string(factory), "id": .string(id), "code": .string(code)], redact: code)
    }

    func signinCancel(_ p: ProjectRef, factory: String, id: String) async throws -> ClaudeSignin {
        try await signin("usage-signin-cancel", p, ["factory": .string(factory), "id": .string(id)])
    }
}

/// Status counts for a project read from its directory, for connections without the machines op.
enum Summaries {
    static let unmanaged = LMError(status: 501, code: "unsupported", message: "This connection can't manage machines. Update LM on your Mac.")

    static func fill(_ p: inout ProjectSummary, directory dir: Directory) {
        p.agents = dir.workers.count
        p.working = dir.workers.filter(\.isWorking).count + dir.plainSessions.filter(\.running).count
        p.waitingApproval = dir.workers.filter { $0.activity?.state == "waiting_approval" || $0.waitingApproval > 0 }.count
        p.waitingAnswer = dir.workers.filter { $0.activity?.state == "waiting_answer" }.count
            + dir.plainSessions.filter { $0.waiting == .answer }.count
    }
}

extension String {
    func trimmingSuffix(_ s: String) -> String { hasSuffix(s) ? String(dropLast(s.count)) : self }
}
