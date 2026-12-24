import XCTest
@testable import LM

private func json(_ text: String) -> JSONValue { try! JSONValue.decode(Data(text.utf8)) }
private let page = "https://claude.ai/oauth/authorize?code=true&client_id=c&state=s"
private func waiting(_ id: String = "cl_0000000000000001", label: String = "Work") -> ClaudeSignin {
    ClaudeSignin(id: id, label: label, state: .waiting, url: URL(string: page))
}
private func ended(_ state: SigninState, id: String = "cl_0000000000000001", error: SigninFailure? = nil) -> ClaudeSignin {
    ClaudeSignin(id: id, label: "Work", state: state, error: error)
}

final class SigninRulesTests: XCTestCase {
    func testTheCodeIsTrimmedPrintableASCIIWithNoSpacesUpTo2048() {
        XCTAssertEqual(SigninRules.code("  abc#def \n"), "abc#def", "trimmed")
        XCTAssertEqual(SigninRules.code("fake-code-1a2b#Zx_9~!"), "fake-code-1a2b#Zx_9~!")
        XCTAssertNil(SigninRules.code(""))
        XCTAssertNil(SigninRules.code("   "))
        XCTAssertNil(SigninRules.code("abc def"), "no spaces inside")
        XCTAssertNil(SigninRules.code("abc\tdef"), "no tabs")
        XCTAssertNil(SigninRules.code("código"), "printable ASCII only")
        XCTAssertNil(SigninRules.code("abc\u{7f}"), "DEL isn't printable")
        XCTAssertEqual(SigninRules.code(String(repeating: "a", count: 2048))?.count, 2048)
        XCTAssertNil(SigninRules.code(String(repeating: "a", count: 2049)))
    }

    func testTheNameIsOneToSixtyCharactersWithNoControlCharacters() {
        XCTAssertEqual(SigninRules.label("  Personal Max "), "Personal Max")
        XCTAssertNil(SigninRules.label(""))
        XCTAssertNil(SigninRules.label("  "))
        XCTAssertNil(SigninRules.label("Work\u{0}"))
        XCTAssertNil(SigninRules.label("A\u{7f}B"))
        XCTAssertEqual(SigninRules.label(String(repeating: "x", count: 60))?.count, 60)
        XCTAssertNil(SigninRules.label(String(repeating: "x", count: 61)))
    }

    func testOnlyAClaudeOrAnthropicPageIsEverOpened() {
        for ok in [page, "https://claude.com/cai/oauth/authorize?x=1", "https://console.anthropic.com/login", "https://platform.claude.com/a"] {
            XCTAssertNotNil(SigninRules.page(ok), ok)
        }
        for bad in ["http://claude.ai/oauth", "https://claude.ai:8443/oauth", "https://user:pw@claude.ai/oauth", "https://evilclaude.ai/",
                    "https://claude.ai.example.com/", "javascript:alert(1)", "https://127.0.0.1/oauth", "",
                    "https://claude.ai/" + String(repeating: "a", count: 4100)] {
            XCTAssertNil(SigninRules.page(bad), bad)
        }
        XCTAssertNil(SigninRules.page(nil))
    }

    func testEachEndingSaysWhatHappened() {
        XCTAssertEqual(SigninRules.endedText(ended(.cancelled)), "Sign-in cancelled. Nothing was added.")
        XCTAssertEqual(SigninRules.endedText(ended(.failed, error: .invalidCode)),
                       "That code isn't from this sign-in. Try again and paste the code Claude shows at the end.")
        XCTAssertEqual(SigninRules.endedText(ended(.failed, error: .expired)), "The sign-in expired after 10 minutes.")
        XCTAssertEqual(SigninRules.endedText(ended(.failed)), "The sign-in didn't finish.", "an unknown failure is a login that didn't finish")
        for f in SigninFailure.allCases { XCTAssertFalse(SigninRules.failureText(f).isEmpty) }
    }
}

