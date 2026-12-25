import SwiftUI

/// The project's Queue: what needs whoever is here, active work by its state, and History.
struct BoardView: View {
    @Environment(AppModel.self) private var app
    let model: ProjectModel
    @State private var scope = "open"
    @State private var creating = false
    @State private var problem: String?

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
        .refreshable {
            await model.refreshBoard()
            if scope == "closed" { await model.loadClosed() }
        }
        .task(id: scope) { if scope == "closed" { await model.loadClosed() } }
        .task { await model.watch() }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button("New Task", systemImage: "plus") { creating = true }
                    .disabled(!(model.board?.canCreate ?? false))
            }
        }
        .sheet(isPresented: $creating) { NewTaskView(model: model) }
        .answerProblem($problem)
    }

    @ViewBuilder private var openColumns: some View {
        let open = model.board?.tasks ?? []
        let needs = model.needsYou
        let columns = BoardModel.columns(open)
        if let paused = model.board?.paused, !paused.isEmpty {
            Section {
                ForEach(paused) { p in
                    Label(p.text(), systemImage: "info.circle").font(.footnote).foregroundStyle(.secondary)
                }
            }
        }
        Section {
            if needs.isEmpty { Text("Nothing needs you.").font(.footnote).foregroundStyle(.secondary) }
            ForEach(needs) { t in
                NavigationLink(value: AppModel.Step.task(t.id)) {
                    TaskRow(task: t, stalled: BoardModel.stalled(t, open), needs: true)
                }
                .accessibilityIdentifier("task-\(t.id)")
                if let question = model.openAsk(t) { OwnerAskView(ask: question, model: model) { problem = $0 } }
                if let agent = waitingAgent(t) {
                    Button("Open Chat", systemImage: "bubble.left") { app.push(chat: agent.agentId) }
                        .accessibilityLabel("Open Chat with \(agent.title)")
                        .accessibilityIdentifier("task-chat-\(t.id)")
                }
                ForEach(linkedAgents(t)) { agent in
                    Button(agent.title, systemImage: "bubble.left") { app.push(chat: agent.agentId) }
                        .accessibilityLabel("Open Chat with \(agent.title)")
                }
            }
        } header: {
            Label(needs.isEmpty ? "Needs you" : "Needs you · \(needs.count)", systemImage: "hand.raised.fill")
        }
        ForEach(BoardModel.Column.allCases) { column in
            let tasks = columns[column] ?? []
            Section {
                if tasks.isEmpty { Text(column.empty).font(.footnote).foregroundStyle(.secondary) }
                ForEach(tasks) { t in
                    NavigationLink(value: AppModel.Step.task(t.id)) {
                        TaskRow(task: t, stalled: BoardModel.stalled(t, open), state: t.message.waitsForPerson != nil)
                    }
                    .accessibilityIdentifier("task-\(t.id)")
                }
            } header: {
                Label("\(column.label) · \(tasks.count)", systemImage: column.symbol)
            }
        }
    }

    /// The agent whose chat a card opens; nil when it has none here, such as one that was removed.
    private func waitingAgent(_ t: TaskSummary) -> Worker? {
        BoardModel.waitingAgent(t).flatMap { name in model.directory?.workers.first { $0.name == name } }
    }

    /// The other chats that its message links to: each has a button, because the row can't hold links.
    private func linkedAgents(_ t: TaskSummary) -> [Worker] {
        let waiting = waitingAgent(t)?.agentId
        return Markdown.linkedChats(t.message.text).filter { $0 != waiting }.compactMap { id in model.directory?.workers.first { $0.agentId == id } }
    }

    @ViewBuilder private var closedList: some View {
        Section {
            if model.closed.isEmpty { Text("No finished or cancelled tasks yet.").foregroundStyle(.tertiary) }
            ForEach(model.closed) { t in
                NavigationLink(value: AppModel.Step.task(t.id)) { TaskRow(task: t, state: true) }
                    .accessibilityIdentifier("task-\(t.id)")
            }
        }
    }
}

/// Text as it was written, except for its links to places in LM. live: false inside something that is itself a button.
struct WrittenText: View {
    let text: String
    var live = true
    @Environment(\.chatNames) private var names
    init(_ text: String, live: Bool = true) { self.text = text; self.live = live }
    var body: some View { Text(AttributedString(written: text).placed(names, live: live)) }
}

