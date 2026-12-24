import CoreLocation
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import LM

/// A made-up photo: noise that compresses badly, with a red top-left corner so that its orientation can be checked.
private func photo(_ width: Int, _ height: Int, noise: Bool = true, alpha: Bool = false) -> CGImage {
    var bytes = [UInt8](repeating: 200, count: width * height * 4)
    if noise {
        var seed: UInt32 = 7
        for i in bytes.indices { seed = seed &* 1_664_525 &+ 1_013_904_223; bytes[i] = UInt8(truncatingIfNeeded: seed >> 24) }
    }
    for y in 0..<height / 4 { for x in 0..<width / 4 { let i = (y * width + x) * 4; bytes[i] = 255; bytes[i + 1] = 0; bytes[i + 2] = 0; bytes[i + 3] = 255 } }
    if alpha { for i in stride(from: 3, to: bytes.count, by: 4) where i / 4 / width > height / 2 { bytes[i] = 0; bytes[i - 1] = 0; bytes[i - 2] = 0; bytes[i - 3] = 0 } }
    let info = alpha ? CGImageAlphaInfo.premultipliedLast : .noneSkipLast
    let context = CGContext(data: &bytes, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                            space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: info.rawValue)!
    return context.makeImage()!
}

private func file(_ image: CGImage, _ type: UTType, orientation: Int = 1, metadata: Bool = true) -> Data {
    let out = NSMutableData()
    let to = CGImageDestinationCreateWithData(out, type.identifier as CFString, 1, nil)!
    let properties: [CFString: Any] = metadata ? [
        kCGImagePropertyOrientation: orientation, kCGImageDestinationLossyCompressionQuality: 0.95,
        kCGImagePropertyGPSDictionary: [kCGImagePropertyGPSLatitude: 42.3505, kCGImagePropertyGPSLatitudeRef: "N",
                                        kCGImagePropertyGPSLongitude: 71.1054, kCGImagePropertyGPSLongitudeRef: "W"],
        kCGImagePropertyExifDictionary: [kCGImagePropertyExifDateTimeOriginal: "2026:12:20 10:00:00", kCGImagePropertyExifLensModel: "Secret lens"],
        kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFModel: "Secret phone"],
    ] : [:]
    CGImageDestinationAddImage(to, image, properties as CFDictionary)
    XCTAssert(CGImageDestinationFinalize(to))
    return out as Data
}

