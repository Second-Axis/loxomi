import PhotosUI
import SwiftUI

/// The composer's images, each with its preview and a Remove button.
struct DraftImages: View {
    let draft: ImageDraft

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(Array(draft.items.enumerated()), id: \.element.id) { i, item in
                    tile(item, number: i + 1)
                }
            }
            .padding(.top, 6)
            .padding(.trailing, 6)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Attached images")
    }

    private func tile(_ item: ImageDraft.Item, number: Int) -> some View {
        ZStack {
            RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color(.secondarySystemBackground))
            switch item.state {
            case .loading: ProgressView()
            case .failed: Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red)
            case .ready:
                if let preview = item.preview { Image(uiImage: preview).resizable().scaledToFill() }
                else { Image(systemName: "photo").foregroundStyle(.secondary) }
            }
        }
        .frame(width: 76, height: 76)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .accessibilityElement()
        .accessibilityLabel(label(item, number))
        .accessibilityAddTraits(.isImage)
        .accessibilityIdentifier("draftImage")
        .overlay(alignment: .topTrailing) {
            Button { draft.remove(item.id) } label: {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 22))
                    .symbolRenderingMode(.palette)
                    .foregroundStyle(.white, Color(.darkGray))
                    .padding(11)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .offset(x: 17, y: -17)
            .accessibilityLabel("Remove image \(number)")
            .accessibilityIdentifier("removeImage-\(number)")
        }
    }

    private func label(_ item: ImageDraft.Item, _ number: Int) -> String {
        switch item.state {
        case .loading: "Image \(number), loading"
        case .ready: "Image \(number)"
        case .failed(let why): "Image \(number). \(why)"
        }
    }
}

/// The composer's Attach Images button: the photo library, and the camera on a device that has one.
struct AttachButton: View {
    let draft: ImageDraft
    let limits: ImageLimits

    @State private var picking = false
    @State private var picked: [PhotosPickerItem] = []
    @State private var shooting = false

    private var room: Int { max(0, limits.max - draft.items.count) }

    var body: some View {
        Group {
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Menu {
                    Button("Photo Library", systemImage: "photo.on.rectangle") { picking = true }
                    Button("Take Photo", systemImage: "camera") { shooting = true }
                } label: { symbol }
            } else {
                Button { picking = true } label: { symbol }
            }
        }
        .disabled(room == 0)
        .accessibilityLabel("Attach Images")
        .accessibilityHint(room == 0 ? "Up to \(limits.max) images in one message." : "")
        .accessibilityIdentifier("attachImages")
        // Without asking for access to the library: the system's picker hands over only what is chosen.
        .photosPicker(isPresented: $picking, selection: $picked, maxSelectionCount: max(1, room), selectionBehavior: .ordered,
                      matching: .images, preferredItemEncoding: .current)
        .onChange(of: picked) {
            for item in picked.prefix(room) { draft.add(maxBytes: limits.maxBytes) { try await item.loadTransferable(type: Data.self) } }
            if !picked.isEmpty { picked = [] }
        }
        .fullScreenCover(isPresented: $shooting) {
            Camera { photo in draft.add(maxBytes: limits.maxBytes) { photo.jpegData(compressionQuality: 0.95) } }
                .ignoresSafeArea()
        }
    }

    private var symbol: some View {
        Image(systemName: "plus.circle.fill")
            .font(.system(size: 34))
            .symbolRenderingMode(.hierarchical)
    }
}

/// The system camera, for one photo.
private struct Camera: UIViewControllerRepresentable {
    let done: (UIImage) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let camera = UIImagePickerController()
        camera.sourceType = .camera
        camera.delegate = context.coordinator
        return camera
    }
    func updateUIViewController(_ camera: UIImagePickerController, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let camera: Camera
        init(_ camera: Camera) { self.camera = camera }
        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let photo = info[.originalImage] as? UIImage { camera.done(photo) }
            camera.dismiss()
        }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { camera.dismiss() }
    }
}

