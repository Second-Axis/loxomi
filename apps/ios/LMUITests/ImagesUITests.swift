import XCTest

/// Images in a chat, with the system's photo picker and an isolated test host whose agent says which images it got.
/// The simulator's library needs the two photos of TestSupport/test-photos.swift.
///
/// Direct: TEST_RUNNER_LM_HOST_URL and TEST_RUNNER_LM_HOST_TOKEN. Relay: TEST_RUNNER_LM_RELAY_PAGE and _TOKEN.
/// TEST_RUNNER_LM_OLD_HOST: that host is from before LM kept images. TEST_RUNNER_LM_FAULT_URL: TestSupport/fault-proxy.ts
/// in front of the direct host. TEST_RUNNER_LM_DESKTOP_TEXT: the text of a message with one image sent from the desktop.
final class ImagesUITests: LMUITestCase {
    /// The picker names a photo by the day it was taken.
    private let large = "December 20", screenshot = "December 21"

    func testImagesOverADirectConnection() throws {
        try openDirectly(env["LM_HOST_URL"])
        if env["LM_OLD_HOST"] != nil { try sendToAnOlderHost("direct") } else { try send("direct") }
    }

    func testImagesThroughTheRelay() throws {
        guard let page = env["LM_RELAY_PAGE"], let token = env["LM_RELAY_TOKEN"] else { throw XCTSkip("Set TEST_RUNNER_LM_RELAY_PAGE and _TOKEN.") }
        app.launchArguments += ["-LMRemotePage", page, "-LMRemoteIDToken", token, "-LMName", "Away from home"]
        openChat()
        if env["LM_OLD_HOST"] != nil { try sendToAnOlderHost("relay") } else { try send("relay") }
    }

