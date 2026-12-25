import XCTest

/// Opens, closes and turns a simulated folding iPhone from a UI test. XCTest has no way to do it in Xcode 27.1, so this
/// posts the event that Device Hub's hinge slider and orientation picker post. It uses private simulator symbols, in the
/// test runner only. On a device without a hinge it changes nothing.
enum Fold {
    enum Turn: String { case portrait, landscapeLeft = "landscape-left", landscapeRight = "landscape-right" }

    private typealias Create = @convention(c) (CFAllocator?, UInt64, UInt32, UInt32, UInt32, UnsafePointer<UInt8>, CFIndex, UInt32) -> Unmanaged<AnyObject>?
    private typealias Client = @convention(c) (CFAllocator?, Int32, CFDictionary?) -> Unmanaged<AnyObject>?
    private typealias Dispatch = @convention(c) (AnyObject, AnyObject) -> Void
    private typealias Serialize = @convention(c) (AnyObject, CFOptionFlags) -> Unmanaged<CFData>?

    /// 0 is closed, 180 is flat. The hinge moves through the angles, as a hand would move it.
    static func hinge(from: Double, to: Double) throws {
        for step in 1...30 {
            try post(["provider": "com.apple.Virtualization", "source": "hinge-slider-control", "type": "range",
                      "value": from + (to - from) * Double(step) / 30])
            Thread.sleep(forTimeInterval: 0.02)
        }
        Thread.sleep(forTimeInterval: 3)
    }

    static func turn(_ turn: Turn) throws {
        try post(["provider": "com.apple.Virtualization", "source": "orientation-picker-control", "type": "enum", "value": turn.rawValue])
        Thread.sleep(forTimeInterval: 2)
    }

    private static func post(_ event: [String: Any]) throws {
        guard let kit = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_NOW),
              let create = dlsym(kit, "IOHIDEventCreateVendorDefinedEvent"), let make = dlsym(kit, "IOHIDEventSystemClientCreateWithType"),
              let dispatch = dlsym(kit, "IOHIDEventSystemClientDispatchEvent"), let serialize = dlsym(kit, "IOCFSerialize") else {
            throw XCTSkip("This runtime has no hinge events.")
        }
        guard let client = unsafeBitCast(make, to: Client.self)(nil, 4, nil)?.takeRetainedValue(),
              let data = unsafeBitCast(serialize, to: Serialize.self)(event as NSDictionary, 1)?.takeRetainedValue() as Data?,
              let hid = data.withUnsafeBytes({ bytes in
                  unsafeBitCast(create, to: Create.self)(nil, mach_absolute_time(), 0xFF61, 0x5B, 0, bytes.baseAddress!.assumingMemoryBound(to: UInt8.self), data.count, 0)
              })?.takeRetainedValue() else { throw XCTSkip("The test runner can't post hinge events.") }
        unsafeBitCast(dispatch, to: Dispatch.self)(client, hid)
        Thread.sleep(forTimeInterval: 0.005)
    }
}
