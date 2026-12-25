import SwiftUI

/// One project: what waits on whoever is here, their Orchestrator conversation, the Queue, agents and sessions.
/// Names follow the desktop app (apps/factory-ui); buttons and titles use iOS capitalization.
struct ProjectView: View {
    @Environment(AppModel.self) private var app
    let model: ProjectModel
    /// The detail column is beside this list, so the list marks the chat a link opened there and scrolls to it.
    var beside = false
    @State private var creating = false

    private var summary: ProjectSummary? { app.project(model.ref) }

    var body: some View {
        ScrollViewReader { proxy in
            list.onChange(of: app.shown) { _, shown in
                if beside, case .chat(let session) = shown { withAnimation { proxy.scrollTo(session) } }
            }
            // It comes up for the message field of a chat that a link opened, and covers the end of the list.
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidShowNotification)) { _ in
                if beside, case .chat(let session) = app.path.last { withAnimation { proxy.scrollTo(session) } }
            }
        }
        .task { await model.watch() }
        .task { await model.findMessageBoard() }
    }

    /// Beside the detail column the list has no selection of its own: when one changes, SwiftUI empties the detail
    /// column's stack, and the chat a link just opened would be gone. RouteRow marks the open row instead.
    @ViewBuilder private var list: some View {
        @Bindable var app = app
        // One list for both widths, so it stays scrolled where it was when a phone opens or closes.
        List(selection: beside ? .constant(nil) : $app.route) {
            rows
        }
        .navigationTitle(summary?.name ?? "Project")
        .refreshable { await model.refresh() }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    if !model.member {
                        Button("New Session", systemImage: "square.and.pencil") {
                            Task {
                                if let id = await model.newSession() {
                                    await model.refreshDirectory()
                                    app.route = .chat(id)
                                }
                            }
                        }
                    }
                    Button("New Task", systemImage: "plus.rectangle.on.rectangle") { creating = true }
                        .disabled(!(model.board?.canCreate ?? false))
                } label: {
                    Label("New", systemImage: "plus")
                }
            }
        }
        .sheet(isPresented: $creating) { NewTaskView(model: model) }
        .alert("Couldn't Finish", isPresented: Binding(get: { model.notice != nil }, set: { if !$0 { model.notice = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(model.notice ?? "") }
    }

    @ViewBuilder private var rows: some View {
        if let error = model.directoryError, model.directory == nil {
            Section { Label(error, systemImage: "wifi.exclamationmark").foregroundStyle(.red) }
        }

        let approvals = model.pendingApprovals.count
        // The list doesn't say whose answer an agent waits for, so a teammate isn't told that it is theirs.
        let questions = model.member ? [] : model.directory?.workers.filter { $0.activity?.state == "waiting_answer" } ?? []
        if approvals > 0 || !questions.isEmpty {
            Section("Waiting on You") {
                if approvals > 0 {
                    RouteRow(beside: beside, to: .approvals) {
                        Label {
                            Text("\(approvals) approval\(approvals == 1 ? "" : "s") waiting")
                        } icon: {
                            Image(systemName: "checkmark.shield.fill").foregroundStyle(.orange)
                        }
                    }
                    .accessibilityIdentifier("approvalsRow")
                }
                ForEach(questions) { w in
                    RouteRow(beside: beside, to: .chat(w.agentId)) {
                        Label("\(w.displayName) is asking you", systemImage: "questionmark.bubble.fill")
                    }
                }
            }
        }

        Section("Conversation") {
            if let orchestrator = model.directory?.orchestrator {
                RouteRow(beside: beside, to: .chat(orchestrator.agentId)) {
                    AgentRow(worker: orchestrator, title: orchestrator.title)
                }
                .accessibilityIdentifier("orchestratorRow")
                .id(orchestrator.agentId)
            } else if model.directory != nil {
                Text("This project has no orchestrator.").foregroundStyle(.secondary)
            } else {
                HStack { ProgressView(); Text("Loading…").foregroundStyle(.secondary) }
            }
        }

        Section("Work") {
            RouteRow(beside: beside, to: .board) {
                // How many tasks need whoever is here, as in the desktop sidebar. No number when there are none.
                let needs = model.needsYou.count
                Label("Queue", systemImage: "rectangle.split.3x1")
                    .badge(needs)
                    .accessibilityLabel(needs == 0 ? "Queue" : "Queue, \(needs) \(needs == 1 ? "task needs you" : "tasks need you")")
            }
            .accessibilityIdentifier("queueRow")
            if model.messageBoard != nil {
                RouteRow(beside: beside, to: .messageBoard) { Label("Message board", systemImage: "newspaper") }
                    .accessibilityIdentifier("messageBoardRow")
            }
            if !model.member {
                RouteRow(beside: beside, to: .approvals) {
                    Label("Approvals", systemImage: "checkmark.shield")
                        .badge(approvals)
                }
            }
        }

        Section("Settings") {
            RouteRow(beside: beside, to: .accounts) {
                Label("Accounts", systemImage: "person.crop.circle")
            }
            .accessibilityIdentifier("accountsRow")
            RouteRow(beside: beside, to: .teammates) {
                Label("Teammates", systemImage: "person.2")
            }
            .accessibilityIdentifier("teammatesRow")
        }

        let agents = model.directory?.agents ?? []
        if !agents.isEmpty {
            Section("Agents") {
                ForEach(agents) { w in
                    RouteRow(beside: beside, to: .chat(w.agentId)) {
                        AgentRow(worker: w, title: w.title)
                    }
                }
            }
        }

        let sessions = model.directory?.plainSessions ?? []
        if !sessions.isEmpty {
            Section("Sessions") {
                ForEach(sessions) { s in
                    RouteRow(beside: beside, to: .chat(s.sessionId)) {
                        LabeledContent {
                            Text(s.running ? (s.waiting == .approval ? "Needs approval" : s.waiting == .answer ? "Needs your answer" : "Working") : "\(s.events) events")
                        } label: {
                            Label("Session " + s.sessionId.suffix(8), systemImage: "bubble.left.and.bubble.right")
                        }
                    }
                }
            }
        }
    }
}

/// A row of the project's list. On iPhone it is a link. Beside the detail column it is a button that marks itself.
private struct RouteRow<Content: View>: View {
    @Environment(AppModel.self) private var app
    let beside: Bool
    let to: AppModel.Route
    @ViewBuilder let label: Content

    var body: some View {
        if beside {
            let open = app.shown == to
            Button { app.route = to } label: { label }
                .tint(.primary)
                .listItemTint(.accentColor)
                .listRowBackground(open ? Color(.systemGray4) : nil)
                .accessibilityAddTraits(open ? .isSelected : [])
        } else {
            NavigationLink(value: to) { label }
        }
    }
}

struct AgentRow: View {
    let worker: Worker
    let title: String

    var color: Color {
        switch worker.status {
        case "Working": .green
        case "Needs approval", "Needs your answer": .orange
        case "Paused", "Offline": .gray
        default: .secondary
        }
    }

    private var line: String? {
        worker.jobLine ?? worker.job.map { "#\($0.task) \($0.title)" }
            ?? (worker.description.isEmpty || title == worker.description ? nil : worker.description)
    }

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                if let line { Text(line).modifier(JobLine()) }
            }
            Spacer(minLength: 6)
            Text(worker.status)
                .font(.caption.weight(.medium))
                .foregroundStyle(color)
        }
        .frame(minHeight: 44)
    }
}

/// What an agent works on, under its name: one line, and up to three where the text is so large that one says nothing.
struct JobLine: ViewModifier {
    @Environment(\.dynamicTypeSize) private var size
    func body(content: Content) -> some View {
        content.font(.footnote).foregroundStyle(.secondary).lineLimit(size.isAccessibilitySize ? 3 : 1)
    }
}
