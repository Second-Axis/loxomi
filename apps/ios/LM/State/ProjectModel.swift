import Foundation
import Observation

/// One open project: its agents and sessions, pending approvals and task board, polled while shown.
@MainActor @Observable
final class ProjectModel {
    let ref: ProjectRef
    let client: LMClient

    var directory: Directory?
    var directoryError: String?
    var approvals: ApprovalList?
    var approvalsError: String?
    var factory: FactoryRef?
    var board: Board?
    var closed: [TaskSummary] = []
    var boardError: String?
    /// Questions agents have open for whoever is here, oldest first, as of the last read.
    private var ownerAsks: [OwnerAsk] = []
    /// Answers on their way, and the questions answered from this device: hidden at once, whatever the last read says.
    var answering = Set<String>()
    private var answered = Set<String>()
    /// Decisions in flight and their outcomes, by approval id.
    var deciding = Set<String>()
    /// Approvals decided from this device, newest last: kept so the owner sees the outcome.
    var decided: [String: Decision] = [:]
    struct Decision: Sendable { var action: String; var worker: String; var outcome: String; var at: Date }
    var notice: String?

    /// Settings › Accounts: the Factory's team answer. The last one stays shown when a refresh fails.
    var team: TeamAnswer?
    var teamError: String?
    /// Sign in with Claude can't run through this connection (the host's or relay's sentence): Accounts stops offering it.
    var signinUnavailable: String?
    /// The host still calls a check running after this screen followed it for a while.
    var teamStalled = false
    /// Settings › Teammates: the open sheet for a person who is being added or gets a new code. It is here and not in the view,
    /// so that a code which shows only once is still there after a folding iPhone opens or closes.
    var invite: InviteFlow?

    /// The names of the agents' chats, by agent id, for links in agents' text.
    var chatNames: [String: String] {
        Dictionary((directory?.workers ?? []).map { ($0.agentId, $0.title) }, uniquingKeysWith: { first, _ in first })
    }

    /// What people call each agent, by its worker id, for places that know only the id. An older host has no names.
    var agentNames: [String: String] {
        var names = board?.names ?? [:]
        for w in directory?.workers ?? [] { names[w.name] = w.label }
        return names
    }

    /// The agents' message board, once the host has answered for one. An older host or relay has none, and then the app
    /// shows no entry for it.
    private(set) var messageBoard: MessageBoardModel?

    /// Asks for the board until there is one: again each minute, so an updated host's board appears.
    func findMessageBoard() async {
        while messageBoard == nil, !Task.isCancelled {
            if factory == nil { factory = try? await client.factories(ref).first }
            if let factory, case .found? = try? await client.posts(ref, factory: factory.id, sort: .new, topic: nil, before: nil, limit: 1) {
                messageBoard = MessageBoardModel(project: self, factory: factory.id)
                return
            }
            try? await Task.sleep(for: .seconds(60))
        }
    }

    private var poller: Task<Void, Never>?

    init(ref: ProjectRef, client: LMClient) {
        self.ref = ref
        self.client = client
    }

    func start() {
        guard poller == nil else { return }
        poller = Task { [weak self] in
            var tick = 0
            while !Task.isCancelled {
                guard let self else { return }
                await self.refreshDirectory()
                await self.refreshApprovals()
                if tick % 2 == 0 { await self.refreshBoard() }
                tick += 1
                try? await Task.sleep(for: .seconds(4.5))
            }
        }
    }

    func stop() { poller?.cancel(); poller = nil }

    private var watching = 0
    /// Keeps the project fresh as long as one of its screens shows it: `.task { await model.watch() }`. A screen that slides
    /// over another starts before the other one goes, so the last to go stops it.
    func watch() async {
        watching += 1
        start()
        while !Task.isCancelled { try? await Task.sleep(for: .seconds(3600)) }
        watching -= 1
        if watching == 0 { stop() }
    }

    func refresh() async {
        await refreshDirectory()
        await refreshApprovals()
        await refreshBoard()
    }

    func refreshDirectory() async {
        do { directory = try await client.directory(ref); directoryError = nil }
        catch is CancellationError {}
        catch { directoryError = message(error) }
    }

    func refreshApprovals() async {
        if member { return }
        do { approvals = try await client.approvals(ref); approvalsError = nil }
        catch is CancellationError {}
        catch { approvalsError = message(error) }
    }

    func refreshBoard() async {
        do {
            if factory == nil { factory = try await client.factories(ref).first }
            guard let factory else { board = .unavailable("This project has no Factory queue."); return }
            board = try await client.board(ref, factory: factory.id, scope: "open")
            boardError = nil
        } catch is CancellationError {}
        catch { boardError = message(error) }
    }

    /// What waits for whoever is here, the owner or a teammate.
    var needsYou: [TaskSummary] { BoardModel.needsYou(board?.tasks ?? []) }
    var member: Bool { client.member }

    var openAsks: [OwnerAsk] { ownerAsks.filter { !answered.contains($0.id) } }
    /// The question open on a task, until it is answered here.
    func openAsk(_ t: TaskSummary) -> OwnerAsk? { t.ownerAsk.flatMap { answered.contains($0.id) ? nil : $0 } }

    func refreshAsks() async {
        if factory == nil { factory = try? await client.factories(ref).first }
        // A failed read keeps the last answer. The next one follows in seconds.
        guard let factory, let read = try? await client.asks(ref, factory: factory.id) else { return }
        ownerAsks = read
    }

