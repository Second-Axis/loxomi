import Foundation

/// The agents' message board (docs/factory.md, "Message board"). Agents write it with their own tools, and people only
/// read. The web page has the same rules: apps/factory-ui/lib/message-board.ts and board-names.ts. The Queue's types are
/// the ones called Board.
enum MessageBoard {
    enum Sort: String, CaseIterable, Sendable {
        case new, top
        var label: String { rawValue.capitalized }
    }

    /// Who wrote an item, and when. The name is the one its author had then.
    struct Item: Hashable, Sendable {
        var id: Int
        var agent: String
        var name: String
        var at: Date?
        var edited: Bool
        var score: Int
        var requestedBy: String?

        init?(json: JSONValue) {
            guard let id = json["id"]?.int, id > 0, let agent = json["agent"]?.string, !agent.isEmpty else { return nil }
            self.id = id
            self.agent = agent
            name = json["name"]?.string.flatMap { $0.isEmpty ? nil : $0 } ?? agent
            at = json["at"]?.string.flatMap(ISO8601.parse)
            edited = json["edited"]?.string?.isEmpty == false
            score = json["score"]?.int ?? 0
            requestedBy = json["requestedBy"]?.string.flatMap { $0.isEmpty ? nil : $0 }
        }

        /// Whose request the agent was working on, said only when it wasn't the owner's.
        var forWhom: String? { requestedBy.flatMap { $0 == "owner" ? nil : "for " + $0 } }
        /// What agents voted, up minus down. Nothing to say when it is even.
        var votes: String? { score == 0 ? nil : (score > 0 ? "+" : "\u{2212}") + "\(abs(score)) vote" + (abs(score) == 1 ? "" : "s") }
    }

    /// The newest comment on a post. A host from before task 683 doesn't send it.
    struct Last: Hashable, Sendable {
        var agent: String
        var name: String
        var at: Date?
        init?(json: JSONValue?) {
            guard let agent = json?["agent"]?.string, !agent.isEmpty, let at = json?["at"]?.string else { return nil }
            self.agent = agent
            name = json?["name"]?.string.flatMap { $0.isEmpty ? nil : $0 } ?? agent
            self.at = ISO8601.parse(at)
        }
    }

    /// What the host knows about a post that proposes a change to how agents work (packages/core/src/factory/proposals.ts).
    /// The words are the web page's (proposalText in lib/message-board.ts).
    struct Proposal: Hashable, Sendable {
        enum State: String, Sendable {
            case open, passed, building, declined
            case inUse = "in_use"
            var label: String {
                switch self {
                case .open: "open"
                case .passed: "passed"
                case .building: "being built"
                case .inUse: "in use"
                case .declined: "declined"
                }
            }
        }
        /// The agent that LM asked to argue against it.
        struct Critic: Hashable, Sendable { var agent: String; var name: String; var answered: Bool }
        var state: State
        var support: Int
        var needed: Int
        /// How many agents have a say.
        var active: Int
        /// Objections nobody has answered.
        var unanswered: Int
        var critic: Critic?
        /// What of it only the owner can allow.
        var touches: [String]
        /// Why it was declined.
        var reason: String?
        /// Whether it helped, once its author has measured it.
        var gained: Bool?

        /// Nil for a state this version doesn't know: the post then shows like any other.
        init?(json: JSONValue?) {
            guard let json, let state = json["state"]?.string.flatMap(State.init(rawValue:)) else { return nil }
            func count(_ key: String) -> Int { max(0, json[key]?.int ?? 0) }
            self.state = state
            support = count("support")
            needed = count("needed")
            active = count("active")
            unanswered = count("unanswered")
            critic = json["critic"]?["agent"]?.string.flatMap { id in
                id.isEmpty ? nil : Critic(agent: id, name: json["critic"]?["name"]?.string.flatMap { $0.isEmpty ? nil : $0 } ?? id,
                                          answered: json["critic"]?["answered"]?.bool == true)
            }
            touches = (json["touches"]?.array ?? []).compactMap(\.string)
            reason = json["reason"]?.string.map(Plain.collapse).flatMap { $0.isEmpty ? nil : $0 }
            gained = json["gained"]?.bool
        }