/// One card. It says what the task's own screen says: the same state, and the first sentence of the same message.
struct TaskRow: View {
    let task: TaskSummary
    /// Parts of the job that don't move, such as "1 part is stopped".
    var stalled: String?
    /// In the Needs you group it says whole what the reader has to do and why.
    var needs = false
    /// Names the state, where the group it is in doesn't.
    var state = false
    @Environment(\.agentNames) private var names

    var body: some View {
        let m = task.message
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline) {
                Text(task.title)
                    .font(.body)
                    .lineLimit(2)
                Spacer(minLength: 6)
                Text("#\(task.id)").font(.caption.monospacedDigit()).foregroundStyle(.tertiary)
            }
            if needs { Text(m.headline).font(.subheadline) }
            WrittenText(needs ? m.text : m.line, live: false).font(.subheadline).foregroundStyle(.secondary)
            HStack(spacing: 8) {
                if state {
                    Label(m.label, systemImage: m.state.symbol).foregroundStyle(m.state == .you ? .orange : .secondary)
                }
                // The bolt marks work an agent is on now.
                if let a = task.assignee.map({ names[$0] ?? $0 }) {
                    if task.active { Label(a, systemImage: "bolt.fill").foregroundStyle(.green) } else { Text(a) }
                } else {
                    Text("Nobody")
                }
                if task.urgency == .urgent || task.urgency == .high {
                    Label(task.urgency.label, systemImage: "exclamationmark.2")
                        .foregroundStyle(task.urgency == .urgent ? .red : .orange)
                }
                if let progress = m.progress { Text(progress) }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
            .labelStyle(.titleAndIcon)
            if let stalled {
                Label(stalled, systemImage: "exclamationmark.triangle").font(.caption).foregroundStyle(.orange)
            }
            if let who = task.askedBy { Text("Asked by " + who).font(.caption).foregroundStyle(.secondary) }
            if task.selfStarted { Text("Started by an agent").font(.caption).foregroundStyle(.secondary) }
            if let sent = m.reply?.line { Text(sent).font(.caption).foregroundStyle(.secondary) }
        }
        .padding(.vertical, 2)
    }
}

/// One task. First what it says to the reader: its state, whether they have to do something, what is going on and who
/// says so, then what they can do and their reply. Everything else is under its own name, closed until they open it.
struct TaskDetailView: View {
    let model: ProjectModel
    let id: Int
    @Environment(\.agentNames) private var names
    @State private var detail: TaskDetail?
    @State private var gone = false
    @State private var error: String?
    @State private var working = false
    /// The open parts. They stay open while the task refreshes.
    @State private var open = Set<String>()
    @State private var reply = ""
    @State private var sending = false
    @FocusState private var typing: Bool

    private var owner: Bool { model.board?.canEdit ?? false }

