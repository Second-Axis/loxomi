import SwiftUI
import XCTest
@testable import LM

/// What an agent wrote becomes what the web UI shows for the same text (apps/factory-ui/app/message-markdown.tsx).
final class MarkdownTests: XCTestCase {
    typealias Block = Markdown.Block

    /// Blocks as short lines, with the formatting of their text marked.
    private func outline(_ text: String, keepLines: Bool = false) -> [String] { outline(Markdown(text, keepLines: keepLines).blocks) }

    private func outline(_ blocks: [Block]) -> [String] {
        blocks.flatMap { block -> [String] in
            switch block {
            case .paragraph(let t): ["p " + marked(t)]
            case .heading(let n, let t): ["h\(n) " + marked(t)]
            case .code(let c): ["code " + c]
            case .quote(let b): outline(b).map { "> " + $0 }
            case .list(let l):
                l.items.flatMap { item -> [String] in
                    let mark = item.done.map { $0 ? "[x]" : "[ ]" } ?? item.number ?? "-"
                    let inside = outline(item.blocks)
                    return [mark + " " + (inside.first ?? "")] + inside.dropFirst().map { "  " + $0 }
                }
            case .table(let t): ([t.header] + t.rows).map { "| " + $0.map(marked).joined(separator: " | ") }
            case .rule: ["---"]
            }
        }
    }

    private func marked(_ text: AttributedString) -> String {
        text.runs.map { run in
            var s = String(text[run.range].characters)
            let i = run.inlinePresentationIntent ?? []
            if i.contains(.code) { s = "`\(s)`" }
            if i.contains(.emphasized) { s = "<i>\(s)</i>" }
            if i.contains(.stronglyEmphasized) { s = "<b>\(s)</b>" }
            if i.contains(.strikethrough) { s = "<s>\(s)</s>" }
            if let link = run.link { s = "<\(link.absoluteString)>\(s)</a>" }
            return s
        }.joined()
    }

    private func table(_ text: String) throws -> Markdown.Table {
        try XCTUnwrap(Markdown(text).blocks.lazy.compactMap { if case .table(let t) = $0 { t } else { nil } }.first, "a table")
    }

    private func sample(_ name: String) throws -> String {
        let folder = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        return try String(contentsOf: folder.appending(path: "TestSupport/messages/\(name).md"), encoding: .utf8)
    }

    // MARK: Each piece of syntax

    func testHeadings() {
        XCTAssertEqual(outline("# One\n## Two **b**\n###### Six\nSetext\n===\n#not a heading"),
                       ["h1 One", "h2 Two <b>b</b>", "h6 Six", "h1 Setext", "p #not a heading"])
    }

    func testBoldItalicStrikethroughAndCode() {
        XCTAssertEqual(outline("**b** *i* ***bi*** ~~s~~ `c * d` __b__ _i_"),
                       ["p <b>b</b> <i>i</i> <b><i>bi</i></b> <s>s</s> `c * d` <b>b</b> <i>i</i>"])
        XCTAssertEqual(outline("**bold with `code` and ~~gone~~**"), ["p <b>bold with </b><b>`code`</b><b> and </b><s><b>gone</b></s>"])
    }

    /// One tilde is not strikethrough, as in the web UI (singleTilde: false), and names keep their underscores.
    func testOrdinaryCharactersStay() {
        XCTAssertEqual(outline("~5~ to ~10, 2 * 3 * 4, snake_case_name, a|b, 1) x"), ["p ~5~ to ~10, 2 * 3 * 4, snake_case_name, a|b, 1) x"])
        XCTAssertEqual(outline("\\*not italic\\* &amp; &lt;b&gt;"), ["p *not italic* & <b>"])
    }

    func testLineBreaksAndParagraphs() {
        XCTAssertEqual(outline("one\ntwo  \nthree\\\nfour\n\nnext"), ["p one two\nthree\nfour", "p next"])
        XCTAssertEqual(outline("one\ntwo\n\nnext", keepLines: true), ["p one\ntwo", "p next"], "the Queue keeps every line")
    }

