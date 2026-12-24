import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// An image as a message carries it: the exact bytes that are sent, in a type the host takes.
struct OutgoingImage: Hashable, Sendable {
    var mediaType: String
    var data: Data
    var json: JSONValue { ["mediaType": .string(mediaType), "data": .string(data.base64EncodedString())] }
}

/// A sent image as the chat's history lists it (LedgerEvent.images). Without an id the host didn't keep it.
struct ImageRef: Hashable, Sendable {
    var id: String?

    static func list(_ json: JSONValue?) -> [ImageRef] {
        (json?.array ?? []).prefix(16).filter { $0["mediaType"]?.string?.hasPrefix("image/") == true }.map { ImageRef(id: $0["id"]?.string) }
    }
}

/// What the chat's host takes (GET /session/:id `attachments`). A host that says nothing takes the images below, with text.
struct ImageLimits: Hashable, Sendable {
    var max = 4
    var maxBytes = 5 * 1024 * 1024
    /// Whether a message may be only images.
    var alone = false

    init() {}
    init(json: JSONValue?) {
        if let n = json?["images"]?["max"]?.int, n > 0 { max = n }
        if let n = json?["images"]?["maxBytes"]?.int, n > 0 { maxBytes = n }
        alone = json?["imageOnly"]?.bool == true
    }
}

/// Turns any photo the phone can read (HEIC, RAW, a screenshot) into one that LM takes.
enum ImagePrep {
    /// The longest side that is sent: enough to read a full screenshot of any iPhone.
    static let maxPixels = 2576
    /// Larger results are compressed further, so a few photos still send quickly over a phone connection.
    static let target = 2_500_000

    static let unreadable = LMError(status: 0, code: "image_unreadable", message: "Couldn't read this image. Remove it and attach it again.")

    /// The picture is drawn again from its pixels, upright, and saved without any of the original's metadata.
    /// Location, camera and time never leave the phone.
    static func prepare(_ data: Data, maxBytes: Int = ImageLimits().maxBytes) throws -> OutgoingImage {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              CGImageSourceGetCount(source) > 0 else { throw unreadable }
        let type = CGImageSourceGetType(source).flatMap { UTType($0 as String) }
        let limit = min(maxBytes, target)
        for pixels in [maxPixels, maxPixels * 3 / 4, maxPixels / 2] {
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, CGImageSourceGetPrimaryImageIndex(source), [
                kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: pixels, kCGImageSourceShouldCacheImmediately: true,
            ] as CFDictionary) else { throw unreadable }
            let clear = ![.none, .noneSkipFirst, .noneSkipLast].contains(image.alphaInfo)
            // Screenshots and drawings stay sharp as PNG while they are small enough.
            if clear || type == .png || type == .gif, let png = encode(image, .png), png.count <= limit {
                return OutgoingImage(mediaType: "image/png", data: png)
            }
            guard let opaque = clear ? onWhite(image) : image else { throw unreadable }
            for quality in [0.85, 0.7, 0.5] {
                guard let jpeg = encode(opaque, .jpeg, quality: quality) else { throw unreadable }
                if jpeg.count <= limit { return OutgoingImage(mediaType: "image/jpeg", data: jpeg) }
            }
        }
        throw LMError(status: 413, code: "image_too_large", message: "This image is over the \(maxBytes / 1024 / 1024) MiB image limit.")
    }

    private static func encode(_ image: CGImage, _ type: UTType, quality: Double = 1) -> Data? {
        let out = NSMutableData()
        guard let to = CGImageDestinationCreateWithData(out, type.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(to, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        return CGImageDestinationFinalize(to) ? out as Data : nil
    }

    private static func onWhite(_ image: CGImage) -> CGImage? {
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let context = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
        let all = CGRect(x: 0, y: 0, width: image.width, height: image.height)
        context.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
        context.fill(all)
        context.draw(image, in: all)
        return context.makeImage()
    }
}

/// How many images each recent message from this phone had. A host from before LM kept images doesn't list them, so
/// this is how the app knows that a message had some.
enum SentImages {
    private static let key = "sentImages"
    private static let kept = 300

    static func note(_ requestKey: String, count: Int, in defaults: UserDefaults = .standard) {
        var list = (defaults.stringArray(forKey: key) ?? []).filter { !$0.hasPrefix(requestKey + ":") }
        list.append("\(requestKey):\(count)")
        defaults.set(Array(list.suffix(kept)), forKey: key)
    }

    static func counts(in defaults: UserDefaults = .standard) -> [String: Int] {
        Dictionary((defaults.stringArray(forKey: key) ?? []).compactMap { line in
            let parts = line.split(separator: ":")
            return parts.count == 2 ? Int(parts[1]).map { (String(parts[0]), $0) } : nil
        }, uniquingKeysWith: { $1 })
    }
}
