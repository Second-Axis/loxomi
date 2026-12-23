import SwiftUI

/// The project's Queue: active work by status, and History.
struct BoardView: View {
    let model: ProjectModel
    @State private var scope = "open"
    @State private var creating = false

    var body: some View {
        List {
            Section {
                Picker("Show", selection: $scope) {
                    Text("Active").tag("open")
                    Text("History").tag("closed")
                }
                .pickerStyle(.segmented)
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())
            }
            switch model.board {
            case .unavailable(let reason):
                ContentUnavailableView("The Queue Isn't Available", systemImage: "rectangle.split.3x1", description: Text(reason))
            case nil:
                if let error = model.boardError {
                    Label(error, systemImage: "wifi.exclamationmark").foregroundStyle(.red)
                } else {
                    HStack { ProgressView(); Text("Loading the queue…").foregroundStyle(.secondary) }
                }
            case .ready:
                if scope == "open" { openColumns } else { closedList }
            }
        }
        .navigationTitle("Queue")
        .navigationDestination(for: Int.self) { TaskDetailView(model: model, id: $0) }
        .refreshable {
            await model.refreshBoard()
            if scope == "closed" { await model.loadClosed() }
        }
        .task(id: scope) { if scope == "closed" { await model.loadClosed() } }
        .task { model.start() }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button("New Task", systemImage: "plus") { creating = true }
                    .disabled(!(model.board?.canCreate ?? false))
            }
        }
        .sheet(isPresented: $creating) { NewTaskView(model: model) }
    }

    @ViewBuilder private var openColumns: some View {
        let columns = BoardModel.columns(model.board?.tasks ?? [])
        ForEach(BoardModel.Column.allCases) { column in
            let tasks = columns[column] ?? []
            Section {
                if tasks.isEmpty {
                    Text("Nothing \(column.label.lowercased()).").foregroundStyle(.tertiary)
                }
                ForEach(tasks) { t in
                    NavigationLink(value: t.id) { TaskRow(task: t) }
                        .accessibilityIdentifier("task-\(t.id)")
                }
            } header: {
                Label("\(column.label) · \(tasks.count)", systemImage: column.symbol)
            }
        }
    }

    @ViewBuilder private var closedList: some View {
        Section {
            if model.closed.isEmpty { Text("No finished or cancelled tasks yet.").foregroundStyle(.tertiary) }
            ForEach(model.closed) { t in
                NavigationLink(value: t.id) { TaskRow(task: t) }
            }
        }
    }
}

struct TaskRow: View {
    let task: TaskSummary

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline) {
                Text(task.title)
                    .font(.body)
                    .lineLimit(2)
                Spacer(minLength: 6)
                Text("#\(task.id)").font(.caption.monospacedDigit()).foregroundStyle(.tertiary)
            }
            HStack(spacing: 8) {
                if task.needsOwner {
                    Label("Needs you", systemImage: "hand.raised.fill")
                        .foregroundStyle(.orange)
                }
                if task.urgency == .urgent || task.urgency == .high {
                    Label(task.urgency.label, systemImage: "exclamationmark.2")
                        .foregroundStyle(task.urgency == .urgent ? .red : .orange)
                }
                if !["queued", "in_progress", "blocked"].contains(task.status) {
                    Label(task.statusLabel, systemImage: TaskStatus.symbol(task.status))
                }
                if let a = task.assignee {
                    // The bolt marks work an agent is on now.
                    if task.active {
                        Label(a, systemImage: "bolt.fill").foregroundStyle(.green)
                    } else {
                        Text(a)
                    }
                }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
            .labelStyle(.titleAndIcon)
            if let blocker = task.blocker, ["blocked", "paused"].contains(task.status) {
                Text(blocker).font(.footnote).foregroundStyle(.secondary).lineLimit(2)
            }
        }
        .padding(.vertical, 2)
    }
}

struct TaskDetailView: View {
    let model: ProjectModel
    let id: Int
    @State private var detail: TaskDetail?
    @State private var gone = false
    @State private var error: String?
    @State private var noting = false
    @State private var working = false

