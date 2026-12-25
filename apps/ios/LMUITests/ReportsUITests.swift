import XCTest

/// What the Orchestrator tells the owner in turns that no person started (task 1433): it shows in the chat by itself and after
/// a new start of the app, and nothing else of such a turn does. TestSupport/test-host.ts has the two orders. Give each run a
/// fresh test host.
final class ReportsUITests: LMUITestCase {
    private var button: XCUIElement { app.buttons["composerButton"] }

    func testTheReportAboutAFinishedJobShowsByItselfAndStays() throws {
        try openTheChat()
        send("Please add a switch for dark mode.")
        XCTAssert(containing("backend-lead builds the switch for dark mode").waitForExistence(timeout: 20))
        // The agent's note comes after 3 s, the end after 6 s.
        Thread.sleep(forTimeInterval: 4.5)
        nothingElse()
        shot("80-nothing-to-say")
        let report = containing("You find it in Settings › Look.")
        XCTAssert(report.waitForExistence(timeout: 40), "the report shows by itself")
        XCTAssert(wait(button, label: "Send", timeout: 20), "the turn is over")
        XCTAssert(containing("Thinking").waitForNonExistence(timeout: 10), "and the chat says so")
        nothingElse()
        settle()
        shot("81-report")

        app.terminate()
        app.launchArguments = ["-LMReset", "YES"]
        try openTheChat()
        XCTAssert(report.waitForExistence(timeout: 20), "the report is there after a new start")
        XCTAssertFalse(containing("Thinking").exists)
        nothingElse()
        settle()
        shot("82-report-after-start")
    }

    func testAFailedReportSaysWhichJobItWasAbout() throws {
        try openTheChat()
        send("Please add a switch for sounds.")
        XCTAssert(containing("Turn failed").waitForExistence(timeout: 60))
        XCTAssert(containing("“Add a switch for sounds” has ended, but the Orchestrator's turn about it failed").exists, "it names the job")
        XCTAssert(wait(button, label: "Send", timeout: 20))
        nothingElse()
        settle()
        shot("83-report-failed")
        send("Say The chat goes on.")
        XCTAssert(app.staticTexts["The chat goes on."].waitForExistence(timeout: 20))
    }

    private func openTheChat() throws {
        try openProject()
        tap(any("orchestratorRow"))
        XCTAssert(composerField().waitForExistence(timeout: 15))
    }

    private func send(_ text: String) {
        type(composerField(), text)
        tap(button)
    }

    /// Nothing of the notice, the tool calls, the agent's note or the Orchestrator's own remark.
    private func nothingElse() {
        for hidden in ["queueWake", "factory_task", "chat_tell", "Half of it is done", "Noted for myself"] {
            XCTAssertFalse(containing(hidden).exists, "\(hidden) stays out")
        }
    }
}
