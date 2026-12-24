import SwiftUI
import UIKit

/// Agent text, drawn as the web UI draws it: headings, lists, quotes, code, tables and rules. Every screen that shows
/// what an agent wrote uses this, or MarkdownLine where there is room for a line or two.
/// Text takes the font around it. small is for cards and notes: nothing in it is larger than that font.
/// Selectable text takes twice as long to draw, so a chat has its Copy menu instead, and the Queue turns selection on.
struct MarkdownView: View {
    let text: String
    var keepLines = false
    var small = false
    @Environment(\.chatNames) private var names
    @Environment(\.mentions) private var mentions

    init(_ text: String, keepLines: Bool = false, small: Bool = false) {
        self.text = text
        self.keepLines = keepLines
        self.small = small
    }

    var body: some View {
        MarkdownBlocks(blocks: read.blocks, small: small)
    }

    private var read: Markdown {
        let read = Markdown.of(text, keepLines: keepLines).placed(names)
        return mentions.map { m in read.mapText { $0.mentioning(m) } } ?? read
    }
}

extension EnvironmentValues {
    /// Set where @Heron in agents' text is a link to that agent's chat: on the message board.
    @Entry var mentions: MessageBoard.Names?
}

/// Agent text where there is room for a line or two. live: its links to places in LM open. They don't in a row that is
/// itself a button.
struct MarkdownLine: View {
    let text: String
    let live: Bool
    @Environment(\.chatNames) private var names

    init(_ text: String, live: Bool = false) {
        self.text = text
        self.live = live
    }

    var body: some View { Text(Markdown.line(text, names: names, live: live)) }
}

private extension View {
    /// Small text keeps the font around it. (A nil font would be the body font.)
    @ViewBuilder func font(_ font: Font, unless small: Bool) -> some View {
        if small { self } else { self.font(font) }
    }
}

/// Blocks keep their place as text is added after them, so a growing message changes only at its end.
private struct MarkdownBlocks: View {
    let blocks: [Markdown.Block]
    let small: Bool
    var depth = 0
    var spacing: CGFloat?

    var body: some View {
        VStack(alignment: .leading, spacing: spacing ?? (small ? 6 : 10)) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { i, block in
                view(block, first: i == 0)
            }
        }
    }

    @ViewBuilder private func view(_ block: Markdown.Block, first: Bool) -> some View {
        switch block {
        case .paragraph(let text):
            Text(text).fixedSize(horizontal: false, vertical: true)
        case .heading(let level, let text):
            Text(text)
                .font(level == 1 ? .title2 : level == 2 ? .title3 : .headline, unless: small)
                .bold()
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, first || small ? 0 : 6)
                .accessibilityAddTraits(.isHeader)
                .accessibilityHeading([.h1, .h2, .h3, .h4, .h5, .h6][min(max(level, 1), 6) - 1])
        case .code(let code):
            CodeBlock(code: code, small: small)
        case .quote(let blocks):
            // AnyView: a quote holds blocks, which may be quotes.
            AnyView(MarkdownBlocks(blocks: blocks, small: small, depth: depth))
                .foregroundStyle(.secondary)
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Capsule().fill(Color(.separator)).frame(width: 3) }
        case .list(let list):
            MarkdownList(list: list, small: small, depth: depth)
        case .table(let table):
            MarkdownTable(table: table, small: small)
        case .rule:
            Divider().padding(.vertical, small ? 0 : 4)
        }
    }
}

private struct MarkdownList: View {
    let list: Markdown.List
    let small: Bool
    let depth: Int

    var body: some View {
        VStack(alignment: .leading, spacing: list.tight ? 5 : 10) {
            ForEach(Array(list.items.enumerated()), id: \.offset) { _, item in
                HStack(alignment: startsWithText(item) ? .firstTextBaseline : .top, spacing: 7) {
                    marker(item)
                    AnyView(MarkdownBlocks(blocks: item.blocks, small: small, depth: depth + 1, spacing: list.tight ? 5 : 8))
                }
            }
        }
    }

    private func startsWithText(_ item: Markdown.List.Item) -> Bool {
        switch item.blocks.first { case .code, .table, .rule: false; default: true }
    }

