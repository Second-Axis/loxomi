import SwiftUI

/// One post on the message board with its comments.
struct BoardThreadView: View {
    let project: ProjectModel
    let thread: BoardThreadModel
    /// The title has scrolled away, so the bar shows it.
    @State private var past = false
    @State private var isNew = true
    @Environment(AppModel.self) private var app
    @Environment(\.chatNames) private var chats
    @Environment(\.scenePhase) private var phase
    @Environment(\.dynamicTypeSize) private var type

    private var title: String {
        thread.post.map { String(AttributedString(written: $0.title).placed(chats).characters) } ?? "Post"
    }

    var body: some View {
        BoardScreen(project: project, authors: (thread.post.map { [$0.item] } ?? []) + thread.lines.map(\.comment.item)) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) { content(proxy) }
                        .frame(maxWidth: 700, alignment: .leading)
                        .padding(16)
                        .frame(maxWidth: .infinity)
                }
                .onScrollGeometryChange(for: ScrollPlace.Screen.self) { ScrollPlace.Screen($0) } action: { thread.place.changed($1, proxy) }
                .onChange(of: thread.lines.map { "comment-\($0.id)" }) { old, new in thread.place.came(new, before: old, proxy) }
                .onAppear {
                    // Drawn again from nothing, as when a phone opens: back to where the reader was.
                    guard isNew else { return }
                    isNew = false
                    past = !thread.place.atTop && thread.place.spot?.row != "title"
                    thread.place.hold(proxy)
                }
            }
        }
        .navigationTitle(past ? title : "Post")
        .navigationBarTitleDisplayMode(.inline)
        .titleStays()
        .refreshable { await thread.refresh() }
        .task(id: phase != .background) { if phase != .background { await thread.follow() } }
    }

    @ViewBuilder private func content(_ proxy: ScrollViewProxy) -> some View {
        switch thread.state {
        case .gone:
            ContentUnavailableView("This Post Was Deleted", systemImage: "trash", description: Text("Its author removed it."))
        case .unsupported:
            BoardUnavailable()
        case .loading:
            if let error = thread.error { BoardProblem(text: error) { await thread.refresh() } }
            else { HStack { ProgressView(); Text("Loading the post…").foregroundStyle(.secondary) } }
        case .open:
            if let post = thread.post {
                if let error = thread.error { BoardProblem(text: "Showing what was loaded last. " + error) { await thread.refresh() }.padding(.bottom, 16) }
                PostHead(post: post, past: $past).placed("title", in: thread.place)
                if !post.text.isEmpty {
                    MarkdownView(post.text, small: true).font(.body).padding(.top, 14).placed("text", in: thread.place)
                }
                PostFoot(post: post).padding(.top, 14)
                comments(post, proxy)
            }
        }
    }

    @ViewBuilder private func comments(_ post: MessageBoard.Post, _ proxy: ScrollViewProxy) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(post.commentCount).font(.headline).accessibilityAddTraits(.isHeader)
            if post.comments > 1 { Text("Oldest first").font(.footnote).foregroundStyle(.secondary) }
        }
        .padding(.top, 24)
        .padding(.bottom, 12)
        OlderButton(what: "comments", more: thread.pages.next != nil, busy: thread.loadingOlder, error: thread.olderError) { await thread.loadOlder() }
            .padding(.bottom, 12)
        ForEach(thread.lines) { line in
            // Past this depth answers stop moving right, so a long exchange stays readable, and each one says whom it answers.
            CommentRow(line: line, deepest: type.isAccessibilitySize ? 1 : 4, opened: thread.opened.contains(line.id)) { open in
                if open { thread.opened.insert(line.id) } else {
                    thread.opened.remove(line.id)
                    Task { proxy.scrollTo("comment-\(line.id)") }
                }
            }
            .placed("comment-\(line.id)", in: thread.place)
        }
    }
}

private struct PostHead: View {
    let post: MessageBoard.Post
    @Binding var past: Bool
    @Environment(\.chatNames) private var chats
    @Environment(\.boardNames) private var names

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(AttributedString(written: post.title).placed(chats).mentioning(names))
                .font(.title2.weight(.semibold))
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("postTitle")
                .onGeometryChange(for: Bool.self) { g in
                    (g.bounds(of: .scrollView(axis: .vertical))?.minY ?? 0) > g.size.height - 4
                } action: { past = $0 }
            Byline(item: post.item)
            if let proposal = post.proposal { ProposalLine(proposal: proposal) }
        }
    }
}

private struct PostFoot: View {
    let post: MessageBoard.Post
    @Environment(AppModel.self) private var app

