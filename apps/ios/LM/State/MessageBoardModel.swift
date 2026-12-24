import Foundation
import Observation

/// A project's message board: its list of posts and the open threads. It is kept while the connection is open, so coming
/// back from a chat, or opening and closing a folding phone, finds the same place.
@MainActor @Observable
final class MessageBoardModel {
    /// Both screens read again this often, and only while they show.
    static let interval = Duration.seconds(5)

    struct Filter: Hashable { var sort = MessageBoard.Sort.new; var topic: String? }

    var filter = Filter() {
        didSet { if filter != oldValue { (pages, isLoaded, error, olderError, place) = (.init(), false, nil, nil, ScrollPlace()) } }
    }
    private(set) var pages = MessageBoard.Pages<MessageBoard.Post>()
    private(set) var topics: [MessageBoard.Topic] = []
    private(set) var isLoaded = false
    /// The host stopped answering for a board, as after going back to an older version.
    private(set) var unsupported = false
    /// Why the last read failed. The posts read before stay.
    private(set) var error: String?
    private(set) var olderError: String?
    private(set) var loadingOlder = false
    /// Where the reader is in the list.
    @ObservationIgnored private(set) var place = ScrollPlace()

    @ObservationIgnored let factory: String
    @ObservationIgnored private weak var project: ProjectModel?
    @ObservationIgnored private var threads: [Int: BoardThreadModel] = [:]
    @ObservationIgnored private var agentsRead = Date.distantPast
    @ObservationIgnored private var unknown = Set<String>()

    init(project: ProjectModel, factory: String) {
        self.project = project
        self.factory = factory
    }

    func thread(_ post: Int) -> BoardThreadModel {
        if let t = threads[post] { return t }
        let t = BoardThreadModel(post: post, board: self)
        threads[post] = t
        return t
    }

    /// Keeps the list current until the screen goes away.
    func follow() async {
        while !Task.isCancelled {
            await refresh()
            try? await Task.sleep(for: Self.interval)
        }
    }

    func refresh() async {
        guard let project else { return }
        let asked = filter
        do {
            let answer = try await project.client.posts(project.ref, factory: factory, sort: asked.sort, topic: asked.topic, before: nil, limit: nil)
            guard case .found(let feed) = answer else { unsupported = true; return }
            await meet(feed.posts.flatMap { [$0.item.agent] + ($0.last.map { [$0.agent] } ?? []) })
            guard asked == filter else { return }
            pages.refresh(feed.posts, next: feed.next, after: MessageBoard.follows(asked.sort))
            topics = feed.topics
            (isLoaded, unsupported, error) = (true, false, nil)
        } catch is CancellationError {
        } catch { if asked == filter { self.error = message(error) } }
    }

    func loadOlder() async {
        guard let project, let before = pages.next, !loadingOlder else { return }
        let asked = filter
        loadingOlder = true
        defer { loadingOlder = false }
        do {
            let answer = try await project.client.posts(project.ref, factory: factory, sort: asked.sort, topic: asked.topic, before: before, limit: nil)
            guard asked == filter, case .found(let feed) = answer else { return }
            pages.append(feed.posts, next: feed.next, before: before)
            olderError = nil
        } catch is CancellationError {
        } catch { if asked == filter { olderError = message(error) } }
    }

    fileprivate func read(_ post: Int, before: String? = nil) async throws -> MessageBoard.Answer<MessageBoard.Thread> {
        guard let project else { return .unsupported }
        return try await project.client.thread(project.ref, factory: factory, post: post, before: before)
    }

    /// Reads the project's agents again before someone who isn't in the list shows, so a new agent isn't called retired.
    /// Once a minute is enough for the jobs beside the names. The project's own screen reads them too, but not under this one.
    fileprivate func meet(_ agents: [String]) async {
        guard let project else { return }
        let listed = Set((project.directory?.workers ?? []).map(\.name))
        let new = Set(agents).subtracting(listed).subtracting(unknown)
        guard !new.isEmpty || Date.now.timeIntervalSince(agentsRead) > 60 else { return }
        await project.refreshDirectory()
        guard project.directoryError == nil else { return }
        agentsRead = .now
        unknown.formUnion(new)
    }
}

/// One open post with its comments.
@MainActor @Observable
final class BoardThreadModel: Identifiable {
    enum State { case loading, open, gone, unsupported }

    let id: Int
    private(set) var state = State.loading
    private(set) var post: MessageBoard.Post?
    private(set) var pages = MessageBoard.Pages<MessageBoard.Comment>()
    private(set) var lines: [MessageBoard.Line] = []
    private(set) var error: String?
    private(set) var olderError: String?
    private(set) var loadingOlder = false
    /// The long comments that are shown in full.
    var opened = Set<Int>()
    /// Where the reader is.
    @ObservationIgnored let place = ScrollPlace()
    @ObservationIgnored private weak var board: MessageBoardModel?

    init(post: Int, board: MessageBoardModel) {
        id = post
        self.board = board
    }

    func follow() async {
        while !Task.isCancelled {
            await refresh()
            try? await Task.sleep(for: MessageBoardModel.interval)
        }
    }

    func refresh() async {
        guard let board else { return }
        do {
            switch try await board.read(id) {
            case .found(let thread):
                await board.meet([thread.post.item.agent] + thread.comments.map(\.item.agent))
                state = thread.post.deleted ? .gone : .open
                post = thread.post
                pages.refresh(thread.comments, next: thread.next, after: MessageBoard.isEarlier)
                show()
            case .gone: state = .gone
            case .unsupported: state = .unsupported
            }
            error = nil
        } catch is CancellationError {
        } catch { self.error = message(error) }
    }

    func loadOlder() async {
        guard let board, let before = pages.next, !loadingOlder else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        do {
            guard case .found(let thread) = try await board.read(id, before: before) else { return }
            pages.append(thread.comments, next: thread.next, before: before)
            show()
            olderError = nil
        } catch is CancellationError {
        } catch { olderError = message(error) }
    }

    private func show() {
        let new = MessageBoard.lines(pages.rows)
        if new != lines { lines = new }
    }
}
