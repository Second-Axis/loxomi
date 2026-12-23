import SwiftUI
import AuthenticationServices

/// Saved connections, and the first screen before any exists.
struct ConnectionsView: View {
    @Environment(AppModel.self) private var app
    @State private var adding = false
    @State private var renaming: Connection?
    @State private var newName = ""

    var body: some View {
        NavigationStack {
            Group {
                if app.connections.isEmpty {
                    ContentUnavailableView {
                        Label("Connect to LM", systemImage: "point.3.connected.trianglepath.dotted")
                    } description: {
                        Text("Reach the LM on your Mac directly by its address, or from anywhere through remote access.")
                    } actions: {
                        Button("Add Connection") { adding = true }
                            .buttonStyle(.borderedProminent)
                            .accessibilityIdentifier("addConnection")
                    }
                } else {
                    List {
                        Section {
                            ForEach(app.connections) { c in
                                Button {
                                    Task { await app.open(c) }
                                } label: {
                                    HStack(spacing: 12) {
                                        Image(systemName: c.symbol)
                                            .font(.title3)
                                            .foregroundStyle(.tint)
                                            .frame(width: 32)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(c.name).font(.body).foregroundStyle(.primary)
                                            Text(c.isRemote ? "Remote access · \(c.subtitle)" : c.subtitle)
                                                .font(.subheadline)
                                                .foregroundStyle(.secondary)
                                        }
                                        Spacer()
                                        Image(systemName: "chevron.right")
                                            .font(.footnote.weight(.semibold))
                                            .foregroundStyle(.tertiary)
                                    }
                                    .contentShape(Rectangle())
                                }
                                .accessibilityIdentifier("connection-\(c.name)")
                                .swipeActions {
                                    Button("Remove", systemImage: "trash", role: .destructive) { app.remove(c) }
                                    Button("Rename", systemImage: "pencil") { newName = c.name; renaming = c }
                                        .tint(.orange)
                                }
                                .contextMenu {
                                    Button("Rename", systemImage: "pencil") { newName = c.name; renaming = c }
                                    Button("Remove", systemImage: "trash", role: .destructive) { app.remove(c) }
                                }
                            }
                        } footer: {
                            Text("Owner tokens and sign-ins are kept in this device's Keychain.")
                        }
                    }
                }
            }
            .navigationTitle("LM")
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Button("Add Connection", systemImage: "plus") { adding = true }
                }
            }
            .sheet(isPresented: $adding) { AddConnectionView() }
            .alert("Rename Connection", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
                TextField("Name", text: $newName)
                Button("Save") { if let r = renaming, !newName.isEmpty { app.rename(r, to: newName) } }
                Button("Cancel", role: .cancel) {}
            }
        }
    }
}

struct AddConnectionView: View {
    enum Mode: String, CaseIterable, Identifiable { case direct = "Direct", remote = "Remote Access"; var id: String { rawValue } }

    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @Environment(\.webAuthenticationSession) private var webAuth

    @State private var mode: Mode = .direct
    @State private var name = ""
    @State private var address = "http://"
    @State private var token = ""
    @State private var page = "https://"
    @State private var config: HostedConfig?
    @State private var iosClientID = GoogleOAuth.configuredClientID ?? ""
    @State private var testToken = ""
    @State private var working = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("Connection", selection: $mode) {
                        ForEach(Mode.allCases) { Text($0.rawValue).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                }
                switch mode {
                case .direct: directSection
                case .remote: remoteSection
                }
                if let error {
                    Section {
                        Label(error, systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("Add Connection")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                if mode == .direct {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Connect") { Task { await addDirect() } }
                            .disabled(working || Address.parse(address) == nil || token.isEmpty)
                    }
                }
            }
            .disabled(working)
            .overlay { if working { ProgressView().controlSize(.large) } }
        }
    }

    private var directSection: some View {
        Group {
            Section {
                TextField("Name", text: $name, prompt: Text("This Mac"))
                    .accessibilityIdentifier("connectionName")
                TextField("Host address", text: $address, prompt: Text("http://192.168.1.20:7433"))
                    .keyboardType(.URL)
                    .textContentType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("hostAddress")
                SecureField("Owner token", text: $token)
                    // A host token, not a password: keep the Passwords app's save prompt away.
                    .textContentType(.oneTimeCode)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("ownerToken")
            } header: {
                Text("LM host")
            } footer: {
                Text("The host's address and owner token, from `lm agents status` on your Mac. Use this on the same network as your Mac.")
            }
        }
    }

