import SwiftUI

/// Every machine with its status, and connect and disconnect.
struct MachinesView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        List {
            ForEach(app.machines) { m in
                NavigationLink(value: m.id) {
                    MachineRow(machine: m, busy: app.busyMachines.contains(m.id))
                }
                .swipeActions { MachineActions(machine: m) }
                .accessibilityIdentifier("machines-\(m.id)")
            }
            if app.client?.member != true, app.machines.allSatisfy({ !$0.manageable }) {
                Section {
                    Text("This connection reaches This Mac only. Update LM on your Mac to see and connect its SSH machines.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .navigationTitle("Machines")
        .navigationDestination(for: String.self) { MachineDetailView(id: $0) }
        .refreshable { try? await app.refreshMachines() }
    }
}

struct MachineDetailView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    let id: String
    @State private var confirmSetup = false
    @State private var confirmDisconnect = false
    @State private var error: String?

    var body: some View {
        if let m = app.machine(id) {
            List {
                Section {
                    HStack {
                        Label(m.name, systemImage: m.symbol).font(.headline)
                        Spacer()
                        StateBadge(machine: m)
                    }
                    if !m.detail.isEmpty { Text(m.detail).foregroundStyle(.secondary) }
                    if let target = m.target { LabeledContent("Address", value: target) }
                    if let e = m.lastError {
                        Label(e, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red)
                    }
                }
                if m.manageable && m.kind == .ssh {
                    Section {
                        if m.state == "setup-required" || m.setupNeeded == true {
                            Button("Install LM…", systemImage: "square.and.arrow.down") { confirmSetup = true }
                                .disabled(!m.setupBlockers.isEmpty)
                        }
                        if m.isConnected || m.isBusy {
                            Button("Disconnect", systemImage: "bolt.horizontal.circle", role: .destructive) { confirmDisconnect = true }
                        } else {
                            Button("Connect", systemImage: "bolt.horizontal.circle.fill") {
                                run { try await app.connect(machine: m) }
                            }
                            .accessibilityIdentifier("connectMachine")
                        }
                    }
                }
                if !m.setupBlockers.isEmpty {
                    Section("Can't set up") {
                        ForEach(m.setupBlockers, id: \.self) { Label($0, systemImage: "xmark.octagon").foregroundStyle(.red) }
                    }
                }
                Section("Projects") {
                    if let projects = m.projects {
                        if projects.isEmpty { Text("No LM projects there yet.").foregroundStyle(.secondary) }
                        ForEach(projects) { p in
                            Button {
                                app.selectedProject = p.ref
                                app.route = nil
                                dismiss()
                            } label: {
                                ProjectRow(project: p)
                            }
                            .disabled(!p.online)
                        }
                    } else {
                        Text("Connect to list its projects.").foregroundStyle(.secondary)
                    }
                }
                if let error {
                    Section { Label(error, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red) }
                }
            }
            .navigationTitle(m.name)
            .navigationBarTitleDisplayMode(.inline)
            .overlay { if app.busyMachines.contains(m.id) { ProgressView().controlSize(.large) } }
            .sheet(isPresented: $confirmSetup) { SetupConfirmation(machine: m) { run { try await app.setup(machine: m) } } }
            .confirmationDialog("Disconnect \(m.name)?", isPresented: $confirmDisconnect, titleVisibility: .visible) {
                Button("Disconnect") { run { try await app.disconnect(machine: m, stopRemote: false) } }
                Button("Disconnect and Stop LM There", role: .destructive) { run { try await app.disconnect(machine: m, stopRemote: true) } }
            } message: {
                Text("Disconnecting keeps LM running on \(m.name) unless you stop it.")
            }
        } else {
            ContentUnavailableView("Machine Removed", systemImage: "server.rack")
        }
    }

    private func run(_ work: @escaping @MainActor () async throws -> Void) {
        Task { @MainActor in
            do { try await work(); error = nil } catch { self.error = message(error) }
        }
    }
}

/// What a confirmed setup will do on the machine, before it does anything.
struct SetupConfirmation: View {
    @Environment(\.dismiss) private var dismiss
    let machine: Machine
    let confirm: () -> Void

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text("LM isn't ready on \(machine.name). Setting it up will:")
                }
                Section("Steps") {
                    if machine.setupSteps.isEmpty { Text("Install the current LM.") }
                    ForEach(Array(machine.setupSteps.enumerated()), id: \.offset) { i, step in
                        Label(step, systemImage: "\(i + 1).circle")
                    }
                }
            }
            .navigationTitle("Set Up LM on \(machine.name)?")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("Set Up") { confirm(); dismiss() } }
            }
        }
        .presentationDetents([.medium])
    }
}
