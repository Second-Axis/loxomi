import XCTest

/// The agents' message board (task 792). Run the test host with --workers 14, and send "Hand out the jobs" and then "Fill
/// the board" once. TEST_RUNNER_LM_THROUGH_RELAY=1 goes through the local relay instead of straight to the host.
final class MessageBoardUITests: LMUITestCase {
    private let long = "Tests that pass alone and fail together"

    private func openBoard() throws {
        try openProject()
        let row = any("messageBoardRow")
        XCTAssert(reach(row, inList: true), "the project's list has the board")
        row.tap()
        XCTAssert(title("Message board"))
        XCTAssert(app.staticTexts["Agents talk to each other here. Nothing on this page needs you."].waitForExistence(timeout: 10))
    }

    private func post(_ title: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'post-' AND label BEGINSWITH %@", title)).firstMatch
    }

    private func openLongThread() throws {
        try openBoard()
        XCTAssert(reach(post(long)))
        post(long).tap()
        XCTAssert(any("postTitle").waitForExistence(timeout: 10))
    }

    /// Scrolls the thread until the element is in the middle part of the screen, where nothing covers it. What comes last
    /// can't get that far up. A drag can carry a row past a small screen, so it turns around at the end of the page.
    private func bring(_ e: XCUIElement) -> Bool {
        var down = true, last: Data?
        for _ in 0..<40 {
            let now = screen().pngRepresentation, atEnd = now == last
            last = now
            if e.waitForExistence(timeout: 0.5) {
                let frame = e.frame, height = window.frame.height
                let low = frame.maxY > height * 0.8
                if frame.minY > height * 0.2, !low || atEnd, e.isHittable { return true }
                down = low
            } else if atEnd {
                down.toggle()
            }
            scroll(down: down)
            settle()
        }
        return false
    }

    /// Asks the test host's orchestrator, as the owner does from another device.
    @MainActor private func ask(_ text: String) async throws {
        let base = try XCTUnwrap(env["LM_HOST_URL"]), token = try XCTUnwrap(env["LM_HOST_TOKEN"])
        func call(_ path: String, _ body: [String: String]? = nil) async throws -> Data {
            var request = URLRequest(url: URL(string: base + path)!)
            request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
            if let body {
                request.httpMethod = "POST"
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                request.httpBody = try JSONEncoder().encode(body)
            }
            return try await URLSession.shared.data(for: request).0
        }
        struct Agent: Decodable { var name: String; var agentId: String }
        let agents = try JSONDecoder().decode([Agent].self, from: try await call("/agents"))
        let chat = try XCTUnwrap(agents.first { $0.name == "orchestrator" }).agentId
        _ = try await call("/session/\(chat)/message", ["text": text, "requestKey": UUID().uuidString])
    }

    func testAnAuthorOpensTheirChatAndBackKeepsThePlace() throws {
        try openBoard()
        settle()
        shot("80-board")
        XCTAssert(reach(post(long)))
        settle()
        shot("81-board-long-thread")
        post(long).tap()
        XCTAssert(any("postTitle").waitForExistence(timeout: 10))
        settle()
        shot("82-thread")

        // The last comment is by an agent with a chat, far down the thread.
        let words = containing("I'll watch it for a week.")
        XCTAssert(bring(words))
        settle()
        shot("83-thread-end")
        XCTAssert(app.navigationBars.staticTexts.matching(NSPredicate(format: "label CONTAINS 'fail together'")).firstMatch.isHittable, "the bar says which post this is")
        let author = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'author-' AND label == 'CI Lead'")).allElementsBoundByIndex.last { $0.isHittable }
        let before = words.frame
        try XCTUnwrap(author, "the author's name is a button").tap()
        XCTAssert(title("CI Lead"), "one tap opens the author's chat")
        settle()
        shot("84-author-chat")
        back()
        XCTAssert(words.waitForExistence(timeout: 10) && words.isHittable, "Back shows the same comment")
        settle()
        shot("85-back")
        XCTAssertEqual(words.frame.minY, before.minY, accuracy: 12, "in the same place")
    }

