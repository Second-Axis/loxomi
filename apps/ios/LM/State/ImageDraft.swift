import SwiftUI
import UIKit

/// The images waiting in one chat's composer, in the order they were added.
@MainActor @Observable
final class ImageDraft {
    struct Item: Identifiable {
        enum State {
            case loading
            case ready(OutgoingImage)
            case failed(String)
        }
        let id = UUID()
        var state = State.loading
        var preview: UIImage?
    }

    private(set) var items: [Item] = []

    var isEmpty: Bool { items.isEmpty }
    var isLoading: Bool { items.contains { if case .loading = $0.state { true } else { false } } }
    var ready: [(image: OutgoingImage, preview: UIImage?)] {
        items.compactMap { if case .ready(let image) = $0.state { (image, $0.preview) } else { nil } }
    }
    /// Why an image can't be sent, in the first one's words.
    var problem: String? {
        for case .failed(let why) in items.map(\.state) { return why }
        return nil
    }

    /// Adds one image. It shows at once and is ready when its bytes are read and prepared.
    @discardableResult
    func add(maxBytes: Int, _ load: @escaping @Sendable () async throws -> Data?) -> Task<Void, Never> {
        let item = Item()
        items.append(item)
        return Task {
            let state: Item.State, preview: UIImage?
            do {
                guard let data = try await load() else { throw ImagePrep.unreadable }
                (state, preview) = try await Task.detached(priority: .userInitiated) {
                    let image = try ImagePrep.prepare(data, maxBytes: maxBytes)
                    return (Item.State.ready(image), Self.preview(image.data))
                }.value
            } catch {
                (state, preview) = (.failed((error as? LMError)?.message ?? ImagePrep.unreadable.message), nil)
            }
            // Removed while it was loading: nothing to update.
            guard let i = items.firstIndex(where: { $0.id == item.id }) else { return }
            items[i].state = state
            items[i].preview = preview
        }
    }

    func remove(_ id: UUID) { items.removeAll { $0.id == id } }
    func clear() { items = [] }

    nonisolated static func preview(_ data: Data) -> UIImage? {
        guard let image = UIImage(data: data) else { return nil }
        let scale = 480 / max(image.size.width, image.size.height, 1)
        return scale >= 1 ? image : image.preparingThumbnail(of: CGSize(width: image.size.width * scale, height: image.size.height * scale))
    }
}
