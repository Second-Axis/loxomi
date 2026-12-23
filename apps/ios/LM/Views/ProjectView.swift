import SwiftUI

/// One project: what waits on the owner, the orchestrator conversation, the Queue, agents and sessions.
/// Names follow the desktop app (apps/factory-ui); buttons and titles use iOS capitalization.
struct ProjectView: View {
    @Environment(AppModel.self) private var app
    let model: ProjectModel
    @State private var creating = false

    private var summary: ProjectSummary? { app.project(model.ref) }

    var body: some View {
        @Bindable var app = app
        List(selection: $app.route) {
            if let error = model.directoryError, model.directory == nil {
                Section { Label(error, systemImage: "wifi.exclamationmark").foregroundStyle(.red) }
            }

            let approvals = model.pendingApprovals.count
            let questions = model.directory?.workers.filter { $0.activity?.state == "waiting_answer" } ?? []
            if approvals > 0 || !questions.isEmpty {
                Section("Waiting on You") {
                    if approvals > 0 {
                        NavigationLink(value: AppModel.Route.approvals) {
                            Label {
                                Text("\(approvals) approval\(approvals == 1 ? "" : "s") waiting")
                            } icon: {
                                Image(systemName: "checkmark.shield.fill").foregroundStyle(.orange)
                            }
                        }
                        .accessibilityIdentifier("approvalsRow")
                    }
                    ForEach(questions) { w in
                        NavigationLink(value: AppModel.Route.chat(session: w.agentId, title: w.displayName)) {
                            Label("\(w.displayName) is asking you", systemImage: "questionmark.bubble.fill")
                        }
                    }
                }
            }

            Section("Conversation") {
                if let orchestrator = model.directory?.orchestrator {
                    NavigationLink(value: AppModel.Route.chat(session: orchestrator.agentId, title: "Orchestrator")) {
                        AgentRow(worker: orchestrator, title: "Orchestrator")
                    }
                    .accessibilityIdentifier("orchestratorRow")
                } else if model.directory != nil {
                    Text("This project has no orchestrator.").foregroundStyle(.secondary)
                } else {
                    HStack { ProgressView(); Text("Loading…").foregroundStyle(.secondary) }
                }
            }

            Section("Work") {
                NavigationLink(value: AppModel.Route.board) {
                    Label {
                        HStack {
                            Text("Queue")
                            Spacer()
                            if case .ready = model.board {
                                let cols = BoardModel.columns(model.board?.tasks ?? [])
                                Text(BoardModel.Column.allCases.map { "\(cols[$0]?.count ?? 0)" }.joined(separator: " · "))
                                    .font(.footnote.monospacedDigit())
                                    .foregroundStyle(.secondary)
                                    .accessibilityLabel("Queued, in progress and blocked counts")
                            }
                        }
                    } icon: { Image(systemName: "rectangle.split.3x1") }
                }
                .accessibilityIdentifier("queueRow")
                NavigationLink(value: AppModel.Route.approvals) {
                    Label("Approvals", systemImage: "checkmark.shield")
                        .badge(approvals)
                }
            }

            Section("Settings") {
                NavigationLink(value: AppModel.Route.accounts) {
                    Label("Accounts", systemImage: "person.crop.circle")
                }
                .accessibilityIdentifier("accountsRow")
            }

            let agents = (model.directory?.workers ?? []).filter { $0.name != "orchestrator" }
            if !agents.isEmpty {
                Section("Agents") {
                    ForEach(agents) { w in
                        NavigationLink(value: AppModel.Route.chat(session: w.agentId, title: w.displayName)) {
                            AgentRow(worker: w, title: w.displayName)
                        }
                    }
                }
            }

            let sessions = model.directory?.plainSessions ?? []
            if !sessions.isEmpty {
                Section("Sessions") {
                    ForEach(sessions) { s in
                        NavigationLink(value: AppModel.Route.chat(session: s.sessionId, title: "Session " + s.sessionId.suffix(8))) {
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
        .navigationTitle(summary?.name ?? "Project")
        .refreshable { await model.refresh() }
        .task { model.start() }
        .onDisappear { model.stop() }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    Button("New Session", systemImage: "square.and.pencil") {
                        Task {
                            if let id = await model.newSession() {
                                await model.refreshDirectory()
                                app.route = .chat(session: id, title: "Session " + id.suffix(8))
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

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                if let job = worker.job {
                    Text("#\(job.task) \(job.title)")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                } else if !worker.description.isEmpty && title != worker.description {
                    Text(worker.description)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 6)
            Text(worker.status)
                .font(.caption.weight(.medium))
                .foregroundStyle(color)
        }
        .frame(minHeight: 44)
    }
}
