import Foundation
import SwiftUI
import cmark_gfm
import cmark_gfm_extensions

/// Agent text as blocks to draw. It reads the syntax the web UI reads (apps/factory-ui/app/message-markdown.tsx):
/// CommonMark with GitHub's tables, task lists, ~~strikethrough~~, bare links and footnotes. Only http(s) links and links
/// to places in LM (Links.swift) open, and an image shows its description. Text is never lost: what isn't valid Markdown
/// stays as it was written.
struct Markdown: Hashable, Sendable {
    indirect enum Block: Hashable, Sendable {
        case paragraph(AttributedString)
        case heading(Int, AttributedString)
        case code(String)
        case quote([Block])
        case list(List)
        case table(Table)
        case rule
    }

    struct List: Hashable, Sendable {
        struct Item: Hashable, Sendable {
            /// "3." in a numbered list; nil for a bullet.
            var number: String?
            /// Set for a task: whether it is done.
            var done: Bool?
            var blocks: [Block]
        }
        var items: [Item]
        /// Items without blank lines between them.
        var tight: Bool
    }

    struct Table: Hashable, Sendable {
        enum Alignment: Hashable, Sendable { case leading, center, trailing }
        var columns: [Alignment]
        var header: [AttributedString]
        /// Every row has a cell for every column.
        var rows: [[AttributedString]]
    }

    var blocks: [Block]
    /// Whether it links to a place in LM. Such a link has the agent's words until placed(_:) names it.
    private var hasPlaces = false

    /// keepLines: a line break in the text stays one. Chats join such lines, as the web's do; the Queue and approvals,
    /// which the web shows line by line, keep them.
    init(_ text: String, keepLines: Bool = false) {
        let reader = Reader(keepLines: keepLines)
        blocks = reader.blocks(Self.finished(text))
        hasPlaces = reader.hasPlaces
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if blocks.isEmpty && !words.isEmpty { blocks = [.paragraph(AttributedString(words))] }
    }

    /// Whether it has something that needs the screen's full width.
    var isWide: Bool {
        blocks.contains { switch $0 { case .table, .code: true; default: false } }
    }

    // MARK: Places in LM

    /// Its links to places with the app's own names. Names change, so this is done when it is drawn.
    func placed(_ names: [String: String]) -> Markdown {
        hasPlaces ? mapText { $0.placed(names) } : self
    }

    /// Every text in it but code, changed the same way.
    func mapText(_ change: (AttributedString) -> AttributedString) -> Markdown {
        func changed(_ blocks: [Block]) -> [Block] {
            blocks.map { block in
                switch block {
                case .paragraph(let t): .paragraph(change(t))
                case .heading(let n, let t): .heading(n, change(t))
                case .quote(let b): .quote(changed(b))
                case .list(var l):
                    { for i in l.items.indices { l.items[i].blocks = changed(l.items[i].blocks) }; return .list(l) }()
                case .table(var t):
                    { t.header = t.header.map(change); t.rows = t.rows.map { $0.map(change) }; return .table(t) }()
                case .code, .rule: block
                }
            }
        }
        var out = self
        out.blocks = changed(blocks)
        return out
    }

    // MARK: Reuse

    private final class Box: Sendable {
        let value: Markdown
        init(_ value: Markdown) { self.value = value }
    }
    private nonisolated(unsafe) static let read: NSCache<NSString, Box> = {
        let c = NSCache<NSString, Box>()
        c.countLimit = 400
        return c
    }()

    /// The same text is read once, so a long chat scrolls without parsing again.
    static func of(_ text: String, keepLines: Bool = false) -> Markdown {
        let key = ((keepLines ? "1" : "0") + text) as NSString
        if let hit = read.object(forKey: key) { return hit.value }
        let value = Markdown(text, keepLines: keepLines)
        read.setObject(Box(value), forKey: key)
        return value
    }

    // MARK: One line, plain text

    /// For places with room for a line or two: the formatting inside the text, without its blocks. names and live are for
    /// its links to places in LM, which are plain words unless live.
    static func line(_ text: String, keepLines: Bool = false, names: [String: String] = [:], live: Bool = false) -> AttributedString {
        let read = of(text, keepLines: keepLines), line = joined(read.blocks, by: keepLines ? "\n" : " ")
        return read.hasPlaces ? line.placed(names, live: live) : line
    }

    /// The words alone, for a dialog's title.
    static func plain(_ text: String, names: [String: String] = [:]) -> String { String(line(text, names: names).characters) }

    /// The chats a text links to, for a button each where the text itself can't hold links.
    static func linkedChats(_ text: String) -> [String] {
        let read = of(text)
        return read.hasPlaces ? joined(read.blocks, by: " ").linkedChats : []
    }

