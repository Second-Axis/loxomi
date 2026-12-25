import XCTest

/// Drives the app against an isolated LM test host (apps/ios/TestSupport/test-host.ts) as the owner:
/// connect, machines and projects, the orchestrator conversation (a reply, then the stop and send
/// states of the composer while the agent runs), an approval approved, the Queue and a task.
///
/// A second, shorter flow: what needs the owner in the Queue, and the chat its card opens.
///
/// Direct: set TEST_RUNNER_LM_HOST_URL and TEST_RUNNER_LM_HOST_TOKEN for xcodebuild.
/// Relay: set TEST_RUNNER_LM_RELAY_PAGE and TEST_RUNNER_LM_RELAY_TOKEN (TestSupport/local-relay.ts).
/// Optional: TEST_RUNNER_LM_SHOTS (a folder for PNG screenshots) and TEST_RUNNER_LM_SHOT_PREFIX.
/// A test whose variables are missing is skipped.
final class OwnerFlowUITests: LMUITestCase {
    /// The Queue leads with what needs the owner, although that task's parent is open, and opens the waiting agent's chat.
    func testQueueShowsWhatNeedsTheOwner() throws {
        try connectDirectly()
        tap(any("project-" + (env["LM_HOST_PROJECT"] ?? "Atlas")))
        let queue = any("queueRow")
        XCTAssert(queue.waitForExistence(timeout: 15))
        XCTAssert(wait(queue, label: "Queue, 1 task needs you", timeout: 20), "the Queue row counts it: \(queue.label)")
        shot("30-queue-count")
        tap(queue)
        XCTAssert(containing("Needs you · 1").waitForExistence(timeout: 15), "the group comes with its count")
        XCTAssert(containing("Open the frontend-lead chat and type the final prices.").waitForExistence(timeout: 15), "the card says what to do")
        XCTAssert(containing("Orchestrator needs you").exists, "and who asks")
        XCTAssert(reach(containing("1 part needs you")), "the parent's card counts it")
        settle()
        shot("31-queue-needs-you")
        let open = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'task-chat-'")).firstMatch
        XCTAssert(reach(open), "the group's card has the button")
        open.tap()
        XCTAssert(title("Frontend Lead"), "Open Chat shows the waiting agent's chat")
        XCTAssert(composerField().waitForExistence(timeout: 10))
        settle()
        shot("32-open-chat")
    }

    /// An agent's question for the owner (task 394): the orchestrator's chat and the Queue card show it, one press
    /// answers it, the agent finishes the job, and the question is gone everywhere.
    func testOwnerAnswersAnAgentsQuestion() throws {
        try connectDirectly()
        tap(any("project-" + (env["LM_HOST_PROJECT"] ?? "Atlas")))
        try answerAQuestion()
    }

    func testOwnerAnswersAnAgentsQuestionThroughTheRelay() throws {
        try connectThroughTheRelay()
        try answerAQuestion()
    }

    private func connectThroughTheRelay() throws {
        guard let page = env["LM_RELAY_PAGE"], let token = env["LM_RELAY_TOKEN"] else {
            throw XCTSkip("Set TEST_RUNNER_LM_RELAY_PAGE and TEST_RUNNER_LM_RELAY_TOKEN to a local relay (TestSupport/local-relay.ts).")
        }
        app.launchArguments += ["-LMRemotePage", page, "-LMRemoteIDToken", token, "-LMName", "Away from home"]
        app.launch()
        tap(any("project-" + (env["LM_RELAY_PROJECT"] ?? "Atlas")))
    }

