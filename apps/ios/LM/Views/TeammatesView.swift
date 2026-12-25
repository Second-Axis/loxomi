import SwiftUI

/// Settings › Teammates for one project's Factory: Capacity, everyone in it, and for the owner and admins adding a person,
/// new sign-in codes, roles and removing. A member sees the list. The host decides who may do what.
struct TeammatesView: View {
    let model: ProjectModel
    @Environment(AppModel.self) private var app
    @State private var saving: Capacity?
    @State private var problem: String?

    var body: some View {
        Form {
            switch model.team {
            case nil:
                if let error = model.teamError {
                    Label(error, systemImage: "wifi.exclamationmark").foregroundStyle(.red)
                } else {
                    HStack { ProgressView(); Text("Loading teammates…").foregroundStyle(.secondary) }
                }
            case .unauthorized(let text):
                ContentUnavailableView("No Access to This Factory", systemImage: "person.crop.circle.badge.exclamationmark", description: Text(text))
            case .unsupported(let text):
                ContentUnavailableView("Team Settings Aren't Available", systemImage: "person.crop.circle.badge.exclamationmark", description: Text(text))
            case .ok(_, _, nil):
                ContentUnavailableView("Team Settings Aren't Available", systemImage: "person.crop.circle.badge.exclamationmark",
                                       description: Text(TeamAnswer.unsupportedText))
            case .ok(_, let accounts, let people?):
                if let error = problem ?? model.teamError {
                    Section {
                        Label(error, systemImage: problem == nil ? "wifi.exclamationmark" : "exclamationmark.triangle.fill").foregroundStyle(.red)
                            .accessibilityIdentifier("teamProblem")
                    } footer: {
                        if problem == nil { Text("Showing the last list this device received.") }
                    }
                }
                capacity(people)
                list(people, accounts: accounts)
            }
        }
        .navigationTitle("Teammates")
        .refreshable { await model.refreshTeam() }
        .task { await model.followTeam() }
    }

    private func capacity(_ people: TeamPeople) -> some View {
        let shown = saving ?? people.capacity.shown
        return Section {
            if people.role == .owner {
                // Only a choice writes. A stored "pooled" shown as Personal is left as it is.
                Picker("How team jobs get capacity", selection: Binding { shown } set: { choose($0, now: shown) }) {
                    ForEach(Capacity.choices, id: \.self) { ChoiceLabel(title: $0.label, detail: $0.detail).tag($0) }
                }
                .pickerStyle(.inline)
                .labelsHidden()
                .disabled(saving != nil)
                .accessibilityIdentifier("capacity")
            } else {
                ChoiceLabel(title: shown.label, detail: shown.detail)
            }
        } header: {
            Text("Capacity")
        } footer: {
            if people.role == .owner {
                Text(people.capacity == .pooled ? Capacity.pooledNote : "How team jobs get capacity.")
            } else {
                Text((people.capacity == .pooled ? Capacity.pooledNote + " " : "") + "Only the owner can change this.")
            }
        }
    }

    private func choose(_ capacity: Capacity, now: Capacity) {
        guard capacity != now, saving == nil else { return }
        saving = capacity
        Task {
            do { try await model.setCapacity(capacity); problem = nil } catch { problem = message(error) }
            saving = nil
        }
    }

    private func list(_ people: TeamPeople, accounts: [ConnectedAccount]?) -> some View {
        Section {
            ForEach(people.members) { m in
                let row = TeammateRow(name: people.name(m), line: people.line(m, accounts: accounts))
                Group {
                    if people.canEdit(m) { NavigationLink(value: AppModel.Step.teammate(m.principal)) { row } } else { row }
                }
                .accessibilityIdentifier("teammate-\(m.member)")
            }
            if people.canManage {
                Button {
                    model.invite = InviteFlow(model: model, project: app.projectName(model.ref), page: app.page)
                } label: {
                    Label("Add Teammate", systemImage: "person.badge.plus")
                }
                .accessibilityIdentifier("addTeammate")
            }
        } header: {
            Text("Teammates (\(people.active))")
        }
    }
}

private struct TeammateRow: View {
    let name: String
    let line: String
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(name)
            Text(line).font(.footnote).foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }
}

/// A choice with what it means under it.
private struct ChoiceLabel: View {
    let title: String
    let detail: String
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
            Text(detail).font(.footnote).foregroundStyle(.secondary)
        }
    }
}

