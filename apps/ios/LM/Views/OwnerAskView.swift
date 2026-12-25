import SwiftUI

/// One question for whoever is here, the owner or a teammate, with its answers. The Queue, the task and both chats show this same control. One
/// press answers it, everywhere: the host takes the first answer and closes the question.
struct OwnerAskView: View {
    let ask: OwnerAsk
    let model: ProjectModel
    /// False where the screen has its own reply for their words.
    var ownWords = true
    /// After an answer: nil when it was sent, else why not. The question may be gone by then, so the screen says it.
    let done: (String?) async -> Void
    @State private var writing = false
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.chatNames) private var names
    @Environment(\.agentNames) private var agentNames
    private var worker: String { agentNames[ask.worker] ?? ask.worker }

    /// A step stays exactly as written: that is what a yes approves. A question's links to chats open them.
    private var action: AttributedString {
        ask.isStep ? AttributedString(ask.action) : AttributedString(written: ask.action).placed(names)
    }
    private var busy: Bool { model.answering.contains(ask.id) }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if ask.tool == nil {
                Text(action).font(.subheadline.weight(.semibold))
            } else {
                Text("\(worker) waits for your approval to run this once:").font(.subheadline.weight(.semibold))
                Text(ask.action)
                    .font(.footnote.monospaced())
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .accessibilityIdentifier("ask-action-\(ask.task)")
            }
            if let changes = ask.changes { Text(changes).font(.subheadline).foregroundStyle(.secondary) }
            if let again = ask.again { Text(again).font(.subheadline) }
            if !ask.facts.isEmpty { Text(ask.facts).font(.caption).foregroundStyle(.secondary) }
            ViewThatFits(in: .horizontal) {
                HStack { choices }
                VStack(alignment: .leading) { choices }
            }
            .disabled(busy)
            .padding(.top, 4)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 4)
        .sheet(isPresented: $writing) {
            NoteSheet(title: "Your Answer", about: String(action.characters), tall: width == .regular) { text in
                switch await model.answer(ask, .words(text)) {
                case .failed(let why): return why
                case .sent: writing = false; await done(nil); return nil
                case .closed(let why):
                    // The screen's message can't show until the sheet is gone.
                    writing = false
                    try? await Task.sleep(for: .seconds(0.6))
                    await done(why)
                    return nil
                }
            }
        }
    }

    @ViewBuilder private var choices: some View {
        ForEach(Array(ask.answers.enumerated()), id: \.offset) { i, label in
            if i == 0 && ask.isStep {
                button(label).buttonStyle(.borderedProminent)
            } else {
                button(label).buttonStyle(.bordered)
            }
        }
        if ownWords && ask.tool == nil { Button("Write an Answer") { writing = true }.buttonStyle(.borderless) }
        if busy { ProgressView() }
    }

    private func button(_ label: String) -> some View {
        Button(label, role: ask.isStep && label == OwnerAsk.deny ? .destructive : nil) { Task { await choose(label) } }
            .accessibilityLabel("\(label): \(ask.tool.map { $0 + " for " + worker } ?? ask.action)")
            .accessibilityIdentifier("ask-\(label)-\(ask.task)")
    }

    private func choose(_ label: String) async {
        switch await model.answer(ask, .choice(label)) {
        case .sent: await done(nil)
        case .closed(let why), .failed(let why): await done(why)
        }
    }
}

/// The questions open for whoever is here in one chat, above its messages: their own Orchestrator chat has all of them, a
/// worker's chat its own. Nothing shows while there are none.
struct ChatAsks: View {
    let model: ProjectModel
    let session: String
    @Environment(\.agentNames) private var names
    @State private var height: CGFloat = 0
    @State private var problem: String?

    private var asks: [OwnerAsk] {
        OwnerAsks.shown(model.openAsks, in: session, model.directory)
    }

    var body: some View {
        VStack(spacing: 0) {
            if !asks.isEmpty {
                // As tall as its questions, up to a third of a phone's screen. More of them scroll.
                ScrollView {
                    list.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(height: min(height, 280))
                .background(.bar)
                Divider()
            }
        }
        .answerProblem($problem)
        .task {
            while !Task.isCancelled {
                await model.refreshAsks()
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }

    private var list: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(asks) { a in
                VStack(alignment: .leading, spacing: 2) {
                    Label("Needs your answer · \(names[a.worker] ?? a.worker) · #\(a.task)", systemImage: "hand.raised.fill")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.orange)
                    OwnerAskView(ask: a, model: model) { problem = $0 }
                }
            }
        }
        .padding(.horizontal)
        .padding(.vertical, 10)
    }
}

extension View {
    /// Why an answer didn't count, on a screen that outlives its question.
    func answerProblem(_ problem: Binding<String?>) -> some View {
        alert("Answer Not Sent", isPresented: Binding(get: { problem.wrappedValue != nil }, set: { if !$0 { problem.wrappedValue = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(problem.wrappedValue ?? "") }
    }
}
