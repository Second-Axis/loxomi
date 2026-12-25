import XCTest
@testable import LM

private func json(_ text: String) -> JSONValue { try! JSONValue.decode(Data(text.utf8)) }
private let now = Date(timeIntervalSince1970: 1_798_027_200) // 2026-12-23 12:00 UTC
private func ms(_ hours: Double) -> Int { Int((now.timeIntervalSince1970 + hours * 3600) * 1000) }

/// Settings › Accounts (task 370): the rows the host sends the owner, and the desktop's words for them.
final class AccountsTests: XCTestCase {
    private func row(_ fields: String, id: String = "acc_1", provider: String = "claude", source: String = "claude-signin") -> ConnectedAccount? {
        ConnectedAccount(json: json(#"{"id":"\#(id)","provider":"\#(provider)","label":"Work","holder":"user:owner","mine":true,"source":"\#(source)","state":"connected","pool":{"eligible":true},\#(fields)}"#))
    }

    func testDecodesASignInWithClaudeRow() throws {
        let a = try XCTUnwrap(row(#""windows":[{"name":"plan","kind":"five_hour","usedPercent":23,"windowMinutes":300,"resetsAt":\#(ms(2))},{"name":"plan","kind":"seven_day","usedPercent":41,"windowMinutes":10080,"resetsAt":\#(ms(60))},{"name":"plan","kind":"seven_day_sonnet","usedPercent":12,"windowMinutes":10080,"resetsAt":null}],"checkedAt":\#(ms(-0.05)),"usage":"reported","lastCheck":{"at":\#(ms(-0.05)),"ok":true},"live":true,"account":null"#, id: "signin-0123456789abcdef"))
        XCTAssertTrue(a.isListed)
        XCTAssertEqual(a.statusText, "Connected")
        XCTAssertNil(a.holderText)
        XCTAssertEqual(a.windows?.map(\.remaining), [77, 59, 88])
        XCTAssertEqual(UsageWindow.labels(a.windows ?? []), ["5-hour", "This week", "This week · Sonnet"])
        XCTAssertEqual(a.windows?.first?.resetsAt, now.addingTimeInterval(2 * 3600))
        let usage = AccountUsage(a, now: now)
        XCTAssertEqual(usage.note, "As of 3m ago")
        XCTAssertNil(usage.empty)
        XCTAssertNil(usage.statement)
    }

    func testDecodesASetupTokenRowWhoseUsageComesFromRuns() throws {
        let a = try XCTUnwrap(row(#""windows":[{"name":"observed","kind":"seven_day","usedPercent":40,"windowMinutes":null,"resetsAt":\#(ms(48)),"runStatus":"ok"},{"name":"observed","kind":"five_hour","usedPercent":null,"windowMinutes":null,"resetsAt":null,"runStatus":"warning"}],"checkedAt":\#(ms(-3)),"usage":"reported","live":false"#, source: "setup-token"))
        let usage = AccountUsage(a, now: now)
        XCTAssertEqual(usage.statement, "Live usage isn't available for this account")
        XCTAssertEqual(usage.note, "Last run 3h ago")
        XCTAssertEqual(UsageWindow.labels(usage.windows), ["This week", "5-hour"])
        XCTAssertEqual(usage.windows.map(\.remaining), [60, nil])
        XCTAssertEqual(usage.windows[1].unmeasuredWords, "Near limit", "a window without a number says the host's word")
    }

    func testDecodesACodexRowFromTheHostsOwnRoute() throws {
        // The host's own route sends ISO times; the bridge sends epoch milliseconds.
        let a = try XCTUnwrap(row(#""windows":[{"name":"primary","usedPercent":36,"windowMinutes":300,"resetsAt":\#(ms(3))},{"name":"secondary","usedPercent":64,"windowMinutes":10080,"resetsAt":\#(ms(100))}],"checkedAt":"2026-12-23T11:50:00.000Z","usage":"reported","lastCheck":{"at":"2026-12-23T11:50:00Z","ok":true},"live":true"#, provider: "codex", source: "codex-login"))
        XCTAssertEqual(UsageWindow.labels(a.windows ?? []), ["5-hour", "This week"])
        XCTAssertEqual(a.windows?.map(\.remaining), [64, 36])
        XCTAssertEqual(AccountUsage(a, now: now).note, "As of 10m ago")
        XCTAssertEqual(a.lastCheck?.at, now.addingTimeInterval(-600))
    }

    func testAMissingUsageRecordNeverReadsAsAPercentage() throws {
        let signin = try XCTUnwrap(row(#""windows":null,"checkedAt":null,"usage":"not_reported","live":true"#))
        XCTAssertEqual(AccountUsage(signin, now: now).empty, "Not checked yet")
        XCTAssertEqual(AccountUsage(signin, now: now).windows, [])
        let token = try XCTUnwrap(row(#""windows":null,"checkedAt":null,"usage":"not_reported","live":false"#, source: "setup-token"))
        XCTAssertEqual(AccountUsage(token, now: now).empty, "Usage not reported")
        XCTAssertEqual(AccountUsage(token, now: now).statement, AccountUsage.liveUnavailable)
        XCTAssertEqual(AccountUsage(try XCTUnwrap(row(#""windows":null,"usage":"unsupported""#)), now: now).empty, "Usage isn't reported for this account")
        XCTAssertNil(try XCTUnwrap(row(#""windows":[{"name":"plan","kind":"five_hour","usedPercent":null}]"#)).windows?.first?.remaining)
        // Fields an older host leaves out.
        let bare = try XCTUnwrap(ConnectedAccount(json: json(#"{"id":"a","provider":"codex","label":"C","holder":"user:owner","source":"codex-login","state":"connected"}"#)))
        XCTAssertEqual(AccountUsage(bare, now: now).empty, "Not checked yet")
    }

    func testChecksAndFailuresKeepTheLastFigures() throws {
        let windows = #""windows":[{"name":"plan","kind":"five_hour","usedPercent":23}],"checkedAt":\#(ms(-1)),"live":true"#
        XCTAssertEqual(AccountUsage(try XCTUnwrap(row(windows + #","checking":true"#)), now: now).note, "Checking…")
        XCTAssertEqual(AccountUsage(try XCTUnwrap(row(windows + #","checking":true"#)), now: now, stalled: true).note, "Check still running")
        let failed = try XCTUnwrap(row(windows + #","lastCheck":{"at":\#(ms(0)),"ok":false,"code":"rate_limited"}"#))
        XCTAssertEqual(AccountUsage(failed, now: now).note, "Checked 1h ago · latest check was rate limited")
        XCTAssertEqual(AccountUsage(failed, now: now).windows.count, 1)
        let none = try XCTUnwrap(row(#""windows":null,"live":true,"lastCheck":{"at":null,"ok":false,"code":"signed_out"}"#))
        XCTAssertEqual(AccountUsage(none, now: now).empty, "Couldn't check usage: signed out")
    }

    func testSaysWhyAnAccountIsNotConnected() {
        func status(_ reason: String) -> String? {
            ConnectedAccount(json: json(#"{"id":"a","provider":"claude","label":"L","holder":"user:kabir","mine":false,"source":"claude-signin","state":"unavailable","reason":"\#(reason)"}"#))?.statusText
        }
        XCTAssertEqual(status("sign_in_again"), "Login ended")
        XCTAssertEqual(status("missing_secret"), "Token missing on the host")
        XCTAssertEqual(status("something_new"), "Unavailable")
        XCTAssertEqual(ConnectedAccount(json: json(#"{"id":"a","provider":"codex","label":"L","holder":"user:kabir","mine":false,"source":"device-login","state":"connected"}"#))?.holderText, "kabir")
    }

    func testRemainingNeverRoundsToFullOrEmpty() {
        func left(_ used: Double) -> Int? { UsageWindow(name: "w", usedPercent: used).remaining }
        XCTAssertEqual([0, 0.2, 50, 99.8, 100, 130].map(left), [100, 99, 50, 1, 0, 0])
    }

    func testResetTimesUseTheDevicesFormat() {
        func reset(_ hours: Double, _ locale: String) -> String? {
            UsageWindow(name: "w", resetsAt: now.addingTimeInterval(hours * 3600))
                .resetText(now: now, locale: Locale(identifier: locale), timeZone: TimeZone(identifier: "UTC")!)?.replacingOccurrences(of: "\u{202f}", with: " ")
        }
        XCTAssertEqual(reset(2.5, "en_US"), "Resets 2:30 PM")
        XCTAssertEqual(reset(2.5, "en_GB"), "Resets 14:30")
        XCTAssertEqual(reset(48, "en_GB"), "Resets Fri 12:00")
        XCTAssertTrue(reset(24 * 10, "en_US")?.contains("Jan 2") == true, reset(24 * 10, "en_US") ?? "nil")
        XCTAssertNil(reset(-1, "en_US"), "a reset in the past isn't shown")
    }

    func testListsWhatTheMacListsGroupedByProvider() throws {
        let team = TeamAnswer(json: json(#"""
        {"status":"ok","canAdd":{"usageSignin":true},"accounts":[
          {"id":"t1","provider":"claude","label":"ci-runner","holder":"user:owner","mine":true,"source":"setup-token","state":"connected","pool":{"eligible":true},"windows":null,"usage":"not_reported","live":false},
          {"id":"c1","provider":"codex","label":"codex-local","holder":"user:owner","mine":true,"source":"codex-login","state":"connected","pool":{"eligible":true}},
          {"id":"signin-0123456789abcdef","provider":"claude","label":"Studio Max","holder":"user:owner","mine":true,"source":"claude-signin","state":"connected","pool":{"eligible":true},"live":true},
          {"id":"e1","provider":"claude","label":"ANTHROPIC_API_KEY","holder":"user:owner","mine":true,"source":"env","state":"unavailable","reason":"not_used_by_agents","pool":{"eligible":false}},
          {"id":"l1","provider":"claude","label":"Claude Code","holder":"user:owner","mine":true,"source":"claude-code-login","state":"connected","pool":{"eligible":false,"reason":"not_used_by_agents"}},
          {"id":"u1","provider":"claude","label":"Usage","holder":"user:owner","mine":true,"source":"usage-signin","state":"connected","pool":{"eligible":false,"reason":"usage_only"}},
          {"id":"bad id","provider":"claude","label":"Broken","holder":"user:owner","source":"setup-token","state":"connected"}]}
        """#))
        guard case .ok(true, let accounts?, _) = team else { return XCTFail("\(team)") }
        let groups = AccountGroup.groups(accounts)
        XCTAssertEqual(groups.map(\.title), ["Claude Code", "Codex"])
        XCTAssertEqual(groups.map { $0.accounts.map(\.label) }, [["ci-runner", "Studio Max"], ["codex-local"]])
        XCTAssertEqual(groups[0].note, "Claude Code accounts don't report usage on request. Figures appear here if a run reports them.")
        XCTAssertNil(groups[1].note)
        XCTAssertNil(AccountGroup(provider: "claude", accounts: accounts.filter { $0.source == "claude-signin" }).note, "Sign in with Claude reports usage")
    }

    func testAnOlderHostSendsNoSignInRowsOrNoAccountsAtAll() {
        let older = TeamAnswer(json: json(#"{"status":"ok","canAdd":{"usageSignin":true},"accounts":[{"id":"c1","provider":"codex","label":"codex-local","holder":"user:owner","mine":true,"source":"codex-login","state":"connected"}]}"#))
        guard case .ok(true, let accounts?, _) = older else { return XCTFail("\(older)") }
        let groups = AccountGroup.groups(accounts)
        XCTAssertEqual(groups.map(\.accounts.count), [0, 1])
        XCTAssertEqual(groups[0].emptyText, "No Claude Code accounts yet.")
        XCTAssertEqual(TeamAnswer(json: json(#"{"status":"ok","canAdd":{},"accounts":null}"#)), .ok(canSignIn: false, accounts: nil), "no account reporting")
        XCTAssertEqual(TeamAnswer(json: json(#"{"status":"ok","canAdd":{},"accounts":[]}"#)), .ok(canSignIn: false, accounts: []), "it reports none")
    }
}
