import Foundation

/// Direct connection to one LM host by URL with the owner bearer. Uses the same host routes the
/// web console's bridge calls (apps/factory-ui/lib/bridge.ts), and the host's own events socket.
final class HostClient: LMClient {
    let base: URL
    let token: String
    let name: String
    static let machineID = Machine.localID
    static let projectID = "host"

    init(base: URL, token: String, name: String) {
        self.base = base
        self.token = token
        self.name = name
    }

    var ref: ProjectRef { ProjectRef(machine: Self.machineID, project: Self.projectID) }

    // MARK: Plumbing

    private func request(_ path: String, method: String? = nil, body: JSONValue? = nil) -> URLRequest {
        var r = URLRequest(url: URL(string: base.absoluteString + path)!)
        r.httpMethod = method ?? (body == nil ? "GET" : "POST")
        r.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let body { r.httpBody = HTTP.encode(body) }
        return r
    }

    @discardableResult
    func call(_ path: String, method: String? = nil, body: JSONValue? = nil, redact: [String] = [],
              progress: (@Sendable (Double) -> Void)? = nil) async throws -> JSONValue {
        try await HTTP.perform(request(path, method: method, body: body), redact: [token] + redact, progress: progress)
    }

    private func check(_ p: ProjectRef) throws {
        guard p == ref else { throw LMError(status: 404, code: nil, message: "Unknown project.") }
    }

    private static func id(_ s: String) throws -> String {
        guard s.wholeMatch(of: /[A-Za-z0-9_-]{1,160}/) != nil else { throw LMError(status: 400, code: nil, message: "Invalid request.") }
        return s
    }

    // MARK: Machines

    func machines() async throws -> [Machine] {
        var project = ProjectSummary(ref: ref, name: name, online: true)
        let dir = try await directory(ref)
        Summaries.fill(&project, directory: dir)
        project.approvals = try? await approvals(ref).approvals.count
        project.openTasks = try? await openTasks()
        return [Machine(id: Self.machineID, name: "This Mac", kind: .local, state: "connected",
                        detail: base.host.map { "LM host at \($0):\(base.port ?? 80)" } ?? "LM host", projects: [project], manageable: false)]
    }

    private func openTasks() async throws -> Int? {
        guard let factory = try await factories(ref).first else { return nil }
        return try await board(ref, factory: factory.id, scope: "open").tasks.filter(\.isOpen).count
    }

    func connect(machine: String) async throws { throw Summaries.unmanaged }
    func setup(machine: String) async throws { throw Summaries.unmanaged }
    func disconnect(machine: String, stopRemote: Bool) async throws { throw Summaries.unmanaged }

    // MARK: Sessions

    func directory(_ p: ProjectRef) async throws -> Directory {
        try check(p)
        async let sessions = call("/sessions")
        async let agents = call("/agents")
        let (s, a) = try await (sessions, agents)
        guard a.array != nil else { throw LMError(status: 503, code: nil, message: "Agent host stopping.") }
        return Directory(json: ["sessions": s["sessions"] ?? [], "workers": a])
    }

    func newSession(_ p: ProjectRef) async throws -> String {
        try check(p)
        guard let id = try await call("/session", body: [:])["sessionId"]?.string else { throw LMError.unexpected("session") }
        return id
    }

    func detail(_ p: ProjectRef, session: String) async throws -> SessionDetail {
        try check(p)
        let sid = try Self.id(session)
        let info = try await call("/session/" + sid)
        guard info["sessionId"]?.string == sid else { throw LMError(status: 403, code: nil, message: "Session unavailable.") }
        let role = info["role"]?.string ?? "viewer"
        async let q = call("/questions/pending?session=" + sid)
        let questions = (try await q)["questions"]?.array?.compactMap(Question.init(json:)) ?? []
        var approvals: [SessionApproval] = []
        if role == "owner" {
            approvals = (try await call("/approvals/pending"))["approvals"]?.array?
                .compactMap(SessionApproval.init(json:)).filter { $0.sessionId == sid } ?? []
        }
        return SessionDetail(role: role, questions: questions, approvals: approvals, you: info["you"]?.string,
                             images: ImageLimits(json: info["attachments"]))
    }

