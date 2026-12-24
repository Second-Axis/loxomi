import XCTest
@testable import LM

private func json(_ text: String) -> JSONValue { try! JSONValue.decode(Data(text.utf8)) }
private let owner = Principal(kind: "user", id: "owner")
private func entry(_ id: String, _ kind: String, _ payload: JSONValue = .null, author: Principal = owner,
                   stream: String? = nil, hidden: Bool = false, session: String = "s1", requestKey: String? = nil) -> Entry {
    Entry(sessionId: session, id: id, ts: "2026-12-22T10:00:00.000Z", kind: kind, streamId: stream, author: author,
          payload: payload, isInternal: hidden, requestKey: requestKey)
}
private let agent = Principal(kind: "agent", id: "orchestrator")

final class JSONValueTests: XCTestCase {
    func testDecodesAndReads() {
        let v = json(#"{"a":[1,"x",true,null],"b":{"c":2.5},"n":3}"#)
        XCTAssertEqual(v["a"]?.array?.count, 4)
        XCTAssertEqual(v["a"]?.array?[1].string, "x")
        XCTAssertEqual(v["b"]?["c"]?.double, 2.5)
        XCTAssertNil(v["b"]?["c"]?.int, "2.5 is not an Int")
        XCTAssertEqual(v["n"]?.int, 3)
        XCTAssertTrue(v["a"]?.array?[3].isNull == true)
        XCTAssertNil(v["missing"])
    }
}

final class AddressTests: XCTestCase {
    func testKeepsThePastedURLOverThePrefilledScheme() {
        XCTAssertEqual(Address.parse("http://http://127.0.0.1:4611")?.absoluteString, "http://127.0.0.1:4611")
        XCTAssertEqual(Address.parse("http://https://lm.example.com")?.absoluteString, "https://lm.example.com")
    }
    func testAddsAMissingScheme() {
        XCTAssertEqual(Address.parse("192.168.1.20:7433")?.absoluteString, "http://192.168.1.20:7433")
        XCTAssertEqual(Address.parse(" lm.example.com ", defaultScheme: "https")?.absoluteString, "https://lm.example.com")
    }
    func testRejectsWhatIsNotAnHTTPAddress() {
        XCTAssertNil(Address.parse("http://"))
        XCTAssertNil(Address.parse("ftp://example.com"))
        XCTAssertNil(Address.parse(""))
    }
}

final class AuthorshipTests: XCTestCase {
    func testOnlyThisPersonsMessagesAreMine() {
        let detail = SessionDetail(role: "owner", questions: [], approvals: [], you: "user:owner")
        XCTAssertTrue(detail.wrote(owner))
        XCTAssertFalse(detail.wrote(Principal(kind: "user", id: "kabir@corp.example.com")))
        XCTAssertFalse(detail.wrote(Principal(kind: "agent", id: "owner")))
        XCTAssertEqual(Principal(kind: "user", id: "kabir@corp.example.com").display, "kabir@corp.example.com")
        XCTAssertEqual(Principal(kind: "user", id: "k1", name: "Kabir").display, "Kabir")
    }
    func testAHostThatDoesNotSayWhoIsAskingKeepsMessagesOnTheOwnersSide() {
        XCTAssertTrue(SessionDetail(role: "owner", questions: [], approvals: []).wrote(owner))
    }
}

final class ComposerTests: XCTestCase {
    func testOneButtonSendsOrStops() {
        XCTAssertEqual(ComposerButton.state(running: false, draft: ""), .send)
        XCTAssertEqual(ComposerButton.state(running: false, draft: "hi"), .send)
        XCTAssertEqual(ComposerButton.state(running: true, draft: ""), .stop)
        XCTAssertEqual(ComposerButton.state(running: true, draft: "  \n"), .stop, "whitespace is an empty field")
        XCTAssertEqual(ComposerButton.state(running: true, draft: "more"), .send, "typing while it runs turns it back into send")
        XCTAssertEqual(ComposerButton.state(running: true, draft: "", images: true), .send, "so does an image")
        XCTAssertEqual(ComposerButton.stop.label, "Stop")
        XCTAssertEqual(ComposerButton.send.label, "Send")
    }
}

final class AdmissionTests: XCTestCase {
    func testHidesInternalWorkButKeepsDecisionsAndAdvancesTheCursor() {
        var a = Admission(session: "s1")
        XCTAssertNotNil(a.admit(.event(entry("1", "message.user", "hi"))))
        XCTAssertNil(a.admit(.event(entry("2", "ext.queue.delivered"))), "queue bookkeeping is hidden")
        XCTAssertNil(a.admit(.event(entry("3", "message.user", "wake", author: agent))), "a non-person's message.user is hidden")
        let outside = Principal(kind: "agent", id: "mcp:0123456789abcdef", name: "Sam, through Second Axis")
        XCTAssertEqual(a.admit(.event(entry("35", "message.user", "Add search", author: outside)))?.author.display, "Sam, through Second Axis",
                       "a message over MCP shows whose connection it came through")
        XCTAssertNil(a.admit(.event(entry("4", "tool.call", hidden: true))), "internal work is hidden")
        XCTAssertNotNil(a.admit(.event(entry("5", "approval.requested", hidden: true))), "a decision stays visible in an internal turn")
        XCTAssertNil(a.admit(.event(entry("5", "approval.requested"))), "a replayed event is shown once")
        XCTAssertNil(a.admit(.event(entry("6", "message.agent", session: "other"))), "another session's event is ignored")
        XCTAssertEqual(a.after, "5")
        let thinking = a.admit(.event(entry("7", "message.thinking", "secret plan", author: agent)))
        XCTAssertEqual(thinking?.payload, .null, "thinking bodies are never kept")
    }
}

final class TimelineTests: XCTestCase {
    func testRowsPairApprovalsWithTheirResolution() {
        let entries = [
            entry("1", "message.user", "Publish the docs"),
            entry("2", "approval.requested", json(#"{"approvalId":"ap1","callId":"c1","capability":"policy:confirm","tool":"confirm","input":{},"intent":"Publish"}"#), author: agent),
            entry("3", "approval.resolved", json(#"{"approvalId":"ap1","resolution":"approved"}"#)),
            entry("4", "message.agent", "Published.", author: agent),
            entry("5", "turn.completed", json(#"{"stopReason":"end"}"#), author: agent),
        ]
        let rows = Timeline.rows(entries)
        XCTAssertEqual(rows.count, 3)
        guard case .user = rows[0], case .approval(let id, _, _, _, let resolution) = rows[1], case .agent = rows[2] else {
            return XCTFail("unexpected rows \(rows)")
        }
        XCTAssertEqual(id, "ap1")
        XCTAssertEqual(resolution, "approved")
    }

    func testAFailedTurnShowsItsError() {
        let rows = Timeline.rows([entry("1", "turn.completed", json(#"{"error":"The provider reached its limit."}"#), author: agent)])
        guard case .failure(_, let text) = rows.first else { return XCTFail("no failure row") }
        XCTAssertTrue(text.contains("limit"))
    }

    func testActivityFollowsTheOpenToolCallAndEndsWithTheTurn() {
        var entries = [entry("1", "message.user", "go")]
        XCTAssertEqual(Timeline.activity(entries), "Thinking…")
        entries.append(entry("2", "tool.call", json(#"{"tool":"run_checks","callId":"c1","intent":"Run the suite"}"#), author: agent))
        XCTAssertTrue(Timeline.activity(entries)?.contains("Run the suite") == true)
        entries.append(entry("3", "tool.result", json(#"{"callId":"c1","output":"ok"}"#), author: agent))
        XCTAssertEqual(Timeline.activity(entries), "Thinking…")
        entries.append(entry("4", "turn.completed", json(#"{"stopReason":"end"}"#), author: agent))
        XCTAssertNil(Timeline.activity(entries))
        XCTAssertNil(Timeline.activity([]))
    }
}

final class BoardTests: XCTestCase {
    private let tasks = #"""
    [{"id":1,"title":"Write the notes","status":"queued","urgency":"normal","updatedAt":"2026-12-22T10:00:00Z"},
     {"id":2,"title":"Fix login","status":"in_progress","urgency":"high","updatedAt":"2026-12-22T10:01:00Z"},
     {"id":3,"title":"Pricing copy","status":"blocked","needsOwner":true,"updatedAt":"2026-12-22T09:00:00Z"},
     {"id":4,"title":"Chat","status":"queued","tags":["conversation"],"updatedAt":"2026-12-22T10:02:00Z"},
     {"id":5,"title":"Settings","status":"done","updatedAt":"2026-12-22T08:00:00Z"},
     {"id":6,"title":"Urgent notes","status":"queued","urgency":"urgent","updatedAt":"2026-12-22T07:00:00Z"}]
    """#

    func testDecodesTheHostAndBridgeShapes() {
        let host = Board(json: json(#"{"viewer":{"canCreate":true,"canEdit":true},"workers":[{"id":"backend-lead","name":"backend-lead"}],"tasks":\#(tasks)}"#))
        let bridge = Board(json: json(#"{"access":"ready","canCreate":true,"canEdit":false,"workers":[],"tasks":\#(tasks)}"#))
        XCTAssertEqual(host.tasks.count, 6)
        XCTAssertTrue(host.canCreate && host.canEdit)
        XCTAssertEqual(host.workers.map(\.id), ["backend-lead"])
        XCTAssertTrue(bridge.canCreate)
        XCTAssertFalse(bridge.canEdit)
        if case .unavailable = Board(json: json(#"{"access":"unsupported","message":"Old host"}"#)) {} else { XCTFail("unsupported board") }
    }

    func testAnAgentGoesByItsLastingNameWithItsJobBeside() throws {
        func worker(_ fields: String) throws -> Worker {
            try XCTUnwrap(Worker(json: json(#"{"name":"worker-8b1c","agentId":"S1",\#(fields)}"#)))
        }
        let open = try worker(#""general":true,"label":"Heron","description":"Fix the login page","jobTitle":"Fix the login page","jobOpen":true"#)
        XCTAssertEqual([open.title, open.jobLine], ["Heron", "on: Fix the login page"])
        XCTAssertEqual(try worker(#""general":true,"label":"Heron","jobTitle":"Fix the login page""#).jobLine, "last: Fix the login page")
        // A teammate's row has no job.
        let member = try worker(#""general":true,"label":"Heron","description":"""#)
        XCTAssertEqual([member.title, member.jobLine], ["Heron", nil])
        // An older host has no names: the job stands in, and the id where there is no job.
        XCTAssertEqual(try worker(#""general":true,"description":"Fix the login page""#).title, "Fix the login page")
        XCTAssertEqual(try worker(#""general":true"#).title, "worker-8b1c")
        XCTAssertNil(try worker(#""general":true,"description":"Fix the login page""#).jobLine)
        let lead = try XCTUnwrap(Worker(json: json(#"{"name":"orchestrator","agentId":"S2","label":"Lead"}"#)))
        XCTAssertEqual(lead.title, "Lead")
    }

    func testEveryoneHasTheirOwnOrchestratorAndAnEndedOneIsNamed() {
        let rows = #"""
        {"sessions":[],"workers":[{"name":"orchestrator","agentId":"S1","label":"Orchestrator"},
         {"name":"orchestrator-riya","agentId":"S2","label":"Orchestrator · Riya","you":true},
         {"name":"orchestrator-kabir-singh","agentId":"S3","label":"Orchestrator · Kabir Singh","description":"Kabir Singh left the project.","ended":true,"activity":{"state":"offline"}}]}
        """#
        let riya = Directory(json: json(rows))
        XCTAssertEqual(riya.orchestrator?.agentId, "S2")
        XCTAssertEqual(riya.agents.map(\.title), ["Orchestrator", "Orchestrator · Kabir Singh"])
        XCTAssertEqual(riya.agents.map(\.status), ["Idle", "Ended"])
        // An older host has one for everybody.
        let owner = Directory(json: json(rows.replacingOccurrences(of: ",\"you\":true", with: "")))
        XCTAssertEqual(owner.orchestrator?.agentId, "S1")
        XCTAssertEqual(owner.agents.map(\.agentId), ["S2", "S3"])
    }

    func testATaskSaysWhoAskedForIt() {
        XCTAssertEqual(TaskSummary(json: json(#"{"id":1,"askedBy":"Riya"}"#))?.askedBy, "Riya")
        XCTAssertNil(TaskSummary(json: json(#"{"id":1}"#))?.askedBy)
        XCTAssertNil(TaskSummary(json: json(#"{"id":1,"askedBy":""}"#))?.askedBy)
    }

    func testTheQueueNamesAgentsAndKeepsPeopleAsTheyAre() throws {
        let board = Board(json: json(#"{"access":"ready","workers":[],"tasks":[],"names":{"docs-2":"Docs lead","bad":7}}"#))
        XCTAssertEqual(board.names, ["docs-2": "Docs lead"])
        XCTAssertEqual(Board(json: json(#"{"access":"ready","workers":[],"tasks":[]}"#)).names, [:])
        let names = ["worker-8b1c": "Heron", "pat": "Wrong"]
        XCTAssertEqual(Principal(kind: "agent", id: "worker-8b1c").display(names), "Heron")
        XCTAssertEqual(Principal(kind: "agent", id: "worker-9").display(names), "worker-9")
        XCTAssertEqual(Principal(kind: "user", id: "pat").display(names), "pat")
        let assigned = try XCTUnwrap(TaskActivity(json: json(#"{"id":1,"kind":"assigned","to":"worker-8b1c"}"#)))
        XCTAssertEqual(assigned.summary(names), "assigned it to Heron")
        XCTAssertEqual(assigned.summary, "assigned it to worker-8b1c")
    }

    func testColumnsLeaveOutChatsAndPutUrgentAndNeedsYouFirst() {
        let board = Board(json: json(#"{"access":"ready","tasks":\#(tasks)}"#))
        let cols = BoardModel.columns(board.tasks)
        XCTAssertEqual(cols[.waiting]?.map(\.id), [6, 1], "urgent first; the conversation task is not work, and what needs the owner has its own group")
        XCTAssertEqual(cols[.working]?.map(\.id), [2])
        XCTAssertEqual(BoardModel.needsYou(board.tasks).map(\.id), [3])
        XCTAssertEqual(BoardModel.closed(board.tasks).map(\.id), [5])
    }

    /// The desktop's card rules (apps/factory-ui/tests/board-work.test.ts, task 391).
    private func task(_ id: Int, parent: Int? = nil, _ status: String = "in_progress", needs: Bool = false) -> TaskSummary {
        var t = TaskSummary(json: json(#"{"id":\#(id),"status":"\#(status)","needsOwner":\#(needs),"updatedAt":"2026-12-22T10:00:0\#(id)Z"}"#))!
        t.parent = parent
        return t
    }
    private func ids(_ tasks: [TaskSummary]?) -> [Int] { (tasks ?? []).map(\.id) }

    func testAWaitingOrBlockedSubTaskHasItsOwnCard() {
        let waiting = [task(1), task(2, parent: 1, needs: true)]
        XCTAssertEqual(ids(BoardModel.needsYou(waiting)), [2])
        XCTAssertEqual(ids(BoardModel.columns(waiting)[.working]), [1])
        let blocked = [task(1), task(2, parent: 1, "blocked")]
        XCTAssertEqual(ids(BoardModel.columns(blocked)[.waiting]), [2])
        XCTAssertEqual(ids(BoardModel.needsYou(blocked)), [], "blocked work alone doesn't need the owner")
        let both = [task(1), task(2, parent: 1, "blocked", needs: true)]
        XCTAssertEqual(ids(BoardModel.needsYou(both)), [2])
        XCTAssertEqual(ids(BoardModel.columns(both)[.waiting]), [], "one card, never two")
        for status in ["queued", "in_progress", "in_review", "paused"] {
            let healthy = [task(1), task(2, parent: 1, status)]
            XCTAssertEqual(BoardModel.columns(healthy).values.flatMap(ids), [1], "a \(status) sub-task stays in its parent")
        }
        XCTAssertEqual(ids(BoardModel.needsYou([task(1), task(2, needs: true)])), [2], "a waiting task without a parent")
    }

    func testATeammateHasNoNeedsYouGroup() {
        let open = [task(1), task(2, parent: 1, needs: true)]
        XCTAssertEqual(BoardModel.needsYou(open, owner: false), [])
        XCTAssertEqual(ids(BoardModel.columns(open, owner: false)[.working]), [1])
        XCTAssertEqual(ids(BoardModel.columns(open, owner: false)[.waiting]), [2])
        XCTAssertEqual(BoardModel.stalled(open[0], open, owner: false), "1 part waits for the owner")
    }

    func testAParentCountsItsBlockedAndWaitingSubTasks() {
        let p = task(1)
        XCTAssertNil(BoardModel.stalled(p, [p, task(2, parent: 1, "in_progress")]))
        XCTAssertNil(BoardModel.stalled(p, [p, task(2, parent: 1, "cancelled", needs: true)]))
        XCTAssertEqual(BoardModel.stalled(p, [p, task(2, parent: 1, "blocked", needs: true)]), "1 part needs you", "counted once")
        XCTAssertEqual(BoardModel.stalled(p, [p, task(2, parent: 1, "in_progress"), task(3, parent: 2, "blocked"), task(4, parent: 2, "in_progress", needs: true), task(5, parent: 3, "queued", needs: true)]),
                       "2 parts need you, 1 part is stopped", "at any depth")
        XCTAssertEqual(BoardModel.stalled(p, [p, task(2, parent: 1, "paused")]), "1 part is stopped")
    }

    func testTheWaitingAgentIsTheOneThatGetsAReply() {
        let flagged = TaskSummary(json: json(#"{"id":1,"assignee":"hosting","message":{"state":"you","label":"Waiting for you","headline":"Lead needs you","text":"Confirm.","replyTo":{"id":"lead","name":"Lead"}}}"#))!
        XCTAssertEqual(BoardModel.waitingAgent(flagged), "lead")
        XCTAssertEqual(BoardModel.waitingAgent({ var t = task(1); t.assignee = "hosting"; return t }()), "hosting")
        var t = task(1); t.requester = Principal(kind: "agent", id: "lead")
        XCTAssertEqual(BoardModel.waitingAgent(t), "lead")
        t.requester = Principal(kind: "user", id: "anna")
        XCTAssertNil(BoardModel.waitingAgent(t))
    }

    func testTheOwnerMayMoveATaskToAnyOtherStatus() {
        let t = TaskSummary(json: json(#"{"id":3,"status":"blocked"}"#))!
        let allowed = BoardModel.allowedStatuses(t, boardCanEdit: true)
        XCTAssertFalse(allowed.contains("blocked"))
        XCTAssertTrue(allowed.contains("queued") && allowed.contains("done") && allowed.contains("cancelled"))
        XCTAssertEqual(BoardModel.allowedStatuses(t, boardCanEdit: false), [], "a viewer without caps changes nothing")
    }
}

/// The desktop app's words for the same things (task 370).
final class DesktopWordingTests: XCTestCase {
    func testMachineStatesReadAsOnTheDesktopHome() {
        let words = ["disconnected": "Not connected", "connecting": "Connecting…", "checking": "Checking…", "setup-required": "Needs LM",
                     "setting-up": "Setting up…", "connected": "Connected", "reconnecting": "Reconnecting…", "error": "Problem"]
        for (state, label) in words {
            XCTAssertEqual(Machine(id: "m", name: "Box", kind: .ssh, state: state, detail: "", projects: [], manageable: false).stateLabel, label, state)
        }
    }

    func testTaskActivityReadsAsInTheDesktopQueue() {
        func summary(_ fields: String) -> String? { TaskActivity(json: json(#"{"id":1,"at":"2026-12-22T10:00:00Z",\#(fields)}"#))?.summary }
        XCTAssertEqual(summary(#""kind":"created""#), "created the task")
        XCTAssertEqual(summary(#""kind":"status","from":"queued","to":"in_progress""#), "changed status from Queued to In progress")
        XCTAssertEqual(summary(#""kind":"assigned","to":"backend-lead""#), "assigned it to backend-lead")
        XCTAssertEqual(summary(#""kind":"assigned""#), "unassigned it")
        XCTAssertEqual(summary(#""kind":"note","text":"Reproduced it""#), "added an update")
        XCTAssertEqual(summary(#""kind":"message","text":"Hi""#), "sent a message")
        XCTAssertEqual(summary(#""kind":"result""#), "posted the result")
        XCTAssertEqual(summary(#""kind":"needs_owner","to":"false""#), "cleared the owner flag")
        XCTAssertEqual(summary(#""kind":"some_new_kind""#), "some new kind")
    }
}

final class ApprovalTests: XCTestCase {
    func testDecodesHostAndBridgeListsAndLeadsWithTheIntent() {
        let row = #"{"id":"01MAG","sessionId":"01SES","worker":"frontend-lead","capability":"policy:confirm","tool":"confirm","intent":"Publish the docs site","confirmation":true,"requestedAt":1797983289459,"details":"fields: action"}"#
        let host = ApprovalList(json: json(#"{"version":1,"factory":null,"approvals":[\#(row)]}"#))
        let bridge = ApprovalList(json: json(#"{"status":"ok","factory":"f1","approvals":[\#(row)]}"#))
        XCTAssertEqual(host.approvals.count, 1)
        XCTAssertEqual(bridge.approvals.count, 1)
        let a = host.approvals[0]
        XCTAssertEqual(a.action, "confirm (policy:confirm)")
        XCTAssertEqual(a.headline, "Publish the docs site")
        if case .unsupported = ApprovalList(json: json(#"{"approvals":[]}"#)) {} else { XCTFail("an unversioned list is unsupported") }
    }

    func testDropsRowsWithUnsafeIDs() {
        let list = ApprovalList(json: json(#"{"version":1,"approvals":[{"id":"../x y","sessionId":"s","worker":"w","tool":"t"}]}"#))
        XCTAssertEqual(list.approvals.count, 0)
    }
}

final class MachinesContractTests: XCTestCase {
    func testDecodesMachineAndProjectViews() {
        let r = json(#"""
        {"machines":[
          {"id":"local","name":"This Mac","kind":"local","state":"connected","detail":"","setupNeeded":false,
           "projects":[{"id":"\#(String(repeating: "a", count: 64))","machine":"local","name":"Atlas","online":true,
             "status":{"agents":5,"working":1,"waitingApproval":1,"waitingAnswer":0,"idle":4,"approvals":1,"needsYou":1,"openTasks":3}}]},
          {"id":"m-docker","name":"Docker box","kind":"ssh","target":"lm@127.0.0.1:2222","state":"disconnected","detail":"Not connected",
           "lastError":{"code":"auth","message":"Permission denied","at":"2026-12-22T10:00:00Z"},"setupNeeded":null,
           "check":{"steps":[{"id":"install","description":"Install LM"}],"blockers":[]},"projects":null}]}
        """#)
        let machines = (r["machines"]?.array ?? []).compactMap(Machine.init(json:))
        XCTAssertEqual(machines.map(\.id), ["local", "m-docker"])
        XCTAssertTrue(machines[0].isConnected)
        XCTAssertEqual(machines[0].projects?.first?.name, "Atlas")
        XCTAssertEqual(machines[0].projects?.first?.needsYou, 1)
        XCTAssertEqual(machines[0].projects?.first?.summary, "1 working · 1 needs you · 3 open tasks")
        XCTAssertEqual(machines[1].kind, .ssh)
        XCTAssertNil(machines[1].projects, "a disconnected machine lists no projects")
        XCTAssertEqual(machines[1].lastError, "Permission denied")
        XCTAssertEqual(machines[1].setupSteps, ["Install LM"])
        XCTAssertEqual(machines[1].stateLabel, "Not connected")
    }
}

/// Records every body and answers from a script.
private final class FakeTransport: OpsTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var _bodies: [JSONValue] = []
    var bodies: [JSONValue] { lock.withLock { _bodies } }
    let answer: @Sendable (JSONValue) throws -> JSONValue
    init(answer: @escaping @Sendable (JSONValue) throws -> JSONValue) { self.answer = answer }
    func post(_ body: JSONValue, progress: (@Sendable (Double) -> Void)?) async throws -> JSONValue {
        lock.withLock { _bodies.append(body) }
        return try answer(body)
    }
    func lines(_ body: JSONValue) -> AsyncThrowingStream<String, Error> { AsyncThrowingStream { $0.finish() } }
}

final class OpsClientTests: XCTestCase {
    func testRoutesEachProjectThroughTheGatewayWithATarget() {
        let relay = OpsClient(transport: FakeTransport { _ in [:] }, gateway: "gw", served: ["gw"])
        XCTAssertEqual(relay.body("directory", ProjectRef(machine: "local", project: "gw")), ["op": "directory", "project": "gw"],
                       "a project the relay serves needs no target")
        XCTAssertEqual(relay.body("directory", ProjectRef(machine: "m-docker", project: "p2")),
                       ["op": "directory", "project": "gw", "target": ["machine": "m-docker", "project": "p2"]])
        XCTAssertEqual(relay.body("machines", nil), ["op": "machines", "project": "gw"])

        let direct = OpsClient(transport: FakeTransport { _ in [:] }, gateway: nil)
        XCTAssertEqual(direct.body("machines", nil), ["op": "machines"], "a direct host defaults to its own workspace")
        XCTAssertEqual(direct.body("send", ProjectRef(machine: "m-docker", project: "p2"), ["text": "hi"]),
                       ["op": "send", "text": "hi", "target": ["machine": "m-docker", "project": "p2"]])
    }

    func testAnOlderRelayFallsBackToThisMac() async throws {
        let refused = LMError(status: 403, code: nil, message: "That action isn't available remotely.")
        let transport = FakeTransport { body in
            if body["op"]?.string == "machines" { throw refused }
            if body["op"]?.string == "approvals" { return ["status": "ok", "approvals": []] }
            return ["sessions": [], "workers": []]
        }
        let fallback = ProjectSummary(ref: ProjectRef(machine: "local", project: "gw"), name: "Atlas", online: true)
        let client = OpsClient(transport: transport, gateway: "gw", served: ["gw"], fallbackProjects: [fallback])
        let machines = try await client.machines()
        XCTAssertEqual(machines.map(\.id), ["local"])
        XCTAssertEqual(machines[0].projects?.map(\.name), ["Atlas"])
        XCTAssertFalse(machines[0].manageable)
    }

    func testADirectHostWithoutTheFactoryRouteRethrows() async {
        let client = OpsClient(transport: FakeTransport { _ in throw LMError(status: 404, code: nil, message: "not found") }, gateway: nil)
        do { _ = try await client.machines(); XCTFail("expected the 404") } catch let e as LMError { XCTAssertEqual(e.status, 404) } catch { XCTFail("\(error)") }
    }

    func testUnknownOperationsAreRecognised() {
        XCTAssertTrue(OpsClient.unknownOp(LMError(status: 403, code: nil, message: "That action isn't available remotely.")))
        XCTAssertTrue(OpsClient.unknownOp(LMError(status: 400, code: nil, message: "Unknown operation.")))
        XCTAssertFalse(OpsClient.unknownOp(LMError(status: 409, code: "not_connected", message: "Not connected")))
        XCTAssertFalse(OpsClient.unknownOp(LMError(status: 403, code: "forbidden", message: "No")))
    }
}

final class RemoteAuthTests: XCTestCase {
    private let page = URL(string: "https://lm.example.com/app/")!
    private let configJS = #"window.LOXOMI_REMOTE = Object.freeze({"relayUrl":"https://relay.example.com","clientId":"123-web.apps.googleusercontent.com","domain":"example.com"});"#

    func testReadsTheHostedPageConfig() throws {
        let c = try HostedConfig.parse(configJS: configJS, page: page)
        XCTAssertEqual(c.relay.absoluteString, "https://relay.example.com")
        XCTAssertEqual(c.webClientID, "123-web.apps.googleusercontent.com")
        XCTAssertEqual(c.domain, "example.com")
        XCTAssertEqual(c.origin, "https://lm.example.com", "the relay checks the page's exact origin")
        XCTAssertEqual(HostedConfig.origin(of: URL(string: "http://127.0.0.1:4700/x")!), "http://127.0.0.1:4700")
        XCTAssertThrowsError(try HostedConfig.parse(configJS: "window.X = 1;", page: page))
    }

    func testSignInAsksForAWebClientTokenWithPKCE() throws {
        let c = try HostedConfig.parse(configJS: configJS, page: page)
        let ios = "456-ios.apps.googleusercontent.com"
        let r = GoogleOAuth.authorization(iosClientID: ios, config: c)
        let items = Dictionary(uniqueKeysWithValues: (URLComponents(url: r.url, resolvingAgainstBaseURL: false)?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        XCTAssertEqual(items["client_id"], ios)
        XCTAssertEqual(items["audience"], c.webClientID, "the ID token's aud must be the relay's web client")
        XCTAssertEqual(items["code_challenge_method"], "S256")
        XCTAssertEqual(items["code_challenge"], GoogleOAuth.challenge(r.verifier))
        XCTAssertEqual(items["hd"], "example.com")
        XCTAssertEqual(r.redirectURI, "com.googleusercontent.apps.456-ios:/oauth2redirect/google")
        XCTAssertEqual(r.scheme, "com.googleusercontent.apps.456-ios")
    }

    func testTheCallbackMustCarryTheSameState() throws {
        let ok = URL(string: "com.googleusercontent.apps.456-ios:/oauth2redirect/google?state=abc&code=xyz")!
        XCTAssertEqual(try GoogleOAuth.code(from: ok, state: "abc"), "xyz")
        XCTAssertThrowsError(try GoogleOAuth.code(from: ok, state: "other"))
        let denied = URL(string: "com.googleusercontent.apps.456-ios:/oauth2redirect/google?error=access_denied&state=abc")!
        XCTAssertThrowsError(try GoogleOAuth.code(from: denied, state: "abc")) { e in
            XCTAssertEqual((e as? LMError)?.message, "Sign-in was cancelled.")
        }
    }
}

final class DroppedSendTests: XCTestCase {
    func testADroppedSendSaysWhy() {
        let stopped = Timeline.dropped(entry("9", "message.dropped", ["requestKey": "ios-1", "streamId": "main", "reason": "stopped"],
                                             author: Principal(kind: "system", id: "queue"), requestKey: "ios-1"))
        XCTAssertEqual(stopped?.key, "ios-1")
        XCTAssertEqual(stopped?.text, "Not delivered: it was stopped before it ran.")
        let expired = Timeline.dropped(entry("10", "message.dropped", ["requestKey": "ios-2", "reason": "failed", "cause": "attachment_expired"]))
        XCTAssertEqual(expired?.text, "Not delivered: its images weren't attached again in time.")
        XCTAssertNil(Timeline.dropped(entry("11", "message.user", "hi", requestKey: "ios-3")), "a delivered send is not a drop")
        XCTAssertTrue(Timeline.rows([entry("12", "message.dropped", ["requestKey": "ios-1", "reason": "stopped"])]).isEmpty,
                      "a drop is not a chat row")
    }
}
