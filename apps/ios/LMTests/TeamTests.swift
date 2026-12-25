import XCTest
@testable import LM

private func json(_ text: String) -> JSONValue { try! JSONValue.decode(Data(text.utf8)) }
private let askID = "01JFTESTASK000000000001024"

/// A project with several people (tasks 865 and 874). The rules are the page's (apps/factory-ui/tests/board-work.test.ts).
/// Teammates' Orchestrator chats and "Asked by" are in CoreTests, whose question a chat shows is in OwnerAskTests.
final class TeamTests: XCTestCase {
    private func task(_ id: Int, _ more: String = "", parent: Int? = nil, status: String = "in_progress", says: (state: String, label: String)? = nil) -> TaskSummary {
        let state = says ?? (status == "in_progress" ? ("working", "Working") : ("waiting", "Waiting for other work"))
        return TaskSummary(json: json(#"{"id":\#(id),"status":"\#(status)","parent":\#(parent.map(String.init) ?? "null"),"updatedAt":"2026-12-23T10:00:0\#(id)Z","message":{"state":"\#(state.state)","label":"\#(state.label)","headline":"h","text":"t"}\#(more)}"#))!
    }
    private let you = ("you", "Waiting for you"), kabir = ("waiting", "Waiting for Kabir Singh"), owner = ("waiting", "Waiting for the owner")
    private func ids(_ tasks: [TaskSummary]?) -> [Int] { (tasks ?? []).map(\.id) }

    /// 3: a question to a teammate doesn't set the owner's flag, and a teammate may not edit the board.
    @MainActor func testATeammatesQuestionIsUnderNeedsYouForThem() {
        let ask = #","needsOwner":false,"caps":{"canEdit":true},"ownerAsk":{"id":"\#(askID)","task":2,"kind":"question","worker":"backend-lead","action":"Which colour?","answers":["Blue","Green"],"state":"open"}"#
        let open = [task(1), task(2, ask, parent: 1, status: "blocked", says: you), task(3, status: "blocked", says: owner)]
        let model = ProjectModel(ref: ProjectRef(machine: "local", project: "w"), client: OpsClient(transport: Recorded(), gateway: "w", served: ["w"], member: true))
        model.board = .ready(canCreate: true, canEdit: false, workers: [], tasks: open, next: nil)
        XCTAssertTrue(model.member)
        XCTAssertEqual(ids(model.needsYou), [2])
        XCTAssertEqual(model.openAsk(model.needsYou[0])?.answers, ["Blue", "Green"], "with its answers on the card")
        XCTAssertEqual(ids(BoardModel.columns(open)[.waiting]), [3], "what waits for the owner waits, and nothing has two cards")
        XCTAssertEqual(ids(BoardModel.columns(open)[.working]), [1])
    }

    /// 3: an agent's message to another one is no work, unless it waits for the reader.
    func testAChatBetweenAgentsShowsOnlyWhenItWaitsForTheReader() {
        let chat = #","tags":["conversation"]"#
        XCTAssertEqual(ids(BoardModel.needsYou([task(1, chat, status: "blocked", says: you)])), [1])
        XCTAssertEqual(BoardModel.columns([task(1, chat)]).values.flatMap(ids), [])
    }

    /// 4
    func testAPartThatAnotherPersonAskedForHasItsOwnCard() {
        func working(_ open: [TaskSummary]) -> [Int] { ids(BoardModel.columns(open)[.working]).sorted() }
        let kabirs = #","askedBy":"Kabir Singh""#, riyas = #","askedBy":"Riya""#, selfStarted = #","tags":["self-started"]"#
        XCTAssertEqual(working([task(1), task(2, kabirs, parent: 1)]), [1, 2], "a teammate's part in the reader's own job")
        XCTAssertEqual(working([task(1, kabirs), task(2, parent: 1)]), [1, 2], "the reader's part in a teammate's job")
        XCTAssertEqual(working([task(1, kabirs), task(2, riyas, parent: 1)]), [1, 2])
        XCTAssertEqual(working([task(1, kabirs), task(2, kabirs, parent: 1)]), [1], "the same person's part stays inside")
        XCTAssertEqual(working([task(1), task(2, parent: 1)]), [1], "with one person nothing changes")
        XCTAssertEqual(working([task(1, kabirs), task(2, selfStarted, parent: 1)]), [1], "nobody asked for work that an agent started")
    }

    /// 5
    func testTheWaitingTextNamesThePerson() {
        XCTAssertEqual(task(1, status: "blocked", says: kabir).message.waitsForPerson, "Kabir Singh")
        XCTAssertEqual(task(1, status: "blocked", says: owner).message.waitsForPerson, "the owner")
        XCTAssertNil(task(1, status: "blocked").message.waitsForPerson, "other work is no person")
        XCTAssertNil(task(1, status: "blocked", says: you).message.waitsForPerson, "the reader knows")
        XCTAssertNil(task(1).message.waitsForPerson)

        // A host from before task 874 said "you" to a teammate for what waits for the owner.
        let old = task(1, #","needsOwner":true"#, status: "blocked", says: ("you", "Waiting for the owner"))
        XCTAssertEqual(old.message.state, .waiting)
        XCTAssertEqual(old.message.waitsForPerson, "the owner")
        XCTAssertEqual(ids(BoardModel.needsYou([old])), [])

        // And one from before the messages.
        let older = TaskSummary(json: json(#"{"id":1,"status":"blocked","needsOwner":true,"caps":{"canEdit":true}}"#))!
        XCTAssertEqual([older.message.state.rawValue, older.message.label], ["waiting", "Waiting for the owner"])
    }

    /// 5: what a job's card says of its parts.
    func testAJobSaysWhomItsPartsWaitFor() {
        let open = [task(1), task(2, parent: 1, status: "blocked", says: kabir), task(3, parent: 2, status: "blocked", says: owner), task(4, parent: 1, status: "blocked", says: kabir),
                    task(5, parent: 1, status: "blocked", says: you), task(6, parent: 1, status: "paused")]
        XCTAssertEqual(BoardModel.stalled(open[0], open), "1 part needs you, 2 parts wait for Kabir Singh, 1 part waits for the owner, 1 part is stopped")
        XCTAssertEqual(BoardModel.stalled(open[1], open), "1 part waits for the owner")
        XCTAssertNil(BoardModel.stalled(open[5], open))
    }

    /// 6
    func testATaskSaysWhoCanReplyOnlyWhenThatIsEveryone() {
        XCTAssertEqual(task(1, #","visibility":"team""#).whoCanReply, "Everyone in this project")
        XCTAssertNil(task(1, #","visibility":"private""#).whoCanReply)
        XCTAssertNil(task(1).whoCanReply)
    }

    /// 7: the relay and the host take exactly these fields from a teammate (apps/factory-ui/lib/bridge.ts memberSessionOps).
    @MainActor func testATeammateAnswersTheirOwnQuestionAndAsksForNothingOfTheOwners() async throws {
        let transport = Recorded(), p = ProjectRef(machine: Machine.localID, project: "w")
        let client = OpsClient(transport: transport, gateway: "w", served: ["w"], fallbackProjects: [ProjectSummary(ref: p, name: "Atlas", online: true)], member: true)
        let model = ProjectModel(ref: p, client: client)
        model.factory = FactoryRef(id: "atlas", role: "user")
        let ask = try XCTUnwrap(OwnerAsk(json: json(#"{"id":"\#(askID)","task":2,"kind":"question","worker":"backend-lead","action":"Which colour?","answers":["Blue","Green"],"state":"open"}"#)))
        let outcome = await model.answer(ask, .choice("Green"))
        XCTAssertEqual(outcome, .sent)
        let sent = try XCTUnwrap(transport.bodies.first)
        XCTAssertEqual(sent, ["op": "task-answer", "project": "w", "factory": "atlas", "id": 2, "ask": .string(askID), "answer": "Green"])

        transport.bodies = []
        await model.refresh()
        let machines = try await client.machines()
        XCTAssertEqual(machines.map(\.name), ["Team project"])
        XCTAssertEqual(machines.first?.projects?.map(\.name), ["Atlas"])
        XCTAssertEqual(Set(transport.bodies.compactMap { $0["op"]?.string }), ["directory", "tasks"], "no machines and no approvals")
        XCTAssertTrue(transport.bodies.allSatisfy { $0["target"] == nil })

        transport.bodies = []
        await model.refreshTeam()
        XCTAssertEqual(transport.bodies, [["op": "team", "project": "w", "factory": "atlas"]])
        _ = await model.createTask(title: "", request: "Paint it", assignee: "backend-lead", urgency: .normal)
        XCTAssertEqual(transport.bodies[1]["assignee"]?.string, "backend-lead", "the host refuses a teammate's task without one")
    }

    /// The relay gives a teammate the host's own answers: no "status", and the viewer in an object.
    @MainActor func testReadsTheAnswersATeammateGets() async throws {
        let transport = Recorded(), p = ProjectRef(machine: Machine.localID, project: "w")
        let client = OpsClient(transport: transport, gateway: "w", served: ["w"], member: true)
        transport.answers = ["factories": json(#"{"factories":[{"id":"atlas","role":"user"}]}"#),
                             "tasks": json(#"{"version":1,"viewer":{"role":"user","canCreate":true,"canEdit":false},"workers":[{"id":"backend-lead","name":"Backend Lead"}],"names":{},"tasks":[{"id":2,"status":"blocked","message":{"state":"you","label":"Waiting for you","headline":"h","text":"t"}}]}"#)]
        let model = ProjectModel(ref: p, client: client)
        await model.refreshBoard()
        XCTAssertEqual(model.factory?.id, "atlas")
        XCTAssertEqual(model.needsYou.map(\.id), [2])
        XCTAssertTrue(model.board?.canCreate ?? false)
        transport.answers["factories"] = json(#"{"status":"unsupported","message":"old","factories":[{"id":"atlas"}]}"#)
        let none = try await client.factories(p)
        XCTAssertEqual(none, [])
    }

    /// The host lists to a teammate only the approvals that are theirs, so the list decides who gets the buttons, not the role.
    @MainActor func testATeammateDecidesWhatTheHostListsForThem() async {
        let transport = Recorded()
        transport.answers["detail"] = json(#"{"role":"driver","approvals":[{"id":"theirs","sessionId":"s1","tool":"mcp__calendar__today","capability":"c"}]}"#)
        let chat = ChatModel(ref: ProjectRef(machine: Machine.localID, project: "w"), session: "s1", client: OpsClient(transport: transport, gateway: "w", served: ["w"], member: true))
        await chat.refreshDetail()
        XCTAssertFalse(chat.detail?.isOwner ?? true)
        XCTAssertNotNil(chat.openApproval("theirs"))
        XCTAssertNil(chat.openApproval("owners"), "the owner's in the same chat has no buttons")
        transport.answers["detail"] = json(#"{"role":"driver","approvals":[]}"#)
        await chat.resolve("theirs", approved: true)
        let sent = transport.bodies.first { $0["op"]?.string == "resolve" }
        XCTAssertEqual([sent?["session"]?.string, sent?["id"]?.string, sent?["resolution"]?.string], ["s1", "theirs", "approved"])
        XCTAssertNil(chat.openApproval("theirs"), "decided")
    }

    /// The owner's chat with the Orchestrator is the owner's alone. A chat that was open when the host closed it, or a
    /// link to it, says so once and stops asking. Nothing of it stays on the screen.
    @MainActor func testTheOwnersChatIsClosedToATeammate() async {
        let reason = "This is the owner's own chat with the Orchestrator. Only the owner can open it."
        let transport = Recorded()
        let chat = ChatModel(ref: ProjectRef(machine: Machine.localID, project: "w"), session: "s1", client: OpsClient(transport: transport, gateway: "w", served: ["w"], member: true))
        chat.pending = [.init(id: "k", text: "Hello")]
        transport.failure = LMError(status: 403, code: "owner_chat", message: reason)
        await chat.refreshDetail()
        XCTAssertEqual(chat.closed, reason)
        XCTAssertNil(chat.notice, "said on the screen, not in an alert that comes back")
        XCTAssertTrue(chat.rows.isEmpty && chat.pending.isEmpty)
        transport.failure = nil
        let screen = Task { await chat.follow() }
        try? await Task.sleep(for: .milliseconds(200))
        screen.cancel()
        XCTAssertEqual(transport.bodies, [], "it isn't asked for again")

        // Any other refusal is what it was.
        let other = ChatModel(ref: chat.ref, session: "s2", client: chat.client)
        transport.failure = LMError(status: 403, code: nil, message: "role none may not read")
        await other.refreshDetail()
        XCTAssertNil(other.closed)
        XCTAssertEqual(other.notice, "role none may not read")
    }

    /// The owner reads under the message field who else reads the chat. Only the host knows.
    func testAWorkersChatSaysThatTeammatesReadIt() {
        XCTAssertTrue(Worker(json: json(#"{"name":"backend-lead","agentId":"a","shared":true}"#))!.shared)
        XCTAssertFalse(Worker(json: json(#"{"name":"backend-lead","agentId":"a"}"#))!.shared, "no teammates, or an older host")
    }

    func testTheOwnerStillAsksForMachinesAndApprovals() async throws {
        let transport = Recorded(), p = ProjectRef(machine: Machine.localID, project: "w")
        let client = OpsClient(transport: transport, gateway: "w", served: ["w"], fallbackProjects: [ProjectSummary(ref: p, name: "Atlas", online: true)])
        XCTAssertFalse(client.member)
        _ = try? await client.machines()
        XCTAssertEqual(transport.bodies.compactMap { $0["op"]?.string }, ["machines"])
        await MainActor.run { ProjectModel(ref: p, client: client) }.refreshApprovals()
        XCTAssertEqual(transport.bodies.last?["op"]?.string, "approvals")
    }
}
