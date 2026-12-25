import XCTest
@testable import LM

private func json(_ text: String) -> JSONValue { try! JSONValue.decode(Data(text.utf8)) }

/// What a card and a task's screen say (task 714). The host writes it, the app shows it as it is.
final class TaskMessageTests: XCTestCase {
    private func task(_ more: String) -> TaskSummary {
        TaskSummary(json: json(#"{"id":7,"status":"blocked","updatedAt":"2026-12-23T10:00:00.000Z"\#(more)}"#))!
    }

    func testShowsTheHostsWordsAsTheyAre() {
        let m = task(#","needsOwner":true,"message":{"state":"you","label":"Waiting for you","headline":"Heron needs you","text":"Open the email. Only you can.","line":"Open the email.","about":"Somebody hears about outages.","by":{"id":"w-1","name":"Heron"},"at":"2026-12-23T09:00:00.000Z","replyTo":{"id":"w-1","name":"Heron"}}"#).message
        XCTAssertEqual([m.label, m.headline, m.text, m.line, m.about], ["Waiting for you", "Heron needs you", "Open the email. Only you can.", "Open the email.", "Somebody hears about outages."])
        XCTAssertEqual(m.state, .you)
        XCTAssertEqual(m.by?.name, "Heron")
        XCTAssertEqual(m.replyTo?.id, "w-1")
        XCTAssertEqual(m.at, "2026-12-23T09:00:00.000Z")
        XCTAssertNil(m.reply)
        XCTAssertNil(m.action)
    }

    func testSaysWhatBecameOfAReplyAndKeepsTheAnswer() {
        func reply(_ state: String, _ more: String = "") -> TaskMessage.Reply? {
            task(#","message":{"state":"waiting","label":"","headline":"","text":"","act":"retry","reply":{"text":"Why?","at":"2026-12-23T10:00:00.000Z","to":{"id":"w-1","name":"Heron"},"state":"\#(state)"\#(more)}}"#).message.reply
        }
        XCTAssertEqual(reply("sent")?.line, "Sent to Heron.")
        XCTAssertEqual(reply("read")?.line, "Heron has read your reply.")
        let answered = reply("answered", #","answer":{"text":"Because it costs money.","by":{"id":"lead","name":"Orchestrator"},"at":"2026-12-23T10:01:00.000Z"}"#)
        XCTAssertNil(answered?.line)
        XCTAssertEqual(answered?.answer?.text, "Because it costs money.")
        XCTAssertEqual(answered?.answer?.by.name, "Orchestrator")
        XCTAssertNil(reply("answered")?.answer, "the agent answered by renewing its message")
        XCTAssertNil(reply("lost"))
    }

    /// A host from before these messages. An old note is never shown as the reason for the present state.
    func testAnOlderHostGetsOnlyWhatTheStatusSays() {
        func said(_ status: String, needs: Bool = false, _ more: String = "") -> [String] {
            let m = TaskSummary(json: json(#"{"id":7,"status":"\#(status)","needsOwner":\#(needs),"blocker":"Fix accepted from task 431."\#(more)}"#))!.message
            XCTAssertFalse((m.text + m.line).contains("431"))
            return [m.label, m.headline]
        }
        let nothing = "You don't need to do anything"
        XCTAssertEqual(said("queued"), ["Waiting for other work", nothing])
        XCTAssertEqual(said("in_progress"), ["Working", nothing])
        XCTAssertEqual(said("in_review"), ["Working", nothing])
        XCTAssertEqual(said("blocked"), ["Waiting for other work", nothing])
        XCTAssertEqual(said("paused"), ["Waiting for other work", nothing])
        XCTAssertEqual(said("done", needs: true), ["Done", nothing])
        XCTAssertEqual(said("cancelled"), ["Cancelled", nothing])
        XCTAssertEqual(said("blocked", needs: true), ["Waiting for you", "This needs you"])
        XCTAssertEqual(said("blocked", needs: true, #","caps":{"canEdit":false}"#), ["Waiting for the owner", "Waiting for the owner"], "a teammate isn't told that it waits for them")
        XCTAssertEqual(said("blocked", needs: true, #","caps":{"canEdit":true,"canResolve":false}"#), ["Waiting for the owner", "Waiting for the owner"], "also on a job of their own")
    }

    /// A stopped job of the owner's own waits for them although no agent set the flag.
    func testTheStateDecidesTheGroup() {
        let stopped = task(#","message":{"state":"you","label":"Waiting for you","headline":"This stopped and needs you","text":"Retry this.","act":"retry"}"#)
        XCTAssertFalse(stopped.needsOwner)
        XCTAssertEqual(BoardModel.needsYou([stopped]).map(\.id), [7])
        XCTAssertEqual(stopped.message.action, .retry)
        XCTAssertEqual(BoardModel.columns([stopped]).values.flatMap { $0 }.count, 0, "one card, never two")
    }

    func testAdoptIsSentAloneWithTheRevisionOnScreen() async throws {
        let transport = Recorded()
        try await OpsClient(transport: transport, gateway: nil, fallbackProjects: [])
            .adoptTask(ProjectRef(machine: "local", project: "w"), factory: "atlas", id: 7, revision: 3)
        let sent = transport.bodies
        XCTAssertEqual(sent.count, 1)
        XCTAssertEqual(sent.first?["op"]?.string, "task-update")
        XCTAssertEqual(sent.first?["adopt"]?.bool, true)
        XCTAssertEqual(sent.first?["revision"]?.int, 3)
        XCTAssertNil(sent.first?["status"])
    }
}