    /// The upload is cut, then the answer is lost, then it works: one message, with its image.
    func testAFailedUploadIsSentOnce() throws {
        guard let url = env["LM_FAULT_URL"] else { throw XCTSkip("Set TEST_RUNNER_LM_FAULT_URL to TestSupport/fault-proxy.ts.") }
        try openDirectly(url)
        let text = "Retry \(Int.random(in: 1000...9999))"
        attach([large])
        type(composerField(), text)
        tap(app.buttons["composerButton"])
        XCTAssert(any("uploadProgress").waitForExistence(timeout: 5), "the upload shows its progress")
        shot("images-retry-1-uploading")
        XCTAssert(app.staticTexts["Can't reach LM right now."].waitForExistence(timeout: 30), "the cut upload fails")
        XCTAssert(any("pendingImages").exists && containing(text).exists, "the text and the image stay")
        shot("images-retry-2-failed")
        tap(app.buttons["Retry"])
        // The host has the message now, although its answer never came. The message settles the entry when it arrives,
        // unless the owner taps Retry first.
        if app.buttons["Retry"].waitForExistence(timeout: 2) { app.buttons["Retry"].tap() }
        XCTAssert(containing("I got 1 image: image/jpeg").waitForExistence(timeout: 30))
        XCTAssert(any("messageImage").waitForExistence(timeout: 20))
        Thread.sleep(forTimeInterval: 3)
        XCTAssertFalse(app.buttons["Retry"].exists)
        XCTAssertEqual(app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "You: " + text)).count, 1, "one message")
        shot("images-retry-3-sent-once")
    }

    /// The simulator's camera opens but never takes a picture, so this ends without one.
    func testTheCameraOpensAndCloses() throws {
        try openDirectly(env["LM_HOST_URL"])
        tap(app.buttons["attachImages"])
        guard app.buttons["Take Photo"].waitForExistence(timeout: 3) else { throw XCTSkip("This device has no camera.") }
        app.buttons["Take Photo"].tap()
        let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Allow"]
        if allow.waitForExistence(timeout: 5) { allow.tap() }
        XCTAssert(app.buttons["PhotoCapture"].waitForExistence(timeout: 15), "the camera is open")
        tap(app.buttons["DismissButton"])
        XCTAssert(composerField().waitForExistence(timeout: 10))
        XCTAssertEqual(drafts.count, 0)
    }

    func testAnImageFromTheDesktopShows() throws {
        guard let text = env["LM_DESKTOP_TEXT"] else { throw XCTSkip("Set TEST_RUNNER_LM_DESKTOP_TEXT.") }
        try openDirectly(env["LM_HOST_URL"])
        XCTAssert(containing("You: " + text).waitForExistence(timeout: 20))
        XCTAssert(any("messageImage").waitForExistence(timeout: 20))
        settle()
        shot("images-from-desktop")
    }

    // MARK: Steps

    private func send(_ path: String) throws {
        let button = app.buttons["composerButton"], attachButton = app.buttons["attachImages"]
        XCTAssertEqual(attachButton.label, "Attach Images")
        shot("images-\(path)-1-composer")
        attach([large, screenshot])
        XCTAssertEqual(drafts.allElementsBoundByIndex.map { $0.label }, ["Image 1", "Image 2"])
        XCTAssertEqual(app.buttons["removeImage-2"].label, "Remove image 2")
        settle()
        shot("images-\(path)-2-preview")
        tap(app.buttons["removeImage-2"])
        XCTAssertEqual(drafts.count, 1)
        type(composerField(), "What is in this photo?")
        tap(button)
        XCTAssert(containing("I got 1 image: image/jpeg").waitForExistence(timeout: 30), "the agent got the photo")
        XCTAssert(any("messageImage").waitForExistence(timeout: 20), "the chat shows it")
        // The chat may hold images of an earlier run.
        let newest = app.descendants(matching: .any).matching(identifier: "messageImage").allElementsBoundByIndex.last!
        XCTAssertEqual(newest.label, "Attached image")
        XCTAssertFalse(any("pendingImages").exists)
        app.swipeDown()
        settle()
        shot("images-\(path)-3-chat")
        tap(newest)
        XCTAssert(any("openedImage").waitForExistence(timeout: 5), "a tap opens it")
        shot("images-\(path)-4-opened")
        tap(app.buttons["Done"])

        attach([screenshot])
        XCTAssert(button.isEnabled, "images can go without text")
        tap(button)
        XCTAssert(containing("I got 1 image: image/png").waitForExistence(timeout: 30), "a message of only images arrives")
        settle()
        shot("images-\(path)-5-only-images")
    }

    /// A host from before this version: images go with text, the app says when it needs some, and history has a placeholder.
    private func sendToAnOlderHost(_ path: String) throws {
        attach([large])
        XCTAssert(any("composerNote").waitForExistence(timeout: 10))
        XCTAssertEqual(any("composerNote").label, "Add a few words to send with the images. This version of LM doesn't take images alone.")
        XCTAssertFalse(app.buttons["composerButton"].isEnabled)
        XCTAssertEqual(drafts.count, 1, "the image stays")
        shot("images-older-\(path)-1-needs-text")
        type(composerField(), "What is in this photo?")
        tap(app.buttons["composerButton"])
        XCTAssert(containing("I got 1 image: image/jpeg").waitForExistence(timeout: 30), "the agent got the photo")
        XCTAssert(any("imageNotSaved").waitForExistence(timeout: 10))
        settle()
        shot("images-older-\(path)-2-not-saved")
    }

    private var drafts: XCUIElementQuery { app.descendants(matching: .any).matching(identifier: "draftImage") }

    private func openDirectly(_ url: String?) throws {
        guard let url, let token = env["LM_HOST_TOKEN"] else { throw XCTSkip("Set TEST_RUNNER_LM_HOST_URL and _TOKEN.") }
        app.launchArguments += ["-LMDirectURL", url, "-LMDirectToken", token, "-LMName", "Studio Mac"]
        openChat()
    }

    private func openChat() {
        app.launch()
        tap(any("project-Atlas"))
        tap(any("orchestratorRow"))
        XCTAssert(composerField().waitForExistence(timeout: 15))
    }

    /// Picks photos in the system's picker, in this order, and waits until they are ready to send.
    private func attach(_ days: [String]) {
        let before = drafts.count
        tap(app.buttons["attachImages"])
        // A device with a camera offers both.
        if app.buttons["Photo Library"].waitForExistence(timeout: 3) { app.buttons["Photo Library"].tap() }
        for day in days {
            let photo = app.images.matching(NSPredicate(format: "label CONTAINS %@", day)).firstMatch
            XCTAssert(photo.waitForExistence(timeout: 20), "the picker lists the photo of \(day)")
            photo.tap()
        }
        tap(app.buttons["Add"].firstMatch)
        var ready = false
        for _ in 0..<60 where !ready {
            Thread.sleep(forTimeInterval: 0.5)
            ready = drafts.count == before + days.count && !drafts.allElementsBoundByIndex.contains { $0.label.contains("loading") }
        }
        XCTAssert(ready, "the photos are ready")
    }
}
