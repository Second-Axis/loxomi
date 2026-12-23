import Foundation
import Observation

/// One conversation: its live events (replayed from the last seen event on every reconnect),
/// pending sends, questions and approvals waiting in it.
@MainActor @Observable
final class ChatModel {
    let ref: ProjectRef
    let session: String
    let client: LMClient

    private(set) var entries: [Entry] = []
    private(set) var rows: [TimelineRow] = []
    private(set) var activityLine: String?
    var status: String = "Loading history"
    var live = false
    var detail: SessionDetail?
    var running = false
    var pending: [Pending] = []
    var notice: String?
    var stopping = false
    var acting = Set<String>()

    struct Pending: Identifiable, Hashable {
        var id: String   // request key
        var text: String
        var failed: String?
        /// The host took it and it waits for the agent (a steer into a running turn waits for a tool boundary).
        var accepted = false
        /// The host gave up on it (message.dropped). Sending it again needs a new request key.
        var dropped = false
        var sentAt = Date()
    }

    private var admission: Admission
    private var stream: Task<Void, Never>?
    private var poller: Task<Void, Never>?

    init(ref: ProjectRef, session: String, client: LMClient) {
        self.ref = ref
        self.session = session
        self.client = client
        admission = Admission(session: session)
    }

    func start() {
        if stream == nil { stream = Task { [weak self] in await self?.run() } }
        if poller == nil {
            poller = Task { [weak self] in
                while !Task.isCancelled {
                    await self?.refreshDetail()
                    try? await Task.sleep(for: .seconds(4))
                }
            }
        }
    }

    func stop() {
        stream?.cancel(); stream = nil
        poller?.cancel(); poller = nil
        live = false
    }

    /// Connects, replays from the cursor and follows live events; reconnects with backoff.
    private func run() async {
        var delay: Duration = .seconds(1)
        while !Task.isCancelled {
            status = entries.isEmpty ? "Loading history" : "Connecting"
            var batch: [Entry] = []
            do {
                for try await frame in client.events(ref, session: session, after: admission.after) {
                    if Task.isCancelled { break }
                    switch frame {
                    case .live:
                        flush(&batch)
                        live = true
                        status = "Live"
                        delay = .seconds(1)
                    case .error(let code):
                        status = code == "owner_revoked" ? "Owner access ended" : "Reconnecting"
                    default:
                        if let e = admission.admit(frame) {
                            batch.append(e)
                            // History arrives in a burst; live events show at once.
                            if live || batch.count >= 200 { flush(&batch) }
                        }
                    }
                }
            } catch is CancellationError { return }
            catch {
                notice = live ? nil : message(error)
            }
            flush(&batch)
            if Task.isCancelled { return }
            live = false
            status = "Reconnecting"
            try? await Task.sleep(for: delay)
            delay = min(delay * 2, .seconds(15))
        }
    }

    private func flush(_ batch: inout [Entry]) {
        guard !batch.isEmpty else { return }
        entries.append(contentsOf: batch)
        // A dropped send stays in the composer's pending list with the reason; anything else with
        // the send's key means it arrived.
        var delivered = Set<String>()
        for e in batch {
            if let drop = Timeline.dropped(e) {
                if let i = pending.firstIndex(where: { $0.id == drop.key }) { pending[i].failed = drop.text; pending[i].dropped = true }
            } else if let key = e.requestKey {
                delivered.insert(key)
            }
        }
        if !delivered.isEmpty { pending.removeAll { delivered.contains($0.id) && $0.failed == nil } }
        batch.removeAll()
        rows = Timeline.rows(entries)
        activityLine = Timeline.activity(entries)
    }

    func refreshDetail() async {
        do { detail = try await client.detail(ref, session: session) }
        catch is CancellationError {}
        catch { if detail == nil { notice = message(error) } }
    }

    /// Whether a turn is under way: the directory's running flag, or one this chat can see.
    func isRunning(directoryRunning: Bool) -> Bool { directoryRunning || activityLine != nil && !lastTurnEnded }
    private var lastTurnEnded: Bool {
        guard let last = entries.last(where: { $0.stream == "main" && ["turn.completed", "message.user", "tool.call", "message.thinking", "message.agent"].contains($0.kind) }) else { return true }
        return last.kind == "turn.completed"
    }

    func send(_ text: String) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let key = RequestKey.make()
        pending.append(Pending(id: key, text: trimmed))
        do {
            try await client.send(ref, session: session, text: trimmed, requestKey: key)
            if let i = pending.firstIndex(where: { $0.id == key }), pending[i].failed == nil { pending[i].accepted = true }
        } catch {
            if let i = pending.firstIndex(where: { $0.id == key }) { pending[i].failed = message(error) }
        }
    }

    func retry(_ p: Pending) async {
        guard let i = pending.firstIndex(where: { $0.id == p.id }) else { return }
        if pending[i].dropped {
            // The host settled that key as not delivered; this is a new send.
            pending.remove(at: i)
            await send(p.text)
            return
        }
        // Same key: if the first try did reach the host, it won't run twice.
        pending[i].failed = nil
        do {
            try await client.send(ref, session: session, text: p.text, requestKey: p.id)
            if let j = pending.firstIndex(where: { $0.id == p.id }), pending[j].failed == nil { pending[j].accepted = true }
        } catch { if let j = pending.firstIndex(where: { $0.id == p.id }) { pending[j].failed = message(error) } }
    }

    func discard(_ p: Pending) { pending.removeAll { $0.id == p.id } }

    func interrupt() async {
        stopping = true
        defer { stopping = false }
        do { try await client.stop(ref, session: session) }
        catch { notice = message(error) }
    }

    func resolve(_ approval: String, approved: Bool) async {
        acting.insert(approval)
        defer { acting.remove(approval) }
        do { try await client.resolve(ref, session: session, approval: approval, approved: approved) }
        catch let e as LMError where e.isSettled { notice = e.message }
        catch { notice = message(error) + " Check the request before trying again." }
        await refreshDetail()
    }

    func answer(_ question: String, _ text: String) async {
        acting.insert(question)
        defer { acting.remove(question) }
        do { try await client.answer(ref, session: session, question: question, answer: text) }
        catch { notice = message(error) }
        await refreshDetail()
    }

    /// Pending approvals of this session that can still be decided here.
    func openApproval(_ id: String) -> SessionApproval? { detail?.approvals.first { $0.id == id } }
    func openQuestion(_ id: String) -> Question? { detail?.questions.first { $0.id == id } }
}