    var body: some View {
        List {
            if gone {
                ContentUnavailableView("Task Unavailable", systemImage: "questionmark.folder",
                                       description: Text("This task isn't available to you. It may have been removed or hidden."))
            } else if let d = detail {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(d.task.title).font(.title3.weight(.semibold))
                        HStack(spacing: 8) {
                            Label(d.task.statusLabel, systemImage: TaskStatus.symbol(d.task.status))
                            if d.task.needsOwner { Label("Needs you", systemImage: "hand.raised.fill").foregroundStyle(.orange) }
                        }
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        if let b = d.task.blocker { Text(b).font(.footnote).foregroundStyle(.secondary) }
                    }
                    .padding(.vertical, 4)
                }
                Section("Details") {
                    LabeledContent("Task", value: "#\(d.task.id)")
                    LabeledContent("Assignee", value: d.task.assignee ?? "Unassigned")
                    LabeledContent("Urgency", value: d.task.urgency.label)
                    LabeledContent("Requested by", value: d.task.requester.display)
                    if let u = d.task.updated {
                        LabeledContent("Updated") { Text(u, format: .relative(presentation: .named)) }
                    }
                }
                if let r = d.request {
                    Section("Original Request") {
                        Text(Markdown.render(r.text)).textSelection(.enabled)
                    }
                }
                if let r = d.result {
                    Section("Result") {
                        Text(Markdown.render(r.text)).textSelection(.enabled)
                        Text("by \(r.author.display)").font(.footnote).foregroundStyle(.secondary)
                    }
                }
                if !d.activity.isEmpty {
                    Section("Discussion") {
                        ForEach(d.activity.reversed()) { a in ActivityRow(activity: a) }
                    }
                }
            } else if let error {
                Label(error, systemImage: "wifi.exclamationmark").foregroundStyle(.red)
            } else {
                HStack { ProgressView(); Text("Loading task…").foregroundStyle(.secondary) }
            }
        }
        .navigationTitle("Task #\(id)")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await load() }
        .task { await load() }
        .overlay { if working { ProgressView().controlSize(.large) } }
        .toolbar {
            if let d = detail {
                ToolbarItemGroup(placement: .primaryAction) {
                    Button("Reply", systemImage: "text.bubble") { noting = true }
                    let allowed = BoardModel.allowedStatuses(d.task, boardCanEdit: model.board?.canEdit ?? false)
                    if !allowed.isEmpty {
                        Menu {
                            ForEach(allowed, id: \.self) { s in
                                Button(TaskStatus.label(s), systemImage: TaskStatus.symbol(s)) { Task { await setStatus(s) } }
                            }
                        } label: {
                            Label("Status", systemImage: "arrow.triangle.swap")
                        }
                        .accessibilityIdentifier("statusMenu")
                    }
                }
            }
        }
        .sheet(isPresented: $noting) {
            NoteSheet { text in await addNote(text) }
        }
        .alert("Couldn't Update", isPresented: Binding(get: { error != nil && detail != nil }, set: { if !$0 { error = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(error ?? "") }
    }

    private func load() async {
        guard let factory = model.factory else {
            await model.refreshBoard()
            if model.factory == nil { error = "This project has no Factory queue." ; return }
            return await load()
        }
        do {
            if let d = try await model.client.task(model.ref, factory: factory.id, id: id) { detail = d; gone = false }
            else { gone = true }
        } catch { self.error = message(error) }
    }

    private func setStatus(_ s: String) async {
        guard let d = detail, let factory = model.factory else { return }
        working = true
        defer { working = false }
        do {
            try await model.client.updateTask(model.ref, factory: factory.id, id: d.task.id, revision: d.task.revision, status: s)
        } catch { self.error = message(error) }
        await load()
        await model.refreshBoard()
    }

    private func addNote(_ text: String) async -> Bool {
        guard let d = detail, let factory = model.factory else { return false }
        do {
            try await model.client.messageTask(model.ref, factory: factory.id, id: d.task.id, text: text, requestKey: RequestKey.make())
            await load()
            return true
        } catch { self.error = message(error); return false }
    }
}

struct ActivityRow: View {
    let activity: TaskActivity
    var symbol: String {
        switch activity.kind {
        case "status": "arrow.triangle.swap"
        case "message": "envelope"
        case "note": "text.bubble"
        case "result": "checkmark.seal"
        case "created": "plus.circle"
        default: "circle.fill"
        }
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Label(activity.actor.display, systemImage: symbol).font(.subheadline.weight(.medium))
                Spacer()
                if let d = activity.date { Text(d, format: .relative(presentation: .named)).font(.caption).foregroundStyle(.secondary) }
            }
            Text(activity.summary).font(.footnote).foregroundStyle(.secondary)
            if let text = activity.text, !text.isEmpty {
                Text(text).font(.footnote).lineLimit(6).textSelection(.enabled)
            }
        }
        .padding(.vertical, 2)
    }
}

struct NoteSheet: View {
    @Environment(\.dismiss) private var dismiss
    let save: (String) async -> Bool
    @State private var text = ""
    @State private var saving = false

    var body: some View {
        NavigationStack {
            Form {
                TextField("Reply", text: $text, axis: .vertical)
                    .lineLimit(4...12)
            }
            .navigationTitle("Reply")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Send") { Task { saving = true; if await save(text) { dismiss() }; saving = false } }
                        .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || saving)
                }
            }
        }
        .presentationDetents([.medium])
    }
}

struct NewTaskView: View {
    @Environment(\.dismiss) private var dismiss
    let model: ProjectModel
    @State private var title = ""
    @State private var request = ""
    @State private var urgency: Urgency = .normal
    @State private var saving = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Title", text: $title)
                    TextField("Request", text: $request, axis: .vertical)
                        .lineLimit(4...12)
                }
                Section {
                    Picker("Urgency", selection: $urgency) {
                        ForEach(Urgency.allCases, id: \.self) { Text($0.label).tag($0) }
                    }
                }
                if let n = model.notice {
                    Section { Label(n, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red) }
                }
            }
            .navigationTitle("New Task")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Queue Task") {
                        Task {
                            saving = true
                            if await model.createTask(title: title, request: request, urgency: urgency) { dismiss() }
                            saving = false
                        }
                    }
                    .disabled(request.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || saving)
                }
            }
        }
    }
}
