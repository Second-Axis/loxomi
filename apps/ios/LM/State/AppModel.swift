import Foundation
import Observation

/// The app's connection to LM and the machines and projects it reaches.
@MainActor @Observable
final class AppModel {
    enum Phase: Equatable {
        case idle
        case connecting
        case connected
        /// Remote access: this Google account isn't the Mac's owner yet.
        case needsOwner(workspace: String, name: String, pending: Bool, check: String?)
        case failed(String)
    }

    var connections: [Connection] = ConnectionStore.load()
    var active: Connection?
    var phase: Phase = .idle
    var client: LMClient?
    var machines: [Machine] = []
    var machinesError: String?
    var lastRefresh: Date?
    /// The project open in the content column, and what is open in the detail column.
    var selectedProject: ProjectRef?
    var route: Route? { didSet { path = [] } }
    /// What was opened from there: a card, or a chat that an agent's text or a card links to. Back returns through it.
    var path: [Step] = []
    /// A link led to a chat that isn't there.
    var chatMissing = false

    /// Machine actions in flight, by machine id.
    var busyMachines = Set<String>()

    @ObservationIgnored private var remoteSessions: [UUID: RemoteSession] = [:]
    @ObservationIgnored private var poller: Task<Void, Never>?
    @ObservationIgnored private var projectModels: [ProjectRef: ProjectModel] = [:]
    @ObservationIgnored private var chatModels: [String: ChatModel] = [:]

    /// The model for a project, kept while this connection is open so returning to it is instant.
    func projectModel(_ ref: ProjectRef) -> ProjectModel? {
        guard let client else { return nil }
        if let m = projectModels[ref], m.client === client { return m }
        let m = ProjectModel(ref: ref, client: client)
        projectModels[ref] = m
        return m
    }

    func chatModel(_ ref: ProjectRef, session: String) -> ChatModel? {
        guard let client else { return nil }
        let key = ref.machine + "|" + ref.project + "|" + session
        if let m = chatModels[key], m.client === client { return m }
        let m = ChatModel(ref: ref, session: session, client: client)
        chatModels[key] = m
        return m
    }

    private func dropModels() {
        projectModels.values.forEach { $0.stop(); $0.invite = nil }
        chatModels.values.forEach { $0.stop() }
        projectModels = [:]
        chatModels = [:]
    }

    enum Route: Hashable {
        case chat(String)
        case board
        case messageBoard
        case approvals
        case accounts
        case teammates
    }

    enum Step: Hashable {
        case chat(String)
        case task(Int)
        /// A post on the message board.
        case post(Int)
        /// One person in Settings › Teammates, by principal.
        case teammate(String)
    }

    /// The row of the project's list that stands for what the detail column shows.
    var shown: Route? {
        switch path.last {
        case nil: route
        case .chat(let session): .chat(session)
        case .task: path.count == 1 && route == .board ? .board : nil
        case .post: path.count == 1 && route == .messageBoard ? .messageBoard : nil
        case .teammate: .teammates
        }
    }

    /// Opens a chat over what is open now, so Back returns here.
    func push(chat session: String) {
        if shown != .chat(session) { path.append(.chat(session)) }
    }

    /// A tap on a link in an agent's text. It only moves the view.
    func follow(_ link: PlaceLink, in project: ProjectModel) async {
        switch link {
        case .task(let id): path.append(.task(id))
        case .chat(let id):
            // The message may be newer than the list.
            if project.chatNames[id] == nil { await project.refreshDirectory() }
            guard selectedProject == project.ref else { return }
            if project.chatNames[id] == nil { chatMissing = true } else { push(chat: id) }
        }
    }

    init() {
        #if DEBUG
        LaunchOptions.apply(to: self)
        #endif
    }

