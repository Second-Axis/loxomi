import XCTest

/// What every LM UI test shares: a fresh app with no saved connections (iPad in landscape), and helpers to find,
/// tap and type, and to save screenshots. Environment variables reach the test runner with the TEST_RUNNER_ prefix
/// stripped (TEST_RUNNER_LM_SHOTS is LM_SHOTS here).
class LMUITestCase: XCTestCase {
    var app: XCUIApplication!
    let env = ProcessInfo.processInfo.environment
    var isPad: Bool { UIDevice.current.userInterfaceIdiom == .pad }

    override func setUpWithError() throws {
        continueAfterFailure = false
        if isPad { XCUIDevice.shared.orientation = .landscapeLeft }
        app = XCUIApplication()
        app.launchArguments = ["-LMReset", "YES"]
    }

    func any(_ id: String) -> XCUIElement { app.descendants(matching: .any)[id].firstMatch }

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

    func back() {
        app.navigationBars.buttons.element(boundBy: 0).tap()
    }

    func wait(_ e: XCUIElement, label: String, timeout: TimeInterval) -> Bool {
        let done = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label == %@", label), object: e)
        return XCTWaiter.wait(for: [done], timeout: timeout) == .completed
    }

    func shot(_ name: String) {
        let screenshot = XCUIScreen.main.screenshot()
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
}