    private func answerAQuestion() throws {
        tap(any("orchestratorRow"))
        type(composerField(), "Please open source the project")
        tap(app.buttons["composerButton"])
        let approve = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'ask-Approve-'")).firstMatch
        XCTAssert(approve.waitForExistence(timeout: 30), "the question shows in the orchestrator's chat")
        XCTAssertEqual(approve.label, "Approve: Make the repository public")
        XCTAssert(containing("Anyone can read the code").exists && containing("Can't be undone").exists, "with what it changes")
        settle()
        shot("40-ask-in-chat")
        if !columns { back() }
        tap(any("queueRow"))
        XCTAssert(approve.waitForExistence(timeout: 20), "the same question is on its Queue card")
        let task = String(approve.identifier.dropFirst("ask-Approve-".count))
        settle()
        shot("41-ask-on-card")
        tap(any("task-" + task))
        XCTAssert(wait(taskState, label: "Waiting for you", timeout: 15), "and in its task")
        XCTAssert(approve.waitForExistence(timeout: 5))
        settle()
        shot("42-ask-in-task")
        tap(approve)
        XCTAssert(wait(taskState, label: "Done", timeout: 40), "the agent went on with the answer, and the open task says so by itself")
        XCTAssertFalse(approve.exists, "the question is answered")
        XCTAssert(reach(any("part-result")))
        tap(any("part-result"))
        XCTAssert(reach(containing("The repository is public. You approved it")), "the full result is one tap away")
        settle()
        shot("43-answered")
    }

    /// A job's tool call that waits for approval (task 618): the Queue card and the task show the exact call, one press
    /// answers it there, the agent goes on, and the card leaves by itself. Approved in the task, then denied on the card.
    func testOwnerAnswersAJobsToolCallOnItsCard() throws {
        try connectDirectly()
        tap(any("project-" + (env["LM_HOST_PROJECT"] ?? "Atlas")))
        try answerToolCalls()
    }

    /// The same away from home, which is where the owner has only the phone.
    func testOwnerAnswersAJobsToolCallThroughTheRelay() throws {
        try connectThroughTheRelay()
        try answerToolCalls()
    }

    private func answerToolCalls() throws {
        for (answer, result) in [("Approve", "The docs site is live on staging"), ("Deny", "Publishing was denied")] {
            tap(any("orchestratorRow"))
            type(composerField(), "Please publish the docs")
            tap(app.buttons["composerButton"])
            if !columns { back() }
            tap(any("queueRow"))
            let approve = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'ask-Approve-'")).firstMatch
            XCTAssert(approve.waitForExistence(timeout: 30), "the waiting call is on its Queue card")
            XCTAssertEqual(approve.label, "Approve: confirm for Frontend Lead")
            let task = String(approve.identifier.dropFirst("ask-Approve-".count)), press = app.buttons["ask-\(answer)-\(task)"]
            XCTAssert(containing("Frontend Lead waits for your approval to run this once:").exists)
            XCTAssert(containing("Publish the docs site to staging").exists, "with the exact call")
            settle()
            shot("44-approval-on-card-" + answer)
            if answer == "Approve" {
                tap(any("task-" + task))
                XCTAssert(wait(taskState, label: "Waiting for you", timeout: 15), "and in its task")
                XCTAssert(app.staticTexts["Frontend Lead needs your approval"].exists)
                XCTAssertFalse(containing("This answers the question above").exists, "words are a message, not an answer")
                XCTAssert(press.waitForExistence(timeout: 5))
                settle()
                shot("45-approval-in-task")
            }
            tap(press)
            XCTAssert(press.waitForNonExistence(timeout: 20), "the card leaves by itself")
            if answer == "Deny" {
                tap(app.buttons["History"])
                tap(any("task-" + task))
            }
            XCTAssert(wait(taskState, label: "Done", timeout: 40), "the agent went on with the answer")
            if !containing(result).exists { tap(any("part-result")) }
            XCTAssert(reach(containing(result)), "and says what became of the call")
            scrollToTop()
            settle()
            shot("46-after-" + answer)
            back()
            if !columns { back() }
        }
    }

    /// The Queue says from when to when the Mac slept, in the desktop's words. The host runs with --slept.
    func testTheQueueSaysWhenTheMacSlept() throws {
        guard env["LM_SLEPT"] != nil else { throw XCTSkip("Set TEST_RUNNER_LM_SLEPT to 1 with a test host started with --slept.") }
        try openProject()
        tap(any("queueRow"))
        let lines = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'The Mac was asleep from '"))
        XCTAssert(lines.firstMatch.waitForExistence(timeout: 20))
        XCTAssertEqual(lines.count, 2)
        for line in lines.allElementsBoundByIndex { XCTAssert(line.label.hasSuffix(". Agents were paused in that time."), line.label) }
        settle()
        shot("59-mac-asleep")
    }

