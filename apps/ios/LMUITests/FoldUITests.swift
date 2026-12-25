import XCTest

/// Opening, turning and closing a folding iPhone keeps the owner's place. These run on the simulator of a phone with two
/// screens (Xcode 27.1 or later) and are skipped on every other device.
///
/// TEST_RUNNER_LM_HOST_URL and TEST_RUNNER_LM_HOST_TOKEN, as for the image tests, with the same two photos in the library.
/// TEST_RUNNER_LM_SLOW_URL: TestSupport/fault-proxy.ts --seconds 20 in front of that host.
final class FoldUITests: LMUITestCase {
    override func setUpWithError() throws {
        guard folds else { throw XCTSkip("This device has one screen.") }
        try super.setUpWithError()
    }

    override func tearDownWithError() throws {
        if folds { try closePhone() }
    }

    func testAChatKeepsItsPlace() throws {
        try openDirectly(env["LM_HOST_URL"])
        // One short message between two long answers marks the place.
        let place = "Place \(Int.random(in: 1000...9999))"
        let mark = containing("You: " + place)
        send("Show everything")
        XCTAssert(app.staticTexts["Checklist"].waitForExistence(timeout: 20))
        send(place)
        XCTAssert(mark.waitForExistence(timeout: 20))
        send("Show everything")
        let gone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hittable == false"), object: mark)
        XCTAssertEqual(XCTWaiter.wait(for: [gone], timeout: 20), .completed, "the second long answer")
        attach([large])
        type(composerField(), "Typed before the phone opened")
        // Dragging from the chat into the keyboard puts it away.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.2)).press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.95)))
        XCTAssert(app.keyboards.firstMatch.waitForNonExistence(timeout: 5), "the keyboard is away")
        // Below the title bar, which would take the drag.
        for _ in 0..<20 where !(mark.exists && mark.isHittable && mark.frame.midY > 120) { scroll(down: false) }
        mark.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.4)))
        try everyPose("chat") { pose in
            XCTAssert(mark.waitForExistence(timeout: 5) && mark.isHittable, "\(pose): the same part of the chat is on screen")
            XCTAssertEqual(composerField().value as? String, "Typed before the phone opened", pose)
            XCTAssertEqual(drafts.count, 1, "\(pose): the image is still there")
            let name = app.navigationBars.staticTexts["Orchestrator"].firstMatch
            XCTAssert(name.exists && name.isHittable, "\(pose): the chat's name shows")
            XCTAssertEqual(any("queueRow").exists && any("queueRow").isHittable, pose.hasPrefix("open"), "\(pose): the project beside the chat")
        }
    }

    func testAnOpenCardStays() throws {
        try openDirectly(env["LM_HOST_URL"])
        back()
        tap(any("queueRow"))
        tap(any("task-4"))
        XCTAssert(reach(any("replyField")))
        type(any("replyField"), "Half a reply")
        try everyPose("reply") { pose in
            XCTAssert(app.navigationBars["Task #4"].exists, "\(pose): the task is still open")
            XCTAssertEqual(any("replyField").value as? String, "Half a reply", "\(pose): the reply stays")
        }
    }

    /// The orchestrator asks the owner. The answer is half written when the phone opens.
    func testAnAnswerBeingWrittenStays() throws {
        try openDirectly(env["LM_HOST_URL"])
        send("Please open source the project")
        XCTAssert(app.buttons["Write an Answer"].firstMatch.waitForExistence(timeout: 30), "the question shows")
        tap(app.buttons["Write an Answer"].firstMatch)
        type(app.textViews["Your Answer"].exists ? app.textViews["Your Answer"] : app.textFields["Your Answer"], "Half an answer")
        try everyPose("answer") { pose in
            let answer = app.descendants(matching: .any).matching(NSPredicate(format: "value == 'Half an answer'")).firstMatch
            XCTAssert(answer.exists && answer.isHittable, "\(pose): the answer stays in view")
        }
        // An open question would stay above the chat for the next test.
        tap(app.buttons["Cancel"].firstMatch)
        tap(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'ask-Deny-'")).firstMatch)
    }

    /// Needs the host of the chat link tests (ChatLinkUITests), with "Hand out the jobs" sent once.
    func testALinkedChatStays() throws {
        guard let number = env["LM_TASK"], let name = env["LM_CHAT_NAME"] else { throw XCTSkip("Set TEST_RUNNER_LM_TASK and _CHAT_NAME as for ChatLinkUITests.") }
        try openDirectly(env["LM_HOST_URL"])
        send("Link #" + number)
        XCTAssert(app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "You: Link #" + number)).firstMatch.waitForExistence(timeout: 10))
        Thread.sleep(forTimeInterval: 4)
        // The newest one. Older ones can lie under the title bar.
        try XCTUnwrap(app.links.matching(identifier: name).allElementsBoundByIndex.max { $0.frame.maxY < $1.frame.maxY }).tap()
        XCTAssert(composerField().waitForExistence(timeout: 10))
        try everyPose("link") { pose in
            let bar = app.navigationBars.staticTexts[name].firstMatch
            XCTAssert(bar.waitForExistence(timeout: 5) && bar.isHittable, "\(pose): the linked chat is still open")
            let row = app.buttons.matching(NSPredicate(format: "label CONTAINS %@ AND selected == true", name)).firstMatch
            XCTAssertEqual(row.waitForExistence(timeout: 3) && row.isHittable, pose.hasPrefix("open"), "\(pose): the list beside it marks it")
        }
    }

    /// Opened before a project is chosen. The way to the other projects has to be there afterwards.
    func testAProjectIsChosenAfterOpening() throws {
        guard let url = env["LM_HOST_URL"], let token = env["LM_HOST_TOKEN"] else { throw XCTSkip("Set TEST_RUNNER_LM_HOST_URL and _TOKEN.") }
        app.launchArguments += ["-LMDirectURL", url, "-LMDirectToken", token, "-LMName", "Studio Mac"]
        app.launch()
        let project = any("project-Atlas"), list = any("orchestratorRow")
        XCTAssert(project.waitForExistence(timeout: 15))
        try Fold.hinge(from: 0, to: 180)
        XCTAssert(project.exists && project.isHittable, "the projects show without a tap")
        shot("fold-projects-open")
        project.tap()
        XCTAssert(list.waitForExistence(timeout: 10) && list.isHittable, "the project shows, with nothing over it")
        tap(app.buttons["Show Sidebar"].firstMatch)
        settle()
        XCTAssert(project.exists && project.isHittable, "the other projects are one tap away")
        shot("fold-projects-again")
        project.tap()
        settle()
        XCTAssert(list.isHittable, "choosing one shows it")
    }

    /// Opened on the open phone. Closing it keeps the screen that was open, and back leads to the project.
    func testWhatWasOpenedOnTheOpenPhoneStays() throws {
        guard let url = env["LM_HOST_URL"], let token = env["LM_HOST_TOKEN"] else { throw XCTSkip("Set TEST_RUNNER_LM_HOST_URL and _TOKEN.") }
        let screens: [(row: String?, there: XCUIElement)] = [
            (nil, any("orchestratorRow")), ("queueRow", app.navigationBars["Queue"]), ("orchestratorRow", any("composer")),
        ]
        app.launchArguments += ["-LMDirectURL", url, "-LMDirectToken", token, "-LMName", "Studio Mac"]
        for (row, there) in screens {
            let name = row ?? "project"
            app.launch()
            XCTAssert(any("project-Atlas").waitForExistence(timeout: 15))
            try Fold.hinge(from: 0, to: 180)
            tap(any("project-Atlas"))
            if let row { tap(any(row)) }
            settle()
            try Fold.hinge(from: 180, to: 0)
            settle()
            shot("fold-opened-\(name)-closed")
            XCTAssert(there.waitForExistence(timeout: 5) && there.isHittable, "\(name) is still on screen")
            if row != nil {
                back()
                XCTAssert(any("queueRow").waitForExistence(timeout: 5) && any("queueRow").isHittable, "back from \(name) shows the project")
            }
        }
    }

    func testAnUploadGoesOn() throws {
        guard let url = env["LM_SLOW_URL"] else { throw XCTSkip("Set TEST_RUNNER_LM_SLOW_URL to TestSupport/fault-proxy.ts --seconds 20.") }
        try openDirectly(url)
        let text = "Upload \(Int.random(in: 1000...9999))"
        attach([large])
        send(text)
        XCTAssert(any("uploadProgress").waitForExistence(timeout: 5), "the upload runs")
        try Fold.hinge(from: 0, to: 180)
        XCTAssert(any("uploadProgress").exists, "it still runs when the phone is open")
        shot("fold-upload-open")
        try Fold.hinge(from: 180, to: 0)
        XCTAssert(containing("I got 1 image: image/jpeg").waitForExistence(timeout: 60), "the image arrives")
        XCTAssertFalse(app.buttons["Retry"].exists)
        let sent = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "You: " + text))
        for _ in 0..<5 where sent.count == 0 { scroll(down: false) }
        XCTAssertEqual(sent.count, 1, "one message")
    }

    private func send(_ text: String) {
        type(composerField(), text)
        tap(app.buttons["composerButton"])
    }
}
