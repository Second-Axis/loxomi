import XCTest
@testable import LM

private func json(_ text: String) -> JSONValue { try! JSONValue.decode(Data(text.utf8)) }

/// Settings › Teammates (task 1338). The page's rules are in apps/factory-ui/app/teammates.tsx and lib/team/invite.ts.
final class TeammatesTests: XCTestCase {
    private let ref = ProjectRef(machine: Machine.localID, project: "w")
    /// As the bridge sends it to the owner.
    private func bridge(viewer: String = "user:owner", role: String = "owner", capacity: String = "team") -> JSONValue {
        json(#"""
        {"status":"ok","factory":"atlas","viewer":{"principal":"\#(viewer)","role":"\#(role)"},"capacity":"\#(capacity)","revision":4,"canAdd":{},
         "members":[{"principal":"user:owner","role":"owner","status":"active"},{"principal":"user:kabir@corp.example.com","role":"user","status":"active"},
           {"principal":"user:riya@corp.example.com","role":"admin","status":"active"},{"principal":"user:noa@corp.example.com","role":"user","status":"removed"},
           {"principal":"user:x","role":"king","status":"active"},{"role":"user","status":"active"}],
         "accounts":[{"id":"c1","provider":"codex","label":"codex-local","holder":"user:kabir@corp.example.com","source":"device-login","state":"connected","pool":{"eligible":true}}]}
        """#)
    }
    private func people(_ v: JSONValue) throws -> (TeamPeople, [ConnectedAccount]?) {
        guard case .ok(_, let accounts, let people?) = TeamAnswer(json: v) else { throw LMError.unexpected("team") }
        return (people, accounts)
    }

    func testListsEveryoneWithTheDesktopsWords() throws {
        let (p, accounts) = try people(bridge())
        XCTAssertEqual(p.members.map(p.name), ["You", "kabir@corp.example.com", "riya@corp.example.com", "noa@corp.example.com"], "a row the app can't read is left out")
        XCTAssertEqual(p.members.map { p.line($0, accounts: accounts) }, ["Owner · No accounts", "Member · 1 account", "Admin · No accounts", "Member · removed · No accounts"])
        XCTAssertEqual(p.line(p.members[1], accounts: nil), "Member", "an older host doesn't report accounts")
        XCTAssertEqual(p.active, 3)
        XCTAssertEqual([p.capacity, p.capacity.shown], [.team, .team])
        XCTAssertEqual(p.revision, 4)
    }

    func testWhoMayChangeWhom() throws {
        func editable(_ viewer: String, _ role: String) throws -> [String] {
            let (p, _) = try people(bridge(viewer: viewer, role: role))
            return p.members.filter(p.canEdit).map(\.member)
        }
        XCTAssertEqual(try editable("user:owner", "owner"), ["kabir@corp.example.com", "riya@corp.example.com"], "not the owner, and nobody who is removed")
        XCTAssertEqual(try editable("user:riya@corp.example.com", "admin"), ["kabir@corp.example.com"], "an admin doesn't change themselves")
        XCTAssertEqual(try editable("user:kabir@corp.example.com", "user"), [])
        XCTAssertFalse(try people(bridge(viewer: "user:kabir@corp.example.com", role: "user")).0.canManage, "a member sees the list only")
        XCTAssertFalse(try people(bridge(role: "something new")).0.canManage)
    }

    func testReadsTheHostsOwnAnswerAndAnOlderHosts() throws {
        let own = json(#"{"factory":"atlas","viewer":{"principal":"user:kabir","role":"admin"},"settings":{"capacity":"pooled","revision":2},"members":[{"principal":"user:kabir","role":"admin","status":"active"}],"canAdd":{}}"#)
        let (p, _) = try people(own)
        XCTAssertEqual([p.capacity.rawValue, p.capacity.shown.rawValue, p.capacity.label], ["pooled", "personal", "Personal"])
        XCTAssertEqual(p.revision, 2)
        XCTAssertEqual(p.role, .admin)
        for old in [#"{"status":"ok","canAdd":{},"accounts":[]}"#, #"{"status":"ok","members":[]}"#, "{}"] {
            guard case .ok(_, _, nil) = TeamAnswer(json: json(old)) else { return XCTFail(old) }
        }
    }

    func testTakesAWorkspaceEmailOnly() {
        XCTAssertEqual(TeamPeople.email("  Kabir.Singh+lm@Corp.Example.com "), "kabir.singh+lm@corp.example.com")
        for bad in ["", "kabir", "kabir@corp", "ka bir@corp.example.com", "user:kabir@corp.example.com", "kabir@corp.example.com, riya@corp.example.com", "@corp.example.com", "a@-b.com"] {
            XCTAssertNil(TeamPeople.email(bad), bad)
        }
    }

    /// The same text and the same code as LM's page makes. The page's own source is the reference, so a change there shows here.
    func testTheInvitationIsTheDesktops() throws {
        let web = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../factory-ui")
        let source = try String(contentsOf: web.appendingPathComponent("lib/team/invite.ts"), encoding: .utf8)
        let template = try XCTUnwrap(source.firstMatch(of: /inviteMessage = \([^)]*\) => `([^`]*)`/)?.1)
        let wanted = template.replacingOccurrences(of: "${project}", with: "Atlas").replacingOccurrences(of: "${DOWNLOAD}", with: Invite.download)
            .replacingOccurrences(of: "${email}", with: "noa@corp.example.com").replacingOccurrences(of: "${invite}", with: "lm1_abc")
        XCTAssertEqual(Invite.message(project: "Atlas", email: "noa@corp.example.com", invite: "lm1_abc"), wanted)
        XCTAssert(source.contains("DOWNLOAD = \"\(Invite.download)\""))

        // encodeInvite({ page: "https://lm.example.com", workspace: "ab12", code: "sau_x/y+z?~12", email: "Noa@corp.example.com" })
        XCTAssertEqual(Invite.encode(page: "https://lm.example.com", workspace: "ab12", code: "sau_x/y+z?~12", email: "Noa@corp.example.com"), "lm1_WyJodHRwczovL2xtLmV4YW1wbGUuY29tIiwiYWIxMiIsInNhdV94L3krej9-MTIiLCJub2FAY29ycC5leGFtcGxlLmNvbSJd")
        for page in ["http://lm.example.com", "https://lm.example.com/", "https://lm.example.com/a", "https://me:pw@lm.example.com", "http://128.0.0.1:4700", ""] {
            XCTAssertNil(Invite.encode(page: page, workspace: "ab12", code: "sau_12345678", email: "noa@corp.example.com"), page)
        }
        XCTAssertNotNil(Invite.encode(page: "http://127.0.0.1:4700", workspace: "ab12", code: "sau_12345678", email: "noa@corp.example.com"), "a relay on this Mac")
        XCTAssertNil(Invite.encode(page: "https://lm.example.com", workspace: "ab12", code: "sau_12345678", email: "noa"))
    }

    /// The screen's own sentences, compared with the page's.
    func testTheWordsAreTheDesktops() throws {
        let app = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        let page = try String(contentsOf: app.appendingPathComponent("../factory-ui/app/teammates.tsx"), encoding: .utf8)
        let screen = try String(contentsOf: app.appendingPathComponent("LM/Views/TeammatesView.swift"), encoding: .utf8)
        for text in ["They can read and change every file in it, also files Git ignores, such as .env.", "Code they change runs on that Mac as soon as someone runs it.",
                     "Their jobs can also read keys that other programs there keep in their environment.", "Add only people you would trust with this.",
                     "yourself, and only to them. It says where to get LM for Mac and has their code. LM doesn", "The code works once and is shown only now, only to you."] {
            let flat = page.replacing(/\s+/, with: " ")
            XCTAssert(flat.contains(text), "the page no longer says: \(text)")
            XCTAssert(screen.contains(text), "the app doesn't say: \(text)")
        }
        XCTAssert(page.contains(InviteFlow.badEmail))
        for c in Capacity.choices { XCTAssert(page.contains(c.label + " · " + c.detail.prefix(1).lowercased() + c.detail.dropFirst()), c.label) }
        for r in TeamRole.choices { XCTAssert(page.contains(r.label + " · " + r.purpose.prefix(1).lowercased() + r.purpose.dropFirst()), r.label) }
    }

    @MainActor private func model(_ transport: Recorded, member: Bool = false, page: String? = nil) -> ProjectModel {
        let model = ProjectModel(ref: ref, client: OpsClient(transport: transport, gateway: "w", served: ["w"], member: member, joinPage: { page }))
        model.factory = FactoryRef(id: "atlas", role: member ? "admin" : "owner")
        return model
    }

    @MainActor func testTheOwnerAddsSomeoneAndGetsTheMessage() async {
        let transport = Recorded()
        transport.answers = ["team": bridge(), "member-set": json(#"{"member":{"principal":"user:noa@corp.example.com","role":"admin","status":"active"},"enrollmentToken":"sau_0123456789","invite":"lm1_abc"}"#)]
        let model = model(transport), flow = InviteFlow(model: model, project: "Atlas", page: "https://lm.example.com")
        flow.email = "noa"
        await flow.add()
        XCTAssertEqual(flow.problem, "Use their workspace email, such as name@example.com.")
        XCTAssertEqual(transport.bodies, [], "nothing is sent for a bad address")

        flow.email = " Noa@corp.example.com"
        flow.role = .admin
        await flow.add()
        await flow.add()
        XCTAssertEqual(transport.bodies.first, ["op": "member-set", "project": "w", "factory": "atlas", "member": "noa@corp.example.com", "role": "admin"])
        XCTAssertEqual(transport.bodies.filter { $0["op"]?.string == "member-set" }.count, 1, "once")
        XCTAssertEqual(transport.bodies.last?["op"]?.string, "team", "the list is read again")
        XCTAssertNil(flow.problem)
        XCTAssertEqual(flow.message, Invite.message(project: "Atlas", email: "noa@corp.example.com", invite: "lm1_abc"))
    }

    @MainActor func testTheHostsRefusalIsShownAndNothingIsIssued() async {
        let transport = Recorded(), model = model(transport), flow = InviteFlow(model: model, project: "Atlas", page: nil)
        transport.failure = LMError(status: 403, code: "forbidden", message: "The Factory owner's role cannot be changed")
        flow.email = "owner@corp.example.com"
        await flow.add()
        XCTAssertEqual(flow.problem, "The Factory owner's role cannot be changed")
        XCTAssertNil(flow.issued)
        XCTAssertFalse(flow.sending)
    }

    func testWhatAHostAnswersWithoutAnInvitation() {
        let off = IssuedCode(json: json(#"{"enrollmentToken":"sau_0123456789","inviteProblem":"remote_off"}"#))
        XCTAssertEqual([off.token, off.invite, off.problem?.rawValue], ["sau_0123456789", nil, "remote_off"])
        XCTAssertEqual(IssuedCode(json: json(#"{"enrollmentToken":"sau_0123456789"}"#)), IssuedCode(token: "sau_0123456789"), "a host from before LM.app's own code")
        XCTAssertEqual(IssuedCode(json: json(#"{"member":{}}"#)), IssuedCode(token: nil), "enrolled already")
        XCTAssertEqual(IssuedCode(json: json(#"{"enrollmentToken":"has a space","invite":"lm1_abc"}"#)), IssuedCode(token: nil))
        XCTAssertEqual(IssuedCode(json: json(#"{"enrollmentToken":"sau_0123456789","invite":"javascript:x"}"#)).invite, nil)
    }

    /// The plain code doesn't work in LM on another Mac, so what is missing comes first, in the desktop's words (task 1572).
    func testWithoutAnInvitationTheMissingPartIsNamed() {
        let who = "noa@corp.example.com", page = "https://lm.example.com"
        func inOrder(_ text: String, _ words: String...) {
            var rest = text[...]
            for word in words {
                guard let at = rest.range(of: word) else { return XCTFail("\(word) in: \(text)") }
                rest = rest[at.upperBound...]
            }
        }
        inOrder(InviteProblem.missing(.remoteOff, who), who, "can't join from their own Mac yet", "Remote access is off", "Turn it on", "New Sign-In Code")
        inOrder(InviteProblem.missing(.notSetUp, who), who, "can't join in LM on their own Mac yet", "no Google sign-in for LM.app", "New Sign-In Code")
        inOrder(InviteProblem.missing(.noEmail, "noa"), "noa", "can't join from their own Mac", "Google email address", "remove noa")
        inOrder(InviteProblem.missing(nil, who), "message that lets", who, "New sign-in code", "what is missing")
        for problem in [InviteProblem.remoteOff, .noEmail] { inOrder(InviteProblem.goodFor(problem, page: page), "only on the Mac that runs this project", "Sign in as a member") }
        inOrder(InviteProblem.goodFor(nil, page: nil), "only on the Mac that runs this project")
        inOrder(InviteProblem.goodFor(.notSetUp, page: page), "in a browser", page, "Google", "this code once")
        inOrder(InviteProblem.goodFor(.notSetUp, page: nil), "your team's page")
    }

    /// The host gives an admin the bare code, so the app makes the one for LM.app, as LM.app does.
    @MainActor func testAnAdminWhoIsntTheOwnerGetsTheSameMessage() async throws {
        let transport = Recorded()
        transport.answers = ["member-set": json(#"{"member":{},"enrollmentToken":"sau_0123456789"}"#)]
        let page = "https://lm.example.com"
        let issued = try await model(transport, member: true, page: page).setMember("noa@corp.example.com", role: .user, newCode: true)
        XCTAssertEqual(issued.invite, Invite.encode(page: page, workspace: "w", code: "sau_0123456789", email: "noa@corp.example.com"))
        XCTAssertNotNil(issued.invite)
        XCTAssertEqual(transport.bodies.first, ["op": "member-set", "project": "w", "factory": "atlas", "member": "noa@corp.example.com", "role": "user", "reissue": true])

        let bare = try await model(transport, member: true).setMember("noa@corp.example.com", role: .user)
        XCTAssertEqual([bare.token, bare.invite, bare.problem?.rawValue], ["sau_0123456789", nil, "not_set_up"])
        let named = try await model(transport, member: true, page: page).setMember("noa", role: .user)
        XCTAssertEqual(named.problem, .noEmail)
    }

    /// A connector from before task 1338 refuses the field with which an admin asks for a new code.
    @MainActor func testAnOlderMacSaysThatTheOwnerCanMakeTheCode() async {
        let transport = Recorded()
        transport.failure = LMError(status: 400, code: nil, message: "Unexpected field.")
        do { _ = try await model(transport, member: true).setMember("noa@corp.example.com", role: .user, newCode: true); XCTFail("refused") }
        catch { XCTAssertEqual(LM.message(error), "LM on the owner's Mac is too old to make a new code for you. The owner can make one.") }
    }

    @MainActor func testCapacityAndRemovingAsTheDesktopSendsThem() async throws {
        let transport = Recorded()
        transport.answers = ["team": bridge(capacity: "personal")]
        let model = model(transport)
        await model.refreshTeam()
        XCTAssertEqual(model.people?.capacity, .personal)
        transport.bodies = []
        try await model.setCapacity(.team)
        try await model.removeMember("kabir@corp.example.com")
        XCTAssertEqual(transport.bodies.filter { $0["op"]?.string != "team" }, [
            ["op": "capacity", "project": "w", "factory": "atlas", "capacity": "team", "revision": 4],
            ["op": "member-remove", "project": "w", "factory": "atlas", "member": "kabir@corp.example.com", "confirm": "kabir@corp.example.com"]])
    }

    func testAPageWithoutASignInForLMAppHasNoAddressForACode() throws {
        func page(_ values: String) throws -> String? { try HostedConfig.joinPage(configJS: "window.LOXOMI_REMOTE = Object.freeze(\(values));\n", origin: "https://lm.example.com") }
        XCTAssertEqual(try page(#"{"relayUrl":"","clientId":"1","nativeClientId":"7-desktop.apps.googleusercontent.com"}"#), "https://lm.example.com")
        XCTAssertNil(try page(#"{"relayUrl":"","clientId":"1"}"#))
        XCTAssertThrowsError(try HostedConfig.joinPage(configJS: "<html>", origin: "https://lm.example.com"))
    }
}
