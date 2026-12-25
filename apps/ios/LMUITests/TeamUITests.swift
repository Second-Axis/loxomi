import XCTest

/// A project with an owner and two teammates (task 1024), through the local relay as every one of them connects.
/// Run test-host.ts and local-relay.ts with --teammates, and give the tokens from lm-local-relay.json:
/// TEST_RUNNER_LM_RELAY_PAGE, TEST_RUNNER_LM_RELAY_TOKEN (the owner) and TEST_RUNNER_LM_TEAMMATE_TOKEN (Kabir Singh).
final class TeamUITests: LMUITestCase {
    private let job = "Paint the sign-in button"

    private func openQueue() {
        let queue = any("queueRow")
        XCTAssert(reach(queue))
        queue.tap()
        XCTAssert(title("Queue"))
    }
    /// Its card on the Queue, read again until it says this.
    private func card(_ title: String, says: String) -> XCUIElement {
        let card = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'task-' AND label CONTAINS %@ AND label CONTAINS %@", title, says)).firstMatch
        XCTAssert(card.waitForExistence(timeout: 15) || reach(card), "\(title): \(says)")
        XCTAssert(reach(card))
        return card
    }
    private func say(_ text: String) {
        tap(any("orchestratorRow"))
        type(composerField(), text)
        tap(any("composerButton"))
    }
    private func answer(_ label: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "ask-\(label)-")).firstMatch
    }

    func testATeammateAnswersTheirQuestionAndApprovalsStayTheOwners() throws {
        guard let owner = env["LM_RELAY_TOKEN"], let kabir = env["LM_TEAMMATE_TOKEN"] else {
            throw XCTSkip("Start test-host.ts and local-relay.ts with --teammates.")
        }
        // Kabir's own Orchestrator is on top, and nothing that only the owner can do is there.
        try open(as: kabir)
        XCTAssert(any("orchestratorRow").label.contains("Orchestrator · Kabir Singh"), any("orchestratorRow").label)
        XCTAssertFalse(app.staticTexts["Approvals"].exists)
        XCTAssertFalse(containing("orchestrator-").exists, "nobody has to read an id")
        settle()
        shot("80-kabir-project")
        tap(app.buttons["New"].firstMatch)
        XCTAssert(app.buttons["New Task"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["New Session"].exists)
        window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.9)).tap()

        // Kabir orders a job. Its question comes to Kabir's chat and to "Needs you".
        say(job)
        XCTAssert(answer("Green").waitForExistence(timeout: 20))
        XCTAssert(containing("Needs your answer").exists)
        settle()
        shot("81-kabir-chat-question")
        if !columns { back() }
        openQueue()
        XCTAssert(containing("Needs you · 1").waitForExistence(timeout: 15))
        XCTAssert(answer("Green").waitForExistence(timeout: 5))
        settle()
        shot("82-kabir-needs-you")
        _ = card("Show the opening hours", says: "Waiting for Riya")
        _ = card("Update the pricing page copy", says: "Waiting for the owner")
        settle()
        shot("83-kabir-waiting")

        // The owner sees whose job it is and whom it waits for, and can't answer for Kabir.
        try open(as: owner)
        XCTAssertFalse(any("orchestratorRow").label.contains("Kabir"))
        settle()
        shot("84-owner-project")
        openQueue()
        XCTAssert(card(job, says: "Waiting for Kabir Singh").label.contains("Asked by Kabir Singh"))
        XCTAssertFalse(answer("Green").exists)
        settle()
        shot("85-owner-waiting")
        XCTAssert(reach(card("Open the shop", says: "Frontend Lead")))
        card("Take new photos for the shop", says: "Asked by Kabir Singh").tap()
        let details = any("part-details")
        XCTAssert(reach(details))
        details.tap()
        XCTAssert(reach(containing("Everyone in this project")))
        XCTAssert(containing("Who can reply").exists)
        XCTAssertFalse(containing("Seen by").exists)
        settle()
        shot("86-owner-who-can-reply")

        // Kabir answers, and the job goes on with it.
        try open(as: kabir)
        openQueue()
        tap(answer("Green"))
        XCTAssert(containing("Nothing needs you.").waitForExistence(timeout: 15))
        settle()
        shot("87-kabir-answered")
        app.buttons["History"].tap()
        card(job, says: "Done").tap()
        let result = any("part-result")
        XCTAssert(reach(result))
        result.tap()
        XCTAssert(reach(containing("You said: “Green”")))
        settle()
        shot("88-kabir-result")

        // A step in Kabir's job is the owner's to allow. Kabir reads that and has no button for it.
        try open(as: kabir)
        say("Please open source the project")
        XCTAssert(containing("Only the owner can allow that step").waitForExistence(timeout: 20))
        if !columns { back() }
        openQueue()
        let step = card("Make the repository public", says: "Waiting for the owner")
        XCTAssertFalse(answer("Approve").exists)
        step.tap()
        XCTAssert(taskState.waitForExistence(timeout: 10))
        XCTAssertEqual(taskState.label, "Waiting for the owner")
        XCTAssertFalse(answer("Approve").exists)
        settle()
        shot("89-kabir-step")
        try open(as: owner)
        openQueue()
        XCTAssert(reach(answer("Approve")), "the owner has it")
        settle()
        shot("90-owner-step")
    }

    /// A call to a teammate's own MCP server waits for that teammate, in the chat of the agent that made it. An approval of
    /// the owner's in the same chat stays the owner's.
    func testATeammateDecidesTheirOwnCallAndNotTheOwners() throws {
        guard let owner = env["LM_RELAY_TOKEN"], let kabir = env["LM_TEAMMATE_TOKEN"] else {
            throw XCTSkip("Start test-host.ts and local-relay.ts with --teammates.")
        }
        let theirs = containing("Approval for Today"), owners = containing("Approval for Confirm")
        let approve = app.buttons.matching(identifier: "inlineApprove"), deny = app.buttons.matching(identifier: "Deny")
        let waits = app.staticTexts.matching(identifier: "Waiting for a decision")
        func openAgent() {
            let row = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Backend Lead' AND label CONTAINS 'Needs approval'")).firstMatch
            XCTAssert(row.waitForExistence(timeout: 10) || reach(row, inList: true), "the agent says that it waits")
            XCTAssert(reach(row, inList: true))
            row.tap()
            XCTAssert(owners.waitForExistence(timeout: 15))
            XCTAssert(theirs.waitForExistence(timeout: 5))
            settle()
        }

        try open(as: kabir)
        say("Please check my calendar")
        XCTAssert(containing("asked backend-lead to read your calendar").waitForExistence(timeout: 20))
        if !columns { back() }
        openAgent()
        shot("91-kabir-own-call")
        XCTAssert(approve.firstMatch.waitForExistence(timeout: 5), "Kabir can decide about their own server")
        XCTAssertEqual([approve.count, deny.count, waits.count], [1, 1, 1], "and only about that")

        // The owner sees both calls too, and can decide only theirs.
        try open(as: owner)
        openAgent()
        shot("92-owner-same-chat")
        XCTAssert(approve.firstMatch.waitForExistence(timeout: 5))
        XCTAssertEqual([approve.count, deny.count, waits.count], [1, 1, 1])

        // Kabir allows their call and it goes on. The owner's still waits, with no button for Kabir.
        try open(as: kabir)
        openAgent()
        tap(approve.firstMatch)
        XCTAssert(app.staticTexts["Approved"].waitForExistence(timeout: 20))
        XCTAssertEqual([approve.count, deny.count, waits.count], [0, 0, 1])
        settle()
        shot("93-kabir-approved")

        try open(as: owner)
        openQueue()
        XCTAssert(containing("On your calendar today: Photo shoot at 2 PM.").waitForExistence(timeout: 15), "Kabir's call went on")
        if !columns { back() }
        tap(any("approvalsRow"))
        let listed = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'approve-'"))
        XCTAssert(listed.firstMatch.waitForExistence(timeout: 15))
        XCTAssertEqual(listed.count, 1)
        if !columns { back() }
        openAgent()
        tap(approve.firstMatch)
        XCTAssert(approve.firstMatch.waitForNonExistence(timeout: 20))
        XCTAssertEqual([app.staticTexts.matching(identifier: "Approved").count, waits.count], [2, 0])
        settle()
        shot("94-owner-approved")

        try open(as: kabir)
        openQueue()
        app.buttons["History"].tap()
        card("Read the calendar", says: "Done").tap()
        let result = any("part-result")
        XCTAssert(reach(result))
        result.tap()
        XCTAssert(reach(containing("Today: Photo shoot at 2 PM. The team page shows it now.")))
        settle()
        shot("95-kabir-result")
    }

    /// A job that waits for a teammate's yes to a call to their own MCP server says so on the Queue (task 1366): they have
    /// the call and the buttons on its card, and everybody else reads whom it waits for. It runs last: its two
    /// approved calls stay in the worker's chat, where the test before it counts them.
    func testTheQueueSaysThatAJobWaitsForATeammatesCall() throws {
        guard let owner = env["LM_RELAY_TOKEN"], let kabir = env["LM_TEAMMATE_TOKEN"] else {
            throw XCTSkip("Start test-host.ts and local-relay.ts with --teammates.")
        }
        let calendar = "Read the calendar"
        try open(as: kabir)
        say("Please check my calendar")
        XCTAssert(containing("asked backend-lead to read your calendar").waitForExistence(timeout: 20))
        if !columns { back() }
        openQueue()
        XCTAssert(containing("Needs you · 1").waitForExistence(timeout: 15))
        XCTAssert(answer("Approve").waitForExistence(timeout: 5))
        XCTAssert(answer("Deny").exists)
        XCTAssert(containing("mcp__calendar__today").exists, "the exact call")
        settle()
        shot("96-kabir-queue-own-call")
        let job = card(calendar, says: "Backend Lead needs your approval"), id = job.identifier
        job.tap()
        XCTAssert(taskState.waitForExistence(timeout: 10))
        XCTAssertEqual(taskState.label, "Waiting for you")

        // The owner's own approval on the same job comes first for the owner. Then the job waits for Kabir alone.
        try open(as: owner)
        openQueue()
        card(calendar, says: "Backend Lead needs your approval").tap()
        XCTAssert(taskState.waitForExistence(timeout: 10))
        XCTAssertEqual(taskState.label, "Waiting for you")
        XCTAssertFalse(containing("mcp__calendar__today").exists, "nothing of Kabir's call")
        XCTAssert(reach(answer("Approve")))
        answer("Approve").tap()
        XCTAssert(app.staticTexts.matching(NSPredicate(format: "identifier == %@ AND label == %@", taskState.identifier, "Waiting for Kabir Singh")).firstMatch.waitForExistence(timeout: 20), taskState.label)
        XCTAssertFalse(answer("Approve").exists)
        XCTAssertFalse(containing("mcp__calendar__today").exists)
        settle()
        shot("97-owner-waits-for-kabir")

        try open(as: kabir)
        openQueue()
        tap(answer("Approve"))
        XCTAssert(containing("Nothing needs you.").waitForExistence(timeout: 20))
        app.buttons["History"].tap()
        let done = app.buttons[id]
        XCTAssert(done.waitForExistence(timeout: 15) || reach(done))
        XCTAssert(done.label.contains("Done"), done.label)
        settle()
        shot("98-kabir-allowed-on-queue")
    }
}
