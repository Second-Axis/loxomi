import XCTest

/// Drives the app against an isolated LM test host (apps/ios/TestSupport/test-host.ts) as the owner:
/// connect, machines and projects, the orchestrator conversation (a reply, then the stop and send
/// states of the composer while the agent runs), an approval approved, the Queue and a task.
///
/// Direct: set TEST_RUNNER_LM_HOST_URL and TEST_RUNNER_LM_HOST_TOKEN for xcodebuild.
/// Relay: set TEST_RUNNER_LM_RELAY_PAGE and TEST_RUNNER_LM_RELAY_TOKEN (TestSupport/local-relay.ts).
/// Optional: TEST_RUNNER_LM_SHOTS (a folder for PNG screenshots) and TEST_RUNNER_LM_SHOT_PREFIX.
/// A test whose variables are missing is skipped.
final class OwnerFlowUITests: LMUITestCase {
    func testOwnerOperatesAProject() throws {
        guard let url = env["LM_HOST_URL"], let token = env["LM_HOST_TOKEN"] else {
            throw XCTSkip("Set TEST_RUNNER_LM_HOST_URL and TEST_RUNNER_LM_HOST_TOKEN to an isolated LM test host.")
        }
        app.launch()

        // Connect directly by address and owner token.
        tap(app.buttons["addConnection"])
        type(app.textFields["connectionName"], "Studio Mac")
        replace(app.textFields["hostAddress"], url)
        type(app.secureTextFields["ownerToken"], token)
        shot("01-connect")
        tap(app.buttons["Connect"])
        dismissSavePassword()

        // Machines and the projects on each, with what is going on in them. A host with POST /factory
        // names its project; an older one is shown under the connection's name.
        let named = any("project-" + (env["LM_HOST_PROJECT"] ?? "Atlas")), legacy = any("project-Studio Mac")
        XCTAssert(named.waitForExistence(timeout: 20) || legacy.exists, "the project is listed under This Mac")
        let project = named.exists ? named : legacy
        XCTAssert(containing("open task").waitForExistence(timeout: 15), "the project shows its open tasks")
        shot("02-machines-and-projects")
        tap(any("machine-local"))
        XCTAssert(app.navigationBars["This Mac"].waitForExistence(timeout: 5))
        shot("03-machine")
        tap(app.buttons["Done"])
        try operate(project)
    }

    /// The same owner flow through remote access: the local relay, its connector and the owner bridge.
    func testOwnerOperatesAProjectThroughTheRelay() throws {
        guard let page = env["LM_RELAY_PAGE"], let token = env["LM_RELAY_TOKEN"] else {
            throw XCTSkip("Set TEST_RUNNER_LM_RELAY_PAGE and TEST_RUNNER_LM_RELAY_TOKEN to a local relay (TestSupport/local-relay.ts).")
        }
        app.launchArguments += ["-LMRemotePage", page, "-LMRemoteIDToken", token, "-LMName", "Away from home"]
        app.launch()
        let project = any("project-" + (env["LM_RELAY_PROJECT"] ?? "Atlas"))
        XCTAssert(project.waitForExistence(timeout: 30), "the relay's project is listed under This Mac")
        XCTAssert(containing("Idle").waitForExistence(timeout: 15) || containing("working").exists)
        shot("02-machines-and-projects")
        try operate(project)
    }

    /// The owner's whole LM from the phone, away from home: through the relay, connect an SSH machine,
    /// see the projects on both machines, and operate a project on the SSH machine.
    func testOwnerOperatesAnSSHMachineProjectThroughTheRelay() throws {
        guard let page = env["LM_RELAY_PAGE"], let token = env["LM_RELAY_TOKEN"], let machine = env["LM_SSH_MACHINE"] else {
            throw XCTSkip("Set TEST_RUNNER_LM_RELAY_PAGE, TEST_RUNNER_LM_RELAY_TOKEN and TEST_RUNNER_LM_SSH_MACHINE.")
        }
        app.launchArguments += ["-LMRemotePage", page, "-LMRemoteIDToken", token, "-LMName", "Away from home"]
        app.launch()
        let row = any("machine-" + machine)
        XCTAssert(row.waitForExistence(timeout: 30), "the SSH machine is listed")
        XCTAssert(any("project-" + (env["LM_RELAY_PROJECT"] ?? "Atlas")).waitForExistence(timeout: 30), "This Mac's project is listed")
        shot("20-machines")
        tap(row)
        let connect = any("connectMachine")
        if connect.waitForExistence(timeout: 5) {
            shot("21-machine-disconnected")
            tap(connect)
        }
        let remote = env["LM_SSH_PROJECT"] ?? "demo"
        XCTAssert(containing(remote).waitForExistence(timeout: 120), "the SSH machine connects and lists its projects")
        shot("22-machine-connected")
        tap(app.buttons["Done"])
        let project = any("project-" + remote)
        XCTAssert(project.waitForExistence(timeout: 30), "the SSH machine's project is in the sidebar")
        shot("23-all-projects")
        tap(any("manageMachines"))
        XCTAssert(app.navigationBars["Machines"].waitForExistence(timeout: 10))
        shot("24-machines-view")
        tap(app.buttons["Done"])
        try operate(project)
    }