    func events(_ p: ProjectRef, session: String, after: String?) -> AsyncThrowingStream<Frame, Error> {
        AsyncThrowingStream { continuation in
            guard p == ref, let sid = try? Self.id(session) else {
                continuation.finish(throwing: LMError(status: 404, code: nil, message: "Unknown session.")); return
            }
            var comps = URLComponents(url: base, resolvingAgainstBaseURL: false)!
            comps.scheme = base.scheme == "https" ? "wss" : "ws"
            comps.path = (comps.path.hasSuffix("/") ? String(comps.path.dropLast()) : comps.path) + "/session/" + sid + "/events"
            if let after, !after.isEmpty { comps.queryItems = [URLQueryItem(name: "after", value: after)] }
            var r = URLRequest(url: comps.url!)
            // The bearer goes in a header, never the URL.
            r.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
            let socket = HTTP.streaming.webSocketTask(with: r)
            socket.maximumMessageSize = 32 * 1024 * 1024
            socket.resume()
            let task = Task {
                do {
                    while !Task.isCancelled {
                        let message = try await socket.receive()
                        let data: Data
                        switch message {
                        case .string(let s): data = Data(s.utf8)
                        case .data(let d): data = d
                        @unknown default: continue
                        }
                        guard let json = try? JSONValue.decode(data), let frame = Frame(json: json) else { continue }
                        continuation.yield(frame)
                        if case .shutdown = frame { break }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: Task.isCancelled ? CancellationError() : LMError.offline)
                }
            }
            continuation.onTermination = { _ in
                task.cancel()
                socket.cancel(with: .normalClosure, reason: nil)
            }
        }
    }

    func send(_ p: ProjectRef, session: String, text: String, images: [OutgoingImage], requestKey: String,
              progress: @escaping @Sendable (Double) -> Void) async throws {
        try check(p)
        var body: [String: JSONValue] = ["text": .string(text), "requestKey": .string(requestKey)]
        if !images.isEmpty { body["images"] = .array(images.map(\.json)) }
        try await call("/session/" + Self.id(session) + (images.isEmpty ? "/message" : "/images"), body: .object(body),
                       progress: images.isEmpty ? nil : progress)
    }

    func image(_ p: ProjectRef, session: String, id: String) async throws -> Data? {
        try check(p)
        do { return try await call("/session/" + Self.id(session) + "/image/" + Self.id(id))["data"]?.string.flatMap { Data(base64Encoded: $0) } }
        catch let e as LMError where e.status == 404 || e.status == 410 { return nil }
    }

    func stop(_ p: ProjectRef, session: String) async throws {
        try check(p)
        try await call("/session/" + Self.id(session) + "/stop?stream=main", body: [:])
    }

    func resolve(_ p: ProjectRef, session: String, approval: String, approved: Bool) async throws {
        try check(p)
        let sid = try Self.id(session)
        // Act only on a request this session still shows (as the bridge does).
        let pending = (try await call("/approvals/pending"))["approvals"]?.array?.compactMap(SessionApproval.init(json:)) ?? []
        guard pending.contains(where: { $0.id == approval && $0.sessionId == sid }) else {
            throw LMError(status: 409, code: "not_pending", message: "Already decided or no longer waiting")
        }
        try await call("/approvals/" + Self.id(approval) + "/resolve",
                       body: ["resolution": .string(approved ? "approved" : "denied"), "scope": "once"])
    }

    func answer(_ p: ProjectRef, session: String, question: String, answer: String) async throws {
        try check(p)
        try await call("/questions/" + Self.id(question) + "/answer", body: ["answer": .string(answer)])
    }

    // MARK: Queue

    func factories(_ p: ProjectRef) async throws -> [FactoryRef] {
        try check(p)
        do {
            let r = try await call("/factories")
            return (r["factories"]?.array ?? []).compactMap { f in
                guard let id = f["id"]?.string, !id.isEmpty else { return nil }
                return FactoryRef(id: id, role: f["role"]?.string ?? "user")
            }
        } catch let e as LMError where [404, 405, 501].contains(e.status) && e.code == nil { return [] }
    }

    private static func factoryPath(_ factory: String) throws -> String {
        guard factory.wholeMatch(of: /[A-Za-z0-9_.:@+-]{1,160}/) != nil else { throw LMError(status: 400, code: nil, message: "Invalid request.") }
        return "/factories/" + factory
    }

