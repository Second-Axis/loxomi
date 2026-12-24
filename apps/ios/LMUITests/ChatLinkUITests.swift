import XCTest

/// Links to chats and tasks in an agent's text (task 645). The test host's orchestrator answers "Link #<task>" with the
/// link its chat_link tool gives. Run the host with --workers 14 and send "Hand out the jobs" once, so the list is longer
/// than the screen.
final class ChatLinkUITests: LMUITestCase {
    private let job = "Plan the launch event"
    private func number() throws -> String { try XCTUnwrap(env["LM_TASK"], "TEST_RUNNER_LM_TASK: the number of \(job)") }

    /// What the worker with that job is called.
    private func worker() throws -> String { try XCTUnwrap(env["LM_CHAT_NAME"], "TEST_RUNNER_LM_CHAT_NAME: the name of the worker on \(job)") }

    private func open(_ row: String) throws {
        try openProject()
        tap(any(row))
    }

    /// Asks the orchestrator, and finds the link of that name in its answer: the one below the question. It reads the screen
    /// in one piece, because the chat loads only what shows and its elements change while it scrolls.
    private func ask(_ text: String, link name: String) throws -> XCUICoordinate {
        type(composerField(), text)
        tap(app.buttons["Send"].firstMatch)
        let app = app!
        var before = CGRect.null
        for _ in 0..<60 {
            let (question, link) = try MainActor.assumeIsolated {
                func frames(_ e: XCUIElementSnapshot, _ match: (XCUIElementSnapshot) -> Bool) -> [CGRect] {
                    (match(e) ? [e.frame] : []) + e.children.flatMap { frames($0, match) }
                }
                let screen = try app.snapshot()
                return (frames(screen) { $0.label == "You: " + text }.map(\.maxY).max(),
                        frames(screen) { $0.elementType == .link && $0.label == name }.max { $0.maxY < $1.maxY })
            }
            if let question, let link, link.minY >= question {
                // Twice in the same place: the chat has stopped scrolling.
                if link == before { return app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: link.midX, dy: link.midY)) }
                before = link
            }
            Thread.sleep(forTimeInterval: 0.4)
        }
        XCTFail("a link named \(name) in the answer")
        throw XCTSkip("no link")
    }

    /// The project's list beside the chat marks the linked chat.
    private func selectedRow(_ name: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label CONTAINS %@ AND selected == true", name)).firstMatch
    }

    private func hasKeyboardFocus(_ field: XCUIElement) -> Bool {
        let focused = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hasKeyboardFocus == true"), object: field)
        return XCTWaiter.wait(for: [focused], timeout: 8) == .completed
    }

    func testALinkOpensTheChatAndBackReturns() throws {
        try open("orchestratorRow")
        let name = try worker()
        let link = try ask("Link " + name, link: name)
        settle()
        shot("60-link")
        link.tap()
        XCTAssert(title(name), "the chat is open")
        let field = composerField()
        XCTAssert(hasKeyboardFocus(field), "the message field is ready")
        XCTAssertEqual((field.value as? String) ?? "", field.placeholderValue ?? "Message", "nothing is filled in")
        settle()
        shot("61-chat")
        if isPad {
            XCTAssert(selectedRow(name).waitForExistence(timeout: 5) && selectedRow(name).isHittable, "the list shows it selected, and in view")
        }
        app.navigationBars.buttons.matching(NSPredicate(format: "label IN %@", ["Back", "Orchestrator"])).firstMatch.tap()
        XCTAssert(title("Orchestrator"), "Back returns to the message")
        XCTAssert(app.links[name].firstMatch.waitForExistence(timeout: 5))
        shot("62-back")
        if isPad {
            // The list's row for a chat that a link opened puts a new screen of it in place of the old one.
            try ask("Link " + name, link: name).tap()
            XCTAssert(title(name))
            tap(selectedRow(name))
            let text = "Hello " + UUID().uuidString.prefix(4)
            type(composerField(), text)
            tap(app.buttons["Send"].firstMatch)
            XCTAssert(containing(text).waitForExistence(timeout: 10))
            let sent = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: containing("Waiting for the agent"))
            XCTAssertEqual(XCTWaiter.wait(for: [sent], timeout: 20), .completed, "the chat still follows its agent")
        }
    }

    func testTheNameIsTheChatsOwnAndAGoneChatSaysSo() throws {
        try open("orchestratorRow")
        let id = try XCTUnwrap(env["LM_CHAT_ID"], "TEST_RUNNER_LM_CHAT_ID: the agentId of the worker on \(job)")
        _ = try ask("Say Talk to [backend-lead](lm:chat/\(id)) now.", link: worker())
        XCTAssertFalse(app.links["backend-lead"].exists, "words that name another agent don't show")
        settle()
        shot("63-label")
        let gone = try ask("Say Ask [Old search job](lm:chat/01MAJJ00000000000000000000).", link: "Old search job")
        gone.tap()
        XCTAssert(app.alerts["This chat is gone, or you can’t open it."].waitForExistence(timeout: 10))
        shot("64-gone")
        app.alerts.buttons["OK"].tap()
        XCTAssert(title("Orchestrator"), "nothing opened")
    }

    func testATaskLinkOpensItsCard() throws {
        try open("orchestratorRow")
        let number = try self.number()
        try ask("Link card #" + number, link: "Task #" + number).tap()
        XCTAssert(title("Task #" + number))
        XCTAssert(containing(job).waitForExistence(timeout: 10))
        settle()
        shot("65-task")
    }

    /// A card in Needs you names the linked chat and has a button for it.
    func testANeedsYouCardOpensTheLinkedChat() throws {
        guard env["LM_NEEDS_LINK"] != nil else { throw XCTSkip("Set TEST_RUNNER_LM_NEEDS_LINK when a task asks the owner with a link to that worker's chat.") }
        try open("queueRow")
        let name = try worker()
        let button = app.buttons["Open Chat with " + name].firstMatch
        XCTAssert(reach(button))
        settle()
        shot("66-needs-you")
        button.tap()
        XCTAssert(title(name))
        settle()
        shot("67-from-card")
        app.navigationBars.buttons.matching(NSPredicate(format: "label IN %@", ["Back", "Queue"])).firstMatch.tap()
        XCTAssert(title("Queue"), "Back returns to the Queue")
        if isPad {
            tap(button)
            XCTAssert(title(name))
            // The list has scrolled to the chat, so its first rows are further up.
            let bar = app.navigationBars[env["LM_HOST_PROJECT"] ?? "Atlas"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 1))
            for _ in 0..<8 where !(any("queueRow").exists && any("queueRow").isHittable) {
                bar.withOffset(CGVector(dx: 0, dy: 60)).press(forDuration: 0.05, thenDragTo: bar.withOffset(CGVector(dx: 0, dy: 260)))
            }
            tap(any("queueRow"))
            XCTAssert(title("Queue"), "the list's own row closes the chat over it")
        }
        tap(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'task-' AND NOT identifier BEGINSWITH 'task-chat'")).firstMatch)
        XCTAssert(app.navigationBars.matching(NSPredicate(format: "identifier BEGINSWITH 'Task #'")).firstMatch.waitForExistence(timeout: 10), "cards still open")
    }
}
