import Foundation

/// What an agent has open for whoever reads this (docs/factory-task-queue.md, "Asks to a person"): the owner, or a teammate
/// about their own jobs. The host sends nobody a question that was put to someone else. It is a step only the owner can
/// allow, with the host's own two buttons, or a question with the agent's answers, which approve nothing. The words match the desktop's (apps/factory-ui/lib/asks.ts). One that can't be shown
/// whole can't be answered, so a malformed one is dropped.
struct OwnerAsk: Identifiable, Hashable, Sendable {
    /// A step's buttons. The host alone supplies them, in this order.
    static let approve = "Approve", deny = "Deny"

    var id: String
    var task: Int
    /// False for a question.
    var isStep: Bool
    var action: String
    /// Only a step has these two.
    var changes: String?
    var canUndo: Bool?
    var answers: [String]
    /// Why the host puts it to them once more.
    var again: String?
    /// The agent that goes on with the answer.
    var worker: String
    var startedBy: String?
    /// Set for a tool call that waits for approval, not a question. The action is the exact call, and only Approve or
    /// Deny answers it.
    var tool: String?

    init?(json: JSONValue?) {
        func text(_ key: String, _ limit: Int) -> String? {
            let t = (json?[key]?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return t.isEmpty ? nil : String(t.prefix(limit))
        }
        guard let json, json["state"]?.string == "open",
              let id = json["id"]?.string, id.wholeMatch(of: /[0-9A-Z]{26}/) != nil,
              let task = json["task"]?.int, task > 0,
              let kind = json["kind"]?.string, kind == "step" || kind == "question",
              let action = text("action", 4000), let worker = text("worker", 80) else { return nil }
        let answers = (json["answers"]?.array ?? []).compactMap(\.string)
        guard (2...4).contains(answers.count), answers.count == json["answers"]?.array?.count,
              answers.allSatisfy({ !$0.isEmpty && $0.count <= 40 }) else { return nil }
        isStep = kind == "step"
        if isStep {
            guard let changes = text("changes", 2000), let canUndo = json["canUndo"]?.bool, answers == [Self.approve, Self.deny] else { return nil }
            self.changes = changes
            self.canUndo = canUndo
        }
        self.id = id
        self.task = task
        self.action = action
        again = text("again", 1000)
        self.answers = answers
        self.worker = worker
        startedBy = text("startedBy", 160)
        tool = json["approval"]?["tool"]?.string.map { String($0.prefix(80)) }
    }

    /// The host can't know whether a tool call can be undone.
    var facts: String {
        ((tool != nil ? [] : [isStep ? canUndo == true ? "Can be undone" : "Can't be undone" : "Your answer doesn't approve anything"])
            + (startedBy.map { ["Started by " + $0] } ?? [])).joined(separator: " · ")
    }
}

/// The answer: one of the question's own answers, or the person's own words.
enum OwnerAnswer: Hashable, Sendable {
    case choice(String)
    case words(String)
    var fields: [String: JSONValue] {
        switch self { case .choice(let c): ["answer": .string(c)]; case .words(let w): ["text": .string(w)] }
    }
}

enum OwnerAsks {
    /// A host or relay from before asks.
    static let unsupported = "This connection can't send your answer yet. Answer on your Mac."

    static func list(_ json: JSONValue) -> [OwnerAsk] { (json["asks"]?.array ?? []).compactMap(OwnerAsk.init(json:)) }

    /// The questions one chat shows: a worker's own, and every one in the reader's own Orchestrator chat. Another person's
    /// Orchestrator is a worker like any other here.
    static func shown(_ asks: [OwnerAsk], in session: String, _ directory: Directory?) -> [OwnerAsk] {
        guard let worker = directory?.workers.first(where: { $0.agentId == session }) else { return [] }
        return worker.agentId == directory?.orchestrator?.agentId ? asks : asks.filter { $0.worker == worker.name }
    }
}