    @ViewBuilder private func marker(_ item: Markdown.List.Item) -> some View {
        if let done = item.done {
            Image(systemName: done ? "checkmark.square.fill" : "square")
                .foregroundStyle(done ? Color.accentColor : Color.secondary)
                .accessibilityLabel(done ? "Done" : "To do")
        } else if let number = item.number {
            // As wide as the list's last number, so the text lines up.
            Text(list.items.last?.number ?? number).hidden()
                .overlay(alignment: .trailing) { Text(number).fixedSize() }
                .monospacedDigit()
                .fixedSize()
                .accessibilityElement()
                .accessibilityLabel(number)
        } else {
            Text(["•", "◦", "▪\u{FE0E}"][min(depth, 2)]).foregroundStyle(.secondary).accessibilityHidden(true)
        }
    }
}

/// Code keeps its lines: a long one scrolls sideways.
private struct CodeBlock: View {
    let code: String
    let small: Bool

    var body: some View {
        FitsOrScrolls {
            Text(code)
                .font(.footnote, unless: small)
                .monospaced()
                .fixedSize()
                .padding(10)
        }
        .background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Code: \(code)")
    }
}

/// Its content at its own size where that fits, else in a sideways scroll.
private struct FitsOrScrolls<Content: View>: View {
    @ViewBuilder let content: Content
    var body: some View {
        ViewThatFits(in: .horizontal) {
            content
            ScrollView(.horizontal) { content }
                .scrollIndicatorsFlash(onAppear: true)
                .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        }
    }
}

/// A table fits the message's width by wrapping its text. When its columns would get too narrow to read, it scrolls
/// sideways instead. At the accessibility text sizes each row is a list of its values under their columns' names.
private struct MarkdownTable: View {
    let table: Markdown.Table
    let small: Bool
    @Environment(\.dynamicTypeSize) private var type
    @ScaledMetric(relativeTo: .subheadline) private var narrow: CGFloat = 84
    @ScaledMetric(relativeTo: .subheadline) private var wide: CGFloat = 230

    var body: some View {
        Group {
            if type.isAccessibilitySize && !table.rows.isEmpty { records } else { grid }
        }
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Color(.separator), lineWidth: 0.5) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Table, \(table.columns.count) columns, \(table.rows.count) rows")
        .accessibilityIdentifier("messageTable")
    }

    private var grid: some View {
        ViewThatFits(in: .horizontal) {
            TableLayout(columns: table.columns.count) { cells }
            ScrollView(.horizontal) {
                TableLayout(columns: table.columns.count, widest: min(wide, 300)) { cells }
            }
            .scrollIndicatorsFlash(onAppear: true)
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        }
    }

    private var records: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(table.rows.enumerated()), id: \.offset) { r, row in
                if r > 0 { Divider() }
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(row.enumerated()), id: \.offset) { c, text in
                        VStack(alignment: .leading, spacing: 2) {
                            if !table.header[c].characters.isEmpty {
                                Text(table.header[c]).font(.caption).fontWeight(.semibold).foregroundStyle(.secondary)
                            }
                            Text(text).font(.subheadline, unless: small)
                        }
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityElement(children: .combine)
                        .accessibilityLabel(spoken(text, column: c))
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    /// "Task: Release notes": a value with its column's name.
    private func spoken(_ text: AttributedString, column: Int) -> String {
        let name = String(table.header[column].characters), words = String(text.characters)
        return name.isEmpty ? words : "\(name): \(words.isEmpty ? "empty" : words)"
    }

    @ViewBuilder private var cells: some View {
        ForEach(Array(([table.header] + table.rows).enumerated()), id: \.offset) { r, row in
            ForEach(Array(row.enumerated()), id: \.offset) { c, text in
                cell(text, row: r, column: c)
            }
        }
    }

    private func cell(_ text: AttributedString, row: Int, column: Int) -> some View {
        let side = table.columns[column]
        return Text(text)
            .font(.subheadline, unless: small)
            .fontWeight(row == 0 ? .semibold : nil)
            .monospacedDigit()
            .multilineTextAlignment(side == .center ? .center : side == .trailing ? .trailing : .leading)
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, maxHeight: .infinity,
                   alignment: side == .center ? .top : side == .trailing ? .topTrailing : .topLeading)
            // A shape of its own: a plain color gets rounded corners in every cell.
            .background { if row == 0 { Rectangle().fill(Color(.tertiarySystemFill)) } }
            .overlay(alignment: .bottom) { if row < table.rows.count { Divider() } }
            .layoutValue(key: TableLayout.Narrowest.self, value: narrowest(String(text.characters)))
            .accessibilityElement(children: .combine)
            .accessibilityLabel(row == 0 ? String(text.characters) : spoken(text, column: column))
            .accessibilityAddTraits(row == 0 ? .isHeader : [])
    }

    /// Room for its longest word, within reason: a long path breaks instead.
    private func narrowest(_ words: String) -> CGFloat {
        guard let longest = words.split(whereSeparator: \.isWhitespace).max(by: { $0.count < $1.count }), longest.count > 6 else { return narrow }
        let traits = UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(type))
        let font = UIFont.preferredFont(forTextStyle: small ? .footnote : .subheadline, compatibleWith: traits)
        let width = (String(longest) as NSString).size(withAttributes: [.font: UIFont.systemFont(ofSize: font.pointSize, weight: .semibold)]).width
        return max(narrow, min(width.rounded(.up) + 22, narrow * 1.8))
    }
}