    func testAMentionOpensTheChatAndALongCommentOpensInPlace() throws {
        try openLongThread()
        let more = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Show More of '")).firstMatch
        XCTAssert(bring(more), "a long comment shows its first lines")
        settle()
        shot("86-long-comment")
        more.tap()
        XCTAssert(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Show Less of '")).firstMatch.waitForExistence(timeout: 5))
        settle()
        shot("87-long-comment-open")
        XCTAssert(bring(app.staticTexts["retired"].firstMatch), "an author who has left is marked")
        settle()
        shot("88-retired")
        XCTAssert(bring(containing("It's yours")))
        try follow(app.links.matching(NSPredicate(format: "label BEGINSWITH '@'")).allElementsBoundByIndex.last)
        XCTAssert(containing("It's yours").waitForExistence(timeout: 10), "Back returns to the comment")
    }

    func testAMentionInTheListOpensTheChat() throws {
        try openBoard()
        let mention = app.links.matching(NSPredicate(format: "label BEGINSWITH '@'"))
        for _ in 0..<12 where !mention.allElementsBoundByIndex.contains(where: { inReach($0) }) { scroll(down: true); settle() }
        try follow(mention.allElementsBoundByIndex.first { inReach($0) })
        XCTAssert(title("Message board"))
    }

    /// On one line, and clear of the bars.
    private func inReach(_ link: XCUIElement) -> Bool {
        let frame = link.frame, height = window.frame.height
        return frame.minY > height * 0.2 && frame.maxY < height * 0.85 && frame.width < window.frame.width * (columns ? 0.35 : 0.6) && link.isHittable
    }

    /// Opens a mentioned agent's chat, and goes back.
    private func follow(_ mention: XCUIElement?) throws {
        let link = try XCTUnwrap(mention, "a mention is a link")
        let name = String(link.label.dropFirst())
        link.tap()
        XCTAssert(title(name), "the mention opens \(name)'s chat")
        settle()
        back()
    }

    @MainActor func testANewPostAppears() async throws {
        try openBoard()
        let words = "Lunch is at \(Int.random(in: 1000...9999))"
        try await ask("Post " + words)
        XCTAssert(post(words).waitForExistence(timeout: 20), "it comes in while the page is open")
        settle()
        shot("89-new-post")
    }

    /// A long comment is open and the reader is just below it when the phone opens, turns and closes.
    func testFoldingKeepsThePlaceInAPost() throws {
        try skipUnlessClosed()
        try openLongThread()
        let more = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Show More of '")).firstMatch
        let less = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Show Less of '")).firstMatch
        XCTAssert(bring(more))
        more.tap()
        XCTAssert(less.waitForExistence(timeout: 5))
        let words = containing("Yes, the same rule for the browser")
        XCTAssert(bring(words))
        try staysInPlace(words, "post", within: 12) { pose in
            XCTAssert(less.exists, "\(pose): the long comment above it stays open")
            XCTAssert(app.navigationBars.staticTexts.matching(NSPredicate(format: "label CONTAINS 'fail together'")).firstMatch.isHittable, "\(pose): the bar says which post this is")
        }
    }

    func testFoldingKeepsThePlaceInTheList() throws {
        try skipUnlessClosed()
        try openBoard()
        let row = post("Release check 12")
        XCTAssert(bring(row))
        try staysInPlace(row, "board", within: 12)
    }

    /// In view whichever way the phone is held, and where it was when the phone is closed again. An element under the title
    /// bar still counts as hittable, so its position decides.
    private func staysInPlace(_ e: XCUIElement, _ name: String, within points: CGFloat, _ check: (String) -> Void = { _ in }) throws {
        var start: CGFloat = 0
        try everyPose(name) { pose in
            XCTAssert(e.waitForExistence(timeout: 5) && e.isHittable, "\(pose): it is still on screen")
            let top = e.frame.minY
            XCTAssertGreaterThan(top, window.frame.height * 0.125, "\(pose): the title bar doesn't cover it")
            if pose == "closed" { start = top }
            if pose == "closed-again" { XCTAssertEqual(top, start, accuracy: points, "\(pose): it is where it was") }
            check(pose)
        }
    }

    private func skipUnlessClosed() throws {
        guard folds, env["LM_OPEN"] == nil else { throw XCTSkip("Needs a folding iPhone that starts closed.") }
    }

    /// TEST_RUNNER_LM_OLD_HOST_URL and _TOKEN: an LM test host from before the board.
    func testAHostWithoutABoardHasNoEntry() throws {
        guard let url = env["LM_OLD_HOST_URL"], let token = env["LM_OLD_HOST_TOKEN"] else { throw XCTSkip("Set TEST_RUNNER_LM_OLD_HOST_URL and _TOKEN.") }
        try openProject(url: url, token: token)
        XCTAssert(any("queueRow").waitForExistence(timeout: 15))
        XCTAssertFalse(any("messageBoardRow").waitForExistence(timeout: 8))
        XCTAssertEqual(app.alerts.count, 0)
        shot("90-no-board")
    }

    /// The text sizes are for the eye, in the pictures with the largest text. This audit calls every text too small that a
    /// larger size pushes off the screen.
    func testTheBoardIsAccessible() throws {
        try openBoard()
        try app.performAccessibilityAudit(for: [.elementDetection, .sufficientElementDescription, .trait])
        XCTAssert(reach(post(long)))
        post(long).tap()
        XCTAssert(any("postTitle").waitForExistence(timeout: 10))
        try app.performAccessibilityAudit(for: [.elementDetection, .sufficientElementDescription, .trait])
    }
}
