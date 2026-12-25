import XCTest

/// Every worker has one short name for life, and its job stands under it (task 681). Run the test host with --workers 14
/// and send "Hand out the jobs" once.
final class WorkerNamesUITests: LMUITestCase {
    private let job = "Keep every invoice line in exports with two currencies"

    func testAWorkerHasItsNameInTheListItsChatAndTheQueue() throws {
        try openProject()
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "on: " + job)).firstMatch
        XCTAssert(reach(row, inList: true), "the list shows the job under the name")
        let name = String(row.label.prefix { $0 != "," })
        XCTAssertNotNil(name.wholeMatch(of: /[A-Z][a-z]+/), "a short name: \(name)")
        settle()
        shot("70-list")
        row.tap()
        XCTAssert(title(name), "the chat has the same name")
        XCTAssert(containing("on: " + job).waitForExistence(timeout: 5), "and says what it works on")
        settle()
        shot("71-chat")
        if !columns { back() }

        let queue = any("queueRow")
        XCTAssert(reach(queue, inList: true))
        queue.tap()
        let card = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'task-' AND label CONTAINS %@", job)).firstMatch
        XCTAssert(reach(card))
        XCTAssert(card.label.contains(name), "the card names the same worker: \(card.label)")
        settle()
        shot("72-queue")
        card.tap()
        XCTAssert(containing(name).waitForExistence(timeout: 10), "so does the task")
        XCTAssertFalse(containing("worker-").exists, "nobody has to read an id")
        settle()
        shot("73-task")
    }

    /// Teammates have an Orchestrator chat each (task 865). Send "Bring in the teammates" once before.
    func testATeammatesOrchestratorHasTheirNameAndAnEndedChatIsOnlyRead() throws {
        try openProject()
        let kabir = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Orchestrator · Kabir Singh'")).firstMatch
        guard reach(kabir, inList: true) else { throw XCTSkip("Send “Bring in the teammates” to the test host's orchestrator.") }
        settle()
        shot("74-teammates")
        XCTAssertFalse(containing("orchestrator-kabir").exists, "nobody has to read an id")
        kabir.tap()
        XCTAssert(title("Orchestrator · Kabir Singh"))
        XCTAssert(containing("The export is done.").waitForExistence(timeout: 10), "what was said stays")
        XCTAssert(containing("Kabir Singh left the project.").waitForExistence(timeout: 5), "and where one would write it says why not")
        XCTAssertFalse(app.buttons["Send"].exists)
        settle()
        shot("75-ended")
        if !columns { back() }

        let queue = any("queueRow")
        XCTAssert(reach(queue, inList: true))
        queue.tap()
        let card = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'task-' AND label CONTAINS 'Show the opening hours'")).firstMatch
        XCTAssert(reach(card))
        XCTAssert(card.label.contains("Asked by Riya"), card.label)
        settle()
        shot("76-asked-by")
    }
}
