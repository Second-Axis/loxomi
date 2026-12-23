import Foundation

// Wire types for an LM host, decoded tolerantly the way apps/factory-ui/lib decodes them:
// unknown fields are ignored, a malformed row is dropped, and nothing is invented.
// Both connection paths decode here: the host's own JSON (direct) and the console bridge's
// JSON (relay), which passes the same fields through.

struct Principal: Hashable, Sendable {
    var kind: String
    var id: String
    var name: String?
    var display: String { name ?? (id.isEmpty ? "Unknown" : id) }

    init(kind: String, id: String, name: String? = nil) { self.kind = kind; self.id = id; self.name = name }
    init(json: JSONValue?) {
        kind = String((json?["kind"]?.string ?? "unknown").prefix(20))
        id = String((json?["id"]?.string ?? "").prefix(200))
        name = json?["name"]?.string.flatMap { $0.isEmpty ? nil : String($0.prefix(200)) }
    }
}

// MARK: Sessions and agents

struct SessionRow: Identifiable, Hashable, Sendable {
    enum Waiting: String, Sendable { case approval, answer }
    var sessionId: String
    var running: Bool
    var role: String
    var events: Int
    var members: Int
    var streams: Int
    var waiting: Waiting?
    var id: String { sessionId }

    init?(json: JSONValue) {
        guard let sid = json["sessionId"]?.string, !sid.isEmpty else { return nil }
        sessionId = sid
        running = json["running"]?.bool ?? false
        role = json["role"]?.string ?? "viewer"
        events = json["events"]?.int ?? 0
        members = json["members"]?.int ?? 0
        streams = json["streams"]?.int ?? 0
        // Kept only while running, as lib/protocol sessionRow does.
        waiting = running ? json["waiting"]?.string.flatMap(Waiting.init(rawValue:)) : nil
    }
}

struct AgentActivity: Hashable, Sendable {
    var state: String   // working | waiting_approval | waiting_answer | idle | offline
    var tool: String?
    var since: Date?
    init?(json: JSONValue?) {
        guard let json, let state = json["state"]?.string,
              ["working", "waiting_approval", "waiting_answer", "idle", "offline"].contains(state) else { return nil }
        self.state = state
        tool = state == "working" ? json["tool"]?.string : nil
        since = json["since"]?.string.flatMap(ISO8601.parse)
    }
}

struct AgentJob: Hashable, Sendable {
    var task: Int
    var title: String
    init?(json: JSONValue?) {
        guard let json, let task = json["task"]?.int, let title = json["title"]?.string,
              !title.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
        self.task = task
        self.title = String(title.prefix(200))
    }
}

struct Worker: Identifiable, Hashable, Sendable {
    var name: String
    var agentId: String
    var running: Bool
    var paused: Bool
    var description: String
    var queued: Int
    var interrupted: Int
    var failed: Int
    var waitingApproval: Int
    var activity: AgentActivity?
    var job: AgentJob?
    var general: Bool
    var id: String { agentId }

    init?(json: JSONValue) {
        guard let name = json["name"]?.string, let agentId = json["agentId"]?.string, !agentId.isEmpty else { return nil }
        self.name = name
        self.agentId = agentId
        running = json["running"]?.bool ?? false
        paused = json["paused"]?.bool ?? false
        description = json["description"]?.string ?? ""
        queued = json["queued"]?.int ?? 0
        interrupted = json["interrupted"]?.int ?? 0
        failed = json["failed"]?.int ?? 0
        waitingApproval = json["waitingApproval"]?.int ?? 0
        activity = AgentActivity(json: json["activity"])
        job = AgentJob(json: json["job"])
        general = json["general"]?.bool == true
    }

    /// A general worker is listed by its job (its description), as the web console does.
    var displayName: String { general && !description.isEmpty ? description : name }

    /// The word the console shows for this agent (lib/activity.ts workerStatus).
    var status: String {
        if let activity {
            switch activity.state {
            case "working": return "Working"
            case "waiting_approval": return "Needs approval"
            case "waiting_answer": return "Needs your answer"
            case "idle": return "Idle"
            default: return paused ? "Paused" : "Offline"
            }
        }
        if waitingApproval > 0 { return "Needs approval" }
        return paused ? "Paused" : running ? "Working" : "Idle"
    }
    var needsOwner: Bool { activity?.state == "waiting_approval" || activity?.state == "waiting_answer" || waitingApproval > 0 }
    var isWorking: Bool { activity.map { $0.state == "working" } ?? running }
}