private func properties(_ data: Data) -> [CFString: Any] {
    let source = CGImageSourceCreateWithData(data as CFData, nil)!
    return CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as! [CFString: Any]
}
private func size(_ data: Data) -> [Int] {
    let p = properties(data)
    return [p[kCGImagePropertyPixelWidth] as! Int, p[kCGImagePropertyPixelHeight] as! Int]
}
/// The colour at a point given in parts of the width and height.
private func colour(_ data: Data, _ x: Double, _ y: Double) -> [Int] {
    let image = CGImageSourceCreateImageAtIndex(CGImageSourceCreateWithData(data as CFData, nil)!, 0, nil)!
    var pixel = [UInt8](repeating: 0, count: 4)
    let context = CGContext(data: &pixel, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
                            space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    context.draw(image, in: CGRect(x: -x * Double(image.width), y: -(1 - y) * Double(image.height), width: Double(image.width), height: Double(image.height)))
    return pixel.map(Int.init)
}

final class ImagePrepTests: XCTestCase {
    func testALargeHEICBecomesAJPEGWithinTheLimitsWithoutItsMetadata() throws {
        let heic = file(photo(5712, 4284), .heic)
        XCTAssertGreaterThan(heic.count, 5 * 1024 * 1024, "larger than an image may be")
        XCTAssertNotNil(properties(heic)[kCGImagePropertyGPSDictionary], "the original says where it was taken")
        let sent = try ImagePrep.prepare(heic)
        XCTAssertEqual(sent.mediaType, "image/jpeg")
        XCTAssertEqual([UInt8](sent.data.prefix(3)), [255, 216, 255], "the host checks the signature")
        XCTAssertLessThanOrEqual(sent.data.count, ImagePrep.target)
        XCTAssertLessThanOrEqual(size(sent.data).max()!, ImagePrep.maxPixels)
        XCTAssertEqual(Double(size(sent.data)[0]) / Double(size(sent.data)[1]), 5712.0 / 4284, accuracy: 0.01)
        assertClean(sent.data)
    }

    func testNoTypeKeepsLocationCameraOrTime() throws {
        for type in [UTType.heic, .jpeg, .png, .tiff] {
            let original = file(photo(800, 600, noise: false), type)
            XCTAssertNotNil(properties(original)[kCGImagePropertyGPSDictionary], "\(type) has a location")
            assertClean(try ImagePrep.prepare(original).data)
        }
    }

    private func assertClean(_ data: Data, file: StaticString = #filePath, line: UInt = #line) {
        let p = properties(data)
        XCTAssertNil(p[kCGImagePropertyGPSDictionary], file: file, line: line)
        XCTAssertNil((p[kCGImagePropertyTIFFDictionary] as? [CFString: Any])?[kCGImagePropertyTIFFModel], file: file, line: line)
        let exif = p[kCGImagePropertyExifDictionary] as? [CFString: Any]
        XCTAssertNil(exif?[kCGImagePropertyExifLensModel], file: file, line: line)
        XCTAssertNil(exif?[kCGImagePropertyExifDateTimeOriginal], file: file, line: line)
        for secret in ["GPSLatitude", "Secret phone", "Secret lens", "2026:12:20"] {
            XCTAssertNil(data.range(of: Data(secret.utf8)), secret, file: file, line: line)
        }
    }

    func testARotatedPhotoIsSentUpright() throws {
        // Orientation 6: the camera's top-left is the viewer's top-right.
        let sent = try ImagePrep.prepare(file(photo(800, 400, noise: false), .jpeg, orientation: 6)).data
        XCTAssertEqual(size(sent), [400, 800])
        XCTAssertGreaterThan(colour(sent, 0.9, 0.1)[0] - colour(sent, 0.9, 0.1)[1], 150, "red at the top right")
        XCTAssertLessThan(colour(sent, 0.1, 0.1)[0] - colour(sent, 0.1, 0.1)[1], 50)
    }

    func testAScreenshotStaysAPNGAndIsNotEnlarged() throws {
        let sent = try ImagePrep.prepare(file(photo(1206, 2622, noise: false), .png))
        XCTAssertEqual(sent.mediaType, "image/png")
        XCTAssertEqual(size(sent.data)[1], ImagePrep.maxPixels)
        XCTAssertEqual(size(try ImagePrep.prepare(file(photo(300, 200, noise: false), .png)).data), [300, 200])
    }

    func testAClearImageTooLargeAsPNGGoesOnWhite() throws {
        let sent = try ImagePrep.prepare(file(photo(2400, 2400, alpha: true), .png))
        XCTAssertEqual(sent.mediaType, "image/jpeg")
        XCTAssertGreaterThan(colour(sent.data, 0.5, 0.9).prefix(3).min()!, 245, "clear parts are white, not black")
    }

    func testWhatIsNotAnImageSaysSo() {
        XCTAssertThrowsError(try ImagePrep.prepare(Data("not an image".utf8))) {
            XCTAssertEqual(message($0), "Couldn't read this image. Remove it and attach it again.")
        }
        XCTAssertThrowsError(try ImagePrep.prepare(file(photo(400, 400), .png), maxBytes: 100))
    }
}

/// Answers like a host: keeps one message for each request key, and loses requests or answers on demand.
private final class FakeHost: OpsTransport, @unchecked Sendable {
    enum Fault { case none, lostRequest, lostAnswer, busy }
    var faults: [Fault] = []
    var detail: JSONValue = ["role": "owner", "attachments": ["imageOnly": true, "images": ["max": 4, "maxBytes": 5_242_880]]]
    var pictures: [String: JSONValue] = [:]
    private(set) var tries: [JSONValue] = []
    private(set) var messages: [String: JSONValue] = [:]

    func post(_ body: JSONValue, progress: (@Sendable (Double) -> Void)?) async throws -> JSONValue {
        switch body["op"]?.string {
        case "send":
            tries.append(body)
            let fault = faults.isEmpty ? .none : faults.removeFirst()
            if fault == .lostRequest { progress?(0.4); throw LMError.offline }
            if fault == .busy { throw LMError(status: 429, code: nil, message: "Wait for the queued images to be delivered first.") }
            messages[body["requestKey"]!.string!] = body
            progress?(1)
            if fault == .lostAnswer { throw LMError.offline }
            return ["accepted": true]
        case "detail":
            guard let id = body["image"]?.string else { return detail }
            guard let picture = pictures[id] else { throw LMError(status: 404, code: "image_not_found", message: "No such image in this chat.") }
            return picture
        default: return .null
        }
    }
    func lines(_ body: JSONValue) -> AsyncThrowingStream<String, Error> { AsyncThrowingStream { $0.finish() } }
}

@MainActor
final class ImageSendTests: XCTestCase {
    private let host = FakeHost()
    private lazy var chat = ChatModel(ref: ProjectRef(machine: "local", project: "p"), session: "s1", client: OpsClient(transport: host, gateway: "g"))
    private let png = file(photo(40, 30, noise: false), .png)

    private func attach(_ count: Int = 1) async { for _ in 0..<count { await chat.draft.add(maxBytes: 5_242_880) { [png] in png }.value } }

    func testImagesGoWithTheTextInOrderAndTheComposerEmpties() async throws {
        await chat.refreshDetail()
        await attach()
        await chat.draft.add(maxBytes: 5_242_880) { file(photo(60, 30, noise: false), .heic) }.value
        await attach()
        chat.draft.remove(chat.draft.items[2].id)
        XCTAssert(chat.canSend(""))
        await chat.send(" What is this? ")
        let sent = try XCTUnwrap(host.messages.values.first)
        XCTAssertEqual(sent["text"]?.string, "What is this?")
        XCTAssertEqual(sent["project"]?.string, "g")
        XCTAssertEqual(sent["images"]?.array?.map { $0["mediaType"]?.string }, ["image/png", "image/jpeg"])
        let first = try XCTUnwrap(sent["images"]?.array?[0]["data"]?.string.flatMap { Data(base64Encoded: $0) })
        XCTAssertEqual(size(first), [40, 30])
        XCTAssert(chat.draft.isEmpty)
        XCTAssertEqual(chat.pending.map(\.accepted), [true])
    }

    func testAFailedUploadKeepsEverythingAndRetriesTheSameMessage() async throws {
        host.faults = [.lostRequest, .lostAnswer, .none]
        await chat.refreshDetail()
        await attach(2)
        await chat.send("Look")
        for _ in 0..<2 {
            let p = try XCTUnwrap(chat.pending.first)
            XCTAssertEqual([p.text, p.failed], ["Look", "Can't reach LM right now."])
            XCTAssertEqual([p.images.count, p.previews.compactMap { $0 }.count], [2, 2])
            await chat.retry(p)
        }
        XCTAssertNil(chat.pending[0].failed)
        XCTAssertEqual(host.tries.count, 3)
        XCTAssertEqual(Set(host.tries).count, 1, "the same key, text and bytes each time")
        XCTAssertEqual(host.messages.count, 1)
    }

    func testABusyHostSaysToRetry() async {
        host.faults = [.busy]
        await chat.refreshDetail()
        await attach()
        await chat.send("")
        XCTAssertEqual(chat.pending.first?.failed, "Too many images are waiting. Retry in a moment.")
    }

    func testAnOlderHostNeedsAFewWordsAndTheImagesStay() async {
        host.detail = ["role": "owner", "attachments": ["fileOnly": true, "images": ["max": 4, "maxBytes": 5_242_880]]]
        await attach()
        XCTAssertFalse(chat.canSend(""), "not before the host said what it takes")
        await chat.refreshDetail()
        XCTAssertFalse(chat.canSend("  "))
        XCTAssertEqual(chat.hold(""), ChatModel.needsText)
        XCTAssertEqual(chat.draft.items.count, 1)
        XCTAssertNil(chat.hold("Look"))
        XCTAssert(chat.canSend("Look"))
    }

    func testAnImageThatCannotBeReadHoldsTheMessageUntilItIsRemoved() async {
        await chat.refreshDetail()
        await chat.draft.add(maxBytes: 5_242_880) { nil }.value
        XCTAssertEqual(chat.hold("Look"), "Couldn't read this image. Remove it and attach it again.")
        XCTAssertFalse(chat.canSend("Look"))
        chat.draft.remove(chat.draft.items[0].id)
        XCTAssert(chat.canSend("Look"))
    }

    func testHistoryListsImagesAndKnowsWhichOfItsOwnWereNotKept() async throws {
        let event: JSONValue = ["id": "1", "sessionId": "s1", "kind": "message.user", "author": ["kind": "user", "id": "owner"], "payload": "Hi",
                                "images": [["id": "att_a", "mediaType": "image/png", "size": 9], ["mediaType": "image/jpeg", "size": 9], ["mediaType": "text/html"]]]
        let entry = try XCTUnwrap(Entry(json: event))
        XCTAssertEqual(chat.images(of: entry), [ImageRef(id: "att_a"), ImageRef(id: nil)])

        await chat.refreshDetail()
        await attach(2)
        await chat.send("mine")
        let old = Entry(sessionId: "s1", id: "2", ts: "", kind: "message.user", author: Principal(kind: "user", id: "owner"), payload: "mine",
                        requestKey: chat.pending[0].id)
        XCTAssertEqual(chat.images(of: old), [ImageRef(id: nil), ImageRef(id: nil)], "an older host lists none")
        let later = ChatModel(ref: chat.ref, session: "s1", client: chat.client)
        XCTAssertEqual(later.images(of: old).count, 2, "also after the app was closed")
        XCTAssertEqual(later.images(of: Entry(sessionId: "s1", id: "3", ts: "", kind: "message.user", author: old.author, payload: "text", requestKey: "ios-x")), [])
    }

    func testAPictureIsReadThroughDetailAndAMissingOneIsNotAnError() async throws {
        host.pictures["att_\(UUID())"] = nil
        let id = "att_" + UUID().uuidString
        host.pictures[id] = ["mediaType": "image/png", "data": .string(png.base64EncodedString())]
        let picture = try await chat.picture(id)
        XCTAssertEqual(picture?.size, CGSize(width: 40, height: 30))
        let gone = try await chat.picture("att_gone")
        XCTAssertNil(gone)
        host.pictures["att_old"] = ["role": "owner"]
        let old = try await chat.picture("att_old")
        XCTAssertNil(old, "an older connector answers with the chat's details")
    }
}