final class SigninDecodingTests: XCTestCase {
    func testReadsTheBridgeViewAndTheHostsWrappedOne() {
        let bridge = ClaudeSignin(answer: json(#"{"id":"cl_1","label":"Work","state":"waiting","url":"\#(page)"}"#))
        XCTAssertEqual(bridge, ClaudeSignin(id: "cl_1", label: "Work", state: .waiting, url: URL(string: page)))
        let host = ClaudeSignin(answer: json(#"{"signin":{"id":"cl_1","label":"Work","state":"signed_in","account":"signin-0123456789abcdef"}}"#))
        XCTAssertEqual(host?.state, .signedIn)
        XCTAssertEqual(host?.account, "signin-0123456789abcdef")
    }

    func testKeepsOnlyWhatEachStateCarries() {
        let failed = ClaudeSignin(json: json(#"{"id":"cl_1","label":"W","state":"failed","error":"invalid_code","url":"\#(page)","account":"signin-0123456789abcdef"}"#))
        XCTAssertEqual(failed?.error, .invalidCode)
        XCTAssertNil(failed?.url, "a link only while waiting")
        XCTAssertNil(failed?.account, "an account only when signed in")
        XCTAssertNil(ClaudeSignin(json: json(#"{"id":"cl_1","label":"W","state":"failed","error":"mystery"}"#))?.error, "an unknown error is dropped")
        XCTAssertNil(ClaudeSignin(json: json(#"{"id":"cl_1","label":"W","state":"waiting","error":"expired"}"#))?.error, "an error only when failed")
        XCTAssertNil(ClaudeSignin(json: json(#"{"id":"cl_1","label":"W","state":"signed_in","account":"../etc"}"#))?.account)
    }

    func testALinkOffTheSigninHostsIsSaidNeverOpened() {
        let s = ClaudeSignin(json: json(#"{"id":"cl_1","label":"W","state":"waiting","url":"https://evil.example.com/login"}"#))
        XCTAssertNil(s?.url)
        XCTAssertEqual(s?.badURL, true)
        XCTAssertEqual(ClaudeSignin(json: json(#"{"id":"cl_1","label":"W","state":"waiting"}"#))?.badURL, false, "no link yet isn't a bad one")
    }

    func testRefusesUnsafeIDsLabelsAndStates() {
        XCTAssertNil(ClaudeSignin(json: json(#"{"id":"cl/1","label":"W","state":"waiting"}"#)))
        XCTAssertNil(ClaudeSignin(json: json(#"{"id":"cl_1","label":"","state":"waiting"}"#)))
        XCTAssertNil(ClaudeSignin(json: json(#"{"id":"cl_1","label":"\#(String(repeating: "x", count: 61))","state":"waiting"}"#)))
        XCTAssertNil(ClaudeSignin(json: json(#"{"id":"cl_1","label":"W","state":"pending"}"#)))
        XCTAssertNil(ClaudeSignin(answer: json(#"{"error":"nope"}"#)))
    }

    func testTheTeamAnswerOffersSigninByPresence() {
        XCTAssertEqual(TeamAnswer(json: json(#"{"status":"ok","canAdd":{"codex":{"method":"device"},"usageSignin":true}}"#)), .ok(canSignIn: true, accounts: nil))
        XCTAssertEqual(TeamAnswer(json: json(#"{"factory":"f","canAdd":{"usageSignin":{"method":"signin"}}}"#)), .ok(canSignIn: true, accounts: nil), "the host's own view")
        XCTAssertEqual(TeamAnswer(json: json(#"{"status":"ok","canAdd":{"codex":{"method":"device"}}}"#)), .ok(canSignIn: false, accounts: nil))
        XCTAssertEqual(TeamAnswer(json: json(#"{"status":"ok","canAdd":{"usageSignin":false}}"#)), .ok(canSignIn: false, accounts: nil))
        XCTAssertEqual(TeamAnswer(json: json(#"{"status":"unauthorized","message":"No access."}"#)), .unauthorized("No access."))
        XCTAssertEqual(TeamAnswer(json: json(#"{"status":"unsupported","message":"Too old."}"#)), .unsupported("Too old."))
    }
}

/// Answers each call from a script and records it.
private final class FakeSigninAPI: SigninAPI, @unchecked Sendable {
    enum Call: Equatable { case start(String), status(String), code(String, String), cancel(String) }
    private let lock = NSLock()
    private var _calls: [Call] = []
    var calls: [Call] { lock.withLock { _calls } }
    var answer: (Call) throws -> ClaudeSignin
    init(answer: @escaping (Call) throws -> ClaudeSignin) { self.answer = answer }
    private func record(_ c: Call) throws -> ClaudeSignin {
        let a = lock.withLock { _calls.append(c); return answer }
        return try a(c)
    }
    func start(label: String) async throws -> ClaudeSignin { try record(.start(label)) }
    func status(id: String) async throws -> ClaudeSignin { try record(.status(id)) }
    func code(id: String, code: String) async throws -> ClaudeSignin { try record(.code(id, code)) }
    func cancel(id: String) async throws -> ClaudeSignin { try record(.cancel(id)) }
}

@MainActor
final class SigninFlowTests: XCTestCase {
    private let id = "cl_0000000000000001"

    /// A flow already waiting on `id`.
    private func waitingFlow(_ api: FakeSigninAPI, signedIn: ((ClaudeSignin) -> Void)? = nil, unavailable: ((String) -> Void)? = nil) async -> SigninFlow {
        let flow = SigninFlow(api: api, pollInterval: 0.02, onSignedIn: signedIn ?? { _ in }, onUnavailable: unavailable ?? { _ in })
        flow.label = "Work"
        await flow.start()
        XCTAssertEqual(flow.phase, .waiting(waiting()))
        return flow
    }

    private func settle(_ until: @escaping () -> Bool) async {
        for _ in 0..<200 where !until() { try? await Task.sleep(for: .milliseconds(10)) }
    }

    func testNamesStartsWaitsAndSignsInWithThePastedCode() async {
        var added: [ClaudeSignin] = []
        let api = FakeSigninAPI { call in
            switch call {
            case .start: waiting()
            case .code: ClaudeSignin(id: self.id, label: "Work", state: .signedIn, account: "signin-0123456789abcdef")
            default: waiting()
            }
        }
        let flow = SigninFlow(api: api, onSignedIn: { added.append($0) })
        XCTAssertEqual(flow.phase, .naming)
        flow.label = "  Work "
        await flow.start()
        XCTAssertEqual(api.calls, [.start("Work")], "the trimmed name")
        XCTAssertEqual(flow.waitingID, id)
        XCTAssertTrue(flow.isBusy)
        XCTAssertNotNil(flow.deadline)
        flow.code = " fake-code-1#state "
        await flow.submitCode()
        XCTAssertEqual(api.calls.last, .code(id, "fake-code-1#state"))
        XCTAssertEqual(flow.code, "", "the code leaves the field as it is sent")
        guard case .signedIn(let s) = flow.phase else { return XCTFail("\(flow.phase)") }
        XCTAssertEqual(s.account, "signin-0123456789abcdef")
        XCTAssertEqual(added.map(\.label), ["Work"])
        XCTAssertFalse(flow.isBusy)
    }

    func testABadNameOrCodeNeverReachesTheHost() async {
        let api = FakeSigninAPI { _ in waiting() }
        let flow = SigninFlow(api: api)
        flow.label = "   "
        await flow.start()
        XCTAssertEqual(flow.labelError, SigninRules.labelHelp)
        XCTAssertEqual(flow.phase, .naming)
        XCTAssertEqual(api.calls, [])

        flow.label = "Work"
        await flow.start()
        flow.code = "has a space"
        await flow.submitCode()
        XCTAssertEqual(flow.codeError, SigninRules.codeHelp)
        XCTAssertEqual(flow.code, "has a space", "a refused code stays for the owner to fix")
        XCTAssertEqual(api.calls, [.start("Work")])
        XCTAssertNotNil(flow.waitingID)
    }

    func testAFailedCodeEndsTheSigninWithItsTypedError() async {
        let api = FakeSigninAPI { call in
            if case .code = call { return ended(.failed, error: .invalidCode) }
            return waiting()
        }
        let flow = await waitingFlow(api)
        flow.code = "fake-code-0#not-this-one"
        await flow.submitCode()
        XCTAssertEqual(flow.phase, .ended(ended(.failed, error: .invalidCode), text: SigninRules.failureText(.invalidCode)))
        XCTAssertTrue(flow.isFinal)
        // Try again keeps the name and starts over.
        flow.tryAgain()
        XCTAssertEqual(flow.phase, .naming)
        XCTAssertEqual(flow.label, "Work")
    }

    func testTheOwnerCanCancelWhileItWaits() async {
        let api = FakeSigninAPI { call in
            if case .cancel = call { return ended(.cancelled) }
            return waiting()
        }
        let flow = await waitingFlow(api)
        await flow.cancel()
        XCTAssertEqual(api.calls.last, .cancel(id))
        XCTAssertEqual(flow.phase, .ended(ended(.cancelled), text: "Sign-in cancelled. Nothing was added."))
    }

    func testPollsUntilTheSigninLeavesWaiting() async {
        var reads = 0
        let api = FakeSigninAPI { call in
            if case .status = call {
                reads += 1
                return reads < 3 ? waiting() : ClaudeSignin(id: self.id, label: "Work", state: .signedIn)
            }
            return waiting()
        }
        let flow = await waitingFlow(api)
        await flow.watch()
        XCTAssertEqual(reads, 3, "it asks until the answer is final, then stops")
        guard case .signedIn = flow.phase else { return XCTFail("\(flow.phase)") }
    }

    func testATransientReadSaysStillWaitingAndTheNextAnswerClearsIt() async {
        var fail = true
        let api = FakeSigninAPI { call in
            if case .status = call, fail { throw LMError(status: 503, code: nil, message: "Can't reach the Mac.") }
            return waiting()
        }
        let flow = await waitingFlow(api)
        await flow.readStatus(id)
        XCTAssertEqual(flow.shownError, "Can't reach the Mac." + SigninRules.stillWaiting)
        XCTAssertNotNil(flow.waitingID, "still waiting")
        fail = false
        await flow.readStatus(id)
        XCTAssertNil(flow.shownError)
    }

    func testASigninTheHostNoLongerKnowsEndsTheWait() async {
        let api = FakeSigninAPI { call in
            if case .status = call { throw LMError(status: 404, code: "not_found", message: "Sign-in not found.") }
            return waiting()
        }
        let flow = await waitingFlow(api)
        await flow.readStatus(id)
        guard case .ended(let s, let text) = flow.phase else { return XCTFail("\(flow.phase)") }
        XCTAssertEqual(s.state, .failed)
        XCTAssertEqual(text, "Sign-in not found.")
    }

    func testRepliesForAnotherSigninAreDropped() async {
        let api = FakeSigninAPI { _ in waiting() }
        let flow = await waitingFlow(api)
        flow.apply(ClaudeSignin(id: "cl_other", label: "Other", state: .signedIn))
        XCTAssertEqual(flow.waitingID, id)
        flow.apply(ended(.failed, error: .expired))
        flow.apply(ClaudeSignin(id: id, label: "Work", state: .signedIn))
        XCTAssertEqual(flow.phase, .ended(ended(.failed, error: .expired), text: SigninRules.failureText(.expired)),
                       "a final state ends the wait; later replies are dropped")
    }

    func testClosingWhileItWaitsCancelsOnTheHost() async {
        let api = FakeSigninAPI { call in
            if case .cancel = call { return ended(.cancelled) }
            return waiting()
        }
        let flow = await waitingFlow(api)
        flow.close()
        await settle { api.calls.contains(.cancel(self.id)) }
        XCTAssertEqual(api.calls.last, .cancel(id))
        flow.apply(ClaudeSignin(id: id, label: "Work", state: .signedIn))
        XCTAssertNotEqual(flow.phase, .signedIn(ClaudeSignin(id: id, label: "Work", state: .signedIn)), "nothing changes after closing")
    }

    func testAHostThatCantRunItSaysSoAndStopsOffering() async {
        for (error, text) in [
            (LMError(status: 404, code: nil, message: "Not found"), "Not found"),
            (LMError(status: 409, code: "unsupported", message: "Usage sign-ins need an update on this Mac."), "Usage sign-ins need an update on this Mac."),
            (LMError(status: 403, code: nil, message: "That action isn't available remotely."), SigninRules.remoteUnavailable),
        ] {
            var told: String?
            let flow = SigninFlow(api: FakeSigninAPI { _ in throw error }, onUnavailable: { told = $0 })
            flow.label = "Work"
            await flow.start()
            XCTAssertEqual(flow.phase, .unavailable(text))
            XCTAssertEqual(told, text)
        }
    }

    func testStartRefusalsGoBackToTheName() async {
        let flow = SigninFlow(api: FakeSigninAPI { _ in throw LMError(status: 409, code: "conflict", message: "A Claude sign-in with this name already exists.") })
        flow.label = "Work"
        await flow.start()
        XCTAssertEqual(flow.phase, .naming)
        XCTAssertEqual(flow.shownError, "A Claude sign-in with this name already exists.")
        let invalid = SigninFlow(api: FakeSigninAPI { _ in throw LMError(status: 400, code: "invalid", message: "Name this sign-in (up to 60 characters).") })
        invalid.label = "Work"
        await invalid.start()
        XCTAssertEqual(invalid.labelError, "Name this sign-in (up to 60 characters).")
    }

    func testCodeErrorsKeepWaitingOrEndAsTheHostSays() async {
        var answer: Error = LMError(status: 400, code: "invalid", message: "Paste the code exactly as Claude shows it.")
        let api = FakeSigninAPI { call in
            if case .code = call { throw answer }
            if case .cancel = call { return ended(.cancelled) }
            return waiting()
        }
        var told: String?
        let flow = await waitingFlow(api, unavailable: { told = $0 })
        flow.code = "abc"
        await flow.submitCode()
        XCTAssertEqual(flow.codeError, "Paste the code exactly as Claude shows it.")
        XCTAssertNotNil(flow.waitingID)

        answer = LMError.offline
        flow.code = "abc"
        await flow.submitCode()
        XCTAssertEqual(flow.shownError, LMError.offline.message + SigninRules.stillWaiting)
        XCTAssertNotNil(flow.waitingID)

        answer = LMError(status: 409, code: "unsupported", message: "Usage sign-ins need an update on this Mac.")
        flow.code = "abc"
        await flow.submitCode()
        XCTAssertEqual(flow.phase, .unavailable("Usage sign-ins need an update on this Mac."))
        XCTAssertEqual(told, "Usage sign-ins need an update on this Mac.")
        await settle { api.calls.contains(.cancel(self.id)) }
        XCTAssertTrue(api.calls.contains(.cancel(id)), "the host's one sign-in slot is freed")
    }
}

final class SigninOpsTests: XCTestCase {
    private final class Recorder: OpsTransport, @unchecked Sendable {
        let lock = NSLock()
        var bodies: [JSONValue] = []
        let answer: @Sendable (JSONValue) throws -> JSONValue
        init(_ answer: @escaping @Sendable (JSONValue) throws -> JSONValue) { self.answer = answer }
        func post(_ body: JSONValue, progress: (@Sendable (Double) -> Void)?) async throws -> JSONValue { lock.withLock { bodies.append(body) }; return try answer(body) }
        func lines(_ body: JSONValue) -> AsyncThrowingStream<String, Error> { AsyncThrowingStream { $0.finish() } }
    }

    func testSendsTheRelayedOwnerOpsForTheProjectsFactory() async throws {
        let t = Recorder { body in
            switch body["op"]?.string {
            case "team": return ["status": "ok", "canAdd": ["usageSignin": true]]
            case "usage-signin-start": return ["id": "cl_1", "label": "Work", "state": "waiting", "url": .string(page)]
            default: return ["id": "cl_1", "label": "Work", "state": "cancelled"]
            }
        }
        let client = OpsClient(transport: t, gateway: "gw", served: ["gw"])
        let p = ProjectRef(machine: "local", project: "gw")
        let team = try await client.team(p, factory: "f1")
        XCTAssertEqual(team, .ok(canSignIn: true, accounts: nil))
        let s = try await client.signinStart(p, factory: "f1", label: "Work")
        XCTAssertEqual(s.url?.absoluteString, page)
        _ = try await client.signinStatus(p, factory: "f1", id: "cl_1")
        _ = try await client.signinCode(p, factory: "f1", id: "cl_1", code: "abc#def")
        _ = try await client.signinCancel(p, factory: "f1", id: "cl_1")
        XCTAssertEqual(t.bodies, [
            ["op": "team", "project": "gw", "factory": "f1", "passive": true],
            ["op": "usage-signin-start", "project": "gw", "factory": "f1", "label": "Work"],
            ["op": "usage-signin-status", "project": "gw", "factory": "f1", "id": "cl_1"],
            ["op": "usage-signin-code", "project": "gw", "factory": "f1", "id": "cl_1", "code": "abc#def"],
            ["op": "usage-signin-cancel", "project": "gw", "factory": "f1", "id": "cl_1"],
        ])
    }

    func testAPastedCodeNeverComesBackInAnError() async {
        let client = OpsClient(transport: Recorder { _ in throw LMError(status: 502, code: nil, message: "Login failed for abc#def") }, gateway: nil)
        do {
            _ = try await client.signinCode(ProjectRef(machine: "local", project: "host"), factory: "f1", id: "cl_1", code: "abc#def")
            XCTFail("expected the error")
        } catch let e as LMError {
            XCTAssertEqual(e.message, "Login failed for [redacted]")
        } catch { XCTFail("\(error)") }
    }

    func testAnOlderRelayHasNoTeamSettings() async throws {
        let client = OpsClient(transport: Recorder { _ in throw LMError(status: 403, code: nil, message: "That action isn't available remotely.") }, gateway: "gw")
        let team = try await client.team(ProjectRef(machine: "local", project: "gw"), factory: "f1")
        XCTAssertEqual(team, .unsupported(TeamAnswer.unsupportedText))
    }
}
