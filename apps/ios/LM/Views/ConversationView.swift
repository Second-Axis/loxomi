import SwiftUI

/// A conversation with an agent: its messages as they arrive, decisions waiting in it, and the composer.
struct ConversationView: View {
    @Environment(AppModel.self) private var app
    let chat: ChatModel
    let project: ProjectModel
    let title: String
    /// Opened from a link or a card: the message field is ready to type in.
    var arrived = false

    @State private var draft = ""
    @FocusState private var focused: Bool
    @State private var focusedOnce = false
    @Environment(\.chatNames) private var names
    @Environment(\.agentNames) private var agentNames
    @State private var answering: (id: String, text: String)?
    @State private var answerText = ""

    private var worker: Worker? { project.directory?.workers.first { $0.agentId == chat.session } }
    private var sessionRow: SessionRow? { project.directory?.sessions.first { $0.sessionId == chat.session } }
    private var running: Bool { chat.isRunning(directoryRunning: worker?.isWorking ?? sessionRow?.running ?? false) }
    private var statusText: String {
        if !chat.live { return chat.status }
        if running {
            if let s = worker?.status, s == "Needs approval" || s == "Needs your answer" { return s }
            return "Working"
        }
        return worker?.status ?? "Idle"
    }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    if chat.rows.isEmpty && chat.pending.isEmpty {
                        emptyState
                    }
                    ForEach(chat.rows) { row in
                        rowView(row)
                            .id(row.id)
                    }
                    ForEach(chat.pending) { p in
                        PendingBubble(pending: p, retry: { Task { await chat.retry(p) } }, discard: { chat.discard(p) })
                            .id(p.id)
                    }
                    if running, let line = chat.activityLine ?? (worker?.isWorking == true ? "Working…" : nil) {
                        ActivityLine(text: line)
                            .id("activity")
                    }
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding(.horizontal)
                .padding(.vertical, 12)
            }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: chat.rows.count) { withAnimation { proxy.scrollTo("bottom", anchor: .bottom) } }
            .onChange(of: chat.pending.count) { withAnimation { proxy.scrollTo("bottom", anchor: .bottom) } }
        }
        .safeAreaInset(edge: .top, spacing: 0) { ChatAsks(model: project, session: chat.session) }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let worker, worker.ended {
                Text(worker.description)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding()
                    .background(.bar)
                    .accessibilityIdentifier("chatEnded")
            } else {
                Composer(draft: $draft, focused: $focused, running: running, canChat: chat.detail?.canChat ?? true,
                         stopping: chat.stopping, images: chat.draft, limits: chat.limits, canAttach: chat.detail?.isOwner ?? true,
                         note: chat.hold(draft), ready: chat.canSend(draft), send: send, stop: { Task { await chat.interrupt() } })
            }
        }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 1) {
                    Text(title).font(.headline)
                    HStack(spacing: 4) {
                        Circle().fill(chat.live ? Color.green : Color.orange).frame(width: 6, height: 6)
                        Text(statusText)
                        if let job = worker?.jobLine { Text("· " + job).lineLimit(1) }
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("chatStatus")
                }
            }
        }
        .task { await chat.follow() }
        .task {
            guard arrived, !focusedOnce else { return }
            // The field takes no focus while the screen slides in.
            try? await Task.sleep(for: .milliseconds(600))
            guard !Task.isCancelled else { return }
            focused = true
            focusedOnce = true
        }
        .alert("Conversation", isPresented: Binding(get: { chat.notice != nil }, set: { if !$0 { chat.notice = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(chat.notice ?? "") }
        .alert("Answer", isPresented: Binding(get: { answering != nil }, set: { if !$0 { answering = nil } })) {
            TextField("Your answer", text: $answerText)
            Button("Reply") {
                if let a = answering, !answerText.isEmpty { let text = answerText; Task { await chat.answer(a.id, text) } }
                answerText = ""
            }
            Button("Cancel", role: .cancel) { answerText = "" }
        } message: { Text(Markdown.plain(answering?.text ?? "", names: names)) }
    }

    private var emptyState: some View {
        VStack(spacing: 8) {
            if chat.status == "Loading history" && !chat.live {
                ProgressView()
                Text("Loading history…").foregroundStyle(.secondary)
            } else {
                Image(systemName: "bubble.left.and.text.bubble.right")
                    .font(.largeTitle)
                    .foregroundStyle(.tertiary)
                Text(worker?.ended == true ? "No messages" : "Ask \(title) a question or give it a task.")
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 60)
    }

    @ViewBuilder private func rowView(_ row: TimelineRow) -> some View {
        switch row {
        case .user(let e):
            let mine = chat.detail?.wrote(e.author) ?? true
            let images = chat.images(of: e), text = e.payload.displayText
            VStack(alignment: mine ? .trailing : .leading, spacing: 6) {
                if !images.isEmpty { MessageImages(images: images, mine: mine, load: chat.picture) }
                if !text.isEmpty || images.isEmpty {
                    MessageBubble(text: text, mine: mine, author: mine ? nil : e.author.display, date: e.date)
                } else if let date = e.date {
                    Text(date, style: .time).font(.caption2).foregroundStyle(.tertiary)
                }
            }
            .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
        case .agent(let e):
            MessageBubble(text: e.payload.displayText, mine: false,
                          author: e.author.id == "main" || e.author.id == worker?.name ? nil : agentNames[e.author.id] ?? e.author.id, date: e.date, markdown: true)
        case .failure(_, let text):
            Label {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Turn failed").font(.subheadline.weight(.semibold))
                    if !text.isEmpty { Text(text).font(.footnote).textSelection(.enabled) }
                }
            } icon: {
                Image(systemName: "exclamationmark.triangle.fill")
            }
            .foregroundStyle(.red)
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.red.opacity(0.1), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        case .approval(let id, _, let tool, let summary, let resolution):
            ApprovalCard(tool: tool, summary: summary, resolution: resolution, open: chat.openApproval(id) != nil,
                         owner: chat.detail?.isOwner ?? false, busy: chat.acting.contains(id),
                         decide: { approved in Task { await chat.resolve(id, approved: approved) } })
        case .question(let id, _, let text, let options, let answered):
            QuestionCard(text: text, options: options, open: !answered && chat.openQuestion(id) != nil, busy: chat.acting.contains(id),
                         choose: { option in Task { await chat.answer(id, option) } },
                         reply: { answerText = ""; answering = (id, text) })
        }
    }

    private func send() {
        guard chat.canSend(draft) else { return }
        let text = draft
        draft = ""
        Task { await chat.send(text) }
    }
}

struct MessageBubble: View {
    let text: String
    let mine: Bool
    let author: String?
    let date: Date?
    /// Agents write Markdown. What a person typed shows as they typed it, as in the web UI.
    var markdown = false

    var body: some View {
        if markdown {
            // Each part reads on its own: headings, list items, a table's cells with their column names.
            bubble.accessibilityElement(children: .contain).accessibilityLabel(author ?? "Agent")
        } else {
            bubble.accessibilityElement(children: .combine)
                .accessibilityLabel((mine ? "You: " : "\(author ?? "Agent"): ") + text)
        }
    }

    private var bubble: some View {
        HStack(alignment: .bottom) {
            if mine { Spacer(minLength: 48) }
            VStack(alignment: mine ? .trailing : .leading, spacing: 4) {
                if let author {
                    Text(author).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                }
                content
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .foregroundStyle(mine ? Color.white : Color.primary)
                    .background(mine ? Color.accentColor : Color(.secondarySystemBackground),
                                in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .contextMenu {
                        Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = text }
                    }
                if let date {
                    Text(date, style: .time).font(.caption2).foregroundStyle(.tertiary)
                }
            }
            if !mine { Spacer(minLength: markdown && Markdown.of(text).isWide ? 0 : 32) }
        }
    }

    @ViewBuilder private var content: some View {
        if markdown { MarkdownView(text) } else { Text(text).textSelection(.enabled) }
    }
}

struct PendingBubble: View {
    let pending: ChatModel.Pending
    let retry: () -> Void
    let discard: () -> Void

    var body: some View {
        HStack {
            Spacer(minLength: 48)
            VStack(alignment: .trailing, spacing: 4) {
                if !pending.images.isEmpty {
                    ImageTiles(count: pending.images.count, mine: true) { i in
                        ZStack {
                            Color(.secondarySystemBackground)
                            if let preview = pending.previews[i] { Color.clear.overlay { Image(uiImage: preview).resizable().scaledToFill() }.clipped() }
                        }
                    }
                    .opacity(0.6)
                    .accessibilityElement()
                    .accessibilityLabel(pending.images.count == 1 ? "1 image" : "\(pending.images.count) images")
                    .accessibilityIdentifier("pendingImages")
                }
                if !pending.text.isEmpty {
                    Text(pending.text)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .foregroundStyle(.white)
                        .background(Color.accentColor.opacity(pending.failed == nil ? 0.6 : 0.35),
                                    in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                }
                if let failed = pending.failed {
                    HStack(spacing: 12) {
                        Text(failed).font(.caption).foregroundStyle(.red)
                        Button("Retry", action: retry).font(.caption.weight(.semibold))
                        Button("Remove", role: .destructive, action: discard).font(.caption)
                    }
                } else if let part = pending.uploaded {
                    ProgressView(value: part) {
                        Text(part < 1 ? "Uploading \(Int(part * 100))%" : "Sending").font(.caption2).foregroundStyle(.secondary)
                    }
                    .frame(width: 160)
                    .accessibilityIdentifier("uploadProgress")
                } else {
                    Label(pending.accepted ? "Waiting for the agent" : "Sending", systemImage: "clock")
                        .font(.caption2).foregroundStyle(.secondary)
                }
            }
        }
    }
}

struct ActivityLine: View {
    let text: String
    var body: some View {
        HStack(spacing: 8) {
            ProgressView().controlSize(.small)
            Text(text)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .lineLimit(2)
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("activityLine")
    }
}

struct ApprovalCard: View {
    let tool: String
    let summary: String?
    let resolution: String?
    let open: Bool
    let owner: Bool
    let busy: Bool
    let decide: (Bool) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Approval for \(Timeline.readableTool(tool))").font(.subheadline.weight(.semibold))
                    if let summary, !summary.isEmpty { MarkdownView(summary, keepLines: true, small: true).font(.footnote).foregroundStyle(.secondary) }
                }
            } icon: {
                Image(systemName: resolution == "approved" ? "checkmark.shield.fill" : resolution == "denied" ? "xmark.shield.fill" : "shield.lefthalf.filled")
                    .foregroundStyle(resolution == "approved" ? .green : resolution == "denied" ? .red : .orange)
            }
            if let resolution {
                Text(resolution == "approved" ? "Approved" : resolution == "denied" ? "Denied" : resolution.capitalized)
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(.secondary)
            } else if open && owner {
                HStack {
                    Button("Deny", role: .destructive) { decide(false) }
                        .buttonStyle(.bordered)
                    Button("Approve Once") { decide(true) }
                        .buttonStyle(.borderedProminent)
                        .accessibilityIdentifier("inlineApprove")
                    if busy { ProgressView() }
                }
                .disabled(busy)
            } else {
                Text("Waiting for a decision").font(.footnote).foregroundStyle(.secondary)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }
}

struct QuestionCard: View {
    let text: String
    let options: [String]
    let open: Bool
    let busy: Bool
    let choose: (String) -> Void
    let reply: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label { MarkdownView(text, keepLines: true, small: true) } icon: { Image(systemName: "questionmark.bubble.fill") }
                .font(.subheadline)
            if open {
                if options.isEmpty {
                    Button("Reply", action: reply).buttonStyle(.borderedProminent)
                } else {
                    ForEach(options, id: \.self) { o in
                        Button(o) { choose(o) }.buttonStyle(.bordered)
                    }
                    Button("Your Answer…", action: reply).font(.footnote)
                }
            } else {
                Text("Answered").font(.footnote).foregroundStyle(.secondary)
            }
        }
        .disabled(busy)
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }
}

