import Foundation
import Observation
import UIKit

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
    /// The host doesn't open this chat to this person, in its words. Nothing more is asked for.
    private(set) var closed: String?
    var stopping = false
    var acting = Set<String>()
    /// The images in the composer. They stay when the chat is left and opened again.
    let draft = ImageDraft()

    struct Pending: Identifiable, Hashable {
        var id: String   // request key
        var text: String
        /// Kept until the message arrives, so a retry sends the same bytes under the same key.
        var images: [OutgoingImage] = []
        var previews: [UIImage?] = []
        /// How much of the images is uploaded, 0 to 1.
        var uploaded: Double?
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
    private var screens = 0

    init(ref: ProjectRef, session: String, client: LMClient) {
        self.ref = ref
        self.session = session
        self.client = client
        admission = Admission(session: session)
    }

    /// Follows the chat for as long as the screen's own task runs. SwiftUI can take a screen away after the one that
    /// replaces it has begun, so the last one stops it, not whichever goes.
    func follow() async {
        screens += 1
        defer {
            screens -= 1
            if screens == 0 { stop() }
        }
        start()
        while !Task.isCancelled { try? await Task.sleep(for: .seconds(3600)) }
    }

    private func start() {
        guard closed == nil else { return }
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
            catch let e as LMError where e.isOwnersChat { return close(e.message) }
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
        // Also one whose answer was lost: the message is there, so nothing is left to retry.
        if !delivered.isEmpty { pending.removeAll { delivered.contains($0.id) && !$0.dropped } }
        batch.removeAll()
        rows = Timeline.rows(entries)
        activityLine = Timeline.activity(entries)
    }

    func refreshDetail() async {
        do { detail = try await client.detail(ref, session: session) }
        catch is CancellationError {}
        catch let e as LMError where e.isOwnersChat { close(e.message) }
        catch { if detail == nil { notice = message(error) } }
    }

    private func close(_ reason: String) {
        closed = reason
        notice = nil
        entries = []
        rows = []
        activityLine = nil
        pending = []
        status = "Closed"
        stop()
    }

    /// Whether a turn is under way: the directory's running flag, or one this chat can see.
    func isRunning(directoryRunning: Bool) -> Bool { directoryRunning || activityLine != nil && !lastTurnEnded }
    private var lastTurnEnded: Bool {
        guard let last = entries.last(where: { $0.stream == "main" && ["turn.completed", "message.user", "tool.call", "message.thinking", "message.agent"].contains($0.kind) }) else { return true }
        return last.kind == "turn.completed"
    }

    var limits: ImageLimits { detail?.images ?? ImageLimits() }

    /// Why the composer can't send yet, in words, or nil.
    func hold(_ text: String) -> String? {
        if draft.isEmpty { return nil }
        if let problem = draft.problem { return problem }
        guard text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, let detail, !detail.images.alone else { return nil }
        return Self.needsText
    }
    static let needsText = "Add a few words to send with the images. This version of LM doesn't take images alone."

    /// Whether Send has something to send now.
    func canSend(_ text: String) -> Bool {
        if draft.isEmpty { return !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        return !draft.isLoading && hold(text) == nil && (detail != nil || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }

    /// Sends the text with the composer's images.
    func send(_ text: String) async {
        let images = draft.ready
        draft.clear()
        await send(text, images: images.map(\.image), previews: images.map(\.preview))
    }

    private func send(_ text: String, images: [OutgoingImage], previews: [UIImage?]) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !images.isEmpty else { return }
        let key = RequestKey.make()
        if !images.isEmpty { SentImages.note(key, count: images.count); sent[key] = images.count }
        pending.append(Pending(id: key, text: trimmed, images: images, previews: previews))
        await deliver(key)
    }

    private func change(_ key: String, _ update: (inout Pending) -> Void) {
        if let i = pending.firstIndex(where: { $0.id == key }) { update(&pending[i]) }
    }

    private func deliver(_ key: String) async {
        guard let p = pending.first(where: { $0.id == key }) else { return }
        change(key) { $0.failed = nil; $0.uploaded = p.images.isEmpty ? nil : 0 }
        do {
            try await client.send(ref, session: session, text: p.text, images: p.images, requestKey: key) { [weak self] part in
                Task { @MainActor in self?.change(key) { if $0.uploaded != nil { $0.uploaded = max($0.uploaded ?? 0, part) } } }
            }
            change(key) { if $0.failed == nil { $0.accepted = true }; $0.uploaded = nil }
        } catch {
            // The host's image queue is full for a moment. It took nothing.
            let busy = (error as? LMError)?.status == 429 && !p.images.isEmpty
            change(key) { $0.failed = busy ? "Too many images are waiting. Retry in a moment." : message(error); $0.uploaded = nil }
        }
    }

    func retry(_ p: Pending) async {
        guard let now = pending.first(where: { $0.id == p.id }), now.failed != nil else { return }
        if now.dropped {
            // The host settled that key as not delivered; this is a new send.
            discard(now)
            await send(now.text, images: now.images, previews: now.previews)
            return
        }
        // Same key: if the first try did reach the host, it won't run twice.
        await deliver(p.id)
    }

    // MARK: Images in the history

    /// Pictures already read, for every chat. The system empties it when memory is short.
    private static let pictures: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.totalCostLimit = 150_000_000
        return cache
    }()

    /// What a message shows of its images: the host's list, or one empty entry for each image this phone sent that the host didn't list.
    func images(of e: Entry) -> [ImageRef] {
        if !e.images.isEmpty { return e.images }
        return e.requestKey.flatMap { sent[$0] }.map { Array(repeating: ImageRef(id: nil), count: min($0, 16)) } ?? []
    }
    private var sent: [String: Int] = SentImages.counts()

    /// A sent image, or nil when the host doesn't have it.
    func picture(_ id: String) async throws -> UIImage? {
        let key = (session + "/" + id) as NSString
        if let held = Self.pictures.object(forKey: key) { return held }
        guard let data = try await client.image(ref, session: session, id: id) else { return nil }
        let image = await Task.detached(priority: .userInitiated) { UIImage(data: data)?.preparingForDisplay() }.value
        if let image { Self.pictures.setObject(image, forKey: key, cost: Int(image.size.width * image.size.height * 4)) }
        return image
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
