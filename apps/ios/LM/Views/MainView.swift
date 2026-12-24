import SwiftUI

/// Machines and projects in the sidebar, the open project in the content column, and its
/// conversation, Queue or approvals in the detail column. On iPhone this collapses into one stack.
struct MainView: View {
    @Environment(AppModel.self) private var app
    @State private var columns: NavigationSplitViewVisibility = .all
    @Environment(\.horizontalSizeClass) private var width

    var body: some View {
        @Bindable var app = app
        NavigationSplitView(columnVisibility: $columns) {
            SidebarView()
        } content: {
            if let ref = app.selectedProject, let model = app.projectModel(ref) {
                ProjectView(model: model, beside: width == .regular)
                    .id(ref)
            } else {
                ContentUnavailableView("Choose a Project", systemImage: "folder",
                                       description: Text("Projects on every connected machine are listed in the sidebar."))
            }
        } detail: {
            DetailView()
        }
    }
}

/// The open screen, with what was opened from it on top.
struct DetailView: View {
    @Environment(AppModel.self) private var app
    private var project: ProjectModel? { app.selectedProject.flatMap(app.projectModel) }

    var body: some View {
        @Bindable var app = app
        // The stack gives its environment to every screen in it, but a pushed screen gets its own openURL.
        NavigationStack(path: $app.path) {
            root.environment(\.openURL, places).navigationDestination(for: AppModel.Step.self) { step in
                if let project { pushed(step, in: project).environment(\.openURL, places) }
            }
        }
        .id(app.route)
        .environment(\.chatNames, project?.chatNames ?? [:])
        .environment(\.agentNames, project?.agentNames ?? [:])
        .alert("This chat is gone, or you can’t open it.", isPresented: $app.chatMissing) {
            Button("OK", role: .cancel) {}
        }
    }

    /// Links to places in LM open here. Other links open as always.
    private var places: OpenURLAction {
        OpenURLAction { url in
            guard let link = PlaceLink(url.absoluteString) else { return .systemAction }
            if let project { Task { await app.follow(link, in: project) } }
            return .handled
        }
    }

    @ViewBuilder private func pushed(_ step: AppModel.Step, in project: ProjectModel) -> some View {
        switch step {
        case .chat(let session): chat(session, in: project, arrived: true)
        case .task(let id): TaskDetailView(model: project, id: id)
        case .post(let id):
            if let board = project.messageBoard { BoardThreadView(project: project, thread: board.thread(id)) }
        }
    }

    @ViewBuilder private func chat(_ session: String, in project: ProjectModel, arrived: Bool = false) -> some View {
        if let chat = app.chatModel(project.ref, session: session) {
            ConversationView(chat: chat, project: project, title: project.directory?.title(ofChat: session) ?? "", arrived: arrived)
                .id(session)
        }
    }

    @ViewBuilder private var root: some View {
        if let project {
            switch app.route {
            case .chat(let session):
                chat(session, in: project)
            case .board:
                BoardView(model: project)
            case .messageBoard:
                if let board = project.messageBoard { MessageBoardView(project: project, board: board) }
                else { ContentUnavailableView("Nothing Open", systemImage: "rectangle.on.rectangle") }
            case .approvals:
                ApprovalsView(model: project)
            case .accounts:
                AccountsView(model: project)
            case nil:
                ContentUnavailableView("Nothing Open", systemImage: "rectangle.on.rectangle",
                                       description: Text("Open the conversation, the Queue or approvals."))
            }
        } else {
            ContentUnavailableView("Nothing Open", systemImage: "rectangle.on.rectangle")
        }
    }
}

struct SidebarView: View {
    @Environment(AppModel.self) private var app
    @State private var adding = false
    @State private var managing = false
    @State private var machineSheet: Machine?

