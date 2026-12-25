import XCTest
@testable import LM

private func json(_ text: String) -> JSONValue { try! JSONValue.decode(Data(text.utf8)) }
private let askID = "01JFTESTASK000000000000376"
private func question(_ change: String = "", worker: String = "hosting", id: String = askID) -> String {
    #"{"id":"\#(id)","task":376,"kind":"step","worker":"\#(worker)","by":{"kind":"agent","id":"hosting"},"action":"Publish the Mac app.","changes":"Anyone can download it.","canUndo":false,"answers":["Approve","Deny"],"at":"2026-12-23T10:00:00.000Z","state":"open"\#(change)}"#
}
private func task(_ more: String) -> TaskSummary {
    TaskSummary(json: json(#"{"id":376,"revision":3,"title":"Publish","assignee":"hosting","status":"blocked","needsOwner":true\#(more)}"#))!
}

final class OwnerAskTests: XCTestCase {
    func testDecodesAWholeQuestionAndDropsAPartialOne() {
        let ask = OwnerAsk(json: json(question(#","startedBy":"kabir""#)))
        XCTAssertEqual(ask?.action, "Publish the Mac app.")
        XCTAssertEqual(ask?.answers, ["Approve", "Deny"])
        XCTAssertEqual(ask?.facts, "Can't be undone · Started by kabir")
        // A later key wins, so each of these replaces one good field.
        for bad in [#""action":"""#, #""changes":null"#, #""canUndo":"no""#, #""answers":["Approve"]"#, #""answers":["Approve","Yes"]"#,
                    #""answers":["Approve",1,"Deny"]"#, #""answers":["Publish","Deny"]"#, #""answers":["Deny","Approve"]"#, #""kind":"choice""#, #""id":"short""#, #""state":"answered""#, #""task":0"#] {
            let key = bad.split(separator: ":").first!
            let text = question().replacing(try! Regex(String(key) + #":("[^"]*"|\[[^\]]*\]|[a-z0-9]+)"#), with: bad, maxReplacements: 1)
            XCTAssertNil(OwnerAsk(json: json(text)), bad)
        }
        XCTAssertNil(OwnerAsk(json: nil))
    }

    func testAQuestionHasOnlyItsOwnAnswersAndOneThatComesBackSaysWhy() {
        let ask = OwnerAsk(json: json(#"{"id":"\#(askID)","task":376,"kind":"question","worker":"hosting","action":"Which licence?","answers":["MIT","Deny it"],"again":"Your answer \"chose: MIT\" never reached hosting.","state":"open"}"#))
        XCTAssertEqual(ask?.answers, ["MIT", "Deny it"])
        XCTAssertEqual(ask?.isStep, false)
        XCTAssertNil(ask?.changes)
        XCTAssertEqual(ask?.facts, "Your answer doesn't approve anything")
        XCTAssertEqual(ask?.again, "Your answer \"chose: MIT\" never reached hosting.")
        XCTAssertNil(OwnerAsk(json: json(question()))?.again)
    }

    func testATaskCarriesItsQuestion() {
        let t = task(#","ownerAsk":\#(question(worker: "release"))"#)
        XCTAssertEqual(t.ownerAsk?.id, askID)
        XCTAssertEqual(BoardModel.waitingAgent(t), "release", "the chat to open is the asking worker's")
        XCTAssertNil(task("").ownerAsk)
    }

    func testAWorkersChatHasItsOwnQuestionsAndTheReadersOrchestratorHasAll() {
        let asks = OwnerAsks.list(json(#"{"status":"ok","asks":[\#(question()),\#(question(worker: "docs", id: "01JFTESTASK000000000000377")),{"id":"x"}]}"#))
        XCTAssertEqual(asks.map(\.worker), ["hosting", "docs"])
        func shown(_ chat: String, you: String?) -> [String] {
            let rows = ["orchestrator", "orchestrator-kabir-singh", "docs", "builder"].map { #"{"agentId":"id-\#($0)","name":"\#($0)"\#($0 == you ? #","you":true"# : "")}"# }
            return OwnerAsks.shown(asks, in: "id-" + chat, Directory(json: json(#"{"workers":[\#(rows.joined(separator: ","))]}"#))).map(\.worker)
        }
        for you in ["orchestrator", nil] {
            XCTAssertEqual(shown("docs", you: you), ["docs"])
            XCTAssertEqual(shown("orchestrator", you: you), ["hosting", "docs"], "also on a host with one Orchestrator for everybody")
            XCTAssertEqual(shown("orchestrator-kabir-singh", you: you), [], "a teammate's chat isn't the owner's")
            XCTAssertEqual(shown("builder", you: you), [])
            XCTAssertEqual(shown("a-plain-session", you: you), [], "a plain session has none")
        }
        XCTAssertEqual(shown("orchestrator-kabir-singh", you: "orchestrator-kabir-singh"), ["hosting", "docs"], "a teammate has theirs in their own chat")
        XCTAssertEqual(shown("orchestrator", you: "orchestrator-kabir-singh"), [])
        XCTAssertEqual(OwnerAsks.shown(asks, in: "id-docs", nil), [])
        XCTAssertEqual(OwnerAsks.list(json(#"{"status":"unsupported","message":"old"}"#)), [])
    }

    func testTheTaskHistorySaysWhatBecameOfAQuestion() {
        func said(_ state: String) -> String { TaskActivity(json: json(#"{"id":1,"at":"","kind":"owner_ask","state":"\#(state)"}"#))!.summary }
        XCTAssertEqual(["open", "answered", "withdrawn", "closed"].map(said),
                       ["asked the owner", "answered the question", "took the question back", "closed the task with the question open"])
        func asked(_ who: String) -> String { TaskActivity(json: json(#"{"id":1,"at":"","kind":"owner_ask","state":"open","asked":"\#(who)"}"#))!.summary }
        XCTAssertEqual(["you", "Kabir Singh"].map(asked), ["asked you", "asked Kabir Singh"], "a question about a teammate's job went to them")
    }

    func testAToolCallThatWaitsShowsTheExactCallAndTakesOnlyApproveOrDeny() {
        let call = "cwd: /work/project\\n$ git push " + String(repeating: "x", count: 3000)
        let ask = OwnerAsk(json: json(question(#","action":"\#(call)","approval":{"tool":"claude.Bash"}"#).replacing(#""action":"Publish the Mac app.","#, with: "")))
        XCTAssertEqual(ask?.tool, "claude.Bash")
        XCTAssertEqual(ask?.action, call.replacing("\\n", with: "\n"), "nothing of the call is cut")
        XCTAssertEqual(ask?.facts, "", "nobody knows whether it can be undone")
        XCTAssertNil(OwnerAsk(json: json(question()))?.tool)
        func said(_ state: String) -> String {
            TaskActivity(json: json(#"{"id":1,"at":"","kind":"owner_ask","state":"\#(state)","approval":"claude.Bash"}"#))!.summary
        }
        XCTAssertEqual(["open", "answered", "closed"].map(said), ["asked for approval", "answered the approval", "closed the approval"])
    }

    /// The bodies the relay and the host receive.
    func testAnAnswerNamesItsQuestionAndARefusalFromAnOldRelaySaysWhereToAnswer() async throws {
        let transport = Recorded()
        let client = OpsClient(transport: transport, gateway: nil, fallbackProjects: [])
        let p = ProjectRef(machine: "local", project: "w"), ask = OwnerAsk(json: json(question()))!
        try await client.answer(p, factory: "atlas", ask: ask, .choice("Approve"))
        try await client.answer(p, factory: "atlas", ask: ask, .words("go ahead"))
        try await client.messageTask(p, factory: "atlas", id: 376, text: "hello", requestKey: "ios-1")
        let sent = transport.bodies
        XCTAssertEqual(sent.map { $0["op"]?.string }, ["task-answer", "task-answer", "task-message"])
        XCTAssertEqual(sent[0]["answer"]?.string, "Approve")
        XCTAssertNil(sent[0]["text"])
        XCTAssertEqual(sent[1]["text"]?.string, "go ahead")
        XCTAssertNil(sent[1]["answer"])
        for b in sent[..<2] { XCTAssertEqual(b["ask"]?.string, askID); XCTAssertEqual(b["id"]?.int, 376) }
        XCTAssertNil(sent[2]["kind"], "a note wakes nobody")

        transport.failure = LMError(status: 403, code: nil, message: "That action isn't available remotely.")
        let none = try await client.asks(p, factory: "atlas")
        XCTAssertEqual(none, [])
        do { try await client.answer(p, factory: "atlas", ask: ask, .choice("Approve")); XCTFail("not refused") }
        catch let e as LMError { XCTAssertEqual(e.message, OwnerAsks.unsupported) }
    }
}

final class Recorded: OpsTransport, @unchecked Sendable {
    var bodies: [JSONValue] = []
    var failure: LMError?
    /// By op. The others answer {}.
    var answers: [String: JSONValue] = [:]
    func post(_ body: JSONValue, progress: (@Sendable (Double) -> Void)?) async throws -> JSONValue {
        if let failure { throw failure }
        bodies.append(body)
        return body["op"]?.string.flatMap { answers[$0] } ?? [:]
    }
    func lines(_ body: JSONValue) -> AsyncThrowingStream<String, Error> { AsyncThrowingStream { $0.finish() } }
}
