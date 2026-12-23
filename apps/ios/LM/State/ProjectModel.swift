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
    /// Decisions in flight and their outcomes, by approval id.
    var deciding = Set<String>()
    /// Approvals decided from this device, newest last: kept so the owner sees the outcome.
    var decided: [String: Decision] = [:]
    struct Decision: Sendable { var action: String; var worker: String; var outcome: String; var at: Date }
    var notice: String?

    /// Settings › Accounts: the Factory's team answer.
    var team: TeamAnswer?
    var teamError: String?
    /// Sign in with Claude can't run through this connection (the host's or relay's sentence): Accounts stops offering it.
    var signinUnavailable: String?
    /// Claude sign-ins added from this device while the project is open, newest last. The Mac lists them all.
    var signedIn: [ClaudeSignin] = []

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

    func refreshTeam() async {
        do {
            if factory == nil { factory = try await client.factories(ref).first }
            guard let factory else { team = .unsupported("This project has no Factory, so it has no accounts."); teamError = nil; return }
            team = try await client.team(ref, factory: factory.id)
            teamError = nil
        } catch is CancellationError {}
        catch { teamError = message(error) }
    }

    /// A new Sign in with Claude for this project's Factory, or nil before the Factory is known.
    func signinFlow() -> SigninFlow? {
        guard let factory else { return nil }
        return SigninFlow(api: ClientSigninAPI(client: client, project: ref, factory: factory.id),
                          onSignedIn: { [weak self] s in self?.signedIn.append(s) },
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
            decided[a.id] = Decision(action: a.headline, worker: a.worker, outcome: r == "approved" ? "Approved" : "Denied", at: .now)
        } catch let e as LMError where e.isSettled {
            decided[a.id] = Decision(action: a.headline, worker: a.worker, outcome: e.message, at: .now)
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

    func createTask(title: String, request: String, urgency: Urgency) async -> Bool {
        guard let factory else { notice = "This project has no Factory queue."; return false }
        do {
            _ = try await client.createTask(ref, factory: factory.id, title: title, request: request, urgency: urgency, requestKey: RequestKey.make())
            await refreshBoard()
            return true
        } catch { notice = message(error); return false }
    }
}

func message(_ error: Error) -> String { (error as? LMError)?.message ?? error.localizedDescription }
