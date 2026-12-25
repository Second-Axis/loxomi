import Foundation
import Observation

/// Adding a person, or making a new code for one: the form, then what the host answered. The code is only here, in memory,
/// and goes when the sheet closes.
@MainActor @Observable
final class InviteFlow: Identifiable {
    /// The project's name, as the person will read it.
    let project: String
    /// The team's page, for a code that is entered there.
    let page: String?
    private let model: ProjectModel

    var email = ""
    var role = TeamRole.user
    /// What is wrong with the address, or what the host said.
    private(set) var problem: String?
    private(set) var sending = false
    /// Whom the answer is for, and the answer.
    private(set) var issued: (who: String, code: IssuedCode)?

    nonisolated static let badEmail = "Use their workspace email, such as name@example.com."

    init(model: ProjectModel, project: String, page: String?) {
        self.model = model; self.project = project; self.page = page
    }

    /// The sheet for a new code that the host has made already.
    init(model: ProjectModel, project: String, page: String?, who: String, code: IssuedCode) {
        self.model = model; self.project = project; self.page = page
        issued = (who, code)
    }

    var message: String? {
        guard let issued, let invite = issued.code.invite else { return nil }
        return Invite.message(project: project, email: issued.who, invite: invite)
    }

    /// Once, however often it is pressed.
    func add() async {
        guard !sending, issued == nil else { return }
        guard let who = TeamPeople.email(email) else { problem = Self.badEmail; return }
        problem = nil
        sending = true
        defer { sending = false }
        do { issued = (who, try await model.setMember(who, role: role)) }
        catch { problem = LM.message(error) }
    }
}