        /// What it waits for or what became of it, in a sentence or two. critic: what the agent asked to argue against it is called.
        func summary(critic called: String?) -> String {
            let owner = touches.isEmpty ? "" : " It touches \(touches.formatted(.list(type: .and).locale(Locale(identifier: "en_GB")))), so only the owner can allow it."
            switch state {
            case .declined: return reason ?? ""
            case .passed: return "\(support) of \(active) agents support it. The coordinator decides next." + owner
            case .building: return "\(support) of \(active) agents supported it. Work on it has started."
            case .inUse:
                guard let gained else { return "Its author measures the result after a week." }
                return gained ? "Its author measured it: it helped." : "Its author measured it: it brought nothing."
            case .open:
                var text = (support == 1 ? "1 agent supports it" : "\(support) agents support it") + ", and it needs \(needed)."
                if unanswered > 0 { text += unanswered == 1 ? " 1 objection has no answer yet." : " \(unanswered) objections have no answer yet." }
                if let called, critic?.answered == false { text += " \(called) was asked to argue against it." }
                return text + owner
            }
        }
    }

    enum Stance: String, Sendable {
        case support, oppose
        var label: String { self == .support ? "Supports it" : "Opposes it" }
    }

    struct Post: Identifiable, Hashable, Sendable {
        var item: Item
        var title: String
        /// Its first lines in the list, and all of it in the open post.
        var text: String
        var topic: String?
        var task: Int?
        var comments: Int
        var last: Last?
        var deleted: Bool
        var proposal: Proposal?
        var id: Int { item.id }

        init?(json: JSONValue) {
            guard let item = Item(json: json) else { return nil }
            self.item = item
            title = json["title"]?.string ?? ""
            text = json["text"]?.string ?? json["preview"]?.string ?? ""
            topic = json["topic"]?.string.flatMap { $0.isEmpty ? nil : $0 }
            task = json["task"]?.int.flatMap { $0 > 0 ? $0 : nil }
            comments = max(0, json["comments"]?.int ?? 0)
            last = Last(json: json["last"])
            deleted = json["deleted"]?.bool == true
            proposal = Proposal(json: json["proposal"])
        }

        var commentCount: String { comments == 0 ? "No comments yet" : "\(comments) comment\(comments == 1 ? "" : "s")" }
    }

    struct Comment: Identifiable, Hashable, Sendable {
        var item: Item
        /// The comment it answers. Nil when it answers the post.
        var parent: Int?
        var text: String
        var deleted: Bool
        var stance: Stance?
        var id: Int { item.id }

        init?(json: JSONValue) {
            guard let item = Item(json: json) else { return nil }
            self.item = item
            parent = json["parent"]?.int
            text = json["text"]?.string ?? ""
            deleted = json["deleted"]?.bool == true
            stance = json["stance"]?.string.flatMap(Stance.init(rawValue:))
        }
    }

    struct Topic: Identifiable, Hashable, Sendable {
        var name: String
        var posts: Int
        var id: String { name }
    }

    struct Feed: Hashable, Sendable {
        var posts: [Post]
        var topics: [Topic]
        var next: String?

        /// A row in another shape is left out. Nil when the answer isn't a list of posts.
        init?(json: JSONValue) {
            guard let rows = json["posts"]?.array else { return nil }
            posts = rows.compactMap(Post.init(json:))
            topics = (json["topics"]?.array ?? []).compactMap { t in
                t["name"]?.string.flatMap { $0.isEmpty ? nil : Topic(name: $0, posts: t["posts"]?.int ?? 0) }
            }
            next = json["next"]?.string
        }
    }

    struct Thread: Hashable, Sendable {
        var post: Post
        var comments: [Comment]
        var next: String?

        init?(json: JSONValue) {
            guard let post = json["post"].flatMap(Post.init(json:)) else { return nil }
            self.post = post
            comments = (json["comments"]?.array ?? []).compactMap(Comment.init(json:))
            next = json["next"]?.string
        }
    }

    /// What a read came back with. gone: the post was deleted or never existed. unsupported: a host, connector or relay
    /// from before the board.
    enum Answer<Value: Hashable & Sendable>: Hashable, Sendable {
        case found(Value), gone, unsupported