struct Directory: Hashable, Sendable {
    var sessions: [SessionRow]
    var workers: [Worker]

    init(sessions: [SessionRow], workers: [Worker]) { self.sessions = sessions; self.workers = workers }
    init(json: JSONValue) {
        sessions = (json["sessions"]?.array ?? []).compactMap(SessionRow.init(json:))
        workers = (json["workers"]?.array ?? []).compactMap(Worker.init(json:))
    }
    var orchestrator: Worker? { workers.first { $0.name == "orchestrator" } }
    /// Sessions no agent runs (agents' own sessions are listed under Agents).
    var plainSessions: [SessionRow] {
        let agentIds = Set(workers.map(\.agentId))
        return sessions.filter { !agentIds.contains($0.sessionId) }
    }
}

// MARK: Ledger events

struct Entry: Identifiable, Hashable, Sendable {
    var sessionId: String
    var id: String
    var ts: String
    var kind: String
    var streamId: String?
    var author: Principal
    var payload: JSONValue
    var isInternal: Bool
    var requestKey: String?

    init?(json: JSONValue) {
        guard let id = json["id"]?.string, let sessionId = json["sessionId"]?.string, let kind = json["kind"]?.string else { return nil }
        self.id = id
        self.sessionId = sessionId
        self.kind = kind
        ts = json["ts"]?.string ?? ""
        streamId = json["streamId"]?.string
        author = Principal(json: json["author"])
        payload = json["payload"] ?? .null
        isInternal = json["internal"]?.bool == true
        requestKey = json["requestKey"]?.string
    }

    init(sessionId: String, id: String, ts: String, kind: String, streamId: String? = nil, author: Principal,
         payload: JSONValue, isInternal: Bool = false, requestKey: String? = nil) {
        self.sessionId = sessionId; self.id = id; self.ts = ts; self.kind = kind; self.streamId = streamId
        self.author = author; self.payload = payload; self.isInternal = isInternal; self.requestKey = requestKey
    }

    var date: Date? { ISO8601.parse(ts) }
    var stream: String { streamId ?? "main" }
}

/// One line of the events stream (lib/protocol Frame), plus the relay's end codes.
enum Frame: Sendable {
    case event(Entry)
    case live
    case shutdown
    case ping
    case error(code: String)

    init?(json: JSONValue) {
        switch json["type"]?.string {
        case "event": guard let e = json["event"].flatMap(Entry.init(json:)) else { return nil }; self = .event(e)
        case "live": self = .live
        case "shutdown": self = .shutdown
        case "ping": self = .ping
        case "error": self = .error(code: json["code"]?.string ?? "error")
        default: return nil
        }
    }
}

// MARK: Session detail, questions and approvals

struct Question: Identifiable, Hashable, Sendable {
    var id: String
    var question: String
    var streamId: String?
    var options: [String]
    init?(json: JSONValue) {
        guard let id = json["id"]?.string, let q = json["question"]?.string else { return nil }
        self.id = id
        question = q
        streamId = json["streamId"]?.string
        options = (json["options"]?.array ?? []).compactMap(\.string)
    }
}

/// A session's pending approval (GET /approvals/pending, filtered by session).
struct SessionApproval: Identifiable, Hashable, Sendable {
    var id: String
    var sessionId: String
    var tool: String
    var capability: String
    var intent: String?
    init?(json: JSONValue) {
        guard let id = json["id"]?.string, let sid = json["sessionId"]?.string else { return nil }
        self.id = id
        sessionId = sid
        tool = json["tool"]?.string ?? ""
        capability = json["capability"]?.string ?? ""
        intent = json["intent"]?.string
    }
}

struct SessionDetail: Hashable, Sendable {
    var role: String
    var questions: [Question]
    var approvals: [SessionApproval]
    var canChat: Bool { role == "owner" || role == "driver" }
    var isOwner: Bool { role == "owner" }
}