/// What the composer's one round button does.
enum ComposerButton: Equatable {
    case send, stop
    /// Stop while the agent runs and there is nothing to send; send otherwise (sending while it runs is allowed).
    static func state(running: Bool, draft: String, images: Bool = false) -> ComposerButton {
        running && !images && draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? .stop : .send
    }
    var label: String { self == .stop ? "Stop" : "Send" }
    var symbol: String { self == .stop ? "stop.circle.fill" : "arrow.up.circle.fill" }
}

/// Attach Images, the message field and one round button: send when idle or when there is something to send, stop
/// while the agent runs and there is nothing. The images that go with the message show above the field.
struct Composer: View {
    @Binding var draft: String
    var focused: FocusState<Bool>.Binding
    let running: Bool
    let canChat: Bool
    let stopping: Bool
    let images: ImageDraft
    let limits: ImageLimits
    /// Teammates send text; attachments are the owner's.
    let canAttach: Bool
    /// Why Send is off, when the reason isn't plain to see.
    let note: String?
    let ready: Bool
    let send: () -> Void
    let stop: () -> Void

    private var button: ComposerButton { .state(running: running, draft: draft, images: !images.isEmpty) }
    private var showsStop: Bool { button == .stop }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !images.isEmpty { DraftImages(draft: images) }
            if let note {
                Text(note).font(.footnote).foregroundStyle(.secondary).accessibilityIdentifier("composerNote")
            }
            row
        }
        .padding(.horizontal)
        .padding(.vertical, 8)
        .background(.bar)
    }

    private var row: some View {
        HStack(alignment: .bottom, spacing: 10) {
            if canChat && canAttach { AttachButton(draft: images, limits: limits) }
            TextField(canChat ? "Message" : "View only", text: $draft, axis: .vertical)
                .lineLimit(1...6)
                .focused(focused)
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                .disabled(!canChat)
                .accessibilityIdentifier("composer")
                .onSubmit { if ready { send() } }
            Button {
                showsStop ? stop() : send()
            } label: {
                Image(systemName: button.symbol)
                    .font(.system(size: 34))
                    .symbolRenderingMode(.hierarchical)
                    .contentTransition(.symbolEffect(.replace))
            }
            .disabled(!canChat || (showsStop ? stopping : !ready))
            .accessibilityLabel(button.label)
            .accessibilityIdentifier("composerButton")
        }
    }
}