    private static func joined(_ blocks: [Block], by gap: String) -> AttributedString {
        join(blocks.map { block in
            switch block {
            case .paragraph(let t), .heading(_, let t): t
            case .code(let c): AttributedString(c)
            case .quote(let b): joined(b, by: gap)
            case .list(let l):
                join(l.items.map { AttributedString($0.done.map { $0 ? "☑ " : "☐ " } ?? $0.number.map { $0 + " " } ?? "• ") + joined($0.blocks, by: gap) }, by: gap)
            case .table(let t): join(([t.header] + t.rows).map { join($0, by: " | ") }, by: gap)
            case .rule: AttributedString()
            }
        }, by: gap)
    }

    private static func join(_ parts: [AttributedString], by gap: String) -> AttributedString {
        parts.filter { !$0.characters.isEmpty }.reduce(into: AttributedString()) { all, part in
            if !all.characters.isEmpty { all += AttributedString(gap) }
            all += part
        }
    }

    // MARK: Text that stops in the middle

    /// Text cut off inside a table's first two lines is already a table, not a line of pipes. A last line of one "-" or
    /// "=" is the start of something, not an underline that turns the paragraph above it into a heading.
    static func finished(_ text: String) -> String {
        var lines = text.components(separatedBy: "\n")
        if lines.count > 1, ["-", "="].contains(lines.last!), !lines[lines.count - 2].allSatisfy(\.isWhitespace) {
            lines.removeLast()
            return lines.joined(separator: "\n")
        }
        if lines.count > 1, lines.last == "" { lines.removeLast() }
        let start = (lines.lastIndex { $0.allSatisfy(\.isWhitespace) } ?? -1) + 1
        let last = lines[start...]
        guard let head = last.first, last.count <= 2, head.hasPrefix("|"),
              last.count == 1 || last.last!.allSatisfy({ "|:- \t".contains($0) }),
              // Not inside a code block that is still open.
              lines.count(where: { $0.trimmingCharacters(in: .whitespaces).hasPrefix("```") }).isMultiple(of: 2) else { return text }
        // A pipe splits cells unless it is escaped, in code too.
        let pipes = head.replacing(/\\./, with: "").trimmingCharacters(in: .whitespaces)
        guard pipes.contains(where: { $0 != "|" && !$0.isWhitespace }) else { return text }
        let columns = pipes.count { $0 == "|" } - (pipes.hasSuffix("|") ? 1 : 0)
        let marks = last.count == 2 ? last.last!.split(separator: "|").filter { $0.contains("-") }.map(String.init) : []
        let line = "|" + (marks + Array(repeating: "---", count: columns)).prefix(columns).joined(separator: "|") + "|"
        return (lines[..<start] + [head, line]).joined(separator: "\n")
    }
}

// MARK: Reading

/// Walks cmark-gfm's tree, GitHub's own parser.
private final class Reader {
    let keepLines: Bool
    private(set) var hasPlaces = false

    init(keepLines: Bool) { self.keepLines = keepLines }

    private struct Style {
        var intent: InlinePresentationIntent = []
        var link: URL?
    }
    private typealias Node = UnsafeMutablePointer<cmark_node>

    private static let extensions: [String] = {
        cmark_gfm_core_extensions_ensure_registered()
        return ["table", "strikethrough", "autolink", "tasklist"]
    }()

    func blocks(_ text: String) -> [Markdown.Block] {
        let options = CMARK_OPT_VALIDATE_UTF8 | CMARK_OPT_FOOTNOTES | CMARK_OPT_STRIKETHROUGH_DOUBLE_TILDE
        guard let parser = cmark_parser_new(options) else { return [] }
        defer { cmark_parser_free(parser) }
        for name in Self.extensions {
            if let e = cmark_find_syntax_extension(name) { cmark_parser_attach_syntax_extension(parser, e) }
        }
        var text = text
        text.withUTF8 { bytes in
            bytes.withMemoryRebound(to: CChar.self) { cmark_parser_feed(parser, $0.baseAddress, $0.count) }
        }
        guard let root = cmark_parser_finish(parser) else { return [] }
        defer { cmark_node_free(root) }
        var blocks = children(root).filter { cmark_node_get_type($0) != CMARK_NODE_FOOTNOTE_DEFINITION }.compactMap(block)
        let notes = children(root).filter { cmark_node_get_type($0) == CMARK_NODE_FOOTNOTE_DEFINITION }
        if !notes.isEmpty {
            blocks += [.rule, .list(.init(items: notes.enumerated().map { .init(number: "\($0 + 1).", blocks: self.blocks(in: $1)) }, tight: true))]
        }
        return blocks
    }

    private func kind(_ node: Node) -> String {
        // cmark has no name for this one.
        if cmark_node_get_type(node) == CMARK_NODE_FOOTNOTE_REFERENCE { return "footnote_reference" }
        return String(cString: cmark_node_get_type_string(node))
    }
    private func literal(_ node: Node) -> String { cmark_node_get_literal(node).map { String(cString: $0) } ?? "" }
    private func children(_ node: Node) -> [Node] {
        Array(sequence(first: cmark_node_first_child(node)) { cmark_node_next($0) }.prefix { $0 != nil }.compactMap { $0 })
    }

