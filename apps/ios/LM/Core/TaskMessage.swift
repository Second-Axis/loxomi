import Foundation

/// What a task says to the person who reads it, built by the host: one plain state, whether they have to do something,
/// what is going on, who wrote that and when, and who gets a reply. It is shown as it is, so the words are the same here
/// and on the desktop (apps/factory-ui/lib/tasks.ts).
struct TaskMessage: Hashable, Sendable {
    enum State: String, Sendable {
        case working, waiting, you, done, cancelled
        var symbol: String { switch self { case .working: "bolt.horizontal.circle"; case .waiting: "clock"; case .you: "hand.raised.fill"; case .done: "checkmark.circle"; case .cancelled: "xmark.circle" } }
    }
    /// What the owner can do about it besides a reply.
    enum Action: String, Sendable { case retry, adopt }
    struct Agent: Hashable, Sendable {
        var id: String
        var name: String
        init?(json: JSONValue?) {
            guard let id = json?["id"]?.string, !id.isEmpty else { return nil }
            self.id = id
            name = json?["name"]?.string.flatMap { $0.isEmpty ? nil : $0 } ?? id
        }
    }
    /// The owner's last words on the task and what became of them.
    struct Reply: Hashable, Sendable {
        enum State: String, Sendable { case sent, read, answered }
        struct Answer: Hashable, Sendable { var text: String; var by: Agent; var at: String }
        var text: String
        var at: String
        var to: Agent?
        var state: State
        /// Nil when the agent answered by renewing its message.
        var answer: Answer?
        init?(json: JSONValue?) {
            guard let json, let state = json["state"]?.string.flatMap(State.init(rawValue:)), let text = json["text"]?.string else { return nil }
            self.state = state
            self.text = text
            at = json["at"]?.string ?? ""
            to = Agent(json: json["to"])
            if let words = json["answer"]?["text"]?.string, let by = Agent(json: json["answer"]?["by"]) {
                answer = Answer(text: words, by: by, at: json["answer"]?["at"]?.string ?? "")
            }
        }
        var line: String? {
            switch state {
            case .sent: "Sent to \(to?.name ?? "the agent")."
            case .read: "\(to?.name ?? "The agent") has read your reply."
            case .answered: nil
            }
        }
    }

    var state: State
    var label: String
    var headline: String
    var text: String
    /// The first sentence, for a card.
    var line: String
    private static let otherWork = "Waiting for other work", ownerWaits = "Waiting for the owner"
    /// The person it waits for, when that isn't the reader: "the owner" or a teammate's name.
    var waitsForPerson: String? {
        guard state == .waiting, label != Self.otherWork else { return nil }
        return label.hasPrefix("Waiting for ") ? String(label.dropFirst("Waiting for ".count)) : label
    }
    var about: String?
    var progress: String?
    /// Nil: the host wrote it.
    var by: Agent?
    var at: String
    var action: Action?
    var replyTo: Agent?
    var reply: Reply?

    init?(json: JSONValue?) {
        guard let json, let state = json["state"]?.string.flatMap(State.init(rawValue:)), let label = json["label"]?.string,
              let headline = json["headline"]?.string, let text = json["text"]?.string else { return nil }
        func some(_ key: String) -> String? { json[key]?.string.flatMap { $0.isEmpty ? nil : $0 } }
        // A host from before task 874 gives a teammate "you" for what waits for the owner.
        self.init(state: state == .you && label == Self.ownerWaits ? .waiting : state, label: label, headline: headline, text: text, at: json["at"]?.string ?? "")
        line = some("line") ?? text
        about = some("about")
        progress = some("progress")
        by = Agent(json: json["by"])
        action = json["act"]?.string.flatMap(Action.init(rawValue:))
        replyTo = Agent(json: json["replyTo"])
        reply = Reply(json: json["reply"])
    }

    private init(state: State, label: String, headline: String, text: String, at: String) {
        self.state = state; self.label = label; self.headline = headline; self.text = text; line = text; self.at = at
    }

    /// A host from before these messages. This says only what the status says: an old note is never shown as the reason
    /// for the present state.
    static func plain(status: String, needsOwner: Bool, owner: Bool, at: String) -> TaskMessage {
        let nothing = "You don't need to do anything"
        func say(_ state: State, _ label: String, _ headline: String, _ text: String) -> TaskMessage {
            TaskMessage(state: state, label: label, headline: headline, text: text, at: at)
        }
        if status == "done" { return say(.done, "Done", nothing, "This is finished.") }
        if status == "cancelled" { return say(.cancelled, "Cancelled", nothing, "This was cancelled.") }
        if needsOwner {
            return owner
                ? say(.you, "Waiting for you", "This needs you", "This host can't say here what is needed. Look under “Discussion and activity”, or reply to ask.")
                : say(.waiting, ownerWaits, ownerWaits, "This goes on when the owner has answered.")
        }
        if status == "in_progress" || status == "in_review" { return say(.working, "Working", nothing, "This is being worked on.") }
        return say(.waiting, otherWork, nothing, status == "queued" ? "This has not started yet." : "This is on hold for now.")
    }
}