    func testLists() {
        XCTAssertEqual(outline("- a\n- b\n  - c\n    1. d\n    2. e\n- f"), ["- p a", "- p b", "  - p c", "    1. p d", "    2. p e", "- p f"])
        XCTAssertEqual(outline("3. a\n4. b\n\n   more\n5. c"), ["3. p a", "4. p b", "  p more", "5. p c"], "numbers start where the text does")
        XCTAssertEqual(outline("- a\n-\n- c"), ["- p a", "- ", "- p c"], "an empty item keeps its place")
        guard case .list(let tight) = Markdown("- a\n- b").blocks[0], case .list(let loose) = Markdown("- a\n\n- b").blocks[0] else { return XCTFail() }
        XCTAssertTrue(tight.tight)
        XCTAssertFalse(loose.tight)
    }

    func testTaskLists() {
        XCTAssertEqual(outline("- [ ] todo\n- [x] done **now**\n  - [X] inside\n- plain"),
                       ["[ ] p todo", "[x] p done <b>now</b>", "  [x] p inside", "- p plain"])
    }

    func testQuotes() {
        XCTAssertEqual(outline("> a\n> - b\n>\n> > c\n\nafter"), ["> p a", "> - p b", "> > p c", "p after"])
    }

    func testCodeBlocks() {
        let long = "let path = \"" + String(repeating: "x", count: 300) + "\""
        XCTAssertEqual(outline("```swift\n\(long)\n\n  | a | b |\n```\nafter"), ["code \(long)\n\n  | a | b |", "p after"])
        XCTAssertEqual(outline("    four *spaces*"), ["code four *spaces*"])
        XCTAssertEqual(outline("- a\n\n  ```\n  b\n  ```"), ["- p a", "  code b"])
    }

    func testRules() {
        XCTAssertEqual(outline("a\n\n---\n\nb\n\n***"), ["p a", "---", "p b", "---"])
    }

    /// Links open only on http(s), and an image is its description, as in the web UI.
    func testLinksAndImages() {
        XCTAssertEqual(outline("[a **b**](https://e.com/x) https://e.com/y. www.e.com <https://z.com>"),
                       ["p <https://e.com/x>a </a><https://e.com/x><b>b</b></a> <https://e.com/y>https://e.com/y</a>. <http://www.e.com>www.e.com</a> <https://z.com>https://z.com</a>"])
        XCTAssertEqual(outline("[r][1]\n\n[1]: https://r.com"), ["p <https://r.com>r</a>"])
        XCTAssertEqual(outline("[run](javascript:alert) [file](file:///etc/x) me@e.com"), ["p run file me@e.com"])
        XCTAssertEqual(outline("![A chart](https://e.com/x.png) ![](https://e.com/y.png)"), ["p A chart Image omitted"])
    }

    func testFootnotes() {
        XCTAssertEqual(outline("Text[^n] and [^missing].\n\n[^n]: The *note*."), ["p Text¹ and [^missing].", "---", "1. p The <i>note</i>."])
    }

    /// The same inputs and results as in apps/factory-ui/tests/message-markdown.test.tsx.
    func testTextThatLooksLikeHTMLStaysAsWritten() {
        for text in ["Use List<String> and Map<String, List<Int>> here", "List<Button> or Vec<u> or Box<T>", "Promise<void>",
                     "the text inside a <summary> disappears", "<summary>More</summary>", "<details><summary>More</summary>Hidden words</details>",
                     "an <unknown-thing> here", "<widget>hello</widget>", "<Button size=\"lg\">Save</Button>", "press <kbd>K</kbd> now",
                     "an <b>open tag", "<div>never closed", "ends in <div", "ends in <a href=\"x", "only </section> closes",
                     "a < b > c", "a<b>c", "if a <b and c> d", "1 <2 and 3> 2", "x <= y && y >= z",
                     "before <!-- a note --> after", "<!-- a note -->",
                     "<script>window.hit = 1</script>", "<img src=x onerror=\"window.hit = 1\">"] {
            XCTAssertEqual(outline(text), ["p " + text])
            XCTAssertEqual(Markdown.plain(text), text)
        }
        XCTAssertEqual(outline("<details>\n<summary>More</summary>\n\n**inside**\n\n</details>"),
                       ["p <details>\n<summary>More</summary>", "p <b>inside</b>", "p </details>"])
        XCTAssertEqual(outline("- **Vec<T>**\n- <summary>x</summary>"), ["- p <b>Vec<T></b>", "- p <summary>x</summary>"])
        XCTAssertEqual(outline("| Type |\n|---|\n| List<String> |"), ["| Type", "| List<String>"])
    }

