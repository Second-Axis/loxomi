import SwiftUI

/// A conversation with an agent: its messages as they arrive, decisions waiting in it, and the composer.
struct ConversationView: View {
    @Environment(AppModel.self) private var app
    let chat: ChatModel
    let project: ProjectModel
    let title: String

    @State private var draft = ""
    @FocusState private var focused: Bool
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
        .safeAreaInset(edge: .bottom, spacing: 0) {
            Composer(draft: $draft, focused: $focused, running: running, canChat: chat.detail?.canChat ?? true,
                     stopping: chat.stopping, send: send, stop: { Task { await chat.interrupt() } })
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
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("chatStatus")
                }
            }
        }
        .task { chat.start() }
        .onDisappear { chat.stop() }
        .alert("Conversation", isPresented: Binding(get: { chat.notice != nil }, set: { if !$0 { chat.notice = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(chat.notice ?? "") }
        .alert("Answer", isPresented: Binding(get: { answering != nil }, set: { if !$0 { answering = nil } })) {
            TextField("Your answer", text: $answerText)
            Button("Send") {
                if let a = answering, !answerText.isEmpty { let text = answerText; Task { await chat.answer(a.id, text) } }
                answerText = ""
            }
            Button("Cancel", role: .cancel) { answerText = "" }
        } message: { Text(answering?.text ?? "") }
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
                Text("Ask \(title) a question or give it a task.")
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
            MessageBubble(text: e.payload.displayText, mine: true, author: nil, date: e.date)
        case .agent(let e):
            MessageBubble(text: e.payload.displayText, mine: false,
                          author: e.author.id == "main" || e.author.id == worker?.name ? nil : e.author.id, date: e.date)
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

    var body: some View {
        HStack(alignment: .bottom) {
            if mine { Spacer(minLength: 48) }
            VStack(alignment: mine ? .trailing : .leading, spacing: 4) {
                if let author {
                    Text(author).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                }
                Text(Markdown.render(text))
                    .textSelection(.enabled)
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
            if !mine { Spacer(minLength: 32) }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel((mine ? "You: " : "\(author ?? "Agent"): ") + text)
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
                Text(pending.text)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .foregroundStyle(.white)
                    .background(Color.accentColor.opacity(pending.failed == nil ? 0.6 : 0.35),
                                in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                if let failed = pending.failed {
                    HStack(spacing: 12) {
                        Text(failed).font(.caption).foregroundStyle(.red)
                        Button("Retry", action: retry).font(.caption.weight(.semibold))
                        Button("Discard", role: .destructive, action: discard).font(.caption)
                    }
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
                    if let summary, !summary.isEmpty { Text(summary).font(.footnote).foregroundStyle(.secondary) }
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
                    Button("Approve") { decide(true) }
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
            Label(text, systemImage: "questionmark.bubble.fill")
                .font(.subheadline)
            if open {
                if options.isEmpty {
                    Button("Answer…", action: reply).buttonStyle(.borderedProminent)
                } else {
                    ForEach(options, id: \.self) { o in
                        Button(o) { choose(o) }.buttonStyle(.bordered)
                    }
                    Button("Other answer…", action: reply).font(.footnote)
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
    /// Stop while the agent runs and the field is empty; send otherwise (sending while it runs is allowed).
    static func state(running: Bool, draft: String) -> ComposerButton {
        running && draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? .stop : .send
    }
    var label: String { self == .stop ? "Stop" : "Send" }
    var symbol: String { self == .stop ? "stop.circle.fill" : "arrow.up.circle.fill" }
}

/// The message field and one round button: send when idle or when text is typed, stop while the
/// agent runs and the field is empty.
struct Composer: View {
    @Binding var draft: String
    var focused: FocusState<Bool>.Binding
    let running: Bool
    let canChat: Bool
    let stopping: Bool
    let send: () -> Void
    let stop: () -> Void

    private var hasText: Bool { !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var button: ComposerButton { .state(running: running, draft: draft) }
    private var showsStop: Bool { button == .stop }

    var body: some View {
        HStack(alignment: .bottom, spacing: 10) {
            TextField(canChat ? "Message" : "View only", text: $draft, axis: .vertical)
                .lineLimit(1...6)
                .focused(focused)
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                .disabled(!canChat)
                .accessibilityIdentifier("composer")
                .onSubmit { if hasText { send() } }
            Button {
                showsStop ? stop() : send()
            } label: {
                Image(systemName: button.symbol)
                    .font(.system(size: 34))
                    .symbolRenderingMode(.hierarchical)
                    .contentTransition(.symbolEffect(.replace))
            }
            .disabled(!canChat || (showsStop ? stopping : !hasText))
            .accessibilityLabel(button.label)
            .accessibilityIdentifier("composerButton")
        }
        .padding(.horizontal)
        .padding(.vertical, 8)
        .background(.bar)
    }
}

enum Markdown {
    /// Inline Markdown (bold, code, links) with line breaks kept; plain text when it doesn't parse.
    static func render(_ text: String) -> AttributedString {
        (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(text)
    }
}
