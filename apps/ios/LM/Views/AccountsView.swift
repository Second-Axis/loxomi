import SwiftUI

/// Settings › Accounts for one project's Factory: the accounts the Mac lists, by provider, with the plan usage its host
/// keeps. The owner adds a Claude account with Sign in with Claude when the team answer offers it (canAdd.usageSignin).
/// Accounts are deleted on the Mac.
struct AccountsView: View {
    let model: ProjectModel
    @State private var flow: SigninFlow?

    var body: some View {
        Form {
            switch model.team {
            case nil:
                if let error = model.teamError {
                    Label(error, systemImage: "wifi.exclamationmark").foregroundStyle(.red)
                } else {
                    HStack { ProgressView(); Text("Loading accounts…").foregroundStyle(.secondary) }
                }
            case .unauthorized(let text):
                ContentUnavailableView("No Access to This Factory", systemImage: "person.crop.circle.badge.exclamationmark", description: Text(text))
            case .unsupported(let text):
                ContentUnavailableView("Team Settings Aren't Available", systemImage: "person.crop.circle.badge.exclamationmark", description: Text(text))
            case .ok(let canSignIn, let accounts):
                if let error = model.teamError {
                    Section {
                        Label(error, systemImage: "wifi.exclamationmark").foregroundStyle(.red)
                    } footer: {
                        Text("Showing the last accounts this device received.")
                    }
                }
                if let accounts {
                    ForEach(AccountGroup.groups(accounts)) { AccountSection(group: $0, stalled: model.teamStalled) }
                } else {
                    Section { Text(AccountText.unreported).foregroundStyle(.secondary) }
                }
                signIn(offered: canSignIn)
            }
        }
        .navigationTitle("Accounts")
        .refreshable { await model.refreshTeam() }
        .task { await model.followTeam() }
        .sheet(item: $flow) { flow in
            SigninSheet(flow: flow)
        }
    }

    private func signIn(offered: Bool) -> some View {
        Section {
            if offered && model.signinUnavailable == nil {
                Button {
                    flow = model.signinFlow()
                } label: {
                    Label("Sign in with Claude", systemImage: "person.crop.circle.badge.plus")
                }
                .accessibilityIdentifier("signInWithClaude")
            } else {
                Label(model.signinUnavailable ?? "LM on this Mac can't add Claude sign-ins. Update LM on your Mac.",
                      systemImage: "info.circle")
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("signinNotOffered")
            }
        } footer: {
            Text("Sign in once per Claude account. Agents on your Mac and on your SSH machines use it.")
        }
    }
}

/// One provider's accounts.
private struct AccountSection: View {
    let group: AccountGroup
    let stalled: Bool

    var body: some View {
        Section {
            if group.accounts.isEmpty {
                Text(group.emptyText)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("no-accounts-\(group.provider)")
            }
            ForEach(group.accounts) { AccountRow(account: $0, stalled: stalled) }
        } header: {
            Text(group.title)
        } footer: {
            if let note = group.note { Text(note) }
        }
    }
}