    func testBrBreaksTheLine() {
        XCTAssertEqual(outline("one<br>two<br/>three<BR />four"), ["p one\ntwo\nthree\nfour"])
        XCTAssertEqual(outline("| a |\n|---|\n| 1<br>2 |"), ["| a", "| 1\n2"])
        XCTAssertEqual(outline("<div>1<br>2</div>"), ["p <div>1\n2</div>"])
    }

    // MARK: Tables

    func testTableKeepsEveryCellAndItsFormatting() throws {
        let text = "Before\n\n| Project | Status | Total |\n| :--- | :---: | ---: |\n| **Alpha** | `ready` | 21 |\n| A \\| B | [details](https://example.com) | ~~7~~ |\n\nAfter"
        XCTAssertEqual(outline(text), ["p Before", "| Project | Status | Total", "| <b>Alpha</b> | `ready` | 21",
                                       "| A | B | <https://example.com>details</a> | <s>7</s>", "p After"])
        let t = try table(text)
        XCTAssertEqual(t.columns, [.leading, .center, .trailing])
        XCTAssertEqual(t.rows[1].map { String($0.characters) }, ["A | B", "details", "7"], "an escaped pipe stays in its cell")
        XCTAssertEqual(try table("| a |\n|---|\n| `x \\| y` |").rows, [[Markdown("`x | y`").text]], "in code too")
    }

    func testTableWithEmptyAndMissingCells() throws {
        let t = try table("| A | | C |\n|---|---|---|\n| 1 | | 3 |\n| | | |\n| only |\n| 1 | 2 | 3 | 4 |\n| | | last |")
        XCTAssertEqual(t.header.map { String($0.characters) }, ["A", "", "C"])
        XCTAssertEqual(t.rows.map { $0.map { String($0.characters) } },
                       [["1", "", "3"], ["", "", ""], ["only", "", ""], ["1", "2", "3"], ["", "", "last"]])
    }

    func testPipesThatAreNoTableStay() {
        XCTAssertEqual(outline("A | B\n1 | 2"), ["p A | B 1 | 2"])
        XCTAssertEqual(outline("```\n| A | B |\n|---|---|\n```"), ["code | A | B |\n|---|---|"])
        XCTAssertEqual(outline("A | B\n---|---\n1 | 2"), ["| A | B", "| 1 | 2"], "outer pipes are optional")
    }

    func testTableInAList() {
        XCTAssertEqual(outline("- a\n\n  | X | Y |\n  |---|---|\n  | 1 | 2 |"), ["- p a", "  | X | Y", "  | 1 | 2"])
    }

    // MARK: Column widths

    func testColumnsShareTheWidthByTheirText() {
        XCTAssertEqual(TableLayout.widths(ideal: [60, 90], least: [60, 80], in: 300), [60, 90], "text that fits isn't stretched")
        XCTAssertEqual(TableLayout.widths(ideal: [100, 900], least: [80, 80], in: 300), [80, 220])
        let shared = TableLayout.widths(ideal: [900, 60, 900], least: [84, 60, 150], in: 360)
        XCTAssertEqual(shared, [150, 60, 150], "the same text, the same width")
        let tight = TableLayout.widths(ideal: [100, 500, 500], least: [10, 150, 100], in: 300)
        XCTAssertLessThanOrEqual(tight.reduce(0, +), 300)
        XCTAssertGreaterThanOrEqual(tight[1], 150)
        XCTAssertEqual(TableLayout.widths(ideal: [500, 500], least: [200, 200], in: 300), [200, 200], "never narrower than reads well")
    }

