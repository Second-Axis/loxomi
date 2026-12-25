import XCTest

/// What every LM UI test shares: a fresh app with no saved connections (iPad in landscape, a folding iPhone closed), and
/// helpers to find, tap and type, and to save screenshots. Environment variables reach the test runner with the TEST_RUNNER_ prefix
/// stripped (TEST_RUNNER_LM_SHOTS is LM_SHOTS here).
class LMUITestCase: XCTestCase {
    var app: XCUIApplication!
    let env = ProcessInfo.processInfo.environment
    var isPad: Bool { UIDevice.current.userInterfaceIdiom == .pad }
    /// The photos of TestSupport/test-photos.swift. The picker names a photo by the day it was taken.
    let large = "December 20", screenshot = "December 21"

    override func setUpWithError() throws {
        continueAfterFailure = false
        if isPad { XCUIDevice.shared.orientation = .landscapeLeft }
        if folds { try closePhone() }
        if folds, env["LM_OPEN"] != nil { try Fold.hinge(from: 0, to: 180) }
        app = XCUIApplication()
        app.launchArguments = ["-LMReset", "YES"]
    }

    var folds: Bool { XCUIScreen.screens.count > 1 }

    /// The app's own frame doesn't turn with a folding iPhone. Its window's does.
    var window: XCUIElement { app.windows.firstMatch }

    /// The project's list stands beside the open screen: on iPad, and on an open folding iPhone.
    var columns: Bool { isPad || folds && window.frame.width > 600 }

    func closePhone() throws {
        try Fold.turn(.portrait)
        try Fold.hinge(from: 180, to: 0)
    }

    /// Closed, open both ways up, and closed again.
    func everyPose(_ name: String, _ check: (String) throws -> Void) throws {
        func look(_ pose: String) throws { settle(); shot("fold-\(name)-\(pose)"); try check(pose) }
        try look("closed")
        try Fold.hinge(from: 0, to: 180)
        try look("open-sideways")
        try Fold.turn(.landscapeLeft)
        try look("open-upright")
        try Fold.turn(.portrait)
        try Fold.hinge(from: 180, to: 0)
        try look("closed-again")
    }

    /// Opens the test host's project, straight from its address. With TEST_RUNNER_LM_THROUGH_RELAY=1 through the local relay.
    func openProject(url: String? = nil, token: String? = nil) throws {
        if url == nil, env["LM_THROUGH_RELAY"] != nil {
            let page = try XCTUnwrap(env["LM_RELAY_PAGE"]), id = try XCTUnwrap(env["LM_RELAY_TOKEN"])
            app.launchArguments += ["-LMRemotePage", page, "-LMRemoteIDToken", id, "-LMName", "Away from home"]
        } else {
            guard let url = url ?? env["LM_HOST_URL"], let token = token ?? env["LM_HOST_TOKEN"] else {
                throw XCTSkip("Set TEST_RUNNER_LM_HOST_URL and TEST_RUNNER_LM_HOST_TOKEN to an isolated LM test host.")
            }
            app.launchArguments += ["-LMDirectURL", url, "-LMDirectToken", token, "-LMName", "Studio Mac"]
        }
        app.launch()
        tap(any("project-" + (env["LM_HOST_PROJECT"] ?? "Atlas")))
    }

    /// Opens the project through the local relay as the person with this Google ID token.
    func open(as token: String) throws {
        let page = try XCTUnwrap(env["LM_RELAY_PAGE"])
        app.launchArguments = ["-LMReset", "YES", "-LMRemotePage", page, "-LMRemoteIDToken", token, "-LMName", "Away from home"]
        app.launch()
        let project = any("project-" + (env["LM_HOST_PROJECT"] ?? "Atlas"))
        // With large text its row starts off screen.
        XCTAssert(project.waitForExistence(timeout: 15) || reach(project, inList: true))
        project.tap()
        XCTAssert(any("orchestratorRow").waitForExistence(timeout: 15))
    }

    /// Whether the open screen has this name in its bar.
    func title(_ name: String) -> Bool {
        app.navigationBars[name].waitForExistence(timeout: 10) || app.navigationBars.staticTexts[name].waitForExistence(timeout: 3)
    }

    func any(_ id: String) -> XCUIElement { app.descendants(matching: .any)[id].firstMatch }

