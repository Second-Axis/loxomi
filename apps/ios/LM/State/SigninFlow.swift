import Foundation
import Observation

/// The four calls one sign-in makes. The app's clients answer them; tests pass a fake.
protocol SigninAPI: Sendable {
    func start(label: String) async throws -> ClaudeSignin
    func status(id: String) async throws -> ClaudeSignin
    func code(id: String, code: String) async throws -> ClaudeSignin
    func cancel(id: String) async throws -> ClaudeSignin
}

/// A project's Factory on the open connection, direct or through the relay.
struct ClientSigninAPI: SigninAPI {
    let client: LMClient
    let project: ProjectRef
    let factory: String

    func start(label: String) async throws -> ClaudeSignin { try await client.signinStart(project, factory: factory, label: label) }
    func status(id: String) async throws -> ClaudeSignin { try await client.signinStatus(project, factory: factory, id: id) }
    func code(id: String, code: String) async throws -> ClaudeSignin { try await client.signinCode(project, factory: factory, id: id, code: code) }
    func cancel(id: String) async throws -> ClaudeSignin { try await client.signinCancel(project, factory: factory, id: id) }
}

/// One Sign in with Claude, from naming the account to signed in, failed or cancelled. It follows the web dialog
/// (apps/factory-ui/app/usage-signin-dialog.tsx):
///   naming -> starting -> waiting -> signedIn | ended (failed, cancelled) | unavailable
/// While it waits it asks for progress every 2 s. Only replies for the sign-in it waits on count, and a final state
/// ends the wait. A pasted code leaves the field as it is sent and is never kept. Closing while it waits cancels the
/// sign-in on the host, so it can't finish later or hold the host's one sign-in slot.
@MainActor @Observable
final class SigninFlow: Identifiable {
    enum Phase: Equatable {
        case naming
        case starting
        case waiting(ClaudeSignin)
        case signedIn(ClaudeSignin)
        /// Failed or cancelled. text: what to say (the host's sentence when it no longer knows the sign-in).
        case ended(ClaudeSignin, text: String)
        /// This host or connection can't run the sign-in: its sentence.
        case unavailable(String)
    }

    private(set) var phase: Phase = .naming
    var label = ""
    var code = ""
    private(set) var labelError: String?
    private(set) var codeError: String?
    /// From the owner's last action (start, submit, cancel). Kept until the next one.
    private(set) var error: String?
    /// From the last progress read. Cleared by the next read that gets an answer.
    private(set) var pollError: String?
    private(set) var sending = false
    private(set) var cancelling = false
    /// When the host stops the sign-in (10 minutes after it started).
    private(set) var deadline: Date?

    nonisolated let id = UUID()
    private let api: SigninAPI
    private let pollInterval: TimeInterval
    private let now: () -> Date
    private let onSignedIn: (ClaudeSignin) -> Void
    private let onUnavailable: (String) -> Void
    /// The sign-in this flow waits on. Replies for anything else are dropped.
    private var active: String?
    private var closed = false
    private var lastPoll = Date.distantPast

    init(api: SigninAPI, pollInterval: TimeInterval = SigninRules.pollInterval, now: @escaping () -> Date = Date.init,
         onSignedIn: @escaping (ClaudeSignin) -> Void = { _ in }, onUnavailable: @escaping (String) -> Void = { _ in }) {
        self.api = api
        self.pollInterval = pollInterval
        self.now = now
        self.onSignedIn = onSignedIn
        self.onUnavailable = onUnavailable
    }

    var waitingID: String? { if case .waiting(let s) = phase { return s.id }; return nil }
    /// Starting or waiting: leaving now would lose (or cancel) the sign-in.
    var isBusy: Bool { phase == .starting || waitingID != nil }
    var shownError: String? { error ?? pollError }
    /// Failed, cancelled or unavailable: only Close or Try Again is left.
    var isFinal: Bool {
        switch phase {
        case .ended, .unavailable: true
        default: false
        }
    }

    private static func transient(_ e: LMError) -> Bool { e.status == 0 || e.status >= 500 || e.status == 429 }
    private static func unsupported(_ e: LMError) -> Bool { e.status == 409 && e.code == "unsupported" }

    // MARK: Steps

    func start() async {
        guard phase == .naming else { return }
        guard let name = SigninRules.label(label) else { labelError = SigninRules.labelHelp; return }
        labelError = nil; error = nil; pollError = nil
        phase = .starting
        do {
            let next = try await api.start(label: name)
            // Closed while starting: don't leave a sign-in waiting on the host.
            if closed { if next.state == .waiting { cancelOnHost(next.id) }; return }
            active = next.id
            lastPoll = now()
            if next.state == .waiting { deadline = now().addingTimeInterval(SigninRules.ttl) }
            apply(next)
        } catch let e as LMError {
            guard !closed else { return }
            if e.status == 404 || Self.unsupported(e) { return cannotRun(e.message) }
            if OpsClient.unknownOp(e) { return cannotRun(e.status == 403 ? SigninRules.remoteUnavailable : e.message) }
            phase = .naming
            if e.status == 400 && e.code == "invalid" { labelError = e.message } else { error = e.message }
        } catch {
            guard !closed else { return }
            phase = .naming
            self.error = LMError.offline.message
        }
    }

