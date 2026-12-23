import Foundation

/// The single gate between the events stream and a chat (lib/client.ts admit, lib/protocol.ts isInternal).
/// Live frames and history replay both pass here. The resume cursor advances past every in-session event,
/// internal ones included, so a reconnect replays only what it missed.
struct Admission: Sendable {
    let session: String
    private(set) var seen = Set<String>()
    private(set) var after: String?

    init(session: String, after: String? = nil) { self.session = session; self.after = after }

    // Decisions a person must act on stay visible even inside an internal turn.
    static let visibleKinds: Set<String> = ["approval.requested", "approval.resolved", "question.asked", "question.answered", "question.cancelled"]

    static func isInternal(_ e: Entry) -> Bool {
        if e.kind.hasPrefix("ext.queue.") { return true }
        if e.kind == "message.user" && e.author.kind != "user" { return true }
        return e.isInternal && !visibleKinds.contains(e.kind)
    }

    /// The entry to show, or nil. Thinking bodies are never kept.
    mutating func admit(_ frame: Frame) -> Entry? {
        guard case .event(var e) = frame, e.sessionId == session, !seen.contains(e.id) else { return nil }
        seen.insert(e.id)
        after = e.id
        if Self.isInternal(e) { return nil }
        if e.kind == "message.thinking" { e.payload = .null }
        return e
    }
}

/// What the conversation shows for the main stream.
enum TimelineRow: Identifiable, Hashable, Sendable {
    case user(Entry)
    case agent(Entry)
    case failure(Entry, String)
    case approval(id: String, entry: Entry, tool: String, summary: String?, resolution: String?)
    case question(id: String, entry: Entry, text: String, options: [String], answered: Bool)

    var id: String {
        switch self {
        case .user(let e), .agent(let e), .failure(let e, _): e.id
        case .approval(_, let e, _, _, _), .question(_, let e, _, _, _): e.id
        }
    }
    var date: Date? {
        switch self {
        case .user(let e), .agent(let e), .failure(let e, _): e.date
        case .approval(_, let e, _, _, _), .question(_, let e, _, _, _): e.date
        }
    }
}

