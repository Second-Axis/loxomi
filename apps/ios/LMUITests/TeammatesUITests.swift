import XCTest

/// Settings › Teammates (task 1338), through the local relay. It needs what TeamUITests needs, and a fresh test host for each
/// test. The message that the app shows goes to the local relay's stand-in for the invited person, who joins with LM.app's own code.
final class TeammatesUITests: LMUITestCase {
    private struct Used: Decodable { var joined: String; var project: String?; var again: String? }
    /// What happens when the invited person uses this message: LM.app's join, then the same code once more.
    private func use(_ message: String) throws -> Used {
        var request = URLRequest(url: try XCTUnwrap(URL(string: try XCTUnwrap(env["LM_RELAY_PAGE"]) + "invited")), timeoutInterval: 30)
        request.httpMethod = "POST"
        request.httpBody = Data(message.utf8)
        nonisolated(unsafe) var answer: Data?
        let done = expectation(description: "the invited person used the message")
        URLSession.shared.dataTask(with: request) { data, _, _ in answer = data; done.fulfill() }.resume()
        wait(for: [done], timeout: 40)
        return try JSONDecoder().decode(Used.self, from: try XCTUnwrap(answer))
    }
    private func openTeammates(as token: String) throws {
        try open(as: token)
        let row = any("teammatesRow")
        XCTAssert(reach(row, inList: true))
        row.tap()
        XCTAssert(title("Teammates"))
        XCTAssert(containing("Capacity").waitForExistence(timeout: 15))
    }
    private func row(_ who: String) -> XCUIElement { any("teammate-\(who)@corp.example.com") }
    private func row(_ who: String, says: String) -> Bool {
        let e = app.descendants(matching: .any).matching(NSPredicate(format: "identifier == %@ AND label CONTAINS %@", "teammate-\(who)@corp.example.com", says)).firstMatch
        return e.waitForExistence(timeout: 15) || reach(e)
    }
    private func choice(_ title: String) -> XCUIElement { app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", title)).firstMatch }
    private func chosen(_ title: String) -> Bool {
        let done = XCTNSPredicateExpectation(predicate: NSPredicate(format: "isSelected == true AND isEnabled == true"), object: choice(title))
        return XCTWaiter.wait(for: [done], timeout: 10) == .completed
    }
    /// Adds a person and gives back the message.
    private func add(_ email: String) -> String {
        let add = any("addTeammate")
        XCTAssert(reach(add))
        add.tap()
        // Return puts the keyboard away. With large text it covers the place where a drag starts.
        type(app.textFields["teammateEmail"], email + "\n")
        let confirm = any("confirmAddTeammate")
        XCTAssert(reach(confirm))
        confirm.tap()
        return message()
    }
    private func message() -> String {
        XCTAssert(app.buttons["inviteDone"].firstMatch.waitForExistence(timeout: 20))
        let message = any("inviteMessage")
        // With large text it starts off screen.
        XCTAssert(message.waitForExistence(timeout: 3) || reach(message))
        return message.label
    }
    private func newCode() -> String {
        let button = any("newSigninCode")
        XCTAssert(reach(button))
        button.tap()
        tap(app.buttons["Issue Code"].firstMatch)
        return message()
    }
    /// Opens the app switcher, for a picture of what it shows of a code.
    private func switcher() {
        let home = XCUIApplication(bundleIdentifier: "com.apple.springboard").windows.firstMatch
        func at(_ y: CGFloat) -> XCUICoordinate { home.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: y)) }
        at(0.995).press(forDuration: 0.05, thenDragTo: at(0.5), withVelocity: .slow, thenHoldForDuration: 1)
        settle()
    }
    private func done() {
        XCTAssert(reach(any("inviteDone")))
        any("inviteDone").tap()
        XCTAssert(any("inviteMessage").waitForNonExistence(timeout: 5))
    }

    func testTheOwnerInvitesATeammateWhoGetsInOnce() throws {
        guard let owner = env["LM_RELAY_TOKEN"], env["LM_TEAMMATE_TOKEN"] != nil else {
            throw XCTSkip("Start test-host.ts and local-relay.ts with --teammates.")
        }
        try openTeammates(as: owner)
        XCTAssert(chosen("Team,") || chosen("Team"), "the host's choice")
        choice("Personal").tap()
        XCTAssert(chosen("Personal"))
        choice("Team").tap()
        XCTAssert(chosen("Team"))
        XCTAssertFalse(any("teamProblem").exists)
        XCTAssert(row("kabir.singh", says: "Member · 1 account"))
        settle()
        shot("90-teammates")

        tap(any("addTeammate"))
        let field = app.textFields["teammateEmail"]
        type(field, "noa")
        XCTAssert(reach(any("teammateReach")), "what a teammate's agents can reach")
        XCTAssert(any("teammateReach").label.contains("also files Git ignores, such as .env"))
        XCTAssert(reach(any("confirmAddTeammate")))
        settle()
        shot("91-add")
        any("confirmAddTeammate").tap()
        XCTAssert(containing("Use their workspace email").waitForExistence(timeout: 5))
        XCTAssert(reach(field))
        replace(field, "noa@corp.example.com")
        XCTAssert(reach(any("confirmAddTeammate")))
        any("confirmAddTeammate").tap()

        let sent = message()
        XCTAssert(sent.hasPrefix("Join Atlas in LM:"), sent)
        XCTAssert(sent.contains("sign in with Google as noa@corp.example.com."))
        XCTAssert(sent.contains("lm1_"))
        settle()
        shot("92-message")
        // Neither a swipe nor leaving the app loses a code that nobody can see again.
        app.swipeDown(velocity: .fast)
        XCUIDevice.shared.press(.home)
        switcher()
        shot("93-switcher")
        app.activate()
        XCTAssertEqual(message(), sent)
        tap(any("copyInvite"))
        XCTAssert(app.buttons["Copied"].waitForExistence(timeout: 3))
        any("shareInvite").tap()
        XCTAssert(app.otherElements["ActivityListView"].waitForExistence(timeout: 15), "the share sheet")
        settle()
        shot("93-share-sheet")
        let close = app.buttons["header.closeButton"].firstMatch
        if close.waitForExistence(timeout: 3) { close.tap() } else { window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.05)).tap() }
        XCTAssert(app.otherElements["ActivityListView"].waitForNonExistence(timeout: 10))
        done()
        XCTAssert(row("noa", says: "Member · No accounts"))

        let used = try use(sent)
        XCTAssertEqual([used.joined, used.project, used.again], ["joined", "Atlas", "enrollment_invalid"], "in once, and not twice")

        XCTAssert(reach(row("noa")))
        row("noa").tap()
        XCTAssert(any("newSigninCode").waitForExistence(timeout: 10))
        choice("Admin").tap()
        XCTAssert(chosen("Admin"))
        settle()
        shot("94-teammate")
        let remove = any("removeTeammate")
        XCTAssert(reach(remove))
        remove.tap()
        let confirm = app.buttons["Remove Teammate"].firstMatch
        XCTAssert(confirm.waitForExistence(timeout: 5))
        settle()
        shot("95-remove")
        confirm.tap()
        XCTAssert(title("Teammates"))
        XCTAssert(row("noa", says: "Admin · removed"))
        settle()
        shot("96-removed")
    }

    /// A code that nobody can see again is still there after the phone opens and closes, and the sheet still works.
    func testFoldingKeepsTheInvitation() throws {
        guard folds, env["LM_OPEN"] == nil else { throw XCTSkip("Needs a closed folding iPhone.") }
        guard let owner = env["LM_RELAY_TOKEN"], env["LM_TEAMMATE_TOKEN"] != nil else {
            throw XCTSkip("Start test-host.ts and local-relay.ts with --teammates.")
        }
        try openTeammates(as: owner)
        let sent = add("noa@corp.example.com")
        try everyPose("invitation") { XCTAssertEqual(message(), sent, $0) }
        done()
        XCTAssert(row("noa", says: "Member"))
    }

    func testAMemberSeesTheListAndAnAdminInvites() throws {
        guard let owner = env["LM_RELAY_TOKEN"], let kabir = env["LM_TEAMMATE_TOKEN"] else {
            throw XCTSkip("Start test-host.ts and local-relay.ts with --teammates.")
        }
        try openTeammates(as: kabir)
        XCTAssert(containing("Only the owner can change this.").waitForExistence(timeout: 10))
        // The host gives a member the others' names without their addresses.
        let riya = any("teammate-riya")
        XCTAssert(reach(riya))
        XCTAssert(riya.label.hasPrefix("riya") && riya.label.contains("Member") && !riya.label.contains("@"), riya.label)
        XCTAssertFalse(any("addTeammate").exists)
        riya.tap()
        XCTAssertFalse(any("newSigninCode").waitForExistence(timeout: 2), "nothing to change")
        settle()
        shot("97-member")

        try openTeammates(as: owner)
        XCTAssert(reach(row("kabir.singh")))
        row("kabir.singh").tap()
        XCTAssert(reach(any("newSigninCode")))
        XCTAssert(reach(choice("Admin")))
        choice("Admin").tap()
        XCTAssert(chosen("Admin"))

        try openTeammates(as: kabir)
        XCTAssert(containing("Only the owner can change this.").waitForExistence(timeout: 10))
        let first = add("omar@corp.example.com")
        XCTAssert(first.contains("sign in with Google as omar@corp.example.com."))
        done()
        XCTAssert(reach(row("omar")))
        row("omar").tap()
        let second = newCode()
        XCTAssertNotEqual(first, second)
        settle()
        shot("98-admin-new-code")
        _ = reach(any("shareInvite"))
        settle()
        shot("99-admin-new-code-top")
        done()
        XCTAssertEqual(try use(first).joined, "enrollment_invalid", "the newer code replaced it")
        let used = try use(second)
        XCTAssertEqual([used.joined, used.again], ["joined", "enrollment_invalid"])
    }
}