    var body: some View {
        ScrollViewReader { proxy in
            list
                // The button that names who gets the reply stays above the keyboard.
                .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidShowNotification)) { _ in
                    if typing { withAnimation { proxy.scrollTo("replyButton", anchor: .bottom) } }
                }
                .onChange(of: reply) { if typing { proxy.scrollTo("replyButton", anchor: .bottom) } }
                .onChange(of: sending) { was, now in
                    // It went: show the owner's words with who has them.
                    guard was, !now, reply.isEmpty else { return }
                    typing = false
                    Task {
                        try? await Task.sleep(for: .milliseconds(400))
                        withAnimation { proxy.scrollTo("yourWords", anchor: .center) }
                        if let line = detail?.task.message.reply?.line { AccessibilityNotification.Announcement(line).post() }
                    }
                }
        }
    }

    private var list: some View {
        List {
            if gone {
                ContentUnavailableView("Task Unavailable", systemImage: "questionmark.folder",
                                       description: Text("This task isn't available to you. It may have been removed or hidden."))
            } else if let d = detail {
                message(d)
                if (d.task.caps ?? (owner ? .owner : TaskCaps())).canComment { replyField(d) }
                Section { more(d) }
            } else if let error {
                Label(error, systemImage: "wifi.exclamationmark").foregroundStyle(.red)
            } else {
                HStack { ProgressView(); Text("Loading task…").foregroundStyle(.secondary) }
            }
        }
        .navigationTitle("Task #\(id)")
        .navigationBarTitleDisplayMode(.inline)
        .scrollDismissesKeyboard(.interactively)
        .refreshable { await load() }
        .task {
            await load()
            // What became of a reply, and the answer to it, show here by themselves. A read that fails keeps the last one.
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(5))
                if !Task.isCancelled, !gone, !working, !sending { await load(quiet: detail != nil) }
            }
        }
        .overlay { if working { ProgressView().controlSize(.large) } }
        .alert("Couldn't Update", isPresented: Binding(get: { error != nil && detail != nil }, set: { if !$0 { error = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(error ?? "") }
    }

    // MARK: What it says

    @ViewBuilder private func message(_ d: TaskDetail) -> some View {
        let m = d.task.message
        // The agent answered by renewing its message, so the owner's words come before it.
        let answered = m.reply?.state == .answered && m.reply?.answer == nil
        Section {
            VStack(alignment: .leading, spacing: 6) {
                Text(d.task.title).font(.title3.weight(.semibold)).accessibilityAddTraits(.isHeader)
                if let about = m.about { WrittenText(about).font(.subheadline).foregroundStyle(.secondary) }
            }
            .padding(.vertical, 4)
        }
        Section {
            VStack(alignment: .leading, spacing: 8) {
                Label(m.label, systemImage: m.state.symbol)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(m.state == .you ? .orange : .secondary)
                    .accessibilityIdentifier("taskState")
                Text(m.headline).font(.headline).accessibilityAddTraits(.isHeader)
                if !answered { said(m) }
            }
            .padding(.vertical, 4)
            if answered, let r = m.reply {
                yourWords(r)
                VStack(alignment: .leading, spacing: 8) { said(m) }.padding(.vertical, 4)
            }
            if let question = model.openAsk(d.task) {
                OwnerAskView(ask: question, model: model, ownWords: false) { why in
                    await load()
                    error = why
                }
            }
            if m.action == .retry, d.task.caps?.canRetry ?? owner, ["blocked", "cancelled"].contains(d.task.status) {
                Button("Retry", systemImage: "arrow.clockwise") { Task { await setStatus("queued") } }
            }
            if m.action == .adopt, owner {
                VStack(alignment: .leading, spacing: 4) {
                    Button("Adopt") { Task { await adopt() } }.buttonStyle(.borderedProminent)
                    Text("Runs this once, billed to you.").font(.caption).foregroundStyle(.secondary)
                }
                .padding(.vertical, 4)
            }
            if !answered, let r = m.reply { yourWords(r) }
        }
    }

    @ViewBuilder private func said(_ m: TaskMessage) -> some View {
        WrittenText(m.text).textSelection(.enabled).accessibilityIdentifier("taskMessage")
        by(m.by?.name ?? "LM", m.at)
        if let progress = m.progress { Text(progress).font(.caption).foregroundStyle(.secondary) }
    }

    private func by(_ name: String, _ at: String) -> some View {
        HStack(spacing: 4) {
            Text(name).fontWeight(.medium)
            if let d = ISO8601.parse(at) { Text("·"); Text(d, format: .relative(presentation: .named)) }
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .accessibilityElement(children: .combine)
    }

    /// The owner's last words here and what became of them.
    @ViewBuilder private func yourWords(_ r: TaskMessage.Reply) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            by("You", r.at)
            Text(r.text).textSelection(.enabled)
            if let line = r.line { Text(line).font(.caption).foregroundStyle(.secondary).accessibilityIdentifier("replyState") }
        }
        .id("yourWords")
        .padding(.vertical, 4)
        if let answer = r.answer {
            VStack(alignment: .leading, spacing: 4) {
                by(answer.by.name, answer.at)
                WrittenText(answer.text).textSelection(.enabled)
            }
            .padding(.vertical, 4)
        }
    }

    // MARK: The reply

    private func replyField(_ d: TaskDetail) -> some View {
        let to = d.task.message.replyTo?.name ?? d.task.assignee.map { names[$0] ?? $0 }
        // A tool call takes only Approve or Deny, so words are a message to its agent.
        let answers = model.openAsk(d.task).map { $0.tool == nil } ?? false
        return Section {
            TextField("Your reply", text: $reply, axis: .vertical)
                .lineLimit(2...10)
                .focused($typing)
                .accessibilityIdentifier("replyField")
            Button(sending ? "Sending…" : to.map { "Reply to \($0)" } ?? "Send reply") { Task { await send() } }
                .frame(maxWidth: .infinity)
                .disabled(sending || reply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .id("replyButton")
                .accessibilityIdentifier("replyButton")
        } header: {
            Text("Your reply")
        } footer: {
            if answers { Text("This answers the question above, in your own words.") }
            else if d.task.visibility == "team" { Text("Everyone who can see this task can read it.") }
        }
    }

    private func send() async {
        let text = reply
        sending = true
        defer { sending = false }
        // What didn't go stays in the field.
        if let why = await addNote(text) { error = why } else { reply = "" }
    }

    // MARK: Everything else

    private func part<C: View>(_ id: String, _ title: String, @ViewBuilder _ content: @escaping () -> C) -> some View {
        DisclosureGroup(isExpanded: Binding(get: { open.contains(id) }, set: { if $0 { open.insert(id) } else { open.remove(id) } }), content: content) {
            Text(title)
        }
        .accessibilityIdentifier("part-\(id)")
    }

    @ViewBuilder private func more(_ d: TaskDetail) -> some View {
        if let r = d.result {
            part("result", "Full result") {
                by(r.author.display(names), r.at)
                MarkdownView(r.text, keepLines: true).textSelection(.enabled)
            }
        }
        part("order", "Original order") {
            if let r = d.request {
                by(r.author.display(names), r.at)
                MarkdownView(r.text, keepLines: true).textSelection(.enabled)
            } else {
                Text("The host didn't include the original order.").foregroundStyle(.secondary)
            }
        }
        let linked = d.task.children.map { ("Part of this", $0) } + (d.task.parent.map { [("This is part of it", $0)] } ?? []) + d.task.related.map { ("Related", $0) }
        if !linked.isEmpty {
            part("linked", "Linked work (\(linked.count))") {
                ForEach(linked, id: \.1) { how, id in
                    NavigationLink(value: AppModel.Step.task(id)) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(title(id))
                            Text("\(how) · #\(id)").font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
        part("discussion", "Discussion and activity (\(d.activity.count))") {
            if d.activity.isEmpty { Text("No activity yet.").foregroundStyle(.secondary) }
            ForEach(d.activity.reversed()) { a in ActivityRow(activity: a) }
        }
        part("details", "Details and changes") { details(d) }
    }

    private func title(_ id: Int) -> String {
        ((model.board?.tasks ?? []) + model.closed).first { $0.id == id }?.title ?? "Task #\(id)"
    }

    @ViewBuilder private func details(_ d: TaskDetail) -> some View {
        let allowed = BoardModel.allowedStatuses(d.task, boardCanEdit: owner)
        LabeledContent("Status") {
            if allowed.isEmpty {
                Text(d.task.statusLabel)
            } else {
                Menu(d.task.statusLabel) {
                    ForEach(allowed, id: \.self) { s in
                        Button(TaskStatus.label(s), systemImage: TaskStatus.symbol(s)) { Task { await setStatus(s) } }
                    }
                }
                .accessibilityIdentifier("statusMenu")
            }
        }
        LabeledContent("Assignee", value: d.task.assignee.map { names[$0] ?? $0 } ?? "Nobody")
        LabeledContent("Urgency", value: d.task.urgency.label)
        if let who = d.task.whoCanReply { LabeledContent("Who can reply", value: who) }
        if let who = d.task.askedBy { LabeledContent("Asked by", value: who.prefix(1).uppercased() + who.dropFirst()) }
        if d.task.selfStarted { LabeledContent("Started by", value: "An agent, by itself") }
        LabeledContent("Number", value: "#\(d.task.id)")
        if let c = ISO8601.parse(d.task.createdAt) {
            LabeledContent("Created") { Text(c, format: .dateTime.day().month().year().hour().minute()) }
        }
    }

    // MARK: The host

    private func load(quiet: Bool = false) async {
        guard let factory = model.factory else {
            await model.refreshBoard()
            if model.factory == nil { if !quiet { error = "This project has no Factory queue." }; return }
            return await load(quiet: quiet)
        }
        do {
            if let d = try await model.client.task(model.ref, factory: factory.id, id: id) { detail = d; gone = false }
            else { gone = true }
        } catch is CancellationError {
        } catch { if !quiet { self.error = LM.message(error) } }
    }

    private func setStatus(_ s: String) async {
        await change { d, factory in
            try await model.client.updateTask(model.ref, factory: factory, id: d.task.id, revision: d.task.revision, status: s)
        }
    }

    private func adopt() async {
        await change { d, factory in
            try await model.client.adoptTask(model.ref, factory: factory, id: d.task.id, revision: d.task.revision)
        }
    }

    private func change(_ act: (TaskDetail, String) async throws -> Void) async {
        guard let d = detail, let factory = model.factory, !working else { return }
        working = true
        defer { working = false }
        do { try await act(d, factory.id) } catch { self.error = LM.message(error) }
        await load(quiet: true)
        await model.refreshBoard()
    }

    /// Nil when it was sent, else why not.
    private func addNote(_ text: String) async -> String? {
        guard let d = detail, let factory = model.factory else { return LMError.offline.message }
        if let question = model.openAsk(d.task), question.tool == nil {
            let outcome = await model.answer(question, .words(text))
            await load(quiet: true)
            switch outcome { case .sent: return nil; case .closed(let why), .failed(let why): return why }
        }
        do {
            try await model.client.messageTask(model.ref, factory: factory.id, id: d.task.id, text: text, requestKey: RequestKey.make())
            await load(quiet: true)
            return nil
        } catch { return LM.message(error) }
    }
}

struct ActivityRow: View {
    let activity: TaskActivity
    @Environment(\.agentNames) private var names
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
                Label(activity.actor.display(names), systemImage: symbol).font(.subheadline.weight(.medium))
                Spacer()
                if let d = activity.date { Text(d, format: .relative(presentation: .named)).font(.caption).foregroundStyle(.secondary) }
            }
            Text(activity.summary(names)).font(.footnote).foregroundStyle(.secondary)
            if let text = activity.text, !text.isEmpty {
                MarkdownView(text, keepLines: true, small: true).font(.footnote).textSelection(.enabled)
            }
            if activity.kind == "owner_ask", activity.state == "withdrawn", let answer = activity.answer, !answer.isEmpty {
                Text("Do this instead: \(answer)").font(.footnote).textSelection(.enabled)
            }
        }
        .padding(.vertical, 2)
    }
}

struct NoteSheet: View {
    @Environment(\.dismiss) private var dismiss
    var title = "Reply"
    /// The question these words answer, if any.
    var about: String?
    /// The whole height. On an iPhone with room for two columns the keyboard would cover the words in half of it.
    var tall = false
    /// Sends the words: nil when sent, else why not.
    let save: (String) async -> String?
    @State private var problem: String?
    @State private var text = ""
    @State private var saving = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField(title, text: $text, axis: .vertical)
                        .lineLimit(4...12)
                } header: {
                    if let about { Text(about).textCase(nil) }
                } footer: {
                    if let problem { Text(problem).foregroundStyle(.red) }
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Send") { Task { saving = true; problem = await save(text); if problem == nil { dismiss() }; saving = false } }
                        .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || saving)
                }
            }
        }
        .presentationDetents(tall && !UIDeviceIdiom.isPad ? [.large] : [.medium])
    }
}

struct NewTaskView: View {
    @Environment(\.dismiss) private var dismiss
    let model: ProjectModel
    @State private var title = ""
    @State private var request = ""
    @State private var assignee = ""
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
                    // The host takes a teammate's task only with an agent for it.
                    if model.member {
                        Picker("Assign to", selection: $assignee) {
                            Text("Choose a worker").tag("")
                            ForEach(model.board?.workers ?? []) { Text($0.name).tag($0.id) }
                        }
                        .accessibilityIdentifier("newTaskAssignee")
                    }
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
                            if await model.createTask(title: title, request: request, assignee: assignee.isEmpty ? nil : assignee, urgency: urgency) { dismiss() }
                            saving = false
                        }
                    }
                    .disabled(request.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || (model.member && assignee.isEmpty) || saving)
                }
            }
        }
    }
}