/// A Factory-wide pending approval (GET /approvals/pending?scope=factory, contract #685 rev 8).
struct PendingApproval: Identifiable, Hashable, Sendable {
    var id: String
    var sessionId: String
    var worker: String
    var tool: String
    var capability: String
    var confirmation: Bool
    var reason: String?
    var task: Int?
    var requestedAt: Date?
    var details: String?

    init?(json: JSONValue) {
        let idPattern = /^[A-Za-z0-9_.:-]{1,120}$/
        guard let id = json["id"]?.string, id.wholeMatch(of: idPattern) != nil,
              let sid = json["sessionId"]?.string, sid.wholeMatch(of: idPattern) != nil,
              let worker = json["worker"]?.string, !worker.isEmpty,
              let tool = json["tool"]?.string.map(Plain.plain), !tool.isEmpty else { return nil }
        self.id = id
        sessionId = sid
        self.worker = String(worker.prefix(40))
        self.tool = String(tool.prefix(80))
        capability = Plain.plain(json["capability"]?.string ?? "")
        confirmation = json["confirmation"]?.bool == true
        // The host sends intent; the bridge's decoded row carries reason.
        let r = Plain.plain(json["intent"]?.string ?? json["reason"]?.string ?? "")
        reason = r.isEmpty ? nil : String(r.prefix(300))
        task = json["task"]?.int.flatMap { $0 > 0 ? $0 : nil }
        requestedAt = json["requestedAt"]?.double.map { Date(timeIntervalSince1970: $0 / 1000) }
        let d = Plain.plain(json["details"]?.string ?? "")
        details = d.isEmpty ? nil : String(d.prefix(300))
    }

    var action: String { !capability.isEmpty && capability != tool ? "\(tool) (\(capability))" : tool }
    /// What the agent wants to do, in its words when it gave them; otherwise the tool.
    var headline: String { reason ?? action }
}

enum ApprovalList: Hashable, Sendable {
    case ok(factory: String?, approvals: [PendingApproval])
    case unsupported(String)

    static let unsupportedText = "This host version doesn't list approvals here yet. Open the agent marked Needs approval to decide."

    /// The host answers {version:1, ...}; the bridge answers {status:"ok", ...}. Anything else is unsupported.
    init(json: JSONValue) {
        let ok = json["version"]?.int == 1 || json["status"]?.string == "ok"
        guard ok, let rows = json["approvals"]?.array else {
            self = .unsupported(json["message"]?.string ?? Self.unsupportedText)
            return
        }
        self = .ok(factory: json["factory"]?.string, approvals: rows.compactMap(PendingApproval.init(json:)))
    }

    var approvals: [PendingApproval] { if case .ok(_, let a) = self { return a }; return [] }
}

// MARK: Factory queue

struct FactoryRef: Hashable, Sendable, Identifiable {
    var id: String
    var role: String
}

enum Urgency: String, CaseIterable, Sendable { case urgent, high, normal, low
    var label: String { rawValue.capitalized }
    var rank: Int { Urgency.allCases.firstIndex(of: self)! }
}

struct TaskCaps: Hashable, Sendable {
    var canComment = false, canCancel = false, canRetry = false, canEdit = false
    var canShare = false, canReassign = false, canResolve = false
    static let owner = TaskCaps(canComment: true, canCancel: true, canRetry: true, canEdit: true, canShare: false, canReassign: true, canResolve: true)
    init(canComment: Bool = false, canCancel: Bool = false, canRetry: Bool = false, canEdit: Bool = false,
         canShare: Bool = false, canReassign: Bool = false, canResolve: Bool = false) {
        self.canComment = canComment; self.canCancel = canCancel; self.canRetry = canRetry; self.canEdit = canEdit
        self.canShare = canShare; self.canReassign = canReassign; self.canResolve = canResolve
    }
    init(json: JSONValue) {
        canComment = json["canComment"]?.bool == true; canCancel = json["canCancel"]?.bool == true
        canRetry = json["canRetry"]?.bool == true; canEdit = json["canEdit"]?.bool == true
        canShare = json["canShare"]?.bool == true; canReassign = json["canReassign"]?.bool == true
        canResolve = json["canResolve"]?.bool == true
    }
}