    private func blocks(in node: Node) -> [Markdown.Block] { children(node).compactMap(block) }

    private func block(_ node: Node) -> Markdown.Block? {
        switch kind(node) {
        case "paragraph":
            let text = inlines(node)
            return text.characters.isEmpty ? nil : .paragraph(text)
        case "heading": return .heading(Int(cmark_node_get_heading_level(node)), inlines(node))
        case "code_block":
            let code = literal(node)
            return .code(code.hasSuffix("\n") ? String(code.dropLast()) : code)
        case "block_quote": return .quote(blocks(in: node))
        case "list": return .list(list(node))
        case "table": return .table(table(node))
        case "thematic_break": return .rule
        case "html_block":
            let lines = Self.withBreaks(literal(node)).components(separatedBy: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
            let text = lines.filter { !$0.isEmpty }.joined(separator: "\n")
            return text.isEmpty ? nil : .paragraph(AttributedString(text))
        default:
            let text = inlines(node)
            return text.characters.isEmpty ? nil : .paragraph(text)
        }
    }

    private func list(_ node: Node) -> Markdown.List {
        let start = cmark_node_get_list_type(node) == CMARK_ORDERED_LIST ? Int(cmark_node_get_list_start(node)) : nil
        let items = children(node).enumerated().map { i, item in
            Markdown.List.Item(number: start.map { "\($0 + i)." },
                               done: kind(item) == "tasklist" ? cmark_gfm_extensions_get_tasklist_item_checked(item) : nil,
                               blocks: blocks(in: item))
        }
        return .init(items: items, tight: cmark_node_get_list_tight(node) != 0)
    }

    private func table(_ node: Node) -> Markdown.Table {
        let count = Int(cmark_gfm_extensions_get_table_columns(node))
        let marks = cmark_gfm_extensions_get_table_alignments(node)
        let columns = (0..<count).map { i -> Markdown.Table.Alignment in
            switch marks?[i] { case UInt8(ascii: "c"): .center; case UInt8(ascii: "r"): .trailing; default: .leading }
        }
        let rows = children(node).map { row in
            let cells = children(row).prefix(count).map { inlines($0) }
            return cells + Array(repeating: AttributedString(), count: count - cells.count)
        }
        return .init(columns: columns, header: rows.first ?? [], rows: Array(rows.dropFirst()))
    }

    // MARK: Text

    private func inlines(_ node: Node, _ style: Style = Style()) -> AttributedString {
        children(node).reduce(into: AttributedString()) { $0 += inline($1, style) }
    }

    private func inline(_ node: Node, _ style: Style) -> AttributedString {
        var style = style
        switch kind(node) {
        case "text": return run(literal(node), style)
        case "softbreak": return run(keepLines ? "\n" : " ", style)
        case "linebreak": return run("\n", style)
        case "code":
            style.intent.insert(.code)
            return run(literal(node), style)
        case "html_inline": return run(Self.withBreaks(literal(node).replacing("\n", with: keepLines ? "\n" : " ")), style)
        case "emph": style.intent.insert(.emphasized)
        case "strong": style.intent.insert(.stronglyEmphasized)
        case "strikethrough": style.intent.insert(.strikethrough)
        case "link":
            let target = cmark_node_get_url(node).map { String(cString: $0) } ?? ""
            if let url = URL(string: target) {
                if ["http", "https"].contains(url.scheme?.lowercased()) { style.link = url }
                if PlaceLink(target) != nil { style.link = url; hasPlaces = true }
            }
        case "image":
            let words = inlines(node, style)
            return words.characters.isEmpty ? run("Image omitted", style) : words
        case "footnote_reference":
            let raised = Dictionary(uniqueKeysWithValues: zip("0123456789", "⁰¹²³⁴⁵⁶⁷⁸⁹"))
            return run(String(literal(node).map { raised[$0] ?? $0 }), style)
        default: break
        }
        return inlines(node, style)
    }

    private func run(_ text: String, _ style: Style) -> AttributedString {
        var out = AttributedString(text)
        if !style.intent.isEmpty { out.inlinePresentationIntent = style.intent }
        if style.intent.contains(.code) { out.backgroundColor = Color(.tertiarySystemFill) }
        if let link = style.link { out.link = link }
        return out
    }

    /// HTML in a message is text, exactly as written: List<String> and <summary> are the agent's words. Only <br> breaks
    /// the line. The web UI has the same rule (htmlAsText in apps/factory-ui/app/message-markdown.tsx).
    static func withBreaks(_ html: String) -> String { html.replacing(/<br\s*\/?>/.ignoresCase(), with: "\n") }
}