enum Timeline {
    static func rows(_ entries: [Entry], stream: String = "main") -> [TimelineRow] {
        var rows: [TimelineRow] = []
        var resolved: [String: String] = [:]
        var answered = Set<String>()
        for e in entries where e.stream == stream {
            switch e.kind {
            case "approval.resolved":
                if let id = e.payload["approvalId"]?.string { resolved[id] = e.payload["resolution"]?.string ?? "resolved" }
            case "question.answered", "question.cancelled":
                if let id = e.payload["questionId"]?.string ?? e.payload["id"]?.string { answered.insert(id) }
            default: break
            }
        }
        for e in entries where e.stream == stream {
            switch e.kind {
            case "message.user":
                rows.append(.user(e))
            case "message.agent", "message.system":
                if !e.payload.displayText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { rows.append(.agent(e)) }
            case "turn.completed":
                if failed(e) { rows.append(.failure(e, e.payload["error"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")) }
            case "approval.requested":
                let id = e.payload["approvalId"]?.string ?? e.id
                let tool = e.payload["tool"]?.string ?? e.payload["capability"]?.string ?? "Tool"
                let summary = e.payload["intent"]?.string ?? e.payload["reason"]?.string
                rows.append(.approval(id: id, entry: e, tool: tool, summary: summary, resolution: resolved[id]))
            case "question.asked":
                let id = e.payload["questionId"]?.string ?? e.payload["id"]?.string ?? e.id
                let text = e.payload["question"]?.string ?? e.payload.displayText
                let options = (e.payload["options"]?.array ?? []).compactMap(\.string)
                rows.append(.question(id: id, entry: e, text: text, options: options, answered: answered.contains(id)))
            default: break
            }
        }
        return rows
    }

    /// A send the host did not deliver (message.dropped {requestKey, streamId, reason}, lib/pending.ts):
    /// its request key and what to tell its author.
    static func dropped(_ e: Entry) -> (key: String, text: String)? {
        guard e.kind == "message.dropped", let key = e.payload["requestKey"]?.string ?? e.requestKey, !key.isEmpty else { return nil }
        let reasons = ["stopped": "it was stopped before it ran", "reset": "the session was reset",
                       "failed": "the agent couldn't take it", "removed": "it was removed"]
        let reason = e.payload["reason"]?.string ?? "failed"
        if reason == "failed" && e.payload["cause"]?.string == "attachment_expired" {
            return (key, "Not delivered: its images weren't attached again in time.")
        }
        return (key, "Not delivered: " + (reasons[reason] ?? reasons["failed"]!) + ".")
    }

    static func failed(_ e: Entry) -> Bool {
        guard e.kind == "turn.completed" else { return false }
        if e.payload["isError"]?.bool == true || (e.payload["error"].map { !$0.isNull } ?? false) { return true }
        let why = (e.payload["stopReason"]?.string ?? "") + " " + (e.payload["reason"]?.string ?? "")
        return why.range(of: "error|fail", options: [.regularExpression, .caseInsensitive]) != nil
    }

    /// "Read file", "Get pr" from a tool name (lib/activity.ts readableTool).
    static func readableTool(_ name: String) -> String {
        let last = name.components(separatedBy: "__").last ?? name
        let words = Plain.collapse(last.replacingOccurrences(of: "[_-]+", with: " ", options: .regularExpression))
        guard let first = words.first else { return "" }
        return first.uppercased() + words.dropFirst()
    }

    /// The running turn's one line: the latest open tool call with its intent, else "Thinking…".
    /// nil when no turn is under way in these events.
    static func activity(_ entries: [Entry], stream: String = "main") -> String? {
        var open: [(String, String)] = []
        var shown = false
        for e in entries where e.stream == stream {
            switch e.kind {
            case "turn.completed": open.removeAll(); shown = false
            case "tool.call":
                let call = e.payload["callId"]?.string ?? e.id
                let tool = readableTool(e.payload["tool"]?.string ?? "")
                let intent = Plain.collapse(e.payload["intent"]?.string ?? e.payload["reason"]?.string ?? "")
                let label = [tool, intent].filter { !$0.isEmpty }.joined(separator: " · ")
                open.removeAll { $0.0 == call }
                open.append((call, label.isEmpty ? "Working…" : String(label.prefix(300))))
                shown = true
            case "tool.result":
                if let call = e.payload["callId"]?.string { open.removeAll { $0.0 == call } }
                shown = true
            case "message.user", "message.agent", "message.thinking": shown = true
            default: break
            }
        }
        guard shown else { return nil }
        return open.last?.1 ?? "Thinking…"
    }
}

/// The task board's columns of active work (lib/tasks.ts boardCards).
enum BoardModel {
    enum Column: String, CaseIterable, Identifiable, Sendable {
        case queued, progress, blocked
        var id: String { rawValue }
        var label: String { switch self { case .queued: "Queued"; case .progress: "In progress"; case .blocked: "Blocked" } }
        var symbol: String { switch self { case .queued: "tray.full"; case .progress: "bolt.horizontal.circle"; case .blocked: "exclamationmark.triangle" } }
        var statuses: [String] {
            switch self { case .queued: ["queued"]; case .progress: ["in_progress", "in_review"]; case .blocked: ["blocked", "paused"] }
        }
        static func of(_ status: String) -> Column { allCases.first { $0.statuses.contains(status) } ?? .queued }
    }

    /// Agents' messages to each other are not work.
    static func isWork(_ t: TaskSummary) -> Bool { !t.tags.contains("conversation") || t.needsOwner }

    static func columns(_ open: [TaskSummary]) -> [Column: [TaskSummary]] {
        let ids = Set(open.map(\.id))
        let cards = open.filter { $0.isOpen && isWork($0) && ($0.parent == nil || !ids.contains($0.parent!)) }
        var by: [Column: [TaskSummary]] = [:]
        for c in Column.allCases { by[c] = [] }
        for t in cards { by[Column.of(t.status), default: []].append(t) }
        for c in Column.allCases {
            by[c]?.sort { a, b in
                let ra = (a.needsOwner ? 0 : 4) + a.urgency.rank, rb = (b.needsOwner ? 0 : 4) + b.urgency.rank
                if ra != rb { return ra < rb }
                if a.updatedAt != b.updatedAt { return a.updatedAt > b.updatedAt }
                return a.id > b.id
            }
        }
        return by
    }

    static func closed(_ tasks: [TaskSummary]) -> [TaskSummary] {
        tasks.filter { !$0.isOpen && isWork($0) }.sorted { $0.updatedAt == $1.updatedAt ? $0.id > $1.id : $0.updatedAt > $1.updatedAt }
    }

    /// Status changes the owner may make from the task's caps (lib/tasks.ts allows).
    static func allowedStatuses(_ t: TaskSummary, boardCanEdit: Bool) -> [String] {
        let caps = t.caps ?? (boardCanEdit ? .owner : TaskCaps())
        return TaskStatus.all.filter { s in
            guard s != t.status else { return false }
            if s == "cancelled" { return caps.canCancel }
            if s == "queued" && (t.status == "cancelled" || t.status == "blocked") && caps.canRetry { return true }
            return caps.canResolve && TaskStatus.resolve.contains(s)
        }
    }
}
