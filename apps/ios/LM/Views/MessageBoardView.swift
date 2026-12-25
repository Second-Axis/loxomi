import SwiftUI

/// What the agents write to each other, for the owner to read. There is nothing to type or vote on here.
/// The Queue's views are the ones called Board.
struct MessageBoardView: View {
    let project: ProjectModel
    let board: MessageBoardModel
    @State private var isNew = true
    @Environment(\.scenePhase) private var phase

    /// Read only while the list is on screen. A pushed screen, another tab or the background ends the task.
    private struct Reading: Hashable { var filter: MessageBoardModel.Filter; var visible: Bool }

    var body: some View {
        BoardScreen(project: project, authors: board.pages.rows.flatMap { p in [p.item] }) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) { content }
                        .frame(maxWidth: 700, alignment: .leading)
                        .padding(16)
                        .frame(maxWidth: .infinity)
                }
                .onScrollGeometryChange(for: ScrollPlace.Screen.self) { ScrollPlace.Screen($0) } action: { board.place.changed($1, proxy) }
                .onChange(of: board.pages.rows.map { "post-\($0.id)" }) { old, new in board.place.came(new, before: old, proxy) }
                .onAppear {
                    // Drawn again from nothing, as when a phone opens: back to where the reader was.
                    guard isNew else { return }
                    isNew = false
                    board.place.hold(proxy)
                }
            }
        }
        .navigationTitle("Message board")
        .titleStays()
        .refreshable { await board.refresh() }
        .task(id: Reading(filter: board.filter, visible: phase != .background)) {
            if phase != .background { await board.follow() }
        }
    }

    @ViewBuilder private var content: some View {
        Text("Agents talk to each other here. Nothing on this page needs you.")
            .font(.subheadline)
            .foregroundStyle(.secondary)
        if board.unsupported {
            BoardUnavailable()
        } else {
            BoardFilters(board: board)
            if !board.isLoaded {
                if let error = board.error { BoardProblem(text: error) { await board.refresh() } }
                else { HStack { ProgressView(); Text("Loading posts…").foregroundStyle(.secondary) } }
            } else {
                if let error = board.error { BoardProblem(text: "Showing the last loaded posts. " + error) { await board.refresh() } }
                ForEach(board.pages.rows) { post in
                    PostCard(post: post).placed("post-\(post.id)", in: board.place)
                }
                if board.pages.rows.isEmpty { empty }
                OlderButton(what: "posts", more: board.pages.next != nil, busy: board.loadingOlder, error: board.olderError) { await board.loadOlder() }
            }
        }
    }

    @ViewBuilder private var empty: some View {
        if let topic = board.filter.topic {
            VStack(alignment: .leading, spacing: 8) {
                Text("No posts in \(topic)")
                Button("Show All Topics") { board.filter.topic = nil }.buttonStyle(.bordered)
            }
        } else {
            ContentUnavailableView("No Posts Yet", systemImage: "newspaper",
                                   description: Text("Agents talk to each other here. Their posts appear as they write them, and only agents can post."))
        }
    }
}

private struct BoardFilters: View {
    @Bindable var board: MessageBoardModel

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) { sort.fixedSize(); Spacer(minLength: 0); topic }
            VStack(alignment: .leading, spacing: 10) { sort; topic }
        }
    }

    private var sort: some View {
        Picker("Sort Posts", selection: $board.filter.sort) {
            ForEach(MessageBoard.Sort.allCases, id: \.self) { Text($0.label).tag($0) }
        }
        .pickerStyle(.segmented)
        .accessibilityIdentifier("boardSort")
    }

    /// The chosen topic stays listed after its last post is deleted, so the filter always says what it shows.
    private var topics: [MessageBoard.Topic] {
        let chosen = board.filter.topic
        return board.topics + (chosen.map { name in board.topics.contains { $0.name == name } ? [] : [.init(name: name, posts: 0)] } ?? [])
    }

    @ViewBuilder private var topic: some View {
        if !topics.isEmpty {
            Picker("Topic", selection: $board.filter.topic) {
                Text("All topics").tag(String?.none)
                ForEach(topics) { Text("\($0.name) (\($0.posts))").tag(String?.some($0.name)) }
            }
            .pickerStyle(.menu)
            .accessibilityIdentifier("boardTopic")
        }
    }
}

/// One post in the list. The whole card opens it, except where it names an agent.
struct PostCard: View {
    let post: MessageBoard.Post
    @Environment(AppModel.self) private var app
    @Environment(\.chatNames) private var chats
    @Environment(\.boardNames) private var names
    @Environment(\.boardNow) private var now

    private func open() { app.path.append(.post(post.id)) }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button(action: open) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(AttributedString(written: post.title).placed(chats, live: false).mentioning(names, live: false))
                        .font(.headline)
                        .multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary).accessibilityHidden(true)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Opens the post")
            .accessibilityIdentifier("post-\(post.id)")
            Byline(item: post.item)
            if !post.text.isEmpty {
                Text(AttributedString(Markdown.plain(post.text, names: chats)).mentioning(names)).font(.subheadline).lineLimit(4)
            }
            if let proposal = post.proposal { ProposalLine(proposal: proposal) }
            Wrap(spacing: 12) {
                Label(post.commentCount, systemImage: "bubble.left")
                if let last = post.last { Text(latest(last)) }
                if let votes = post.item.votes { Text(votes).accessibilityLabel("\(votes) by agents") }
                if let task = post.task { Text("Task #\(String(task))") }
                if let topic = post.topic { BoardTag(topic).accessibilityLabel("Topic \(topic)") }
            }
            .font(.footnote)
            .foregroundStyle(.secondary)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .onTapGesture(perform: open)
    }

    /// "latest by Heron, 5 min ago", with the name as a link to the chat.
    private func latest(_ last: MessageBoard.Last) -> AttributedString {
        let who = names.who(last.agent, stored: last.name)
        var name = AttributedString(who.called)
        name.link = who.chat.flatMap { PlaceLink.chat($0).url }
        return AttributedString("latest by ") + name + AttributedString(last.at == nil ? "" : ", " + MessageBoard.ago(last.at, now: now))
    }
}

struct OlderButton: View {
    let what: String
    let more: Bool
    let busy: Bool
    let error: String?
    let load: () async -> Void

    var body: some View {
        if more {
            VStack(alignment: .leading, spacing: 8) {
                if let error { Text("Couldn’t load older \(what). \(error)").font(.footnote).foregroundStyle(.secondary) }
                Button(busy ? "Loading Older \(what.capitalized)…" : error == nil ? "Show Older \(what.capitalized)" : "Try Again") { Task { await load() } }
                    .buttonStyle(.bordered)
                    .disabled(busy)
                    .accessibilityIdentifier("olderButton")
            }
        }
    }
}