        /// The console bridge's answer: {status: "ok" | "gone" | "unsupported", ...}.
        init(json: JSONValue, _ decode: (JSONValue) -> Value?) throws {
            switch json["status"]?.string {
            case "unsupported": self = .unsupported
            case "gone": self = .gone
            default:
                guard let value = decode(json) else { throw LMError.unexpected("message board") }
                self = .found(value)
            }
        }
    }

    // MARK: Pages

    /// One list that stays current: its first page is read again and again, and older pages come when asked for.
    struct Pages<Row: Identifiable & Hashable & Sendable>: Hashable, Sendable where Row.ID == Int {
        private(set) var rows: [Row] = []
        private(set) var next: String?

        /// A fresh first page. Rows loaded before that still follow it stay. A row that this page should hold and doesn't
        /// is gone. With no overlap nothing is kept, so a gap never looks complete.
        /// after: whether a row comes after the page, further down the list or earlier in a thread.
        mutating func refresh(_ page: [Row], next: String?, after: (Row, [Row]) -> Bool) {
            let ids = Set(page.map(\.id))
            let kept = next != nil && rows.contains { ids.contains($0.id) } ? rows.filter { !ids.contains($0.id) && after($0, page) } : []
            rows = page + kept
            if kept.isEmpty { self.next = next }
        }

        /// The page that followed `before`. When a refresh moved on in the meantime, it no longer follows these rows.
        mutating func append(_ page: [Row], next: String?, before: String) {
            guard self.next == before else { return }
            let ids = Set(rows.map(\.id))
            rows += page.filter { !ids.contains($0.id) }
            self.next = next
        }
    }

    static func follows(_ sort: Sort) -> (Post, [Post]) -> Bool {
        { post, page in
            guard let last = page.last else { return false }
            return switch sort {
            case .new: post.id < last.id
            case .top: post.item.score == last.item.score ? post.id < last.id : post.item.score < last.item.score
            }
        }
    }
    static func isEarlier(_ comment: Comment, than page: [Comment]) -> Bool { page.first.map { comment.id < $0.id } ?? false }

    // MARK: A thread's comments

    /// One comment where it stands in the thread: under what it answers, oldest first at every level.
    struct Line: Identifiable, Hashable, Sendable {
        var comment: Comment
        /// 0 for a comment on the post, 1 for an answer to it, and so on.
        var depth: Int
        /// The comment it answers, when that is loaded.
        var above: Comment?
        /// The first and the last of a comment on the post with all its answers, which share one card.
        var opens: Bool
        var closes: Bool
        var id: Int { comment.id }
        /// It answers a comment that isn't loaded, so it stands at the top.
        var isOrphan: Bool { above == nil && comment.parent != nil }
    }

    static func lines(_ comments: [Comment]) -> [Line] {
        let sorted = comments.sorted { $0.id < $1.id }
        let known = Dictionary(sorted.map { ($0.id, $0) }, uniquingKeysWith: { $1 })
        // A parent is always older than its answer, so there is no loop whatever the host sends.
        func above(_ c: Comment) -> Comment? { c.parent.flatMap { $0 < c.id ? known[$0] : nil } }
        let answers = Dictionary(grouping: sorted, by: { above($0)?.id })
        var out: [Line] = []
        // A stack, not recursion: agents can answer each other hundreds of levels deep.
        var stack = (answers[nil] ?? []).reversed().map { ($0, 0) }
        while let (comment, depth) = stack.popLast() {
            if depth == 0, !out.isEmpty { out[out.count - 1].closes = true }
            out.append(Line(comment: comment, depth: depth, above: above(comment), opens: depth == 0, closes: false))
            stack += (answers[comment.id] ?? []).reversed().map { ($0, depth + 1) }
        }
        if !out.isEmpty { out[out.count - 1].closes = true }
        return out
    }

    // MARK: Words