struct TaskSummary: Identifiable, Hashable, Sendable {
    var id: Int
    var revision: Int
    var title: String
    var assignee: String?
    var requester: Principal
    var status: String
    var active: Bool
    var needsOwner: Bool
    var urgency: Urgency
    var tags: [String]
    var parent: Int?
    var children: [Int]
    var updatedAt: String
    var createdAt: String
    var caps: TaskCaps?
    var blocker: String?

    init?(json: JSONValue?) {
        guard let json, let id = json["id"]?.int, id >= 0 else { return nil }
        self.id = id
        revision = json["revision"]?.int ?? 0
        let t = (json["title"]?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        title = t.isEmpty ? "Task \(id)" : String(t.prefix(300))
        assignee = json["assignee"]?.string.flatMap { $0.isEmpty ? nil : $0 }
        requester = Principal(json: json["requester"])
        status = json["status"]?.string ?? "unknown"
        active = json["active"]?.bool == true
        needsOwner = json["needsOwner"]?.bool == true
        urgency = json["urgency"]?.string.flatMap(Urgency.init(rawValue:)) ?? .normal
        tags = (json["tags"]?.array ?? []).compactMap(\.string)
        parent = json["parent"]?.int
        children = (json["children"]?.array ?? []).compactMap(\.int)
        updatedAt = json["updatedAt"]?.string ?? ""
        createdAt = json["createdAt"]?.string ?? ""
        caps = json["caps"].flatMap { $0.object == nil ? nil : TaskCaps(json: $0) }
        blocker = json["blocker"]?.string.map { Plain.collapse($0) }.flatMap { $0.isEmpty ? nil : String($0.prefix(200)) }
    }

    var isOpen: Bool { status != "done" && status != "cancelled" }
    var statusLabel: String { TaskStatus.label(status) }
    var updated: Date? { ISO8601.parse(updatedAt) }
}

enum TaskStatus {
    static let all = ["queued", "in_progress", "blocked", "in_review", "done", "paused", "cancelled"]
    static let resolve = ["queued", "in_progress", "blocked", "in_review", "paused", "done"]
    static func label(_ s: String) -> String {
        switch s {
        case "queued": "Queued"
        case "in_progress": "In progress"
        case "blocked": "Blocked"
        case "in_review": "In review"
        case "done": "Done"
        case "paused": "Paused"
        case "cancelled": "Cancelled"
        default: s.replacingOccurrences(of: "_", with: " ")
        }
    }
    static func symbol(_ s: String) -> String {
        switch s {
        case "queued": "tray"
        case "in_progress": "play.circle"
        case "blocked": "exclamationmark.octagon"
        case "in_review": "eye"
        case "done": "checkmark.circle"
        case "paused": "pause.circle"
        case "cancelled": "xmark.circle"
        default: "circle.dashed"
        }
    }
}

struct QueueWorker: Hashable, Sendable, Identifiable {
    var id: String
    var name: String
}

enum Board: Hashable, Sendable {
    case ready(canCreate: Bool, canEdit: Bool, workers: [QueueWorker], tasks: [TaskSummary], next: String?)
    case unavailable(String)

    /// Decodes the host's board ({viewer:{...}, workers, tasks}) and the bridge's (flat, access:"ready").
    init(json: JSONValue) {
        if let access = json["access"]?.string, access == "unsupported" || access == "forbidden" {
            self = .unavailable(json["message"]?.string ?? "The queue isn't available.")
            return
        }
        let viewer = json["access"]?.string == "ready" ? json : (json["viewer"] ?? .null)
        let workers = (json["workers"]?.array ?? []).compactMap { w -> QueueWorker? in
            guard let id = w["id"]?.string, !id.isEmpty else { return nil }
            return QueueWorker(id: id, name: w["name"]?.string ?? id)
        }
        let tasks = (json["tasks"]?.array ?? []).compactMap { TaskSummary(json: $0) }
        let next = json["next"]?.string.flatMap { $0.wholeMatch(of: /[A-Za-z0-9_-]{1,256}/) != nil ? $0 : nil }
        self = .ready(canCreate: viewer["canCreate"]?.bool == true, canEdit: viewer["canEdit"]?.bool == true,
                      workers: workers, tasks: tasks, next: next)
    }