/// Rows and columns of cells, given row by row. Asked for its own width, it answers the narrowest that reads well, which
/// is how ViewThatFits decides whether it fits.
struct TableLayout: Layout {
    struct Narrowest: LayoutValueKey { static let defaultValue: CGFloat = 0 }

    let columns: Int
    /// Set inside a sideways scroll: a column is as wide as its text, up to this.
    var widest: CGFloat?

    struct Cache {
        var ideal: [CGFloat], least: [CGFloat]
        var heights: [[CGFloat]: [CGFloat]] = [:]
    }

    func makeCache(subviews: Subviews) -> Cache {
        var ideal = Array(repeating: CGFloat(0), count: columns), least = ideal
        for (i, cell) in subviews.enumerated() {
            let width = cell.sizeThatFits(.unspecified).width.rounded(.up), c = i % columns
            ideal[c] = max(ideal[c], width)
            least[c] = max(least[c], min(width, cell[Narrowest.self]))
        }
        return Cache(ideal: ideal, least: least)
    }

    /// Each column gets its text's own width where that fits. Otherwise the more text a column has, the more it gets, but
    /// not in proportion: a column with ten times the text is about three times as wide.
    static func widths(ideal: [CGFloat], least: [CGFloat], in width: CGFloat) -> [CGFloat] {
        if ideal.reduce(0, +) <= width { return ideal }
        if least.reduce(0, +) >= width { return least }
        func share(_ limit: CGFloat) -> [CGFloat] { zip(ideal, least).map { max($1, min($0, limit * $0.squareRoot())) } }
        var low: CGFloat = 0, high = width
        for _ in 0..<24 {
            let mid = (low + high) / 2
            if share(mid).reduce(0, +) <= width { low = mid } else { high = mid }
        }
        return share(low).map { ($0 + 0.01).rounded(.down) }
    }

    private func widths(_ proposal: ProposedViewSize, _ cache: Cache) -> [CGFloat] {
        if let widest { return zip(cache.ideal, cache.least).map { max($1, min($0, widest)) } }
        return proposal.width.map { Self.widths(ideal: cache.ideal, least: cache.least, in: $0) } ?? cache.least
    }

    private func heights(_ widths: [CGFloat], _ subviews: Subviews, _ cache: inout Cache) -> [CGFloat] {
        if let known = cache.heights[widths] { return known }
        var out = Array(repeating: CGFloat(0), count: (subviews.count + columns - 1) / max(columns, 1))
        for (i, cell) in subviews.enumerated() {
            let height = cell.sizeThatFits(.init(width: widths[i % columns], height: nil)).height
            out[i / columns] = max(out[i / columns], height.rounded(.up))
        }
        cache.heights[widths] = out
        return out
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) -> CGSize {
        let w = widths(proposal, cache)
        return CGSize(width: w.reduce(0, +), height: heights(w, subviews, &cache).reduce(0, +))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) {
        let w = widths(.init(width: bounds.width, height: nil), cache), h = heights(w, subviews, &cache)
        var y = bounds.minY
        for r in h.indices {
            var x = bounds.minX
            for c in 0..<columns where r * columns + c < subviews.count {
                subviews[r * columns + c].place(at: CGPoint(x: x, y: y), proposal: .init(width: w[c], height: h[r]))
                x += w[c]
            }
            y += h[r]
        }
    }
}