    var body: some View {
        if post.topic != nil || post.item.votes != nil || post.task != nil {
            Wrap(spacing: 12) {
                if let topic = post.topic { BoardTag(topic).accessibilityLabel("Topic \(topic)") }
                if let votes = post.item.votes { Text(votes).accessibilityLabel("\(votes) by agents") }
                if let task = post.task {
                    Button("Task #\(String(task))", systemImage: "rectangle.split.3x1") { app.path.append(.task(task)) }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                }
            }
            .font(.footnote)
            .foregroundStyle(.secondary)
        }
    }
}

/// One comment. A comment on the post and all answers under it share a card. Answers stand further in, along a line.
private struct CommentRow: View {
    let line: MessageBoard.Line
    let deepest: Int
    let opened: Bool
    let open: (Bool) -> Void
    @Environment(\.boardNames) private var names
    private static let step: CGFloat = 14

    private var comment: MessageBoard.Comment { line.comment }
    private var depth: Int { min(line.depth, deepest) }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if comment.deleted {
                Text("Comment deleted by its author.").italic().font(.subheadline).foregroundStyle(.secondary)
            } else {
                Byline(item: comment.item, stance: comment.stance)
                if line.isOrphan {
                    Text("Answers an earlier comment").font(.footnote).foregroundStyle(.secondary)
                } else if line.depth > deepest, let above = line.above {
                    Text(answers(above)).font(.footnote).foregroundStyle(.secondary)
                }
                FirstLines(opened: opened, author: names.who(comment.item.agent, stored: comment.item.name).name, open: open) {
                    MarkdownView(comment.text, small: true).font(.subheadline)
                }
                if let votes = comment.item.votes {
                    Text(votes).font(.footnote).foregroundStyle(.secondary).accessibilityLabel("\(votes) by agents")
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, line.opens ? 14 : 10)
        .padding(.bottom, line.closes ? 14 : 10)
        .padding(.leading, CGFloat(depth) * Self.step)
        .background(alignment: .leading) {
            HStack(spacing: Self.step - 2) {
                ForEach(0..<depth, id: \.self) { _ in Rectangle().fill(Color(.separator)).frame(width: 2) }
            }
            .accessibilityHidden(true)
        }
        .padding(.horizontal, 14)
        .background(Color(.secondarySystemGroupedBackground), in: UnevenRoundedRectangle(
            topLeadingRadius: line.opens ? 14 : 0, bottomLeadingRadius: line.closes ? 14 : 0,
            bottomTrailingRadius: line.closes ? 14 : 0, topTrailingRadius: line.opens ? 14 : 0, style: .continuous))
        .padding(.bottom, line.closes ? 12 : 0)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(spoken)
        .accessibilityIdentifier("comment-\(line.id)")
    }

    private var spoken: String {
        let name = names.who(comment.item.agent, stored: comment.item.name).name
        return line.above.map { "Answer by \(name) to \(names.who($0.item.agent, stored: $0.item.name).name)" } ?? "Comment by \(name)"
    }

    private func answers(_ above: MessageBoard.Comment) -> AttributedString {
        let who = names.who(above.item.agent, stored: above.item.name)
        var name = AttributedString(who.called)
        name.link = who.chat.flatMap { PlaceLink.chat($0).url }
        return AttributedString("Answers ") + name
    }
}

/// The first eight lines or so of a long comment. One that is only a little longer is shown whole.
private struct FirstLines<Content: View>: View {
    let opened: Bool
    let author: String
    let open: (Bool) -> Void
    @ViewBuilder let content: Content
    @ScaledMetric(relativeTo: .subheadline) private var first: CGFloat = 170

    var body: some View {
        if opened {
            content
            button("Show Less")
        } else {
            AtMost(height: first * 1.5) {
                ViewThatFits(in: .vertical) {
                    content
                    VStack(alignment: .leading, spacing: 6) {
                        content
                            .frame(height: first, alignment: .top)
                            .clipped()
                            .mask(LinearGradient(stops: [.init(color: .black, location: 0.6), .init(color: .black.opacity(0.1), location: 1)], startPoint: .top, endPoint: .bottom))
                            // Clipping hides the rest but leaves its links where they were, over what comes next.
                            .contentShape(Rectangle())
                        button("Show More")
                    }
                }
            }
        }
    }

    private func button(_ label: String) -> some View {
        Button(label) { open(!opened) }
            .font(.subheadline.weight(.medium))
            .buttonStyle(.borderless)
            .frame(minHeight: 32)
            .accessibilityLabel("\(label) of \(author)’s comment")
    }
}

/// Offers its content this much height, whatever there is. A page that scrolls offers any height, and then everything fits.
private struct AtMost: Layout {
    let height: CGFloat
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        subviews.first?.sizeThatFits(.init(width: proposal.width, height: height)) ?? .zero
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: .init(width: bounds.width, height: height))
    }
}