    @ViewBuilder private var remoteSection: some View {
        Section {
            TextField("Name", text: $name, prompt: Text("Remote access"))
            TextField("Remote access page", text: $page, prompt: Text("https://factory.example.com"))
                .keyboardType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .onChange(of: page) { config = nil }
            if let config {
                LabeledContent("Relay", value: config.relay.host ?? config.relay.absoluteString)
                LabeledContent("Workspace domain", value: config.domain)
            } else {
                Button("Continue") { Task { await loadConfig() } }
                    .disabled(Address.parse(page, defaultScheme: "https") == nil)
            }
        } header: {
            Text("Remote access")
        } footer: {
            Text("The address of your LM remote-access page, the same one you open in a browser. Works from anywhere.")
        }
        if let config {
            Section {
                Button {
                    Task { await signIn(config) }
                } label: {
                    Label("Sign In with Google", systemImage: "person.crop.circle.badge.checkmark")
                }
                .disabled(!GoogleOAuth.isClientID(iosClientID))
                if GoogleOAuth.configuredClientID == nil {
                    TextField("iOS OAuth client ID", text: $iosClientID, prompt: Text("…apps.googleusercontent.com"))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .font(.footnote.monospaced())
                }
            } footer: {
                Text("Sign in with your \(config.domain) Google account. Signing in needs an iOS OAuth client in the same Google Cloud project as the page's web client.")
            }
            #if DEBUG
            Section {
                TextField("Google ID token", text: $testToken, axis: .vertical)
                    .lineLimit(1...3)
                    .font(.footnote.monospaced())
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button("Use Token") { Task { await useToken(config) } }
                    .disabled(testToken.split(separator: ".").count != 3)
            } header: {
                Text("Developer")
            } footer: {
                Text("Debug builds only: connect with an ID token, for a local test relay.")
            }
            #endif
        }
    }

    private func addDirect() async {
        guard let url = Address.parse(address) else { error = "Enter the host's full address, like http://192.168.1.20:7433."; return }
        let c = Connection(id: UUID(), name: name.isEmpty ? "This Mac" : name, kind: .direct(url: url))
        let secret = token.trimmingCharacters(in: .whitespacesAndNewlines)
        // The token goes to the Keychain only. Clearing the field first keeps the system from
        // offering to save it as a website password when the sheet closes.
        token = ""
        app.add(c, token: secret)
        dismiss()
        await app.open(c)
    }

    private func loadConfig() async {
        guard let url = Address.parse(page, defaultScheme: "https") else { return }
        working = true
        defer { working = false }
        do { config = try await HostedConfig.load(page: url); error = nil }
        catch { self.error = message(error) }
    }

    private func signIn(_ config: HostedConfig) async {
        let clientID = iosClientID.trimmingCharacters(in: .whitespaces)
        let request = GoogleOAuth.authorization(iosClientID: clientID, config: config)
        working = true
        defer { working = false }
        do {
            let callback = try await webAuth.authenticate(using: request.url, callbackURLScheme: request.scheme,
                                                          preferredBrowserSession: .ephemeral)
            let code = try GoogleOAuth.code(from: callback, state: request.state)
            let tokens = try await GoogleOAuth.exchange(code: code, request: request, iosClientID: clientID, config: config)
            await finishRemote(config, iosClientID: clientID, tokens: tokens)
        } catch let e as ASWebAuthenticationSessionError where e.code == .canceledLogin {
            return
        } catch {
            self.error = message(error)
        }
    }

    private func useToken(_ config: HostedConfig) async {
        await finishRemote(config, iosClientID: nil, tokens: GoogleOAuth.Tokens(idToken: testToken.trimmingCharacters(in: .whitespacesAndNewlines), refreshToken: nil))
    }

    private func finishRemote(_ config: HostedConfig, iosClientID: String?, tokens: GoogleOAuth.Tokens) async {
        let c = Connection(id: UUID(), name: name.isEmpty ? "Remote access" : name,
                           kind: .remote(config: config, iosClientID: iosClientID), account: IDTokenClaims(tokens.idToken).email)
        await app.remoteSession(for: c)?.store(tokens)
        app.add(c)
        dismiss()
        await app.open(c)
    }
}