    /// The words of a task's state. With columns, its symbol comes first under the same identifier.
    var taskState: XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier == 'taskState' AND elementType != %lu",
                                                             XCUIElement.ElementType.image.rawValue)).firstMatch
    }

    func containing(_ text: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }

    func composerField() -> XCUIElement {
        let view = app.textViews["composer"]
        return view.waitForExistence(timeout: 10) ? view : app.textFields["composer"]
    }

    func tap(_ e: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssert(e.waitForExistence(timeout: 15), "\(e) exists", file: file, line: line)
        e.tap()
    }

    func type(_ e: XCUIElement, _ text: String) {
        tap(e)
        e.typeText(text)
    }

    func replace(_ e: XCUIElement, _ text: String) {
        tap(e)
        clear(e)
        e.typeText(text)
    }

    /// Lets a symbol transition finish before a screenshot.
    func settle() { Thread.sleep(forTimeInterval: 0.6) }

    func clear(_ e: XCUIElement) {
        let value = (e.value as? String) ?? ""
        e.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: value.count))
    }

    /// The system may offer to save the owner token as a password; decline it.
    func dismissSavePassword() {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        for _ in 0..<8 {
            for button in [app.buttons["Not Now"], springboard.buttons["Not Now"]] where button.exists {
                button.tap()
                return
            }
            Thread.sleep(forTimeInterval: 0.5)
        }
    }

    /// Scrolls a list down, then up, until the element is on screen. Rows off screen don't exist yet. A screen that a drag
    /// leaves as it was is at its end. A row of the project's list needs `inList`, for when the list has a column of its own.
    func reach(_ e: XCUIElement, inList: Bool = false) -> Bool {
        for down in [true, false] {
            var last: Data?
            for _ in 0..<20 {
                if e.waitForExistence(timeout: down ? 1 : 0), e.isHittable { return true }
                scroll(down: down, inList: inList)
                let now = screen().pngRepresentation
                if now == last { break }
                last = now
            }
        }
        return e.exists && e.isHittable
    }

    /// Drags about a third of the screen. With columns it drags in the right one, where the open screen is, or in the list.
    func scroll(down: Bool, inList: Bool = false) {
        let x = !columns ? 0.5 : inList ? 0.2 : 0.8
        func at(_ y: CGFloat) -> XCUICoordinate { window.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y)) }
        at(down ? 0.7 : 0.35).press(forDuration: 0.05, thenDragTo: at(down ? 0.35 : 0.7))
    }

    func back() {
        // A closed folding iPhone shows the back button beside the screen's content, outside the navigation bar. With
        // columns, the open screen is the one on the right.
        let button = app.buttons.matching(identifier: "BackButton").allElementsBoundByIndex.max { $0.frame.minX < $1.frame.minX }
        (button ?? app.navigationBars.buttons.element(boundBy: 0)).tap()
    }

    func wait(_ e: XCUIElement, label: String, timeout: TimeInterval) -> Bool {
        let done = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label == %@", label), object: e)
        return XCTWaiter.wait(for: [done], timeout: timeout) == .completed
    }

    /// The screen that is on. A folding iPhone has two, and the one that is off is all black, which makes the smaller file.
    func screen() -> XCUIScreenshot {
        XCUIScreen.screens.map { $0.screenshot() }.max { $0.pngRepresentation.count < $1.pngRepresentation.count }!
    }

    func shot(_ name: String) {
        let screenshot = screen()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let dir = env["LM_SHOTS"] {
            let prefix = env["LM_SHOT_PREFIX"] ?? (isPad ? "ipad" : "iphone")
            try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
            try? screenshot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(prefix)-\(name).png"))
        }
    }

    // MARK: A chat with images, on the direct test host

    var drafts: XCUIElementQuery { app.descendants(matching: .any).matching(identifier: "draftImage") }

    func openDirectly(_ url: String?) throws {
        guard let url, let token = env["LM_HOST_TOKEN"] else { throw XCTSkip("Set TEST_RUNNER_LM_HOST_URL and _TOKEN.") }
        app.launchArguments += ["-LMDirectURL", url, "-LMDirectToken", token, "-LMName", "Studio Mac"]
        openChat()
    }

    func openChat() {
        app.launch()
        tap(any("project-Atlas"))
        tap(any("orchestratorRow"))
        XCTAssert(composerField().waitForExistence(timeout: 15))
    }

    /// Picks photos in the system's picker, in this order, and waits until they are ready to send.
    func attach(_ days: [String]) {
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