    func submitCode() async {
        guard let id = active, waitingID == id, !sending else { return }
        guard let pasted = SigninRules.code(code) else { codeError = SigninRules.codeHelp; return }
        // Out of the field before it goes anywhere: the field is empty from here on, whatever the host answers.
        code = ""
        codeError = nil; error = nil
        sending = true
        defer { sending = false }
        do { apply(try await api.code(id: id, code: pasted)) }
        catch let e as LMError {
            guard !closed, active == id else { return }
            if Self.unsupported(e) {
                // The sign-in can't continue here: stop waiting and free the host's one sign-in slot.
                active = nil
                cancelOnHost(id)
                cannotRun(e.message)
            } else if e.status == 400 && e.code == "invalid" {
                codeError = e.message
            } else if e.status == 409 && e.code == "conflict" {
                // Not waiting for a code any more: say the host's sentence, then show what the host reports now.
                error = e.message
                await readStatus(id)
            } else {
                error = e.message + (Self.transient(e) ? SigninRules.stillWaiting : "")
            }
        } catch {
            guard !closed, active == id else { return }
            self.error = LMError.offline.message + SigninRules.stillWaiting
        }
    }

    func cancel() async {
        guard let id = active, !cancelling else { return }
        cancelling = true
        error = nil
        defer { cancelling = false }
        do { apply(try await api.cancel(id: id)) }
        catch let e as LMError {
            guard !closed, active == id else { return }
            error = e.message + (Self.transient(e) ? SigninRules.stillWaiting : "")
            // No longer waiting (it finished or ended meanwhile): show what the host reports now.
            if e.status == 409 { await readStatus(id) }
        } catch {
            guard !closed, active == id else { return }
            self.error = LMError.offline.message + SigninRules.stillWaiting
        }
    }

    /// Asks for progress every 2 s while this flow waits. Run it in the sheet's task: it ends when the sheet goes.
    func watch() async {
        while let id = waitingID, !Task.isCancelled {
            let wait = pollInterval - now().timeIntervalSince(lastPoll)
            if wait > 0 { try? await Task.sleep(for: .seconds(wait)) }
            guard !Task.isCancelled, active == id, waitingID == id else { return }
            await readStatus(id)
        }
    }

    /// Back in the app (from Claude's page): ask at once rather than at the next tick.
    func refreshNow() async {
        guard let id = waitingID, active == id, now().timeIntervalSince(lastPoll) >= 0.5 else { return }
        await readStatus(id)
    }

    /// One progress read for the sign-in this flow waits on.
    func readStatus(_ id: String) async {
        lastPoll = now()
        do {
            let next = try await api.status(id: id)
            guard !closed, active == id else { return }
            pollError = nil
            apply(next)
        } catch let e as LMError {
            guard !closed, active == id else { return }
            if e.status == 404 {
                // The host no longer knows this sign-in (it restarted, or the id is gone): the wait is over.
                active = nil
                if case .waiting(var s) = phase {
                    s.state = .failed
                    s.url = nil
                    phase = .ended(s, text: e.message)
                }
            } else {
                pollError = e.message + (Self.transient(e) ? SigninRules.stillWaiting : "")
            }
        } catch {
            guard !closed, active == id, !(error is CancellationError) else { return }
            pollError = LMError.offline.message + SigninRules.stillWaiting
        }
    }

    /// One reply, for the sign-in this flow waits on. A final state ends the wait, so later replies are dropped.
    func apply(_ next: ClaudeSignin) {
        guard !closed, active == next.id else { return }
        switch next.state {
        case .waiting:
            phase = .waiting(next)
        case .signedIn:
            active = nil
            error = nil; pollError = nil
            phase = .signedIn(next)
            onSignedIn(next)
        case .failed, .cancelled:
            active = nil
            error = nil; pollError = nil
            phase = .ended(next, text: SigninRules.endedText(next))
        }
    }

    /// From an ended sign-in back to the name, which is kept.
    func tryAgain() {
        guard case .ended = phase else { return }
        phase = .naming
        error = nil; pollError = nil; codeError = nil; labelError = nil
        code = ""
        deadline = nil
    }

    /// The sheet is going. A sign-in that still waits is cancelled on the host.
    func close() {
        let id = active
        active = nil
        closed = true
        code = ""
        if let id { cancelOnHost(id) }
    }

    private func cannotRun(_ text: String) {
        error = nil; pollError = nil
        phase = .unavailable(text)
        onUnavailable(text)
    }

    private func cancelOnHost(_ id: String) {
        let api = api
        Task.detached { _ = try? await api.cancel(id: id) }
    }
}