    var projects: [ProjectSummary] { machines.flatMap { $0.projects ?? [] } }
    func project(_ ref: ProjectRef?) -> ProjectSummary? { projects.first { $0.ref == ref } }
    func machine(_ id: String) -> Machine? { machines.first { $0.id == id } }
    func projectName(_ ref: ProjectRef) -> String { project(ref)?.name ?? "this project" }
    /// The address of the remote-access page that this connection uses.
    var page: String? { if case .remote(let config, _) = active?.kind { config.origin } else { nil } }

    // MARK: Connections

    func add(_ c: Connection, token: String? = nil) {
        if let token { Keychain.setToken(token, for: c.id) }
        connections.removeAll { $0.id == c.id }
        connections.append(c)
        ConnectionStore.save(connections)
    }

    func remove(_ c: Connection) {
        if active?.id == c.id { disconnect() }
        Keychain.forget(c.id)
        remoteSessions[c.id] = nil
        connections.removeAll { $0.id == c.id }
        ConnectionStore.save(connections)
        if ConnectionStore.last() == c.id { ConnectionStore.setLast(nil) }
    }

    func rename(_ c: Connection, to name: String) {
        guard let i = connections.firstIndex(where: { $0.id == c.id }) else { return }
        connections[i].name = name
        ConnectionStore.save(connections)
        if active?.id == c.id { active?.name = name }
    }

    func remoteSession(for c: Connection) -> RemoteSession? {
        guard case .remote(let config, let iosClientID) = c.kind else { return nil }
        if let s = remoteSessions[c.id] { return s }
        let s = RemoteSession(connectionID: c.id, config: config, iosClientID: iosClientID)
        remoteSessions[c.id] = s
        return s
    }

    func connectLast() {
        guard active == nil, let id = ConnectionStore.last(), let c = connections.first(where: { $0.id == id }) else { return }
        Task { await open(c) }
    }

    func disconnect() {
        poller?.cancel()
        poller = nil
        dropModels()
        client = nil
        active = nil
        machines = []
        selectedProject = nil
        route = nil
        phase = .idle
        ConnectionStore.setLast(nil)
    }

    /// Opens a connection: builds its client, checks access, then lists machines and projects.
    func open(_ c: Connection) async {
        poller?.cancel()
        dropModels()
        active = c
        phase = .connecting
        machines = []
        selectedProject = nil
        route = nil
        do {
            client = try await makeClient(c)
            guard active?.id == c.id else { return }
            if case .needsOwner = phase { return }
            try await refreshMachines()
            phase = .connected
            ConnectionStore.setLast(c.id)
            startPolling()
        } catch {
            guard active?.id == c.id else { return }
            phase = .failed((error as? LMError)?.message ?? error.localizedDescription)
        }
    }