    /// Each kind of task says what it is, whether the owner has to do something and who gets the reply (task 714). The
    /// host runs with --tickets. The reply goes to that agent, and its answer shows in the same place.
    func testATaskSaysWhatTheOwnerHasToDo() throws {
        guard env["LM_TICKETS"] != nil else { throw XCTSkip("Set TEST_RUNNER_LM_TICKETS to 1 with a test host started with --tickets.") }
        try connectDirectly()
        tap(any("project-" + (env["LM_HOST_PROJECT"] ?? "Atlas")))
        tap(any("queueRow"))
        XCTAssert(containing("Needs you · ").waitForExistence(timeout: 20))
        settle()
        shot("50-queue")
        // The open Queue stays fresh by itself.
        try createTask("A task from another device")
        XCTAssert(reach(containing("A task from another device")), "it shows without a touch")
        scrollToTop()
        // Open tasks: title, state, headline, who gets the reply.
        let nothing = "You don't need to do anything"
        for (i, (title, state, headline, to)) in [
            ("The app has a name in the store", "Waiting for you", "Frontend Lead needs your answer", "Frontend Lead"),
            ("Make the repository public", "Waiting for you", "Backend Lead needs your approval", "Backend Lead"),
            ("Tidy up the photo folder", "Waiting for you", "This stopped and needs you", "CI Lead"),
            ("LM opens faster", "Working", nothing, "Backend Lead"),
            ("Show prices on the website", "Waiting for other work", nothing, "Frontend Lead"),
        ].enumerated() { try look(title, state, headline, to, "5\(i + 1)") }
        scrollToTop(until: app.buttons["History"])
        tap(app.buttons["History"])
        try look("Settings survive an update", "Done", nothing, "Frontend Lead", "56")
        try look("A second design for the start page", "Cancelled", nothing, "Frontend Lead", "57")
        scrollToTop(until: app.buttons["Active"])
        tap(app.buttons["Active"])

        // The reply.
        let flagged = containing("Somebody hears about outages")
        XCTAssert(reach(flagged))
        tap(flagged)
        let button = any("replyButton")
        XCTAssert(wait(button, label: "Reply to Orchestrator", timeout: 15))
        XCTAssertFalse(button.isEnabled, "there is nothing to send yet")
        let order = any("part-order")
        XCTAssert(reach(order))
        tap(order)
        XCTAssert(reach(containing("Found in the review of 83cbd76")), "a part opens")
        shot("58-part-open")
        XCTAssert(reach(any("replyField")))
        type(any("replyField"), "I confirmed the email")
        XCTAssert(button.isHittable, "the keyboard doesn't cover who gets it")
        shot("59-reply")
        button.tap()
        XCTAssert(any("replyState").waitForExistence(timeout: 15), "it shows by itself what became of it")
        let state = any("replyState").label
        XCTAssert(["Sent to Orchestrator.", "Orchestrator has read your reply."].contains(state), state)
        shot("60-reply-sent")
        XCTAssert(containing("Thank you, I have it: “I confirmed the email”").waitForExistence(timeout: 40), "the answer comes to the same place by itself")
        XCTAssert(reach(containing("Found in the review of 83cbd76")), "what was open stayed open")
        scrollToTop()
        settle()
        shot("61-answered")
    }

    /// Creates a task on the host, as the owner would elsewhere.
    private func createTask(_ title: String) throws {
        let base = try XCTUnwrap(env["LM_HOST_URL"]), token = try XCTUnwrap(env["LM_HOST_TOKEN"])
        func send(_ path: String, _ body: [String: String]? = nil) throws -> Any {
            var r = URLRequest(url: try XCTUnwrap(URL(string: base + path)))
            r.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
            if let body {
                r.httpMethod = "POST"
                r.setValue("application/json", forHTTPHeaderField: "Content-Type")
                r.httpBody = try JSONSerialization.data(withJSONObject: body)
            }
            var out: Result<Data, Error>?
            let done = expectation(description: path)
            URLSession.shared.dataTask(with: r) { data, _, error in out = error.map { .failure($0) } ?? .success(data ?? Data()); done.fulfill() }.resume()
            wait(for: [done], timeout: 15)
            return try JSONSerialization.jsonObject(with: try XCTUnwrap(out).get())
        }
        let found = try send("/factories")
        let rows = (found as? [[String: Any]]) ?? (found as? [String: Any])?["factories"] as? [[String: Any]]
        let id = try XCTUnwrap(rows?.first?["id"] as? String)
        _ = try send("/factories/" + id + "/tasks", ["title": title, "request": title, "requestKey": UUID().uuidString])
    }