    private static func tasksPath(_ factory: String) throws -> String { try factoryPath(factory) + "/tasks" }

    func board(_ p: ProjectRef, factory: String, scope: String) async throws -> Board {
        try check(p)
        do { return Board(json: try await call(Self.tasksPath(factory) + "?scope=" + scope)) }
        catch let e as LMError where [404, 405, 501].contains(e.status) && e.code == nil {
            return .unavailable("This Factory's host doesn't offer the queue yet. Update lm on the host.")
        } catch let e as LMError where e.status == 403 || e.code == "forbidden" {
            return .unavailable("You don't have access to this Factory's queue.")
        }
    }

    func task(_ p: ProjectRef, factory: String, id: Int) async throws -> TaskDetail? {
        try check(p)
        do {
            guard let d = TaskDetail(json: try await call(Self.tasksPath(factory) + "/\(id)")) else { throw LMError.unexpected("task") }
            return d
        } catch let e as LMError where e.status == 404 && e.code == "task_not_found" { return nil }
    }

    func updateTask(_ p: ProjectRef, factory: String, id: Int, revision: Int, status: String) async throws {
        try check(p)
        guard TaskStatus.all.contains(status) else { throw LMError(status: 400, code: nil, message: "Invalid request.") }
        try await call(Self.tasksPath(factory) + "/\(id)", method: "PATCH", body: ["revision": .number(Double(revision)), "status": .string(status)])
    }

    func adoptTask(_ p: ProjectRef, factory: String, id: Int, revision: Int) async throws {
        try check(p)
        try await call(Self.tasksPath(factory) + "/\(id)", method: "PATCH", body: ["revision": .number(Double(revision)), "adopt": .bool(true)])
    }

    func messageTask(_ p: ProjectRef, factory: String, id: Int, text: String, requestKey: String) async throws {
        try check(p)
        // The host's default kind wakes the task's worker. A note would only sit there.
        try await call(Self.tasksPath(factory) + "/\(id)/messages", body: ["text": .string(text), "requestKey": .string(requestKey)])
    }

    func createTask(_ p: ProjectRef, factory: String, title: String?, request: String, assignee: String?, urgency: Urgency, requestKey: String) async throws -> TaskSummary? {
        try check(p)
        var body: [String: JSONValue] = ["request": .string(request), "requestKey": .string(requestKey), "urgency": .string(urgency.rawValue)]
        if let title, !title.isEmpty { body["title"] = .string(title) }
        if let assignee { body["assignee"] = .string(assignee) }
        return TaskSummary(json: try await call(Self.tasksPath(factory), body: .object(body))["task"])
    }

    func asks(_ p: ProjectRef, factory: String) async throws -> [OwnerAsk] {
        try check(p)
        // A host from before asks reads "asks" as a task id.
        do { return OwnerAsks.list(try await call(Self.tasksPath(factory) + "/asks")) }
        catch let e as LMError where [403, 404, 405, 501].contains(e.status) { return [] }
    }

    func answer(_ p: ProjectRef, factory: String, ask: OwnerAsk, _ answer: OwnerAnswer) async throws {
        try check(p)
        try await call(Self.tasksPath(factory) + "/\(ask.task)/asks/" + Self.id(ask.id) + "/answer", body: .object(answer.fields))
    }

    // MARK: Message board. A host without POST /factory, which this client is for, is older than the board.

    func posts(_ p: ProjectRef, factory: String, sort: MessageBoard.Sort, topic: String?, before: String?, limit: Int?) async throws -> MessageBoard.Answer<MessageBoard.Feed> { .unsupported }
    func thread(_ p: ProjectRef, factory: String, post: Int, before: String?) async throws -> MessageBoard.Answer<MessageBoard.Thread> { .unsupported }

    // MARK: Approvals

    func approvals(_ p: ProjectRef) async throws -> ApprovalList {
        try check(p)
        do { return ApprovalList(json: try await call("/approvals/pending?scope=factory")) }
        catch let e as LMError where [404, 405, 501].contains(e.status) && e.code == nil { return .unsupported(ApprovalList.unsupportedText) }
    }