    /// The owner's case: seven rows, two columns, long text. It fits a phone without a sideways scroll.
    @MainActor func testTheSevenRowTableFitsAPhone() throws {
        let text = try sample("table")
        let t = try table(text)
        XCTAssertEqual(t.header.map { String($0.characters) }, ["Task", "What it does"])
        XCTAssertEqual(t.rows.count, 7)
        XCTAssertEqual(marked(t.rows[1][1]), "Sends Safari users back to the page they started from after sign-in. The fix is in, and <b>the tests run now</b>")
        for width in [311.0, 376.0] {
            let size = height(text, width: width)
            XCTAssertLessThanOrEqual(size.width, width)
            XCTAssertGreaterThan(size.height, 500, "every row is drawn, wrapped")
        }
    }

    /// More columns than fit: the message keeps the screen's width and the table scrolls inside it.
    @MainActor func testAWideTableStaysInsideTheMessage() {
        let row = (1...9).map { "Value number \($0)" }
        let text = [row, row.map { _ in "---" }, row, row].map { "| " + $0.joined(separator: " | ") + " |" }.joined(separator: "\n")
        XCTAssertLessThanOrEqual(height(text, width: 311).width, 311)
        XCTAssertGreaterThan(height(text, width: 311).height, 80)
    }

    /// In a small note every block takes the note's font: smaller text around it makes all of it smaller.
    @MainActor func testSmallTextKeepsTheFontAroundIt() {
        for text in ["# Heading", "```\ncode\n```", "| A | B |\n|---|---|\n| 1 | 2 |", "- item", "words"] {
            func height(_ font: Font) -> CGFloat {
                UIHostingController(rootView: MarkdownView(text, small: true).font(font)).sizeThatFits(in: CGSize(width: 300, height: 1000)).height
            }
            XCTAssertLessThan(height(.caption2), height(.body), text)
        }
    }

    // MARK: A message still arriving

    /// Every beginning of both samples shows all the words so far, and never as a line of pipes.
    func testEveryBeginningOfAMessageShowsAllItsWords() throws {
        for name in ["table", "everything"] {
            let text = try sample(name)
            var before = 0
            for end in text.indices {
                let part = String(text[..<end])
                let blocks = Markdown(part).blocks
                let shown = Set(words(outline(blocks).joined(separator: " ")))
                // The last word may be half a tag, link or marker; every whole one is there.
                for word in words(plainWords(part)).dropLast() where !shown.contains(word) {
                    return XCTFail("\(name): “\(word)” is missing after …\(part.suffix(60))")
                }
                XCTAssertGreaterThanOrEqual(blocks.count, before - 1, "\(name): blocks go away after …\(part.suffix(60))")
                before = max(before, blocks.count)
                for case .paragraph(let p) in blocks where String(p.characters).hasPrefix("| ") {
                    let raw = String(p.characters)
                    XCTAssertLessThan(raw.count, 4, "\(name): raw table text: \(raw)")
                }
            }
        }
    }

    /// Earlier blocks don't change while later ones arrive, so nothing above the last block moves.
    func testOnlyTheEndOfAGrowingMessageChanges() throws {
        for name in ["table", "everything"] {
            let text = try sample(name)
            var last: [Block] = []
            for end in text.indices {
                let blocks = Markdown(String(text[..<end])).blocks
                // The footnote's own rule and list come after everything else.
                let settled = min(last.count, blocks.count) - 1
                if settled > 0, name == "table" || !text[..<end].contains("[^1]") {
                    XCTAssertEqual(Array(blocks.prefix(settled)), Array(last.prefix(settled)), "\(name) at …\(text[..<end].suffix(40))")
                }
                last = blocks
            }
        }
    }

    /// The message never gets much shorter as it grows: at most the line that turns into something else.
    @MainActor func testAGrowingTableDoesNotJump() throws {
        let text = try sample("table")
        var tallest: CGFloat = 0
        for end in stride(from: 0, to: text.count, by: 7) {
            let now = height(String(text.prefix(end)), width: 311).height
            XCTAssertGreaterThan(now, tallest - 30, "at …\(text.prefix(end).suffix(40))")
            tallest = max(tallest, now)
        }
    }

