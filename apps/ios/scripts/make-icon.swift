// Draws the app icon from the web app's mark, in the desktop icon's proportions and colors
// (apps/desktop/scripts/make-icon.cjs), filling the square because iOS rounds the corners itself.
// Run from apps/ios: swift scripts/make-icon.swift
import AppKit

let size = 1024.0, scale = size / 824  // the desktop's square is 824 px of 1024
let publicDir = "../factory-ui/public/", out = "LM/Assets.xcassets/AppIcon.appiconset/"
let rgb = CGColorSpace(name: CGColorSpace.sRGB)!

func mark(_ name: String) -> CGImage {
    NSBitmapImageRep(data: try! Data(contentsOf: URL(fileURLWithPath: publicDir + name)))!.cgImage!
}
func gray(_ v: Double) -> CGColor { CGColor(colorSpace: rgb, components: [v, v, v, 1])! }

func draw(_ file: String, mark: CGImage, opaque: Bool, background: (CGContext) -> Void) {
    let alpha: CGImageAlphaInfo = opaque ? .noneSkipLast : .premultipliedLast
    let g = CGContext(data: nil, width: Int(size), height: Int(size), bitsPerComponent: 8, bytesPerRow: 0, space: rgb, bitmapInfo: alpha.rawValue)!
    g.interpolationQuality = .high
    background(g)
    // The desktop draws the mark 760 px wide, moved 14 right and 10 down. Here y points up.
    let m = 760 * scale
    g.draw(mark, in: CGRect(x: size / 2 - m / 2 + 14 * scale, y: size / 2 - m / 2 - 10 * scale, width: m, height: m))
    try! NSBitmapImageRep(cgImage: g.makeImage()!).representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: out + file))
    print("wrote", out + file)
}

draw("icon-light.png", mark: mark("loxomi-l-black.png"), opaque: true) { g in
    let colors = [gray(1), CGColor(colorSpace: rgb, components: [236 / 255, 236 / 255, 233 / 255, 1])!] as CFArray
    g.drawLinearGradient(CGGradient(colorsSpace: rgb, colors: colors, locations: [0, 1])!, start: CGPoint(x: 0, y: size), end: .zero, options: [])
}
// iOS puts its own dark background behind a transparent dark icon.
draw("icon-dark.png", mark: mark("loxomi-l-white.png"), opaque: false) { _ in }
draw("icon-tinted.png", mark: mark("loxomi-l-white.png"), opaque: true) { g in
    g.setFillColor(gray(0)); g.fill(CGRect(x: 0, y: 0, width: size, height: size))
}