    func decide(_ p: ProjectRef, approval: String, approved: Bool) async throws -> String {
        try check(p)
        // Act only on a request this Factory's list shows now; its session and Factory come from the host's list.
        let current = try await approvals(p)
        guard case .ok(let factory, let rows) = current else { throw LMError(status: 501, code: nil, message: ApprovalList.unsupportedText) }
        guard let row = rows.first(where: { $0.id == approval }) else {
            throw LMError(status: 409, code: "not_pending", message: "Already decided or no longer waiting")
        }
        var body: [String: JSONValue] = ["resolution": .string(approved ? "approved" : "denied"), "sessionId": .string(row.sessionId), "requireLive": true]
        if let factory { body["factory"] = .string(factory) }
        guard let escaped = approval.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "_.-"))) else {
            throw LMError(status: 400, code: nil, message: "Invalid request.")
        }
        do {
            let r = try await call("/approvals/" + escaped + "/resolve", body: .object(body))
            return r["resolved"]?.string ?? (approved ? "approved" : "denied")
        } catch let e as LMError where e.code == "already_resolved" || e.code == "stale" {
            throw LMError(status: 409, code: e.code, message: e.code == "stale" ? "No longer waiting" : "Already decided")
        }
    }

    // MARK: Settings › Teammates. These routes give the bare code: a host without POST /factory is older than LM.app's own.

    func setCapacity(_ p: ProjectRef, factory: String, _ capacity: Capacity, revision: Int?) async throws {
        try check(p)
        var body: [String: JSONValue] = ["capacity": .string(capacity.rawValue)]
        if let revision { body["revision"] = .number(Double(revision)) }
        try await call(Self.factoryPath(factory) + "/settings", method: "PATCH", body: .object(body))
    }

    private static func memberPath(_ factory: String, _ member: String) throws -> String {
        guard let escaped = member.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "_.-"))) else {
            throw LMError(status: 400, code: nil, message: "Invalid request.")
        }
        return try factoryPath(factory) + "/members/" + escaped
    }

    func setMember(_ p: ProjectRef, factory: String, member: String, role: TeamRole, newCode: Bool) async throws -> IssuedCode {
        try check(p)
        var body: [String: JSONValue] = ["role": .string(role.rawValue)]
        if newCode { body["reissue"] = true }
        return IssuedCode(json: try await call(Self.memberPath(factory, member), method: "PUT", body: .object(body)))
    }

    func removeMember(_ p: ProjectRef, factory: String, member: String) async throws {
        try check(p)
        try await call(Self.memberPath(factory, member), method: "DELETE")
    }

    // MARK: Settings › Accounts (the host's own routes, which wrap a sign-in in `signin`)

    func team(_ p: ProjectRef, factory: String) async throws -> TeamAnswer {
        try check(p)
        do { return TeamAnswer(json: try await call(Self.factoryPath(factory) + "/team?passive=1")) }
        catch let e as LMError where [404, 405, 501].contains(e.status) && e.code == nil { return .unsupported(TeamAnswer.unsupportedText) }
        catch let e as LMError where e.status == 403 || e.code == "factory_not_found" {
            return .unauthorized("You don't have access to this Factory's settings.")
        }
    }

    private func signin(_ path: String, body: JSONValue?, redact: [String] = []) async throws -> ClaudeSignin {
        guard let s = ClaudeSignin(answer: try await call(path, body: body, redact: redact)) else { throw LMError.unexpected("sign-in") }
        return s
    }

    func signinStart(_ p: ProjectRef, factory: String, label: String) async throws -> ClaudeSignin {
        try check(p)
        return try await signin(Self.factoryPath(factory) + "/usage-signins", body: ["label": .string(label)])
    }

    func signinStatus(_ p: ProjectRef, factory: String, id: String) async throws -> ClaudeSignin {
        try check(p)
        return try await signin(Self.factoryPath(factory) + "/usage-signins/" + Self.id(id), body: nil)
    }

    func signinCode(_ p: ProjectRef, factory: String, id: String, code: String) async throws -> ClaudeSignin {
        try check(p)
        return try await signin(Self.factoryPath(factory) + "/usage-signins/" + Self.id(id) + "/code", body: ["code": .string(code)], redact: [code])
    }

    func signinCancel(_ p: ProjectRef, factory: String, id: String) async throws -> ClaudeSignin {
        try check(p)
        return try await signin(Self.factoryPath(factory) + "/usage-signins/" + Self.id(id) + "/cancel", body: [:])
    }
}