/// One account: its name and status, then each plan window with what is left and when it resets.
private struct AccountRow: View {
    let account: ConnectedAccount
    let stalled: Bool
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        // Ages and resets are read against the clock, so they move on between refreshes.
        TimelineView(.periodic(from: .now, by: 30)) { timeline in
            content(AccountUsage(account, now: timeline.date, stalled: stalled), now: timeline.date)
        }
    }

    private func content(_ usage: AccountUsage, now: Date) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                pair {
                    Text(account.label).font(.headline)
                } trailing: {
                    Text(account.statusText)
                        .font(.subheadline)
                        .foregroundStyle(account.connected ? AnyShapeStyle(.secondary) : AnyShapeStyle(.red))
                }
                ForEach([account.holderText, usage.statement, usage.note].compactMap { $0 }, id: \.self) { line in
                    Text(line).font(.footnote).foregroundStyle(.secondary)
                }
            }
            .accessibilityElement(children: .combine)
            if let empty = usage.empty {
                Text(empty).font(.subheadline).foregroundStyle(.secondary)
            }
            ForEach(Array(zip(usage.windows, UsageWindow.labels(usage.windows)).enumerated()), id: \.offset) { _, item in
                window(item.0, label: item.1, now: now)
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("account-\(account.label)")
    }

    private func window(_ w: UsageWindow, label: String, now: Date) -> some View {
        let left = w.remaining.map { "\($0)% left" } ?? w.unmeasuredWords
        let reset = w.resetText(now: now)
        let limited = w.limitReached && w.remaining != nil
        return VStack(alignment: .leading, spacing: 4) {
            pair {
                Text(label)
            } trailing: {
                Text(left)
                    .monospacedDigit()
                    .foregroundStyle(w.remaining != nil ? AnyShapeStyle(.primary) : left == "Limited" ? AnyShapeStyle(.red) : AnyShapeStyle(.secondary))
            }
            .font(.subheadline)
            if let remaining = w.remaining {
                ProgressView(value: Double(remaining), total: 100)
            }
            if limited || reset != nil {
                HStack(spacing: 4) {
                    if limited { Text("Limited").foregroundStyle(.red) }
                    if let reset { Text(limited ? "· " + reset : reset) }
                }
                .font(.footnote)
                .foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label)
        .accessibilityValue([left, limited ? "limited" : nil, reset].compactMap { $0 }.joined(separator: ", "))
    }

    /// Side by side, or stacked at the accessibility text sizes.
    private func pair(@ViewBuilder leading: () -> some View, @ViewBuilder trailing: () -> some View) -> some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 12))
        return layout {
            leading().fixedSize(horizontal: false, vertical: true)
            if !typeSize.isAccessibilitySize { Spacer(minLength: 0) }
            trailing().fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// Sign in with Claude, step by step: name the account, open Claude's page, paste the code it shows.
struct SigninSheet: View {
    @Bindable var flow: SigninFlow
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @FocusState private var focus: Field?
    private enum Field { case name, code }

    var body: some View {
        NavigationStack {
            content
                .navigationTitle("Sign in with Claude")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { toolbar }
        }
        // While a sign-in starts or waits, a swipe never closes the sheet: closing cancels the sign-in, and coming back
        // from Claude's page with a code must not lose it. Cancel Sign-In still ends it.
        .interactiveDismissDisabled(flow.isBusy)
        .task(id: flow.waitingID) { await flow.watch() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await flow.refreshNow() } }
        }
        .onDisappear { flow.close() }
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        if flow.phase == .naming || flow.phase == .starting {
            ToolbarItem(placement: .cancellationAction) {
                Button("Cancel") { dismiss() }
                    .disabled(flow.phase == .starting)
            }
            ToolbarItem(placement: .confirmationAction) {
                if flow.phase == .starting {
                    ProgressView().accessibilityLabel("Starting")
                } else {
                    Button("Start Sign-In") { Task { await flow.start() } }
                        .accessibilityIdentifier("startSignin")
                }
            }
        }
        if flow.isFinal {
            ToolbarItem(placement: .cancellationAction) {
                Button("Close") { dismiss() }
                    .accessibilityIdentifier("signinClose")
            }
        }
    }

    @ViewBuilder
    private var content: some View {
        switch flow.phase {
        case .naming, .starting:
            naming
        case .waiting(let s):
            waiting(s)
        case .signedIn(let s):
            ContentUnavailableView {
                Label {
                    Text("Signed In").accessibilityIdentifier("signin-signed_in")
                } icon: {
                    Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                }
            } description: {
                Text("\(s.label) is signed in. Agents on your Mac and on your SSH machines can use it now.")
            } actions: {
                Button("Done") { dismiss() }
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("signinDone")
            }
        case .ended(let s, let text):
            let failed = s.state == .failed
            ContentUnavailableView {
                Label {
                    Text(failed ? "Sign-In Failed" : "Sign-In Cancelled").accessibilityIdentifier("signin-\(s.state.rawValue)")
                } icon: {
                    Image(systemName: failed ? "xmark.octagon.fill" : "xmark.circle")
                        .foregroundStyle(failed ? Color.red : Color.secondary)
                }
            } description: {
                // The title already says it was cancelled.
                Text(failed ? text : "Nothing was added.")
            } actions: {
                Button("Try Again") {
                    flow.tryAgain()
                    focus = .name
                }
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier("signinTryAgain")
            }
        case .unavailable(let text):
            ContentUnavailableView {
                Label {
                    Text("Can't Sign In Here").accessibilityIdentifier("signin-unavailable")
                } icon: {
                    Image(systemName: "exclamationmark.triangle")
                }
            } description: {
                Text(text)
            }
        }
    }

    private var naming: some View {
        Form {
            Section {
                TextField("Name", text: $flow.label, prompt: Text("Personal Max"))
                    .textInputAutocapitalization(.words)
                    .autocorrectionDisabled()
                    .submitLabel(.next)
                    .focused($focus, equals: .name)
                    .onSubmit { Task { await flow.start() } }
                    .disabled(flow.phase == .starting)
                    .accessibilityIdentifier("signinName")
            } header: {
                Text("Name")
            } footer: {
                if let e = flow.labelError {
                    Label(e, systemImage: "exclamationmark.circle").foregroundStyle(.red)
                } else {
                    Text(SigninRules.labelHint)
                }
            }
            if let e = flow.shownError {
                Section { Label(e, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red) }
            }
        }
        .onAppear { if flow.phase == .naming { focus = .name } }
    }

    private func waiting(_ s: ClaudeSignin) -> some View {
        Form {
            Section {
                if let url = s.url {
                    Button {
                        openURL(SigninLink.target(url))
                    } label: {
                        Label("Open Claude Sign-In", systemImage: "safari")
                    }
                    .accessibilityIdentifier("openClaudeSignin")
                } else if s.badURL {
                    Label(SigninRules.badURL, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red)
                } else {
                    HStack { ProgressView(); Text("Waiting for the sign-in link…").foregroundStyle(.secondary) }
                }
            } header: {
                Text("1. Sign in on Claude's page")
            } footer: {
                Text("Signing in as \(s.label). When you finish, Claude shows a code. Copy it and come back here.")
            }

            Section {
                HStack {
                    TextField("Code", text: $flow.code, prompt: Text("Paste code"))
                        .font(.body.monospaced())
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.asciiCapable)
                        .submitLabel(.send)
                        .focused($focus, equals: .code)
                        .onSubmit { Task { await flow.submitCode() } }
                        .accessibilityIdentifier("signinCode")
                    PasteButton(payloadType: String.self) { strings in
                        let pasted = strings.first ?? ""
                        Task { @MainActor in flow.code = pasted.trimmingCharacters(in: .whitespacesAndNewlines) }
                    }
                    .labelStyle(.iconOnly)
                    .buttonBorderShape(.capsule)
                    .accessibilityIdentifier("pasteSigninCode")
                }
                Button {
                    Task { await flow.submitCode() }
                } label: {
                    HStack {
                        Text(flow.sending ? "Submitting…" : "Submit")
                        if flow.sending { Spacer(); ProgressView() }
                    }
                }
                .disabled(flow.sending || flow.code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .accessibilityIdentifier("submitSigninCode")
            } header: {
                Text("2. Paste the code Claude shows")
            } footer: {
                if let e = flow.codeError {
                    Label(e, systemImage: "exclamationmark.circle").foregroundStyle(.red)
                } else {
                    Text("Paste it exactly as Claude shows it.")
                }
            }

            Section {
                Label {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Waiting for you to finish signing in")
                        if let deadline = flow.deadline {
                            Text("Expires in \(Text(timerInterval: min(Date(), deadline)...deadline, countsDown: true))")
                                .font(.footnote.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                    }
                } icon: {
                    ProgressView()
                }
                .accessibilityIdentifier("signin-waiting")
                if let e = flow.shownError {
                    Label(e, systemImage: "exclamationmark.triangle.fill")
                        .foregroundStyle(.red)
                        .accessibilityIdentifier("signinError")
                }
            }

            Section {
                Button(role: .destructive) {
                    Task { await flow.cancel() }
                } label: {
                    Text(flow.cancelling ? "Cancelling…" : "Cancel Sign-In")
                        .frame(maxWidth: .infinity)
                }
                .disabled(flow.cancelling)
                .accessibilityIdentifier("cancelSignin")
            }
        }
    }
}
