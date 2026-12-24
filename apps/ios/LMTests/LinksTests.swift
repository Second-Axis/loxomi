import SwiftUI
import XCTest
@testable import LM

/// Links to chats and tasks in an agent's text (task 645). The host makes them: packages/core/src/links.ts. The web app
/// has the same rules: apps/factory-ui/lib/links.ts.
@MainActor final class LinksTests: XCTestCase {
    private let names = ["01ABC": "Fix the login page"]

    private func shown(_ text: AttributedString) -> [String] {
        text.runs[\.link].map { link, range in (link.map { "<\($0.absoluteString)>" } ?? "") + String(text[range].characters) }
    }
    private func line(_ text: String, live: Bool = true) -> [String] { shown(Markdown.line(text, names: names, live: live)) }

    func testALinkShowsTheAppsOwnName() {
        XCTAssertEqual(line("Go to [docs **now**](lm:chat/01ABC), please."), ["Go to ", "<lm:chat/01ABC>Fix the login page", ", please."])
        XCTAssertEqual(line("[Task #1](lm:task/9)"), ["<lm:task/9>Task #9"], "a task's name is its number")
        XCTAssertEqual(line("**[x](lm:chat/01ABC)**"), ["<lm:chat/01ABC>Fix the login page"])
        XCTAssertEqual(Markdown.line("**[x](lm:chat/01ABC)**", names: names, live: true).runs.first?.inlinePresentationIntent, .stronglyEmphasized)
        XCTAssertEqual(line("<lm:chat/01ABC> [x](&#108;m:chat/01ABC)"), ["<lm:chat/01ABC>Fix the login page", " ", "<lm:chat/01ABC>Fix the login page"],
                       "every way to write one is named")
    }

    func testAChatThatIsNotThereKeepsTheAgentsWords() {
        XCTAssertEqual(line("Ask [Old job](lm:chat/01GONE)"), ["Ask ", "<lm:chat/01GONE>Old job"])
    }

    func testOnlyTheTwoFormsAreLinks() {
        for bad in ["lm:chat/", "lm:chat/a/b", "lm:chat/a?x=1", "lm:task/x", "lm:task/0", "lm:run/1", "LM:chat/a", "javascript:alert(1)", "lm:chat/" + String(repeating: "a", count: 81)] {
            XCTAssertEqual(line("[words](\(bad))"), ["words"], bad)
        }
        XCTAssertEqual(line("`[x](lm:chat/01ABC)`"), ["[x](lm:chat/01ABC)"], "code stays as it is")
        XCTAssertEqual(line("[x](https://example.com)"), ["<https://example.com>x"])
    }

    func testEveryPieceOfMarkdownNamesItsLinks() {
        let link = "[x](lm:chat/01ABC)"
        let md = Markdown("# \(link)\n\n> \(link)\n\n- a\n  - \(link)\n\n| \(link) |\n|---|\n| \(link) |").placed(names)
        var found: [String] = []
        func walk(_ blocks: [Markdown.Block]) {
            for b in blocks {
                switch b {
                case .paragraph(let t), .heading(_, let t): found += shown(t).filter { $0.hasPrefix("<") }
                case .quote(let b): walk(b)
                case .list(let l): l.items.forEach { walk($0.blocks) }
                case .table(let t): (t.header + t.rows.flatMap { $0 }).forEach { found += shown($0) }
                case .code, .rule: break
                }
            }
        }
        walk(md.blocks)
        XCTAssertEqual(found, Array(repeating: "<lm:chat/01ABC>Fix the login page", count: 5))
        XCTAssertEqual(Markdown.of("# \(link)").placed(["01ABC": "New title"]).placed(names), Markdown("# \(link)").placed(["01ABC": "New title"]).placed(names),
                       "a new title shows for text that was read before")
        XCTAssertEqual(shown(Markdown.line(link, names: ["01ABC": "New title"], live: true)), ["<lm:chat/01ABC>New title"])
    }

    func testARowThatIsAButtonShowsNamesWithoutLinks() {
        XCTAssertEqual(String(Markdown.line("Ask [x](lm:chat/01ABC) or [Old](lm:chat/2)", names: names).characters), "Ask Fix the login page or Old")
        XCTAssertNil(Markdown.line("[x](lm:chat/01ABC)", names: names).runs.first?.link)
        XCTAssertEqual(Markdown.linkedChats("[a](lm:chat/2) [b](lm:chat/01ABC) [c](lm:chat/2) [d](lm:task/3)"), ["2", "01ABC"])
        XCTAssertEqual(Markdown.plain("Ask [x](lm:chat/01ABC)?", names: names), "Ask Fix the login page?")
    }

