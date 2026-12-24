// Makes the two photos of the image UI tests, both with a location:
//   photo.heic       5712 x 4284, larger than 5 MiB, taken December 20, 2026
//   screenshot.png   1206 x 2622, December 21, 2026
//
//   swift apps/ios/TestSupport/test-photos.swift <folder>
//   xcrun simctl addmedia <simulator> <folder>/photo.heic <folder>/screenshot.png
import CoreGraphics
import CoreText
import Foundation
import ImageIO

let folder = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)

func draw(_ width: Int, _ height: Int, _ title: String, noise: Int) -> CGImage {
    let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                            space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
    let sky = CGGradient(colorsSpace: nil, colors: [CGColor(red: 0.98, green: 0.75, blue: 0.45, alpha: 1), CGColor(red: 0.2, green: 0.45, blue: 0.8, alpha: 1)] as CFArray, locations: nil)!
    context.drawLinearGradient(sky, start: .zero, end: CGPoint(x: 0, y: height), options: [])
    context.setFillColor(CGColor(red: 1, green: 0.95, blue: 0.7, alpha: 1))
    context.fillEllipse(in: CGRect(x: width * 6 / 10, y: height * 6 / 10, width: width / 5, height: width / 5))
    context.setFillColor(CGColor(red: 0.1, green: 0.35, blue: 0.25, alpha: 1))
    context.move(to: .zero)
    for (x, y) in [(0.0, 0.3), (0.25, 0.55), (0.45, 0.3), (0.7, 0.5), (1.0, 0.25), (1.0, 0.0)] { context.addLine(to: CGPoint(x: x * Double(width), y: y * Double(height))) }
    context.fillPath()
    let font = CTFontCreateWithName("Helvetica-Bold" as CFString, CGFloat(width) / 10, nil)
    let line = CTLineCreateWithAttributedString(NSAttributedString(string: title, attributes: [
        NSAttributedString.Key(kCTFontAttributeName as String): font, NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(red: 1, green: 1, blue: 1, alpha: 1)]))
    context.textPosition = CGPoint(x: width / 12, y: height / 12)
    CTLineDraw(line, context)
    if noise > 0 {
        let bytes = context.data!.assumingMemoryBound(to: UInt8.self)
        var seed: UInt32 = 1
        for i in 0..<width * height * 4 { seed = seed &* 1_664_525 &+ 1_013_904_223; bytes[i] = UInt8(max(0, min(255, Int(bytes[i]) + Int(seed >> 24) % noise - noise / 2))) }
    }
    return context.makeImage()!
}

func write(_ image: CGImage, _ name: String, _ type: String, taken: String) {
    let to = CGImageDestinationCreateWithURL(folder.appendingPathComponent(name) as CFURL, type as CFString, 1, nil)!
    CGImageDestinationAddImage(to, image, [
        kCGImageDestinationLossyCompressionQuality: 0.95,
        kCGImagePropertyExifDictionary: [kCGImagePropertyExifDateTimeOriginal: taken, kCGImagePropertyExifDateTimeDigitized: taken],
        kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFDateTime: taken, kCGImagePropertyTIFFMake: "Apple", kCGImagePropertyTIFFModel: "Test iPhone"],
        kCGImagePropertyGPSDictionary: [kCGImagePropertyGPSLatitude: 42.3505, kCGImagePropertyGPSLatitudeRef: "N",
                                        kCGImagePropertyGPSLongitude: 71.1054, kCGImagePropertyGPSLongitudeRef: "W"],
    ] as CFDictionary)
    precondition(CGImageDestinationFinalize(to))
}

write(draw(5712, 4284, "Large HEIC photo", noise: 40), "photo.heic", "public.heic", taken: "2026:12:20 10:00:00")
write(draw(1206, 2622, "Screenshot", noise: 0), "screenshot.png", "public.png", taken: "2026:12:21 10:00:00")
