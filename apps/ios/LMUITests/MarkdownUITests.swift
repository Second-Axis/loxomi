import XCTest

/// What an agent writes, on the screens that show it: a table and every other piece of Markdown in the chat, a result in
/// the Queue, and an approval. The test host answers "Show the table" and "Show everything" with TestSupport/messages.
///
/// Set TEST_RUNNER_LM_HOST_URL and TEST_RUNNER_LM_HOST_TOKEN for xcodebuild; optional: TEST_RUNNER_LM_SHOTS,
/// TEST_RUNNER_LM_SHOT_PREFIX and TEST_RUNNER_LM_TEXT_SIZE (such as UICTContentSizeCategoryAccessibilityL).
final class MarkdownUITests: LMUITestCase {
    private func open(_ row: String) throws {
        guard let url = env["LM_HOST_URL"], let token = env["LM_HOST_TOKEN"] else {
            throw XCTSkip("Set TEST_RUNNER_LM_HOST_URL and TEST_RUNNER_LM_HOST_TOKEN to an isolated LM test host.")
        }
        app.launchArguments += ["-LMDirectURL", url, "-LMDirectToken", token, "-LMName", "Studio Mac"]
        if let size = env["LM_TEXT_SIZE"] { app.launchArguments += ["-UIPreferredContentSizeCategoryName", size] }
        app.launch()
        tap(any("project-" + (env["LM_HOST_PROJECT"] ?? "Atlas")))
        tap(any(row))
    }

    /// Sends a message and waits for the end of its answer, then opens the chat again, which puts the keyboard away.
    private func ask(_ text: String, until answer: String) {
        type(composerField(), text)
        tap(app.buttons["Send"].firstMatch)
        XCTAssert(containing(answer).waitForExistence(timeout: 20), "the answer arrives")
        if isPad { return }
        back()
        tap(any("orchestratorRow"))
        XCTAssert(containing(answer).waitForExistence(timeout: 20), "the answer is there when the chat opens again")
    }

    /// The one furthest down: the chat may have earlier answers above.
    private func latest(_ label: String) -> XCUIElement {
        let all = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label))
        return all.element(boundBy: max(all.count - 1, 0))
    }

    /// Scrolls the chat up until something shows, with a screenshot of each screen on the way.
    private func scrollUp(to element: XCUIElement, shots name: String? = nil) {
        for i in 0..<14 {
            if let name { settle(); shot("\(name)-\(i)") }
            if element.exists && element.isHittable { return }
            scroll(down: false)
        }
        XCTFail("\(element) shows")
    }

    func testATableShowsEveryCellWithItsColumn() throws {
        try open("orchestratorRow")
        ask("Show the table", until: "I'll write again when the first one is done.")
        let cell = { self.app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", $0)).firstMatch }
        for row in ["Release notes (#12)", "Login redirect (#14)", "Pricing page (#15)", "Settings store (#17)", "Docs site (#18)", "Slow search (#21)", "Phone notifications (#22)"] {
            XCTAssert(cell("Task: " + row).exists, "\(row) reads with its column")
        }
        XCTAssert(cell("What it does: Sends Safari users back to the page they started from after sign-in. The fix is in, and the tests run now").exists)
        XCTAssertFalse(containing("|---").exists, "no raw table text")
        XCTAssertFalse(containing("**").exists, "no raw bold")
        let edge = app.windows.firstMatch.frame.maxX
        let wide = cell("What it does: Moves user settings")
        XCTAssertLessThanOrEqual(wide.frame.maxX, edge, "both columns fit the screen")
        scrollUp(to: latest("Seven jobs are running now. None of them needs you."), shots: "40-table")
    }

    func testEverythingAMessageCanHold() throws {
        try open("orchestratorRow")
        ask("Show everything", until: "Dates are in Pacific time.")
        for raw in ["**", "~~", "- [", "```", "## ", "|:", "[the guide]"] { XCTAssertFalse(containing(raw).exists, "\(raw) isn't shown raw") }
        // Five columns don't fit a phone: the table moves sideways, and nothing is cut off for good.
        let owner = latest("Owner: frontend-lead"), table = latest("Table, 5 columns, 3 rows")
        XCTAssert(owner.exists)
        scrollUp(to: table, shots: "41-everything-end")
        if !owner.isHittable || owner.frame.maxX > app.windows.firstMatch.frame.maxX {
            table.swipeLeft()
            settle()
            XCTAssertLessThanOrEqual(owner.frame.maxX, app.windows.firstMatch.frame.maxX, "the last column scrolls into view")
            shot("42-everything-table-moved")
        }
        scrollUp(to: latest("Release 2.4"), shots: "43-everything")
        XCTAssert(app.links["the changelog"].exists || containing("the changelog").exists)
    }

    /// Copy gives the message as it was written, as the web's does.
    func testCopyAMessage() throws {
        try open("orchestratorRow")
        ask("Show the table", until: "I'll write again when the first one is done.")
        containing("I'll write again when the first one is done.").press(forDuration: 1.2)
        XCTAssert(app.buttons["Copy"].waitForExistence(timeout: 5) || app.menuItems["Copy"].exists, "a long press offers Copy")
        settle()
        shot("44-copy")
        app.buttons["Copy"].firstMatch.tap()
    }

    func testAResultInTheQueueAndAnApproval() throws {
        try open("queueRow")
        tap(app.buttons["History"])
        tap(containing("Migrate the settings store"))
        XCTAssert(reach(any("part-result")))
        XCTAssertFalse(containing("Import of a 2.3 file").exists, "the result is closed at first")
        tap(any("part-result"))
        XCTAssert(reach(containing("Import of a 2.3 file")), "the result shows, below the fold on a small iPhone")
        app.swipeUp(velocity: .slow)
        settle()
        shot("45-queue-result")
        XCTAssert(containing("Result: every setting kept").exists, "the result's table reads with its columns")
        XCTAssertFalse(containing("**").exists)
        // On iPad the list is there all the time, and it replaces the open card.
        if !isPad { back(); back() }
        tap(any("orchestratorRow"))
        ask("Please publish the docs", until: "asked frontend-lead")
        if !isPad { back() }
        tap(any("approvalsRow"))
        XCTAssert(containing("Publish the docs site to staging").waitForExistence(timeout: 30), "the agent's words, without the marks")
        settle()
        shot("46-approval")
        tap(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'approve-'")).firstMatch)
        XCTAssert(containing("Approve Publish the docs site to staging?").waitForExistence(timeout: 5))
        tap(app.buttons["confirmApprove"].firstMatch)
        XCTAssert(any("decided-Approved").waitForExistence(timeout: 15))
    }
}