    func testAQuestionStaysAsWrittenExceptItsLinks() {
        XCTAssertEqual(shown(AttributedString(written: "Is **v1** ok,\nor ask [x\\_y](lm:chat/01ABC) [z](https://a.b)?").placed(names)),
                       ["Is **v1** ok,\nor ask ", "<lm:chat/01ABC>Fix the login page", " [z](https://a.b)?"])
        XCTAssertEqual(shown(AttributedString(written: "Ship it?")), ["Ship it?"])
    }

    func testASentenceKeepsItsLinkWhole() {
        XCTAssertEqual(Plain.firstSentence("Ask [Fix v1.2. Now\\_](lm:chat/a) *today*. More."), "Ask [Fix v1.2. Now\\_](lm:chat/a) *today*.")
        XCTAssertEqual(Plain.firstSentence(String(repeating: "x", count: 230) + " [Fix it](lm:chat/a) y"), String(repeating: "x", count: 230))
        XCTAssertEqual(Plain.firstSentence("Is it \"v1.3.\"? Yes."), "Is it \"v1.3.\"?")
        XCTAssertEqual(Plain.firstSentence("no end " + String(repeating: "y", count: 300)).count, 240)
        let start = ContinuousClock.now
        _ = Plain.firstSentence("](lm:" + String(repeating: "[", count: 50_000))
        _ = Plain.firstSentence(String(repeating: "[a](lm:chat/", count: 2000))
        XCTAssertLessThan(ContinuousClock.now - start, .seconds(3), "a hostile text is read quickly")
    }

    func testAnAgentIsNamedAsTheListNamesIt() throws {
        func worker(_ name: String, _ description: String, general: Bool) throws -> Worker {
            try XCTUnwrap(Worker(json: .object(["name": .string(name), "agentId": .string("S-" + name), "description": .string(description), "general": .bool(general)])))
        }
        let directory = try Directory(sessions: [], workers: [worker("orchestrator", "Coordinates", general: false), worker("worker-8b1c", "Fix the login page", general: true),
                                                              worker("docs", "Writes the docs", general: false)])
        XCTAssertEqual(directory.workers.map(\.title), ["Orchestrator", "Fix the login page", "docs"])
        XCTAssertEqual(directory.title(ofChat: "S-worker-8b1c"), "Fix the login page")
        XCTAssertEqual(directory.title(ofChat: "01KXXXXXXX12345678"), "Session 12345678")
    }

    func testAChatOpensOverWhatWasOpen() {
        let app = AppModel()
        app.route = .chat("a")
        app.push(chat: "a")
        XCTAssertEqual(app.path, [], "the open chat isn't opened again")
        app.push(chat: "b")
        XCTAssertEqual(app.shown, .chat("b"))
        app.path.removeLast()
        XCTAssertEqual(app.shown, .chat("a"))
        app.route = .board
        app.path = [.task(4)]
        XCTAssertEqual(app.shown, .board)
        app.push(chat: "b")
        XCTAssertEqual(app.shown, .chat("b"))
        app.route = .board
        XCTAssertEqual(app.path, [], "a choice in the list closes what was over it")
    }
}

/// Counts the open event streams.
private final class StreamHost: OpsTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    var open: Int { lock.withLock { count } }
    func post(_ body: JSONValue, progress: (@Sendable (Double) -> Void)?) async throws -> JSONValue { ["role": "owner"] }
    func lines(_ body: JSONValue) -> AsyncThrowingStream<String, Error> {
        AsyncThrowingStream { stream in
            lock.withLock { count += 1 }
            stream.onTermination = { [self] _ in lock.withLock { count -= 1 } }
        }
    }
}

@MainActor
final class ChatScreensTests: XCTestCase {
    func testAChatStaysConnectedWhenOneScreenOfItReplacesAnother() async throws {
        let host = StreamHost()
        let chat = ChatModel(ref: ProjectRef(machine: "local", project: "p"), session: "s1", client: OpsClient(transport: host, gateway: "g"))
        func settles(at n: Int) async throws {
            for _ in 0..<100 where host.open != n { try await Task.sleep(for: .milliseconds(20)) }
            try await Task.sleep(for: .milliseconds(100))
            XCTAssertEqual(host.open, n)
        }
        let old = Task { await chat.follow() }, new = Task { await chat.follow() }
        try await settles(at: 1)
        old.cancel()
        await old.value
        try await settles(at: 1)
        new.cancel()
        await new.value
        try await settles(at: 0)
    }
}