    /// Conversation, the composer while the agent runs, an approval and the Queue, on one project.
    private func operate(_ project: XCUIElement) throws {
        // The project and its orchestrator conversation.
        tap(project)
        let orchestrator = any("orchestratorRow")
        XCTAssert(orchestrator.waitForExistence(timeout: 15))
        shot("04-project")
        tap(orchestrator)
        let composer = composerField()
        let button = app.buttons["composerButton"]
        XCTAssert(composer.waitForExistence(timeout: 10))
        XCTAssertEqual(button.label, "Send")
        type(composer, "How is the work going?")
        tap(button)
        XCTAssert(containing("One task is in progress").waitForExistence(timeout: 20), "the orchestrator's reply arrives")
        XCTAssert(wait(button, label: "Send", timeout: 15), "the turn ends")
        settle()
        shot("05-conversation")

        // While the agent runs: stop with an empty field, send once text is typed, stop again when cleared.
        type(composer, "Run the slow check on every task")
        tap(button)
        XCTAssert(wait(button, label: "Stop", timeout: 20), "running with an empty field shows Stop")
        XCTAssert(containing("Checking every open task").waitForExistence(timeout: 10))
        settle()
        shot("06-running-empty-input")
        composer.typeText("Also look at the docs")
        XCTAssert(wait(button, label: "Send", timeout: 5), "running with text typed shows Send")
        XCTAssert(button.isEnabled, "Send is enabled while the agent runs")
        settle()
        shot("07-running-with-text")
        clear(composer)
        XCTAssert(wait(button, label: "Stop", timeout: 5), "clearing the field while running shows Stop again")
        composer.typeText("Also look at the docs")
        tap(button)
        XCTAssert(containing("I'll fold that in").waitForExistence(timeout: 15), "a message sent while the agent runs reaches it")
        XCTAssertEqual(button.label, "Stop", "the agent keeps running")
        settle()
        shot("07b-sent-while-running")
        tap(button)
        XCTAssert(wait(button, label: "Send", timeout: 30), "Stop ends the run")

        // An action that needs the owner's approval.
        type(composer, "Please publish the docs")
        tap(button)
        XCTAssert(containing("asked frontend-lead").waitForExistence(timeout: 20))
        if !isPad { back() }
        let approvals = any("approvalsRow")
        XCTAssert(approvals.waitForExistence(timeout: 30), "the project shows an approval waiting")
        shot("08-needs-you")
        tap(approvals)
        let approve = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'approve-'")).firstMatch
        XCTAssert(approve.waitForExistence(timeout: 15))
        shot("09-approval")
        tap(approve)
        tap(app.buttons["confirmApprove"].firstMatch)
        XCTAssert(any("decided-Approved").waitForExistence(timeout: 15), "the approval is approved")
        shot("10-approved")

        // The Queue and one task. It has the desktop app's name everywhere.
        if !isPad { back() }
        XCTAssertFalse(app.staticTexts["Board"].exists, "the Queue is never called Board")
        tap(any("queueRow"))
        XCTAssert(app.navigationBars["Queue"].waitForExistence(timeout: 10), "the screen is titled Queue")
        let task = containing("Fix the login redirect")
        XCTAssert(task.waitForExistence(timeout: 15))
        shot("11-queue")
        tap(task)
        XCTAssert(containing("Reproduced it in Safari").waitForExistence(timeout: 15), "the task shows its activity")
        shot("12-task")
    }
}