/// The images of a message in the chat, each the same size so that nothing moves when they load.
struct MessageImages: View {
    let images: [ImageRef]
    let mine: Bool
    let load: (String) async throws -> UIImage?

    @State private var opened: Opened?
    struct Opened: Identifiable { let id = UUID(); let image: UIImage; let label: String }

    var body: some View {
        HStack {
            if mine { Spacer(minLength: 48) }
            ImageTiles(count: images.count, mine: mine) { i in
                MessageImage(ref: images[i], label: images.count == 1 ? "Attached image" : "Attached image \(i + 1) of \(images.count)",
                             load: load, open: { opened = Opened(image: $0, label: $1) })
            }
            if !mine { Spacer(minLength: 32) }
        }
        .fullScreenCover(item: $opened) { ImageViewer(image: $0.image, label: $0.label) }
    }
}

/// One image large, two or more in rows of two.
struct ImageTiles<Tile: View>: View {
    let count: Int
    let mine: Bool
    @ViewBuilder let tile: (Int) -> Tile

    var body: some View {
        let side: CGFloat = count == 1 ? 220 : 128
        VStack(alignment: mine ? .trailing : .leading, spacing: 6) {
            ForEach(Array(stride(from: 0, to: count, by: 2)), id: \.self) { row in
                HStack(spacing: 6) {
                    ForEach(row..<min(row + 2, count), id: \.self) { i in
                        tile(i)
                            .frame(width: side, height: side)
                            .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                    }
                }
            }
        }
    }
}

private struct MessageImage: View {
    let ref: ImageRef
    let label: String
    let load: (String) async throws -> UIImage?
    let open: (UIImage, String) -> Void

    private enum Phase { case loading, shown(UIImage), missing, failed }
    @State private var phase = Phase.loading
    @State private var attempt = 0

    var body: some View {
        ZStack {
            Color(.secondarySystemBackground)
            switch phase {
            case .loading:
                ProgressView().accessibilityLabel(label + ", loading")
            case .shown(let image):
                Button { open(image, label) } label: {
                    Color.clear.overlay { Image(uiImage: image).resizable().scaledToFill() }.clipped().contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(label)
                .accessibilityHint("Opens the image.")
                .accessibilityAddTraits(.isImage)
                .accessibilityIdentifier("messageImage")
            case .missing:
                VStack(spacing: 6) {
                    Image(systemName: "photo.badge.exclamationmark").font(.title2)
                    Text("Image not saved").font(.footnote)
                }
                .foregroundStyle(.secondary)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("imageNotSaved")
            case .failed:
                Button("Load Image", systemImage: "arrow.clockwise") { phase = .loading; attempt += 1 }
                    .font(.footnote)
                    .accessibilityLabel("Load " + label.prefix(1).lowercased() + label.dropFirst())
            }
        }
        .task(id: attempt) {
            guard let id = ref.id else { phase = .missing; return }
            if case .shown = phase { return }
            do { phase = try await load(id).map(Phase.shown) ?? .missing }
            catch { if !Task.isCancelled { phase = .failed } }
        }
    }
}

/// One image on the whole screen. Pinch or double-tap to zoom.
private struct ImageViewer: View {
    let image: UIImage
    let label: String
    @Environment(\.dismiss) private var dismiss
    @State private var zoom: CGFloat = 1
    @GestureState private var pinch: CGFloat = 1

    var body: some View {
        NavigationStack {
            GeometryReader { space in
                let scale = min(6, max(1, zoom * pinch))
                ScrollView([.horizontal, .vertical], showsIndicators: false) {
                    Image(uiImage: image).resizable().scaledToFit()
                        .frame(width: space.size.width * scale, height: space.size.height * scale)
                        .accessibilityLabel(label)
                        .accessibilityIdentifier("openedImage")
                }
                .gesture(MagnifyGesture().updating($pinch) { value, state, _ in state = value.magnification }
                    .onEnded { zoom = min(6, max(1, zoom * $0.magnification)) })
                .onTapGesture(count: 2) { withAnimation { zoom = zoom > 1 ? 1 : 3 } }
            }
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
    }
}
