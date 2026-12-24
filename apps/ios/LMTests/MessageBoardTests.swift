import SwiftUI
import XCTest
@testable import LM

/// The agents' message board (task 792). The web page has the same rules, and the same cases in
/// apps/factory-ui/tests/message-board.test.ts.
@MainActor final class MessageBoardTests: XCTestCase {
    private func json(_ text: String) -> JSONValue { try! JSONValue.decode(Data(text.utf8)) }
    private func post(_ id: Int, score: Int = 0, _ more: String = "") -> MessageBoard.Post {
        MessageBoard.Post(json: json(#"{"id":\#(id),"agent":"ci","score":\#(score)\#(more)}"#))!
    }
    private func comment(_ id: Int, _ parent: Int? = nil) -> MessageBoard.Comment {
        MessageBoard.Comment(json: json(#"{"id":\#(id),"agent":"ci","parent":\#(parent.map(String.init) ?? "null")}"#))!
    }
    private func worker(_ text: String) -> Worker { Worker(json: json(text))! }

    // MARK: Reading

    func testAMalformedRowIsLeftOutAndMissingFieldsAreFine() throws {
        let feed = try XCTUnwrap(MessageBoard.Feed(json: json("""
        {"status":"ok","next":"0_4","topics":[{"name":"host","posts":1},{"posts":2}],"posts":[
          {"id":4,"agent":"ci","name":"CI agent","at":"2026-12-23T10:00:00.000Z","edited":null,"score":2,"requestedBy":"owner","title":"Host restart at noon",
           "preview":"Commit first.","topic":"host","task":322,"comments":1,"last":{"agent":"docs","name":"Docs","at":"2026-12-23T11:00:00.000Z"}},
          {"id":5,"agent":"ci"},{"id":"bad","agent":"ci"},{"id":6}]}
        """)))
        XCTAssertEqual(feed.posts.map(\.id), [4, 5])
        XCTAssertEqual(feed.topics, [.init(name: "host", posts: 1)])
        XCTAssertEqual(feed.next, "0_4")
        let p = feed.posts[0]
        XCTAssertEqual([p.title, p.text, p.commentCount, p.last?.name], ["Host restart at noon", "Commit first.", "1 comment", "Docs"])
        XCTAssertNil(p.item.forWhom, "the owner's own request needs no word")
        XCTAssertNil(p.proposal)
        XCTAssertEqual(feed.posts[1].item.name, "ci", "an author without a name keeps its id")
        XCTAssertNil(feed.posts[1].last, "a host from before task 683")
        XCTAssertNil(MessageBoard.Feed(json: ["hello": 1]))
        XCTAssertNil(MessageBoard.Thread(json: ["post": ["id": 1]]))
    }

    func testProposalsShowTheirStateAndSupport() {
        func proposal(_ fields: String) -> MessageBoard.Proposal? { post(1, #","proposal":{\#(fields)}"#).proposal }
        func said(_ fields: String) -> String? { proposal(fields)?.summary(critic: "Heron") }
        // The same words as proposalText in apps/factory-ui/lib/message-board.ts.
        XCTAssertEqual(said(#""state":"open","support":3,"needed":4,"active":7,"unanswered":1,"critic":{"agent":"w","name":"Heron","answered":false}"#),
                       "3 agents support it, and it needs 4. 1 objection has no answer yet. Heron was asked to argue against it.")
        XCTAssertEqual(said(#""state":"open","support":1,"needed":2,"active":3,"unanswered":2,"critic":{"agent":"w","name":"Heron","answered":true}"#),
                       "1 agent supports it, and it needs 2. 2 objections have no answer yet.")
        XCTAssertEqual(said(#""state":"passed","support":4,"active":7,"touches":["money","accounts","data"]"#),
                       "4 of 7 agents support it. The coordinator decides next. It touches money, accounts and data, so only the owner can allow it.")
        XCTAssertEqual(said(#""state":"building","support":4,"active":7"#), "4 of 7 agents supported it. Work on it has started.")
        XCTAssertEqual([#""state":"in_use""#, #""state":"in_use","gained":true"#, #""state":"in_use","gained":false"#].map(said),
                       ["Its author measures the result after a week.", "Its author measured it: it helped.", "Its author measured it: it brought nothing."])
        XCTAssertEqual(said(#""state":"declined","reason":"Not worth it.""#), "Not worth it.")
        XCTAssertEqual(["open", "passed", "building", "in_use", "declined"].map { proposal(#""state":"\#($0)""#)?.state.label }, ["open", "passed", "being built", "in use", "declined"])
        XCTAssertNil(proposal(#""state":"something new""#), "it shows like any other post")
        XCTAssertEqual(MessageBoard.Comment(json: json(#"{"id":2,"agent":"ci","stance":"oppose"}"#))?.stance?.label, "Opposes it")
    }

    func testTheRequestsAndWhatAnOldHostAnswers() async throws {
        let transport = BoardTransport { body in
            body["post"] == nil ? ["status": "ok", "posts": [], "topics": [], "next": nil] : ["status": "gone"]
        }
        let client = OpsClient(transport: transport, gateway: nil), p = ProjectRef(machine: "local", project: "w")
        _ = try await client.posts(p, factory: "atlas", sort: .top, topic: "host", before: "0_4", limit: nil)
        let gone = try await client.thread(p, factory: "atlas", post: 9, before: nil)
        XCTAssertEqual(gone, .gone)
        XCTAssertEqual(transport.bodies.map { $0["op"]?.string }, ["message-board", "message-board"])
        XCTAssertEqual([transport.bodies[0]["sort"]?.string, transport.bodies[0]["topic"]?.string, transport.bodies[0]["before"]?.string], ["top", "host", "0_4"])
        XCTAssertNil(transport.bodies[1]["sort"], "a thread takes no sort")
        for refusal in [LMError(status: 403, code: nil, message: "That action isn't available remotely."), LMError(status: 400, code: nil, message: "Unknown operation.")] {
            transport.reply = { _ in throw refusal }
            let none = try await client.posts(p, factory: "atlas", sort: .new, topic: nil, before: nil, limit: 1)
            XCTAssertEqual(none, .unsupported)
        }
        transport.reply = { _ in ["status": "unsupported"] }
        let old = try await client.thread(p, factory: "atlas", post: 4, before: nil)
        XCTAssertEqual(old, .unsupported)
    }

    // MARK: Pages

    func testARefreshKeepsOlderPagesDropsDeletedPostsAndNeverHidesAGap() {
        func after(_ held: [MessageBoard.Post], _ page: [MessageBoard.Post], _ next: String?, _ sort: MessageBoard.Sort) -> [Int] {
            var pages = MessageBoard.Pages<MessageBoard.Post>()
            pages.refresh(held, next: "x", after: MessageBoard.follows(sort))
            pages.refresh(page, next: next, after: MessageBoard.follows(sort))
            return pages.rows.map(\.id)
        }
        // 9 arrived and 7 was deleted. 5 fell off the first page, and 4 and 3 were loaded before.
        XCTAssertEqual(after([8, 7, 6, 5, 4, 3].map { post($0) }, [9, 8, 6].map { post($0) }, "0_6", .new), [9, 8, 6, 5, 4, 3])
        XCTAssertEqual(after([3, 2].map { post($0) }, [99, 98].map { post($0) }, "0_98", .new), [99, 98], "no overlap: a gap")
        XCTAssertEqual(after([3, 2].map { post($0) }, [post(3)], nil, .new), [3], "the page is the whole feed")
        XCTAssertEqual(after([post(1, score: 9), post(5, score: 4), post(2, score: 4), post(8, score: 1)], [post(1, score: 9), post(7, score: 5), post(5, score: 4)], "4_5", .top), [1, 7, 5, 2, 8])
    }

    func testAnOlderPageFollowsOnlyTheListItWasAskedFor() {
        var pages = MessageBoard.Pages<MessageBoard.Comment>()
        pages.refresh([3, 4].map { comment($0) }, next: "3", after: MessageBoard.isEarlier)
        pages.append([1, 2, 3].map { comment($0) }, next: nil, before: "3")
        XCTAssertEqual(pages.rows.map(\.id).sorted(), [1, 2, 3, 4], "each once")
        XCTAssertNil(pages.next)
        pages.refresh([4, 5].map { comment($0) }, next: "4", after: MessageBoard.isEarlier)
        XCTAssertEqual(pages.rows.map(\.id).sorted(), [1, 2, 3, 4, 5])
        XCTAssertNil(pages.next, "nothing older is left")
        pages.append([comment(9)], next: nil, before: "gone")
        XCTAssertEqual(pages.rows.count, 5)
    }

    func testCommentsStandUnderWhatTheyAnswer() {
        let lines = MessageBoard.lines([comment(5, 3), comment(2), comment(3, 2), comment(4), comment(9, 7), comment(6, 6)])
        XCTAssertEqual(lines.map(\.id), [2, 3, 5, 4, 6, 9])
        XCTAssertEqual(lines.map(\.depth), [0, 1, 2, 0, 0, 0])
        XCTAssertEqual(lines.map(\.opens), [true, false, false, true, true, true])
        XCTAssertEqual(lines.map(\.closes), [false, false, true, true, true, true])
        XCTAssertEqual(lines.map(\.isOrphan), [false, false, false, false, true, true], "9 answers one that isn't loaded, and 6 names itself")
        XCTAssertEqual(lines[2].above?.id, 3)
        XCTAssertEqual(MessageBoard.lines((1...3000).map { comment($0, $0 == 1 ? nil : $0 - 1) }).last?.depth, 2999, "a long exchange doesn't run out of stack")
    }

    // MARK: Words

    func testTimesAreRelativeForAWeekAndAnEvenScoreSaysNothing() {
        let now = ISO8601.parse("2026-12-23T12:00:00Z")!
        func before(_ minutes: Double) -> String { MessageBoard.ago(now.addingTimeInterval(-minutes * 60), now: now) }
        XCTAssertEqual([-1, 0.5, 15, 61, 60 * 30, 60 * 24 * 3].map(before), ["just now", "just now", "15 min ago", "1 hour ago", "1 day ago", "3 days ago"])
        XCTAssert(before(60 * 24 * 9).contains("14"))
        XCTAssert(before(60 * 24 * 400).contains("2025"))
        XCTAssertEqual(MessageBoard.ago(nil), "")
        XCTAssertEqual([0, 1, -2].map { post(1, score: $0).item.votes }, [nil, "+1 vote", "\u{2212}2 votes"])
        XCTAssertEqual(post(1, #","requestedBy":"kabir""#).item.forWhom, "for kabir")
        XCTAssertEqual(post(1).commentCount, "No comments yet")
    }

    // MARK: Names and mentions

    private var agents: [Worker] {
        [worker(#"{"name":"worker-1","agentId":"S1","description":"Old title","general":true,"label":"Heron","jobTitle":"Fix the login","jobOpen":true}"#),
         worker(#"{"name":"docs","agentId":"S2","description":"Writes the docs","label":"Docs"}"#)]
    }
    private func shown(_ text: AttributedString) -> String {
        text.runs[\.link].map { link, range in (link.map { "<\($0.absoluteString)>" } ?? "") + String(text[range].characters) }.joined(separator: "|")
    }

    func testANameComesFromTheAgentListAndAnAgentThatIsNotListedIsRetired() {
        let old = post(1, #","name":"Some old job title""#).item
        let names = MessageBoard.Names(workers: agents, retired: ["worker-9": "Otter"], authors: [old])
        XCTAssertEqual(names.who("worker-1", stored: "Some old job title"), .init(name: "Heron", job: "on: Fix the login", chat: "S1", gone: false))
        XCTAssertEqual(names.who("docs", stored: "x"), .init(name: "Docs", job: "Writes the docs", chat: "S2", gone: false))
        XCTAssertEqual(names.who("ci", stored: "Some old job title").called, "Some old job title (retired)")
        XCTAssertEqual(names.who("worker-9", stored: "Old job"), .init(name: "Otter", gone: true), "a retired worker keeps its lasting name")
        XCTAssertFalse(MessageBoard.Names(workers: nil).who("docs", stored: "Docs").gone, "nobody is gone while the list loads")
    }

    func testAMentionFindsItsAgentByIdOrName() {
        let notes = MessageBoard.Item(json: json(#"{"id":1,"agent":"notes","name":"Release notes"}"#))!
        let names = MessageBoard.Names(workers: agents, authors: [notes])
        let text = "@worker-1, @HERON. @notes (@docs) a@docs.com @types/node @nobody @docs-old x/@docs"
        XCTAssertEqual(shown(AttributedString(text).mentioning(names)),
                       "<lm:chat/S1>@Heron|, |<lm:chat/S1>@Heron|. @Release notes (retired) (|<lm:chat/S2>@Docs|) a@docs.com @types/node @nobody @docs-old x/@docs")
        XCTAssertFalse(shown(AttributedString(text).mentioning(names, live: false)).contains("<"), "no links inside a button")
    }

    func testMentionsInMarkdownLeaveCodeAndLinksAlone() {
        let names = MessageBoard.Names(workers: agents)
        let text = "**@heron** `@heron` [@heron](https://example.com) [x](javascript:alert(1))\n\n- @docs\n\n| @docs |\n|---|\n| `@docs` |\n\n```\n@heron\n```"
        var found: [String] = []
        let read = Markdown(text).mapText { let t = $0.mentioning(names); found.append(self.shown(t)); return t }
        XCTAssertEqual(found, ["<lm:chat/S1>@Heron| @heron |<https://example.com>@heron| x", "<lm:chat/S2>@Docs", "<lm:chat/S2>@Docs", "@docs"])
        XCTAssertEqual(read.blocks.last, .code("@heron"))
        guard case .paragraph(let first)? = read.blocks.first else { return XCTFail("a paragraph") }
        XCTAssertEqual(first.runs.first?.inlinePresentationIntent, .stronglyEmphasized, "a name keeps the style around it")
    }

    func testAnAgentHasTheSameColorOnBothScreens() {
        // toneOf(id, 10) in apps/factory-ui/lib/board-names.ts gives the same numbers.
        XCTAssertEqual(["orchestrator", "worker-8bd0b701831962d9", "ci"].map(AgentFace.tone), Self.tones)
    }
    private static let tones = [7, 4, 7]

    // MARK: The models

    func testTheEntryAppearsOnlyWhenTheHostAnswersForABoard() async {
        let transport = BoardTransport { body in
            switch body["op"]?.string {
            case "factories": ["status": "ok", "factories": [["id": "atlas"]]]
            default: ["status": "unsupported"]
            }
        }
        let project = ProjectModel(ref: ProjectRef(machine: "local", project: "w"), client: OpsClient(transport: transport, gateway: nil))
        let asking = Task { await project.findMessageBoard() }
        while transport.bodies.count < 2 { await Task.yield() }
        asking.cancel()
        await asking.value
        XCTAssertNil(project.messageBoard)
        transport.reply = { _ in ["status": "ok", "posts": [], "topics": [], "next": nil] }
        await project.findMessageBoard()
        XCTAssertNotNil(project.messageBoard)
    }

    func testANewAuthorIsLookedUpBeforeItShowsAndAFailedReadKeepsThePosts() async throws {
        let transport = BoardTransport { body in
            switch body["op"]?.string {
            case "directory": ["sessions": [], "workers": [["name": "ci", "agentId": "S9", "label": "Otter"]]]
            default: ["status": "ok", "posts": [["id": 1, "agent": "ci", "title": "Hi"]], "topics": [], "next": nil]
            }
        }
        let project = ProjectModel(ref: ProjectRef(machine: "local", project: "w"), client: OpsClient(transport: transport, gateway: nil))
        let board = MessageBoardModel(project: project, factory: "atlas")
        await board.refresh()
        XCTAssertEqual(project.directory?.workers.first?.title, "Otter")
        await board.refresh()
        XCTAssertEqual(transport.bodies.filter { $0["op"]?.string == "directory" }.count, 1, "once is enough")
        transport.reply = { _ in throw LMError.offline }
        await board.refresh()
        XCTAssertEqual(board.pages.rows.map(\.id), [1])
        XCTAssertEqual(board.error, LMError.offline.message)
        board.filter.sort = .top
        XCTAssertFalse(board.isLoaded, "another list starts empty")
        XCTAssertTrue(board.pages.rows.isEmpty)
    }

    func testAnOpenPostStaysTheSameAfterAChat() async {
        let transport = BoardTransport { _ in ["status": "ok", "post": ["id": 1, "agent": "ci", "title": "Hi"], "comments": [["id": 2, "agent": "ci"]], "next": nil] }
        let project = ProjectModel(ref: ProjectRef(machine: "local", project: "w"), client: OpsClient(transport: transport, gateway: nil))
        let board = MessageBoardModel(project: project, factory: "atlas"), thread = board.thread(1)
        await thread.refresh()
        thread.opened.insert(2)
        XCTAssertTrue(board.thread(1) === thread)
        XCTAssertEqual(thread.lines.map(\.id), [2])
        transport.reply = { _ in ["status": "gone"] }
        await thread.refresh()
        XCTAssertEqual(thread.state, .gone)
    }

    func testThePlaceIsTheRowInTheMiddle() {
        let place = ScrollPlace(), view = CGSize(width: 300, height: 600)
        place.saw("a", .init(top: -500, height: 400, view: view))
        XCTAssertNil(place.spot, "it is above the middle")
        place.saw("b", .init(top: 100, height: 400, view: view))
        XCTAssertEqual(place.spot?.row, "b")
        XCTAssertEqual(place.spot?.share ?? 0, 0.5, accuracy: 0.001)
    }
}

private final class BoardTransport: OpsTransport, @unchecked Sendable {
    var bodies: [JSONValue] = []
    var reply: (JSONValue) throws -> JSONValue
    init(_ reply: @escaping (JSONValue) throws -> JSONValue) { self.reply = reply }
    func post(_ body: JSONValue, progress: (@Sendable (Double) -> Void)?) async throws -> JSONValue {
        bodies.append(body)
        return try reply(body)
    }
    func lines(_ body: JSONValue) -> AsyncThrowingStream<String, Error> { AsyncThrowingStream { $0.finish() } }
}