    private func makeClient(_ c: Connection) async throws -> LMClient {
        switch c.kind {
        case .direct(let url):
            guard let token = Keychain.token(for: c.id) else { throw LMError(status: 401, code: nil, message: "Add this host's owner token.") }
            let ops = OpsClient(transport: HostOpsTransport(base: url, token: token), gateway: nil)
            do {
                _ = try await ops.machines()
                return ops
            } catch let e as LMError where e.status == 404 || e.status == 405 {
                // A host without POST /factory: its own routes, one project.
                return HostClient(base: url, token: token, name: c.name)
            }
        case .remote(let config, _):
            guard let session = remoteSession(for: c) else { throw LMError.offline }
            let relay = RelayTransport(relay: config.relay, origin: config.origin) { force in try await session.token(force: force) }
            let info = try await relay.session()
            if let i = connections.firstIndex(where: { $0.id == c.id }), connections[i].account != info.email, !info.email.isEmpty {
                connections[i].account = info.email
                ConnectionStore.save(connections)
                active?.account = info.email
            }
            guard !info.workspaces.isEmpty else {
                throw LMError(status: 404, code: nil, message: "This remote access serves no projects yet. Turn on remote access on your Mac.")
            }
            var gateway: RelayTransport.Workspace?
            var needs: (RelayTransport.Workspace, Bool)?
            var team: [RelayTransport.Workspace] = []
            for w in info.workspaces where w.online {
                switch try await relay.access(w.id) {
                case .owner: gateway = gateway ?? w
                case .member: team.append(w)
                case .signedOut(let pending): needs = needs ?? (w, pending)
                }
            }
            func projects(_ spaces: [RelayTransport.Workspace]) -> [ProjectSummary] {
                spaces.map { ProjectSummary(ref: ProjectRef(machine: Machine.localID, project: $0.id), name: $0.name, online: $0.online) }
            }
            if gateway == nil {
                // A teammate who has joined with their code, on the team's page or in LM.app.
                if let first = team.first {
                    return OpsClient(transport: relay, gateway: first.id, served: Set(team.map(\.id)), fallbackProjects: projects(team), member: true,
                                     joinPage: { try await config.joinPage() })
                }
                if let (w, pending) = needs {
                    phase = .needsOwner(workspace: w.id, name: w.name, pending: pending, check: nil)
                    return OpsClient(transport: relay, gateway: w.id)
                }
                if !info.workspaces.contains(where: \.online) {
                    throw LMError(status: 503, code: nil, message: "Your Mac is offline. Check that LM is running there with remote access on.")
                }
            }
            return OpsClient(transport: relay, gateway: gateway!.id, served: Set(info.workspaces.map(\.id)), fallbackProjects: projects(info.workspaces))
        }
    }

    /// Remote access: ask the Mac's owner to approve this Google account. The Mac shows the same check code.
    func requestOwner() async {
        guard case .needsOwner(let ws, let name, _, _) = phase, let c = active, let session = remoteSession(for: c),
              case .remote(let config, _) = c.kind else { return }
        let relay = RelayTransport(relay: config.relay, origin: config.origin) { force in try await session.token(force: force) }
        do {
            let check = try await relay.requestOwner(ws)
            phase = .needsOwner(workspace: ws, name: name, pending: true, check: check)
        } catch {
            phase = .failed((error as? LMError)?.message ?? error.localizedDescription)
        }
    }

    // MARK: Machines and projects

    func refreshMachines() async throws {
        guard let client else { return }
        do {
            let list = try await client.machines()
            machines = list
            machinesError = nil
            lastRefresh = .now
            if selectedProject == nil, let first = list.flatMap({ $0.projects ?? [] }).first(where: \.online) {
                #if os(iOS)
                if UIDeviceIdiom.isPad { selectedProject = first.ref }
                #endif
            }
        } catch {
            machinesError = (error as? LMError)?.message ?? error.localizedDescription
            throw error
        }
    }

    private func startPolling() {
        poller?.cancel()
        poller = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(8))
                guard let self, !Task.isCancelled else { return }
                try? await self.refreshMachines()
            }
        }
    }

    func connect(machine: Machine) async throws {
        guard let client else { return }
        busyMachines.insert(machine.id)
        defer { busyMachines.remove(machine.id) }
        try await client.connect(machine: machine.id)
        try? await refreshMachines()
    }

    func setup(machine: Machine) async throws {
        guard let client else { return }
        busyMachines.insert(machine.id)
        defer { busyMachines.remove(machine.id) }
        try await client.setup(machine: machine.id)
        try? await refreshMachines()
    }

    func disconnect(machine: Machine, stopRemote: Bool) async throws {
        guard let client else { return }
        busyMachines.insert(machine.id)
        defer { busyMachines.remove(machine.id) }
        try await client.disconnect(machine: machine.id, stopRemote: stopRemote)
        if selectedProject?.machine == machine.id { selectedProject = nil; route = nil }
        try? await refreshMachines()
    }
}

#if os(iOS)
import UIKit
enum UIDeviceIdiom {
    @MainActor static var isPad: Bool { UIDevice.current.userInterfaceIdiom == .pad }
}
#endif