    /// closed: it was answered elsewhere or taken back before. failed: the question is still open.
    enum AnswerOutcome: Equatable { case sent, closed(String), failed(String) }

    /// Sends the answer, once however often it is pressed.
    func answer(_ ask: OwnerAsk, _ answer: OwnerAnswer) async -> AnswerOutcome {
        guard let factory else { return .failed("This project has no Factory queue.") }
        guard !answering.contains(ask.id), !answered.contains(ask.id) else { return .sent }
        var outcome = AnswerOutcome.sent
        answering.insert(ask.id)
        defer { answering.remove(ask.id) }
        do {
            try await client.answer(ref, factory: factory.id, ask: ask, answer)
        } catch let e as LMError where e.code == "ask_closed" {
            outcome = .closed(e.message)
        } catch { return .failed(message(error)) }
        answered.insert(ask.id)
        await refreshAsks()
        await refreshBoard()
        return outcome
    }

    func refreshTeam() async {
        do {
            if factory == nil { factory = try await client.factories(ref).first }
            guard let factory else { team = .unsupported("This project has no Factory, so it has no accounts."); teamError = nil; return }
            team = try await client.team(ref, factory: factory.id)
            teamError = nil
        } catch is CancellationError {}
        catch { teamError = message(error) }
    }

    /// Keeps Accounts current while it shows: every 2 s while the host checks an account's usage (15 times at most, as
    /// on the Mac), otherwise every 15 s. Every read is passive, so none of them starts a check.
    func followTeam() async {
        var follows = 0
        while !Task.isCancelled {
            await refreshTeam()
            let checking = if case .ok(_, let accounts?, _) = team { accounts.contains(where: \.checking) } else { false }
            follows = checking ? follows + 1 : 0
            teamStalled = follows > 15
            try? await Task.sleep(for: .seconds(checking && !teamStalled ? 2 : 15))
        }
    }

    /// Who is in this project's Factory, once the host has said so.
    var people: TeamPeople? { if case .ok(_, _, let people) = team { people } else { nil } }

    /// One change in Settings › Teammates. What the screen shows afterwards is what the host says, also when it refused.
    func changeTeam<T: Sendable>(_ change: @MainActor (_ factory: String) async throws -> T) async throws -> T {
        guard let factory else { throw LMError(status: 404, code: nil, message: "This project has no Factory.") }
        do {
            let result = try await change(factory.id)
            await refreshTeam()
            return result
        } catch {
            await refreshTeam()
            throw error
        }
    }

    func setCapacity(_ capacity: Capacity) async throws {
        let revision = people?.revision
        try await changeTeam { try await client.setCapacity(ref, factory: $0, capacity, revision: revision) }
    }

    func setMember(_ member: String, role: TeamRole, newCode: Bool = false) async throws -> IssuedCode {
        try await changeTeam { try await client.setMember(ref, factory: $0, member: member, role: role, newCode: newCode) }
    }

    func removeMember(_ member: String) async throws {
        try await changeTeam { try await client.removeMember(ref, factory: $0, member: member) }
    }

    /// A new Sign in with Claude for this project's Factory, or nil before the Factory is known.
    func signinFlow() -> SigninFlow? {
        guard let factory else { return nil }
        return SigninFlow(api: ClientSigninAPI(client: client, project: ref, factory: factory.id),
                          onSignedIn: { [weak self] _ in Task { await self?.refreshTeam() } },
                          onUnavailable: { [weak self] text in self?.signinUnavailable = text })
    }

    func loadClosed() async {
        guard let factory else { return }
        do { closed = BoardModel.closed(try await client.board(ref, factory: factory.id, scope: "closed").tasks) }
        catch {
            // An older host has no scope=closed; its scope=all list carries the closed work.
            closed = (try? await client.board(ref, factory: factory.id, scope: "all")).map { BoardModel.closed($0.tasks) } ?? []
        }
    }

    var pendingApprovals: [PendingApproval] { (approvals?.approvals ?? []).filter { decided[$0.id] == nil } }

    func decide(_ a: PendingApproval, approved: Bool) async {
        deciding.insert(a.id)
        defer { deciding.remove(a.id) }
        do {
            let r = try await client.decide(ref, approval: a.id, approved: approved)
            decided[a.id] = Decision(action: String(a.heading.characters), worker: a.worker, outcome: r == "approved" ? "Approved" : "Denied", at: .now)
        } catch let e as LMError where e.isSettled {
            decided[a.id] = Decision(action: String(a.heading.characters), worker: a.worker, outcome: e.message, at: .now)
        } catch {
            notice = message(error) + " Check the request before trying again."
        }
        await refreshApprovals()
        await refreshDirectory()
    }

    func newSession() async -> String? {
        do { return try await client.newSession(ref) }
        catch { notice = message(error); return nil }
    }

    func createTask(title: String, request: String, assignee: String? = nil, urgency: Urgency) async -> Bool {
        guard let factory else { notice = "This project has no Factory queue."; return false }
        do {
            _ = try await client.createTask(ref, factory: factory.id, title: title, request: request, assignee: assignee, urgency: urgency, requestKey: RequestKey.make())
            await refreshBoard()
            return true
        } catch { notice = message(error); return false }
    }
}

func message(_ error: Error) -> String { (error as? LMError)?.message ?? error.localizedDescription }
