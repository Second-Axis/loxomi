import SwiftUI

/// Pending approvals across the project's agents, with approve and deny.
struct ApprovalsView: View {
    let model: ProjectModel
    @State private var confirming: (PendingApproval, Bool)?
    @Environment(\.agentNames) private var names

    var body: some View {
        List {
            switch model.approvals {
            case .unsupported(let text):
                ContentUnavailableView("Approvals Unavailable", systemImage: "checkmark.shield", description: Text(text))
            case nil:
                if let error = model.approvalsError {
                    Label(error, systemImage: "wifi.exclamationmark").foregroundStyle(.red)
                } else {
                    HStack { ProgressView(); Text("Loading approvals…").foregroundStyle(.secondary) }
                }
            case .ok:
                let pending = model.pendingApprovals
                if pending.isEmpty {
                    ContentUnavailableView("No Approvals Waiting", systemImage: "checkmark.shield",
                                           description: Text("When an agent needs your permission, it appears here."))
                }
                ForEach(pending) { a in
                    ApprovalRow(approval: a, busy: model.deciding.contains(a.id),
                                approve: { confirming = (a, true) }, deny: { confirming = (a, false) })
                        .swipeActions(edge: .leading) {
                            Button("Approve", systemImage: "checkmark") { confirming = (a, true) }.tint(.green)
                        }
                        .swipeActions(edge: .trailing) {
                            Button("Deny", systemImage: "xmark") { confirming = (a, false) }.tint(.red)
                        }
                }
                if !model.decided.isEmpty {
                    Section("Decided") {
                        ForEach(model.decided.sorted(by: { $0.value.at > $1.value.at }), id: \.key) { _, d in
                            let approved = d.outcome == "Approved", denied = d.outcome == "Denied"
                            LabeledContent {
                                Label(d.outcome, systemImage: approved ? "checkmark.circle.fill" : denied ? "xmark.circle.fill" : "info.circle")
                                    .foregroundStyle(approved ? .green : denied ? .red : .secondary)
                            } label: {
                                Text(d.action)
                                Text(names[d.worker] ?? d.worker)
                            }
                            .accessibilityIdentifier("decided-\(d.outcome)")
                        }
                    }
                }
            }
        }
        .navigationTitle("Approvals")
        .refreshable { await model.refreshApprovals() }
        .task { await model.watch() }
        .confirmationDialog(confirming.map { ($0.1 ? "Approve " : "Deny ") + String($0.0.heading.characters) + "?" } ?? "",
                            isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
                            titleVisibility: .visible, presenting: confirming) { item in
            Button(item.1 ? "Approve Once" : "Deny", role: item.1 ? nil : .destructive) {
                Task { await model.decide(item.0, approved: item.1) }
            }
            .accessibilityIdentifier(item.1 ? "confirmApprove" : "confirmDeny")
            Button("Cancel", role: .cancel) {}
        } message: { item in
            Text("\(names[item.0.worker] ?? item.0.worker) asked to use \(item.0.action).")
        }
        .alert("Couldn't Decide", isPresented: Binding(get: { model.notice != nil }, set: { if !$0 { model.notice = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(model.notice ?? "") }
    }
}

struct ApprovalRow: View {
    let approval: PendingApproval
    let busy: Bool
    let approve: () -> Void
    let deny: () -> Void
    @Environment(\.agentNames) private var names

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Label { Text(approval.heading) } icon: { Image(systemName: "shield.lefthalf.filled") }
                    .font(.headline)
                    .foregroundStyle(.primary)
                Spacer()
                if let at = approval.requestedAt {
                    Text(at, format: .relative(presentation: .named)).font(.caption).foregroundStyle(.secondary)
                }
            }
            HStack(spacing: 10) {
                Text(names[approval.worker] ?? approval.worker)
                if let task = approval.task { Label("Task #\(task)", systemImage: "number") }
            }
            .font(.subheadline)
            .foregroundStyle(.secondary)
            if approval.reason != nil { Text(approval.action).font(.subheadline.monospaced()).foregroundStyle(.secondary) }
            if let details = approval.details {
                Text(details)
                    .font(.footnote.monospaced())
                    .foregroundStyle(.secondary)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
            HStack {
                Button("Deny", role: .destructive, action: deny)
                    .buttonStyle(.bordered)
                Button("Approve", action: approve)
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("approve-\(approval.id)")
                if busy { ProgressView().padding(.leading, 4) }
            }
            .disabled(busy)
        }
        .padding(.vertical, 6)
    }
}
