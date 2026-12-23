import SwiftUI

@main
struct LMApp: App {
    @State private var app = AppModel()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(app)
                .task { app.connectLast() }
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        Group {
            if let active = app.active {
                switch app.phase {
                case .connected:
                    MainView()
                case .connecting, .idle:
                    ConnectingView(connection: active)
                case .needsOwner:
                    OwnerAccessView(connection: active)
                case .failed(let reason):
                    ConnectionFailedView(connection: active, reason: reason)
                }
            } else {
                ConnectionsView()
            }
        }
        .animation(.default, value: app.phase)
    }
}

struct ConnectingView: View {
    @Environment(AppModel.self) private var app
    let connection: Connection

    var body: some View {
        NavigationStack {
            VStack(spacing: 16) {
                ProgressView()
                    .controlSize(.large)
                Text("Connecting to \(connection.name)…")
                    .font(.headline)
                Text(connection.subtitle)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { app.disconnect() }
                }
            }
        }
    }
}

struct ConnectionFailedView: View {
    @Environment(AppModel.self) private var app
    let connection: Connection
    let reason: String

    var body: some View {
        NavigationStack {
            ContentUnavailableView {
                Label("Can't connect to \(connection.name)", systemImage: "wifi.exclamationmark")
            } description: {
                Text(reason)
            } actions: {
                Button("Try Again") { Task { await app.open(connection) } }
                    .buttonStyle(.borderedProminent)
                Button("Connections") { app.disconnect() }
            }
            .navigationTitle("LM")
        }
    }
}

/// Remote access: the signed-in Google account isn't this Mac's owner yet. The owner approves it on the Mac.
struct OwnerAccessView: View {
    @Environment(AppModel.self) private var app
    let connection: Connection

    var body: some View {
        NavigationStack {
            Form {
                if case .needsOwner(_, let name, let pending, let check) = app.phase {
                    Section {
                        Label {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("Owner access needed").font(.headline)
                                Text("\(connection.account ?? "This account") isn't approved as the owner of \(name) yet.")
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                            }
                        } icon: {
                            Image(systemName: "person.badge.key")
                                .foregroundStyle(.orange)
                        }
                    }
                    if pending {
                        Section("Waiting for approval on your Mac") {
                            if let check, !check.isEmpty {
                                LabeledContent("Check code") {
                                    Text(check).font(.title2.monospacedDigit().weight(.semibold))
                                }
                            }
                            Text("Open LM on your Mac, go to Settings › Remote access, and approve this request. Check that the code matches.")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                            Button("I've Approved It") { Task { await app.open(connection) } }
                        }
                    } else {
                        Section {
                            Button("Ask My Mac for Owner Access") { Task { await app.requestOwner() } }
                        } footer: {
                            Text("Your Mac shows the request in LM Settings. Nothing is granted until you approve it there.")
                        }
                    }
                }
                Section {
                    Button("Connections") { app.disconnect() }
                }
            }
            .navigationTitle(connection.name)
        }
    }
}