    private func look(_ title: String, _ state: String, _ headline: String, _ to: String, _ name: String) throws {
        let card = containing(title)
        XCTAssert(reach(card), title)
        tap(card)
        XCTAssert(wait(taskState, label: state, timeout: 15), "\(title): \(taskState.label)")
        XCTAssert(app.staticTexts[headline].exists, "\(title) says: \(headline)")
        XCTAssert(wait(any("replyButton"), label: "Reply to " + to, timeout: 5), "\(title): \(any("replyButton").label)")
        for part in ["order", "discussion", "details"] { XCTAssert(reach(any("part-" + part)), "\(title) has \(part)") }
        XCTAssertFalse(containing("Found in the review of 83cbd76").exists, "the rest is closed")
        scrollToTop()
        settle()
        shot(name + "-" + title.lowercased().replacingOccurrences(of: " ", with: "-"))
        if !isPad { back() }
    }

    private func scrollToTop(until first: XCUIElement? = nil) {
        for i in 0..<20 where first.map({ !($0.exists && $0.isHittable) }) ?? (i < 4) { scroll(down: false) }
    }

    func testOwnerOperatesAProject() throws {
        try connectDirectly()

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

    /// Connects by address and owner token.
    private func connectDirectly() throws {
        guard let url = env["LM_HOST_URL"], let token = env["LM_HOST_TOKEN"] else {
            throw XCTSkip("Set TEST_RUNNER_LM_HOST_URL and TEST_RUNNER_LM_HOST_TOKEN to an isolated LM test host.")
        }
        app.launch()
        tap(app.buttons["addConnection"])
        type(app.textFields["connectionName"], "Studio Mac")
        replace(app.textFields["hostAddress"], url)
        type(app.secureTextFields["ownerToken"], token)
        shot("01-connect")
        tap(app.buttons["Connect"])
        dismissSavePassword()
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

    /// A teammate's message in an agent's chat shows under their name, on the other side from the owner's own. The host runs
    /// with --teammates, and TEST_RUNNER_LM_TEAMMATE has written TEST_RUNNER_LM_TEAMMATE_TEXT to the backend lead.
    func testTeammatesMessageShowsTheirName() throws {
        guard let teammate = env["LM_TEAMMATE"], let text = env["LM_TEAMMATE_TEXT"] else {
            throw XCTSkip("Set TEST_RUNNER_LM_TEAMMATE and TEST_RUNNER_LM_TEAMMATE_TEXT.")
        }
        try openProject()
        let lead = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Backend Lead'")).firstMatch
        XCTAssert(reach(lead, inList: true))
        lead.tap()
        XCTAssert(title("Backend Lead"))
        let theirs = containing(teammate + ": " + text)
        XCTAssert(theirs.waitForExistence(timeout: 20), "the message carries its author")
        type(composerField(), "Hello from the owner")
        tap(app.buttons["Send"].firstMatch)
        let mine = containing("You: Hello from the owner")
        XCTAssert(mine.waitForExistence(timeout: 15), "the owner's own message is still theirs")
        XCTAssertLessThan(theirs.frame.minX, mine.frame.minX, "on the other side")
        settle()
        shot("30-teammate-message")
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
        if !columns { back() }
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
        if !columns { back() }
        XCTAssertFalse(app.staticTexts["Board"].exists, "the Queue is never called Board")
        tap(any("queueRow"))
        XCTAssert(app.navigationBars["Queue"].waitForExistence(timeout: 10), "the screen is titled Queue")
        let task = containing("Fix the login redirect")
        XCTAssert(reach(task))
        shot("11-queue")
        tap(task)
        let discussion = any("part-discussion")
        XCTAssert(reach(discussion))
        tap(discussion)
        XCTAssert(reach(containing("Reproduced it in Safari")), "the task shows its activity")
        shot("12-task")
    }
}
