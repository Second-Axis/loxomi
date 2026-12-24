import XCTest

/// Sign in with Claude from Settings › Accounts, against the isolated test host's fake Claude OAuth endpoint
/// (apps/ios/TestSupport/test-host.ts). Claude's page is never loaded: the app opens the host's sign-in link
/// through the test host's fake code page (-LMSigninBrowser), which approves it and shows the code.
///
/// Direct: TEST_RUNNER_LM_HOST_URL, TEST_RUNNER_LM_HOST_TOKEN and TEST_RUNNER_LM_SIGNIN_PAGE (the host's signinPage).
/// Relay: TEST_RUNNER_LM_RELAY_PAGE, TEST_RUNNER_LM_RELAY_TOKEN and TEST_RUNNER_LM_SIGNIN_PAGE.
/// Each run signs in once per path under a fixed name, so give each run a fresh test host.
final class SigninUITests: LMUITestCase {
    func testSignInWithClaudeDirect() throws {
        guard let url = env["LM_HOST_URL"], let token = env["LM_HOST_TOKEN"], let page = env["LM_SIGNIN_PAGE"] else {
            throw XCTSkip("Set TEST_RUNNER_LM_HOST_URL, TEST_RUNNER_LM_HOST_TOKEN and TEST_RUNNER_LM_SIGNIN_PAGE to an isolated LM test host.")
        }
        app.launchArguments += ["-LMDirectURL", url, "-LMDirectToken", token, "-LMName", "Studio Mac", "-LMSigninBrowser", page]
        app.launch()
        try signIn(path: "direct", account: "Personal Max")
    }

    func testSignInWithClaudeThroughTheRelay() throws {
        guard let relay = env["LM_RELAY_PAGE"], let token = env["LM_RELAY_TOKEN"], let page = env["LM_SIGNIN_PAGE"] else {
            throw XCTSkip("Set TEST_RUNNER_LM_RELAY_PAGE, TEST_RUNNER_LM_RELAY_TOKEN and TEST_RUNNER_LM_SIGNIN_PAGE (TestSupport/local-relay.ts).")
        }
        app.launchArguments += ["-LMRemotePage", relay, "-LMRemoteIDToken", token, "-LMName", "Away from home", "-LMSigninBrowser", page]
        app.launch()
        try signIn(path: "relay", account: "Team Max")
    }

    /// Add, the code page opened, a code pasted, signed in; then a failed code, and a cancel while it waits.
    private func signIn(path: String, account: String) throws {
        let project = any("project-" + (env["LM_HOST_PROJECT"] ?? "Atlas"))
        XCTAssert(project.waitForExistence(timeout: 30), "the project is listed")
        if !isPad { tap(project) }
        tap(any("accountsRow"))
        let add = app.buttons["signInWithClaude"]
        XCTAssert(any("account-ci-runner").waitForExistence(timeout: 20), "Accounts lists the Mac's accounts")
        XCTAssert(reach(add), "Accounts offers Sign in with Claude below the list")
        settle()
        shot("signin-\(path)-1-accounts")

        // Add: name the account.
        tap(add)
        let name = app.textFields["signinName"]
        XCTAssert(name.waitForExistence(timeout: 10))
        type(name, account)
        settle()
        shot("signin-\(path)-2-name")
        tap(app.buttons["startSignin"])

        // Waiting: open Claude's page (here the fake code page), which shows the code.
        let open = app.buttons["openClaudeSignin"]
        XCTAssert(open.waitForExistence(timeout: 20), "the sign-in waits with Claude's page to open")
        settle()
        shot("signin-\(path)-3-waiting")
        open.tap()
        let code = try codeFromBrowser(shot: "signin-\(path)-4-code-page")
        XCTAssert(code.hasPrefix("fake-code-") && code.contains("#"), "the code page shows a code to paste")

        // Back in LM, the sign-in still waits. Paste the code and send it.
        app.activate()
        let field = app.textFields["signinCode"]
        XCTAssert(field.waitForExistence(timeout: 15), "the sign-in still waits after the browser")
        UIPasteboard.general.string = code
        tap(app.buttons["pasteSigninCode"])
        XCTAssert(wait(field, value: code, timeout: 5), "Paste puts the code in the field")
        settle()
        shot("signin-\(path)-5-code-pasted")
        tap(app.buttons["submitSigninCode"])
        XCTAssert(any("signin-signed_in").waitForExistence(timeout: 20), "the sign-in is signed in")
        XCTAssert(containing(account + " is signed in").exists)
        settle()
        shot("signin-\(path)-6-signed-in")
        tap(app.buttons["signinDone"])
        XCTAssert(reach(any("account-" + account)), "Accounts lists the new sign-in")
        settle()
        shot("signin-\(path)-7-added")

        // A code from another sign-in fails with its typed error.
        XCTAssert(reach(add))
        tap(add)
        type(app.textFields["signinName"], "Work")
        tap(app.buttons["startSignin"])
        XCTAssert(open.waitForExistence(timeout: 20))
        type(app.textFields["signinCode"], "fake-code-0000#not-this-sign-in")
        tap(app.buttons["submitSigninCode"])
        XCTAssert(any("signin-failed").waitForExistence(timeout: 20), "the sign-in fails")
        XCTAssert(containing("That code isn't from this sign-in").exists, "with its typed error")
        settle()
        shot("signin-\(path)-8-failed-code")

        // Try again keeps the name; cancel while it waits.
        tap(app.buttons["signinTryAgain"])
        XCTAssertEqual(app.textFields["signinName"].value as? String, "Work", "Try Again keeps the name")
        tap(app.buttons["startSignin"])
        XCTAssert(open.waitForExistence(timeout: 20))
        tap(app.buttons["cancelSignin"])
        XCTAssert(any("signin-cancelled").waitForExistence(timeout: 20), "the sign-in is cancelled")
        XCTAssert(containing("Nothing was added").exists)
        settle()
        shot("signin-\(path)-9-cancelled")
        tap(app.buttons["signinClose"])
        XCTAssert(add.waitForExistence(timeout: 10), "back on Accounts")
    }

    /// The browser the app opened: wait for the fake code page and read its code.
    private func codeFromBrowser(shot name: String) throws -> String {
        let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        XCTAssert(safari.wait(for: .runningForeground, timeout: 20), "the page opens in the browser")
        let code = safari.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'fake-code-'")).firstMatch
        XCTAssert(code.waitForExistence(timeout: 20), "the code page shows the code")
        // A fresh Simulator's Safari shows a first-run sheet over the page once.
        let firstRun = safari.buttons["Continue"]
        if firstRun.waitForExistence(timeout: 2) { firstRun.tap() }
        Thread.sleep(forTimeInterval: 1)
        shot(name)
        return code.label
    }

    private func wait(_ e: XCUIElement, value: String, timeout: TimeInterval) -> Bool {
        let done = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", value), object: e)
        return XCTWaiter.wait(for: [done], timeout: timeout) == .completed
    }
}