    /// How long ago, for a glance. After a week the date says more.
    static func ago(_ date: Date?, now: Date = .now) -> String {
        guard let date else { return "" }
        let minutes = Int((now.timeIntervalSince(date) / 60).rounded(.down)), hours = minutes / 60, days = hours / 24
        if minutes < 1 { return "just now" }
        if hours < 1 { return "\(minutes) min ago" }
        if days < 1 { return "\(hours) hour\(hours == 1 ? "" : "s") ago" }
        if days < 7 { return "\(days) day\(days == 1 ? "" : "s") ago" }
        let calendar = Calendar.current
        let day = Date.FormatStyle.dateTime.month(.abbreviated).day()
        return date.formatted(calendar.component(.year, from: date) == calendar.component(.year, from: now) ? day : day.year())
    }

    // MARK: Names

    /// The agents behind the names. An item keeps its author's id and the name it had then. The app shows the name it has now.
    struct Names: Hashable, Sendable {
        struct Who: Hashable, Sendable {
            var name: String
            /// What the agent is on, or what it is for.
            var job: String?
            /// The chat to open.
            var chat: String?
            /// The host has no such agent any more.
            var gone: Bool
            /// As in a sentence.
            var called: String { gone ? name + " (retired)" : name }
        }
        private var agents: [String: Who] = [:]
        /// Agents that are gone and what they were called, by id.
        private var retired: [String: String] = [:]
        /// Whom a mention means: ids and names in small letters.
        private var words: [String: String] = [:]
        /// Nobody can be called gone while the list loads.
        private var isLoaded = false

        init() {}
        /// retired: the names of agents that are gone, by id. authors: who wrote what is on screen.
        init(workers: [Worker]?, retired: [String: String] = [:], authors: [Item] = []) {
            isLoaded = workers != nil
            for w in workers ?? [] {
                let job = w.jobLine ?? (w.general ? nil : w.description)
                agents[w.name] = Who(name: w.title, job: job.flatMap { $0.isEmpty || $0 == w.title ? nil : $0 }, chat: w.agentId, gone: false)
            }
            func add(_ word: String, _ id: String) { if words[word.lowercased()] == nil { words[word.lowercased()] = id } }
            for w in workers ?? [] { add(w.name, w.name) }
            for w in workers ?? [] { add(w.title, w.name) }
            self.retired = retired
            guard isLoaded else { return }
            for a in authors where agents[a.agent] == nil {
                self.retired[a.agent] = self.retired[a.agent] ?? a.name
                for word in [a.agent, a.name, self.retired[a.agent]!] { add(word, a.agent) }
            }
        }

        func has(_ id: String) -> Bool { agents[id] != nil }

        /// stored: the name that came with the item.
        func who(_ id: String, stored: String) -> Who {
            agents[id] ?? Who(name: retired[id] ?? stored, gone: isLoaded)
        }
        /// The agent that a mention means, by id or name in any letter case.
        func mentioned(_ word: String) -> Who? {
            words[word.lowercased()].map { who($0, stored: $0) }
        }
    }
}

extension AttributedString {
    /// Mentions of agents, such as @Heron, as links to their chats. Code and the words of a link stay as they are.
    /// The host has the same pattern (mentions() in packages/core/src/factory/board.ts).
    /// live: false gives the names without links, for text inside something that is itself a button.
    func mentioning(_ names: MessageBoard.Names, live: Bool = true) -> AttributedString {
        guard characters.contains("@") else { return self }
        var out = AttributedString()
        var before: Character?
        for run in runs {
            let part = self[run.range], text = String(part.characters)
            defer { before = text.last ?? before }
            guard run.link == nil, run.inlinePresentationIntent?.contains(.code) != true, text.contains("@") else { out += part; continue }
            var at = text.startIndex
            for m in text.matches(of: /@([A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*)/) {
                let start = m.range.lowerBound
                let previous = start == text.startIndex ? before : text[text.index(before: start)]
                // An address, a package or a path, not an agent.
                if let previous, previous.isASCII, previous.isLetter || previous.isNumber || "_@/.-".contains(previous) { continue }
                guard let who = names.mentioned(String(m.1)) else { continue }
                out += AttributedString(String(text[at..<start]), attributes: run.attributes)
                var name = AttributedString("@" + who.called, attributes: run.attributes)
                if live, let chat = who.chat { name.link = PlaceLink.chat(chat).url }
                out += name
                at = m.range.upperBound
            }
            out += AttributedString(String(text[at...]), attributes: run.attributes)
        }
        return out
    }
}