/// The Member and Admin choices.
private struct RolePicker: View {
    @Binding var role: TeamRole
    var body: some View {
        Picker("Role", selection: $role) {
            ForEach(TeamRole.choices, id: \.self) { ChoiceLabel(title: $0.label, detail: $0.purpose).tag($0) }
        }
        .pickerStyle(.inline)
        .labelsHidden()
        .accessibilityIdentifier("role")
    }
}

/// One person: their role, a new sign-in code, their accounts, and removing them.
struct TeammateView: View {
    let model: ProjectModel
    let principal: String
    @Environment(AppModel.self) private var app
    @State private var saving: TeamRole?
    @State private var working = false
    @State private var problem: String?
    @State private var confirmCode = false
    @State private var confirmRemove = false

    var body: some View {
        Group {
            if let people = model.people, let m = people.members.first(where: { $0.principal == principal }) {
                form(people, m)
            } else {
                ContentUnavailableView("Not on This Team", systemImage: "person.crop.circle.badge.xmark")
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .task { await model.followTeam() }
    }

    private func form(_ people: TeamPeople, _ m: Teammate) -> some View {
        let name = people.name(m), busy = working || saving != nil
        return Form {
            Section {
                TeammateRow(name: name, line: people.line(m, accounts: accounts))
            }
            if let problem {
                Section { Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red).accessibilityIdentifier("teamProblem") }
            }
            if people.canEdit(m) {
                Section("Role") {
                    RolePicker(role: Binding { saving ?? m.role } set: { change(m, to: $0) })
                        .disabled(busy)
                }
                Section {
                    Button("New Sign-In Code", systemImage: "key") { confirmCode = true }
                        .accessibilityIdentifier("newSigninCode")
                        .confirmationDialog("Issue a new sign-in code for \(name)?", isPresented: $confirmCode, titleVisibility: .visible) {
                            Button("Issue Code") { newCode(m) }
                        } message: {
                            Text("Use this if \(name) lost their code or needs to sign in again. Any unused earlier code stops working. Their current sign-ins are unchanged.")
                        }
                    Button("Remove", systemImage: "person.badge.minus", role: .destructive) { confirmRemove = true }
                        .foregroundStyle(.red)
                        .accessibilityIdentifier("removeTeammate")
                        .confirmationDialog("Remove \(name)?", isPresented: $confirmRemove, titleVisibility: .visible) {
                            Button("Remove Teammate", role: .destructive) { remove(m) }
                        } message: {
                            Text("Their enrollment is revoked and their accounts stop running jobs in this Factory right away. Any Claude login they connected is deleted from the Mac that runs it.")
                        }
                }
                .disabled(busy)
            }
            let theirs = (accounts ?? []).filter { $0.holder == principal }
            if !theirs.isEmpty {
                Section("Accounts") { ForEach(theirs) { AccountRow(account: $0, stalled: model.teamStalled) } }
            }
        }
        .navigationTitle(name)
        .overlay { if working { ProgressView().controlSize(.large) } }
    }

    private var accounts: [ConnectedAccount]? { if case .ok(_, let accounts, _) = model.team { accounts } else { nil } }

    private func change(_ m: Teammate, to role: TeamRole) {
        guard role != m.role, saving == nil else { return }
        saving = role
        Task {
            do { _ = try await model.setMember(m.member, role: role); problem = nil } catch { problem = message(error) }
            saving = nil
        }
    }

    private func newCode(_ m: Teammate) {
        run {
            let code = try await model.setMember(m.member, role: m.role, newCode: true)
            model.invite = InviteFlow(model: model, project: app.projectName(model.ref), page: app.page, who: m.member, code: code)
        }
    }

    private func remove(_ m: Teammate) {
        run {
            try await model.removeMember(m.member)
            if app.path.last == .teammate(principal) { app.path.removeLast() }
        }
    }

    private func run(_ work: @escaping @MainActor () async throws -> Void) {
        guard !working else { return }
        working = true
        Task {
            do { try await work(); problem = nil } catch { problem = message(error) }
            working = false
        }
    }
}

/// Add Teammate, and then what to send the person. A new sign-in code starts with the second part.
struct InviteSheet: View {
    @Bindable var flow: InviteFlow
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @Environment(\.dynamicTypeSize) private var textSize
    @FocusState private var typing: Bool
    @State private var copied = false

    var body: some View {
        // Each part has its own bar. A folding iPhone's bar goes away while the form scrolls, and Done would stay away with it.
        Group {
            if let issued = flow.issued {
                NavigationStack { result(issued.who, issued.code).navigationBarTitleDisplayMode(.inline) }
            } else {
                NavigationStack { form.navigationBarTitleDisplayMode(.inline) }
            }
        }
        // A swipe never closes the sheet with a code that nobody can see again, or while the host makes one.
        .interactiveDismissDisabled(flow.issued != nil || flow.sending)
    }