    func testUnfinishedAndInvalidTextStaysReadable() {
        XCTAssertEqual(outline("| Task | What it d"), ["| Task | What it d"])
        XCTAssertEqual(outline("Intro\n\n| Task | What it does |\n|--"), ["p Intro", "| Task | What it does"])
        XCTAssertEqual(outline("| Task | What it does |\n|:--|--:|\n| a"), ["| Task | What it does", "| a | "])
        XCTAssertEqual(try table("| A | B |\n|:-:|--:|").columns, [.center, .trailing])
        XCTAssertEqual(outline("```sh\nls\n| a | b |"), ["code ls\n| a | b |"], "a code block that is still open")
        XCTAssertEqual(outline("para\n-"), ["p para"], "a list about to start is no heading")
        XCTAssertEqual(outline("**bold that never ends and `code"), ["p **bold that never ends and `code"])
        XCTAssertEqual(outline("[link](https://e.com"), ["p [link](<https://e.com>https://e.com</a>"])
        XCTAssertEqual(outline("|"), ["p |"])
        XCTAssertEqual(outline("| |"), ["p | |"])
        for text in ["<!-- only a comment -->", "[1]: https://e.com", "<div></div>", "\u{0}", "​"] {
            XCTAssertFalse(Markdown(text).blocks.isEmpty, "\(text) shows something")
        }
        XCTAssertEqual(Markdown(" \n ").blocks, [])
    }

    // MARK: One line

    func testOneLine() {
        XCTAssertEqual(marked(Markdown.line("**Open** the `chat`:\n\n- first\n- [x] second\n\n1. third")), "<b>Open</b> the `chat`: • first ☑ second 1. third")
        XCTAssertEqual(Markdown.plain("Merge **#12** into `dev`"), "Merge #12 into dev")
        XCTAssertEqual(Markdown.plain("| A | B |\n|---|---|\n| 1 | 2 |"), "A | B 1 | 2")
    }

    /// The agent's reason is Markdown; the name of the tool it asks for is shown exactly.
    func testApprovalHeadingShowsAToolExactly() throws {
        func approval(_ extra: String) throws -> PendingApproval {
            let json = try JSONValue.decode(Data("{\"id\":\"a\",\"sessionId\":\"s\",\"worker\":\"w\",\"tool\":\"__init__\"\(extra)}".utf8))
            return try XCTUnwrap(PendingApproval(json: json))
        }
        XCTAssertEqual(String(try approval("").heading.characters), "__init__")
        XCTAssertEqual(String(try approval(",\"intent\":\"Publish **docs**\"").heading.characters), "Publish docs")
    }

    // MARK: Speed

    func testALongMessageIsReadOnce() throws {
        let text = String(repeating: try sample("everything") + "\n\n", count: 40)
        let first = ContinuousClock().measure { _ = Markdown.of(text) }
        let again = ContinuousClock().measure { for _ in 0..<100 { _ = Markdown.of(text) } }
        XCTAssertLessThan(first, .seconds(1))
        XCTAssertLessThan(again, first * 10, "100 more reads come from the cache")
    }

    // MARK: Helpers

    @MainActor private func height(_ text: String, width: CGFloat) -> CGSize {
        UIHostingController(rootView: MarkdownView(text)).sizeThatFits(in: CGSize(width: width, height: .greatestFiniteMagnitude))
    }

    private func words(_ s: String) -> [String] { s.split { !$0.isLetter && !$0.isNumber }.map(String.init) }

    /// The source without what only marks it up: a fence's language, link targets, footnote names and numbers of lists.
    private func plainWords(_ s: String) -> String {
        s.replacing(/```\w*/, with: "").replacing(/\]\([^)\s]*\)?/, with: "]").replacing(/\[\^\w*\]?:?/, with: "")
            .replacing(/(?m)^\s*(\d+\.|- \[.?\]?)/, with: "")
    }
}

private extension Markdown {
    var text: AttributedString { if case .paragraph(let t) = blocks.first { t } else { AttributedString() } }
}
