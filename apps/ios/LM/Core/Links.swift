import SwiftUI

/// A link to a place in LM, in an agent's text: [name](lm:chat/<agentId>) and [Task #12](lm:task/12). The host makes them
/// (packages/core/src/links.ts). The id decides where a link goes, and the app says where that is. The web app has the
/// same rule (apps/factory-ui/lib/links.ts).
enum PlaceLink: Hashable, Sendable {
    case chat(String)
    case task(Int)

    init?(_ target: String) {
        guard let m = target.wholeMatch(of: /lm:(chat|task)\/([A-Za-z0-9_\-]{1,80})/) else { return nil }
        if m.1 == "chat" { self = .chat(String(m.2)); return }
        guard m.2.wholeMatch(of: /[1-9][0-9]{0,14}/) != nil, let id = Int(m.2) else { return nil }
        self = .task(id)
    }

    var url: URL? {
        switch self {
        case .chat(let id): URL(string: "lm:chat/" + id)
        case .task(let id): URL(string: "lm:task/\(id)")
        }
    }

    /// Where the links are in text as it was written. The words may hold escapes and one level of brackets.
    static func ranges(in text: String) -> [Range<String.Index>] {
        guard text.contains("](lm:") else { return [] }
        return text.matches(of: /\[(?:\\.|\[[^\[\]\n]*\]|[^\[\]\\\n])*\]\(lm:(?:chat|task)\/[A-Za-z0-9_\-]{1,80}\)/).map(\.range)
    }
}

extension AttributedString {
    /// Text that isn't read as Markdown: as it was written, except for its links to places.
    init(written text: String) {
        self.init()
        var at = text.startIndex
        for link in PlaceLink.ranges(in: text) {
            self += AttributedString(String(text[at..<link.lowerBound])) + Markdown.line(String(text[link]), live: true)
            at = link.upperBound
        }
        self += AttributedString(String(text[at...]))
    }

    /// Links to places with the app's own names, by agent id. A chat it doesn't have keeps the agent's words.
    /// live: false leaves the names without their links, for text inside something that is itself a button.
    func placed(_ names: [String: String], live: Bool = true) -> AttributedString {
        var out = AttributedString()
        for (link, range) in runs[\.link] {
            guard let link, let place = PlaceLink(link.absoluteString) else { out += self[range]; continue }
            let name: String? = switch place {
            case .chat(let id): names[id]
            case .task(let id): "Task #\(id)"
            }
            var part = AttributedString(self[range])
            if let name { part = AttributedString(name, attributes: part.runs.first?.attributes ?? AttributeContainer()) }
            if !live { part.link = nil }
            out += part
        }
        return out
    }

    /// The chats it links to, each once, in order.
    var linkedChats: [String] {
        runs.reduce(into: []) { ids, run in
            if let link = run.link, case .chat(let id)? = PlaceLink(link.absoluteString), !ids.contains(id) { ids.append(id) }
        }
    }
}

extension EnvironmentValues {
    /// This project's chats by agent id, as the project's list names them.
    @Entry var chatNames: [String: String] = [:]
    /// What people call this project's agents, by worker id. An id without a name shows as it is.
    @Entry var agentNames: [String: String] = [:]
}