    // MARK: Who

    private var form: some View {
        Form {
            Section {
                TextField("Workspace email", text: $flow.email, prompt: Text("name@example.com"))
                    .keyboardType(.emailAddress)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.done)
                    .focused($typing)
                    .accessibilityIdentifier("teammateEmail")
            } header: {
                Text("Workspace email")
            } footer: {
                if let problem = flow.problem {
                    Label(problem, systemImage: "exclamationmark.circle").foregroundStyle(.red).accessibilityIdentifier("inviteProblem")
                } else {
                    Text("The Google Workspace account they'll sign in with.")
                }
            }
            Section("Role") { RolePicker(role: $flow.role) }
            // The button stands under the warning, so nobody adds a person without passing it.
            Section {
                Label {
                    Text("Their agents work in this project on the Mac that runs it. They can read and change every file in it, also files Git ignores, such as .env. Code they change runs on that Mac as soon as someone runs it. Their jobs can also read keys that other programs there keep in their environment. Add only people you would trust with this.")
                } icon: {
                    Image(systemName: "exclamationmark.triangle").foregroundStyle(.orange)
                }
                .font(.subheadline)
                .accessibilityIdentifier("teammateReach")
                Button {
                    typing = false
                    Task { await flow.add() }
                } label: {
                    HStack {
                        Text(flow.sending ? "Adding…" : "Add Teammate")
                        if flow.sending { Spacer(); ProgressView() }
                    }
                }
                .disabled(flow.sending || flow.email.trimmingCharacters(in: .whitespaces).isEmpty)
                .accessibilityIdentifier("confirmAddTeammate")
            }
        }
        .disabled(flow.sending)
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle("Add a Teammate to \(flow.project)")
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(flow.sending) }
        }
        .onAppear { typing = true }
    }

    // MARK: What to send them

    private func result(_ who: String, _ code: IssuedCode) -> some View {
        Form {
            // Share and Copy come before the message, which is longer than a small screen.
            if let message = flow.message {
                Section {
                    send(to: unhyphenated(who)).accessibilityLabel(send(to: who))
                    ShareLink(item: message) { Label("Share", systemImage: "square.and.arrow.up") }
                        .accessibilityIdentifier("shareInvite")
                    copy(message)
                } footer: {
                    Text("The code works once and is shown only now, only to you. If it's lost, choose New Sign-In Code. That replaces an unused earlier one.")
                }
                Section { secret(message).accessibilityIdentifier("inviteMessage") }
            } else if let token = code.token {
                let missing = InviteProblem.missing(code.problem, who)
                Section { Text(unhyphenated(missing)).accessibilityLabel(missing).accessibilityIdentifier("inviteMissing") }
                Section {
                    Text(InviteProblem.goodFor(code.problem, page: flow.page))
                    copy(token)
                } footer: {
                    Text("The code is shown only now, only to you. If it's lost, choose New Sign-In Code. That replaces an unused earlier one.")
                }
                Section { secret(token).font(.body.monospaced()).accessibilityIdentifier("enrollmentCode") }
            } else {
                Section { Text("\(who) was already enrolled, so their role was updated. No new code was issued.") }
            }
        }
        .navigationTitle(who)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("Done") { dismiss() }.accessibilityIdentifier("inviteDone")
            }
        }
    }

    /// iOS keeps a picture of the open app for the app switcher on disk. The code is not in it.
    private func secret(_ text: String) -> some View {
        let shown = phase == .active ? text : "Hidden while LM is in the background."
        return Text(unhyphenated(shown))
            .accessibilityLabel(shown)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func send(to who: String) -> Text {
        Text("Send this message to **\(who)** yourself, and only to them. It says where to get LM for Mac and has their code. LM doesn't send it.")
    }

    /// iOS puts a hyphen where a long word breaks, and a reader would take it for a part of the code or the address.
    private func unhyphenated(_ text: String) -> String {
        let long = textSize.isAccessibilitySize ? /\S{12,}/ : /\S{40,}/
        return text.replacing(long) { $0.output.map(String.init).joined(separator: "\u{200B}") }
    }

    private func copy(_ text: String) -> some View {
        Button {
            UIPasteboard.general.string = text
            copied = true
            Task { try? await Task.sleep(for: .seconds(2)); copied = false }
        } label: {
            Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
        }
        .accessibilityIdentifier("copyInvite")
    }
}
