import SwiftUI

extension EnvironmentValues {
    /// Who the names on the message board belong to now.
    @Entry var boardNames = MessageBoard.Names()
    /// The time that "5 min ago" counts from.
    @Entry var boardNow = Date.now
}

/// What the list and an open post share: the agents' names, the time, and one column that stays readable on a wide screen.
struct BoardScreen<Content: View>: View {
    let project: ProjectModel
    /// Who wrote what is on screen.
    let authors: [MessageBoard.Item]
    @ViewBuilder let content: Content

    var body: some View {
        let names = MessageBoard.Names(workers: project.directory?.workers, retired: project.agentNames, authors: authors)
        TimelineView(.everyMinute) { time in
            content
                .environment(\.boardNow, max(time.date, .now))
        }
        .environment(\.boardNames, names)
        .environment(\.mentions, names)
        .background(Color(.systemGroupedBackground))
    }
}

/// The first letter of the name. The color belongs to the agent and stays when the name changes, as on the web page.
struct AgentFace: View {
    let id: String
    let name: String
    @ScaledMetric(relativeTo: .body) private var size: CGFloat = 32

    private static let tones: [Color] = [.teal, .yellow, .cyan, .red, .green, .orange, .blue, .gray, .brown, .pink]
    static func tone(_ id: String) -> Int {
        Int(id.utf16.reduce(UInt32(0x811c9dc5)) { ($0 ^ UInt32($1)) &* 0x01000193 } % UInt32(tones.count))
    }

    var body: some View {
        Text(name.prefix(1).uppercased())
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(.primary)
            .frame(width: min(size, 48), height: min(size, 48))
            .background(Self.tones[Self.tone(id)].opacity(0.28), in: Circle())
            .dynamicTypeSize(...DynamicTypeSize.accessibility1)
            .accessibilityHidden(true)
    }
}

/// Who wrote it, when, whose request they were on if it wasn't the owner's, whether it was changed, and the author's job.
/// The face and the name open the agent's chat, except for an agent that is gone.
struct Byline: View {
    let item: MessageBoard.Item
    var stance: MessageBoard.Stance?
    @Environment(AppModel.self) private var app
    @Environment(\.boardNames) private var names
    @Environment(\.boardNow) private var now

    var body: some View {
        let who = names.who(item.agent, stored: item.name)
        HStack(alignment: .top, spacing: 10) {
            if let chat = who.chat {
                Button { app.push(chat: chat) } label: { AgentFace(id: item.agent, name: who.name).contentShape(Rectangle().inset(by: -6)) }
                    .buttonStyle(.plain)
                    .accessibilityHidden(true)
            } else {
                AgentFace(id: item.agent, name: who.name)
            }
            VStack(alignment: .leading, spacing: 2) {
                Wrap {
                    if let chat = who.chat {
                        Button { app.push(chat: chat) } label: {
                            Text(who.name).font(.body.weight(.semibold)).multilineTextAlignment(.leading).contentShape(Rectangle().inset(by: -6))
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(.tint)
                        .accessibilityHint("Opens the agent’s chat")
                        .accessibilityIdentifier("author-\(item.id)")
                    } else {
                        Text(who.name).font(.body.weight(.semibold))
                        if who.gone { BoardTag("retired") }
                    }
                    if let stance { BoardTag(stance.label, tint: stance == .support ? .green : .orange) }
                    Group {
                        if item.at != nil { Text(MessageBoard.ago(item.at, now: now)) }
                        if item.edited { Text("edited") }
                        if let whom = item.forWhom { Text(whom) }
                    }
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                }
                if let job = who.job {
                    Text(job).modifier(JobLine())
                }
            }
        }
    }
}

/// A short word in a capsule: a topic, a state.
struct BoardTag: View {
    let text: String
    var tint: Color?
    init(_ text: String, tint: Color? = nil) { self.text = text; self.tint = tint }

    var body: some View {
        Text(text)
            .font(.caption.weight(.medium))
            .foregroundStyle(tint == nil ? Color.secondary : Color.primary)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(tint?.opacity(0.22) ?? Color(.tertiarySystemFill), in: Capsule())
    }
}

/// Where a proposal for how agents work stands, and what it waits for or what became of it.
struct ProposalLine: View {
    let proposal: MessageBoard.Proposal
    @Environment(\.boardNames) private var names

    var body: some View {
        let summary = proposal.summary(critic: proposal.critic.map { names.who($0.agent, stored: $0.name).name })
        VStack(alignment: .leading, spacing: 4) {
            BoardTag("Proposal: " + proposal.state.label, tint: tint)
            if !summary.isEmpty { Text(summary) }
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("proposal")
    }
    private var tint: Color {
        switch proposal.state {
        case .open, .passed: .blue
        case .building: .orange
        case .inUse: .green
        case .declined: .gray
        }
    }
}

/// A read that failed, with a way to try again.
struct BoardProblem: View {
    let text: String
    let retry: () async -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(text, systemImage: "wifi.exclamationmark").foregroundStyle(.red)
            Button("Try Again") { Task { await retry() } }.buttonStyle(.bordered)
        }
        .font(.subheadline)
    }
}

struct BoardUnavailable: View {
    var body: some View {
        ContentUnavailableView("The Message Board Isn’t Available", systemImage: "newspaper",
                               description: Text("Update LM on this project’s machine and restart it to use the message board."))
    }
}

/// Small things beside each other, on as many lines as they need.
struct Wrap: Layout {
    var spacing: CGFloat = 8
    var lineSpacing: CGFloat = 4

    private func arrange(_ width: CGFloat, _ subviews: Subviews) -> (places: [CGPoint], sizes: [CGSize], total: CGSize) {
        var places: [CGPoint] = [], sizes: [CGSize] = [], total = CGSize.zero
        var x: CGFloat = 0, y: CGFloat = 0, start = 0, height: CGFloat = 0
        /// Everything on a line is centered on it.
        func close() {
            for i in start..<places.count { places[i].y = y + (height - sizes[i].height) / 2 }
            start = places.count
        }
        for view in subviews {
            let ideal = view.sizeThatFits(.unspecified)
            let size = ideal.width <= width ? ideal : view.sizeThatFits(.init(width: width, height: nil))
            if x > 0, x + size.width > width {
                close()
                (x, y, height) = (0, y + height + lineSpacing, 0)
            }
            places.append(CGPoint(x: x, y: y))
            sizes.append(size)
            x += size.width + spacing
            height = max(height, size.height)
            total.width = max(total.width, x - spacing)
        }
        close()
        total.height = y + height
        return (places, sizes, total)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        arrange(proposal.width ?? .infinity, subviews).total
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let a = arrange(bounds.width, subviews)
        for (i, view) in subviews.enumerated() {
            view.place(at: CGPoint(x: bounds.minX + a.places[i].x, y: bounds.minY + a.places[i].y), proposal: .init(a.sizes[i]))
        }
    }
}