    var tasks: [TaskSummary] { if case .ready(_, _, _, let t, _) = self { return t }; return [] }
    var canEdit: Bool { if case .ready(_, let e, _, _, _) = self { return e }; return false }
    var canCreate: Bool { if case .ready(let c, _, _, _, _) = self { return c }; return false }
    var workers: [QueueWorker] { if case .ready(_, _, let w, _, _) = self { return w }; return [] }
}

struct TaskActivity: Identifiable, Hashable, Sendable {
    var id: Int
    var at: String
    var actor: Principal
    var kind: String
    var text: String?
    var from: String?
    var to: String?
    init?(json: JSONValue) {
        guard let id = json["id"]?.int else { return nil }
        self.id = id
        at = json["at"]?.string ?? ""
        actor = Principal(json: json["actor"])
        kind = json["kind"]?.string ?? "note"
        text = json["text"]?.string
        from = json["from"]?.string
        to = json["to"]?.string
    }
    var date: Date? { ISO8601.parse(at) }

    /// What the actor did, in the desktop app's words (apps/factory-ui/app/tasks/detail.tsx describe).
    var summary: String {
        switch kind {
        case "created": "created the task"
        case "status": "changed status" + (from.map { " from " + TaskStatus.label($0) } ?? "") + (to.map { " to " + TaskStatus.label($0) } ?? "")
        case "assigned": to.map { "assigned it to " + $0 } ?? "unassigned it"
        case "urgency": "set urgency" + (to.map { " to " + $0 } ?? "")
        case "tags": "changed tags"
        case "note": "added an update"
        case "message": "sent a message"
        case "steer": "steered the work"
        case "result": "posted the result"
        case "delegated": "delegated" + (to.map { " to " + $0 } ?? "")
        case "linked": "updated links"
        case "retitled": to.map { "renamed it to “\($0)”" } ?? "renamed it"
        case "needs_owner": to == "false" ? "cleared the owner flag" : "flagged it for the owner"
        default: kind.replacingOccurrences(of: "_", with: " ")
        }
    }
}

struct TaskDetail: Hashable, Sendable {
    var task: TaskSummary
    var request: (text: String, author: Principal, at: String)?
    var activity: [TaskActivity]
    var result: (text: String, author: Principal, at: String)?

    init?(json: JSONValue) {
        guard let task = TaskSummary(json: json["task"]) else { return nil }
        self.task = task
        if let q = json["request"], let text = q["text"]?.string {
            request = (text, Principal(json: q["author"]), q["at"]?.string ?? "")
        }
        activity = (json["activity"]?.array ?? []).compactMap(TaskActivity.init(json:))
        if let r = json["result"], let text = r["text"]?.string {
            result = (text, Principal(json: r["author"]), r["at"]?.string ?? "")
        }
    }

    static func == (a: TaskDetail, b: TaskDetail) -> Bool {
        a.task == b.task && a.activity == b.activity && a.request?.text == b.request?.text && a.result?.text == b.result?.text
    }
    func hash(into h: inout Hasher) { h.combine(task); h.combine(activity) }
}

// MARK: Helpers

enum ISO8601 {
    nonisolated(unsafe) private static let fractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]; return f
    }()
    nonisolated(unsafe) private static let plain: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime]; return f
    }()
    static func parse(_ s: String) -> Date? { fractional.date(from: s) ?? plain.date(from: s) }
}

enum Plain {
    /// Control characters removed (lib/approvals plain).
    static func plain(_ s: String) -> String {
        String(String.UnicodeScalarView(s.unicodeScalars.filter { !($0.value < 0x20 && $0 != "\n" && $0 != "\t") && $0.value != 0x7f }))
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
    static func collapse(_ s: String) -> String {
        s.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }
    static func firstSentence(_ s: String) -> String {
        let flat = collapse(s)
        if let m = flat.firstMatch(of: /^.+?[.!?](?=\s|$)/) { return String(String(m.output).prefix(240)) }
        return String(flat.prefix(240))
    }
}