    var body: some View {
        @Bindable var app = app
        List(selection: $app.selectedProject) {
            Section {
                ForEach(app.machines) { m in
                    Button { machineSheet = m } label: { MachineRow(machine: m, busy: app.busyMachines.contains(m.id)) }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("machine-\(m.id)")
                        .swipeActions(edge: .trailing) { MachineActions(machine: m) }
                        .contextMenu { MachineActions(machine: m) }
                }
            } header: {
                HStack {
                    Text("Machines")
                    Spacer()
                    Button("Manage") { managing = true }
                        .font(.footnote)
                        .textCase(nil)
                        .accessibilityIdentifier("manageMachines")
                }
            } footer: {
                if let error = app.machinesError { Text(error).foregroundStyle(.red) }
            }

            ForEach(app.machines) { m in
                Section {
                    if let projects = m.projects {
                        if projects.isEmpty {
                            Text("No LM projects there yet.")
                                .foregroundStyle(.secondary)
                        }
                        ForEach(projects) { p in
                            ProjectRow(project: p)
                                .tag(p.ref)
                                .disabled(!p.online)
                                .accessibilityIdentifier("project-\(p.name)")
                        }
                    } else {
                        Text(m.isBusy ? m.stateLabel : "Connect \(m.name) to see its projects.")
                            .foregroundStyle(.secondary)
                    }
                } header: {
                    Label(m.name, systemImage: m.symbol)
                }
            }
        }
        .listStyle(.sidebar)
        .navigationTitle(app.active?.name ?? "LM")
        .refreshable { try? await app.refreshMachines() }
        .onChange(of: app.selectedProject) { _, new in
            if let new, case .chat = app.route, app.project(new) == nil { app.route = nil }
        }
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Menu {
                    Section(app.active.map { "Connected to \($0.name)" } ?? "") {
                        ForEach(app.connections.filter { $0.id != app.active?.id }) { c in
                            Button(c.name, systemImage: c.symbol) { Task { await app.open(c) } }
                        }
                    }
                    Button("Add Connection", systemImage: "plus") { adding = true }
                    Button("Disconnect", systemImage: "xmark.circle", role: .destructive) { app.disconnect() }
                } label: {
                    Label("Connections", systemImage: app.active?.symbol ?? "network")
                }
                .accessibilityIdentifier("connectionsMenu")
            }
        }
        .sheet(isPresented: $adding) { AddConnectionView() }
        .sheet(isPresented: $managing) {
            NavigationStack {
                MachinesView()
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) { Button("Done") { managing = false } }
                    }
            }
        }
        .sheet(item: $machineSheet) { m in
            NavigationStack {
                MachineDetailView(id: m.id)
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) { Button("Done") { machineSheet = nil } }
                    }
            }
            .presentationDetents([.medium, .large])
        }
    }
}

struct MachineRow: View {
    let machine: Machine
    var busy = false

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: machine.symbol)
                .font(.title3)
                .foregroundStyle(.tint)
                .frame(width: 30)
            VStack(alignment: .leading, spacing: 2) {
                Text(machine.name).font(.body)
                Text(machine.lastError ?? machine.detail)
                    .font(.footnote)
                    .foregroundStyle(machine.lastError == nil ? Color.secondary : Color.red)
                    .lineLimit(2)
            }
            Spacer(minLength: 8)
            if busy || machine.isBusy { ProgressView() }
            StateBadge(machine: machine)
        }
        .contentShape(Rectangle())
    }
}

struct StateBadge: View {
    let machine: Machine
    var color: Color {
        switch machine.state {
        case "connected": .green
        case "connecting", "checking", "setting-up", "reconnecting": .orange
        case "setup-required": .yellow
        case "disconnected": .gray
        default: .red
        }
    }
    var body: some View {
        Text(machine.stateLabel)
            .font(.caption.weight(.medium))
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(color.opacity(0.18), in: Capsule())
            .foregroundStyle(color)
            .accessibilityLabel("Status: \(machine.stateLabel)")
    }
}

/// Connect, set up and disconnect for one machine.
struct MachineActions: View {
    @Environment(AppModel.self) private var app
    let machine: Machine
    @State private var error: String?

    var body: some View {
        if machine.manageable && machine.kind == .ssh {
            if machine.isConnected || machine.isBusy {
                Button("Disconnect", systemImage: "bolt.horizontal.circle") {
                    Task { do { try await app.disconnect(machine: machine, stopRemote: false) } catch { app.machinesError = message(error) } }
                }
                .tint(.gray)
            } else {
                Button("Connect", systemImage: "bolt.horizontal.circle.fill") {
                    Task { do { try await app.connect(machine: machine) } catch { app.machinesError = message(error) } }
                }
                .tint(.green)
            }
        }
    }
}

struct ProjectRow: View {
    let project: ProjectSummary

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text(project.name)
                    .font(.body)
                    .foregroundStyle(.primary)
                Text(project.summary)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 6)
            if project.needsYou > 0 {
                Label("\(project.needsYou)", systemImage: "hand.raised.fill")
                    .font(.caption.weight(.semibold))
                    .labelStyle(.titleAndIcon)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(Color.orange.opacity(0.18), in: Capsule())
                    .foregroundStyle(.orange)
                    .accessibilityLabel("\(project.needsYou) need you")
            } else if (project.working ?? 0) > 0 {
                Image(systemName: "bolt.fill")
                    .foregroundStyle(.green)
                    .accessibilityLabel("Working")
            } else if !project.online {
                Image(systemName: "moon.zzz")
                    .foregroundStyle(.secondary)
                    .accessibilityLabel("Offline")
            }
        }
    }
}
