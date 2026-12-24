import XCTest

/// Settings › Accounts lists the Mac's accounts with their usage (task 370), against the isolated test host's stub
/// accounts (apps/ios/TestSupport/test-host.ts): a setup token a run reported on, one whose token is missing, a Sign in
/// with Claude account and Codex's own login. Same environment variables as OwnerFlowUITests. For dark mode, set the
/// Simulator first (xcrun simctl ui <device> appearance dark) and name its screenshots with TEST_RUNNER_LM_SHOT_PREFIX.
final class AccountsUITests: LMUITestCase {
    func testListsTheMacsAccountsDirect() throws {
        guard let url = env["LM_HOST_URL"], let token = env["LM_HOST_TOKEN"] else {
            throw XCTSkip("Set TEST_RUNNER_LM_HOST_URL and TEST_RUNNER_LM_HOST_TOKEN to an isolated LM test host.")
        }
        app.launchArguments += ["-LMDirectURL", url, "-LMDirectToken", token, "-LMName", "Studio Mac"]
        try listsAccounts(path: "direct")
        // The largest text: names, status and figures stack instead of truncating.
        app.terminate()
        app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXL"]
        app.launch()
        openAccounts()
        XCTAssert(any("account-ci-runner").waitForExistence(timeout: 20))
        settle()
        shot("accounts-direct-4-large-text")
        scroll(down: true)
        settle()
        shot("accounts-direct-5-large-text-more")
    }

    func testListsTheMacsAccountsThroughTheRelay() throws {
        guard let page = env["LM_RELAY_PAGE"], let token = env["LM_RELAY_TOKEN"] else {
            throw XCTSkip("Set TEST_RUNNER_LM_RELAY_PAGE and TEST_RUNNER_LM_RELAY_TOKEN to a local relay (TestSupport/local-relay.ts).")
        }
        app.launchArguments += ["-LMRemotePage", page, "-LMRemoteIDToken", token, "-LMName", "Away from home"]
        try listsAccounts(path: "relay")
    }

    private func openAccounts() {
        let project = any("project-" + (env["LM_HOST_PROJECT"] ?? "Atlas"))
        XCTAssert(project.waitForExistence(timeout: 30), "the project is listed")
        if !isPad { tap(project) }
        XCTAssert(any("queueRow").waitForExistence(timeout: 15))
        XCTAssert(reach(any("accountsRow")), "the project's list has Accounts")
        any("accountsRow").tap()
    }

    private func listsAccounts(path: String) throws {
        app.launch()
        openAccounts()
        // Claude Code first, then Codex, each row with its status and its windows.
        XCTAssert(any("account-ci-runner").waitForExistence(timeout: 20), "the setup token is listed")
        XCTAssert(containing("Live usage isn't available for this account").exists, "a setup token says why it has no live usage")
        XCTAssert(window("This week", "60% left").exists, "with the figures its last run reported")
        XCTAssert(any("account-old-laptop").exists, "a token with a problem is listed")
        XCTAssert(containing("Token missing on the host").exists, "with what is wrong")
        settle()
        shot("accounts-\(path)-1")
        XCTAssert(reach(any("account-Studio Max")), "the Sign in with Claude account is listed")
        XCTAssert(reach(window("5-hour", "77% left")), "with the plan usage the host keeps")
        XCTAssert(reach(any("account-codex-local")), "Codex's own login is listed")
        XCTAssert(reach(window("5-hour", "64% left")), "with its usage")
        XCTAssert(reach(app.buttons["signInWithClaude"]), "Sign in with Claude stays below the list")
        XCTAssertFalse(containing("owner@example.com").exists || containing("studio@example.com").exists, "no email leaves the Mac")
        settle()
        shot("accounts-\(path)-2-more")
        // Pull to refresh keeps the list.
        for _ in 0..<8 { scroll(down: false) }
        let top = any("account-ci-runner").coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2))
        top.press(forDuration: 0.05, thenDragTo: top.withOffset(CGVector(dx: 0, dy: 400)))
        XCTAssert(any("account-ci-runner").waitForExistence(timeout: 10), "the list stays after a refresh")
        settle()
        shot("accounts-\(path)-3-refreshed")
    }

    /// One plan window: read as its name, then what is left and when it resets.
    private func window(_ label: String, _ value: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND value BEGINSWITH %@", label, value)).firstMatch
    }
}
