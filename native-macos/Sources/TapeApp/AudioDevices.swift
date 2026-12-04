import AppKit
import CoreAudio

enum AudioDevices {
    static func inputID(for uid: String?) -> AudioDeviceID? {
        guard let uid else { return nil }
        return list(input: true).first { $0["uid"] == uid }?["id"].flatMap(UInt32.init) ?? kAudioObjectUnknown
    }

    static func defaultInput() -> AudioDeviceID? {
        var property = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice,
                                                  mScope: kAudioObjectPropertyScopeGlobal,
                                                  mElement: kAudioObjectPropertyElementMain)
        var device = AudioDeviceID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        let status = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &property, 0, nil, &size, &device)
        return status == noErr && device != kAudioObjectUnknown ? device : nil
    }

    static func list(input: Bool) -> [[String: String]] {
        var property = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDevices,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let system = AudioObjectID(kAudioObjectSystemObject)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(system, &property, 0, nil, &size) == noErr else { return [] }
        var devices = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
        let status = devices.withUnsafeMutableBytes { buffer in
            AudioObjectGetPropertyData(system, &property, 0, nil, &size, buffer.baseAddress!)
        }
        guard status == noErr else { return [] }
        return devices.compactMap { device in
            var streams = AudioObjectPropertyAddress(
                mSelector: kAudioDevicePropertyStreams,
                mScope: input ? kAudioDevicePropertyScopeInput : kAudioDevicePropertyScopeOutput,
                mElement: kAudioObjectPropertyElementMain
            )
            var length: UInt32 = 0
            guard AudioObjectGetPropertyDataSize(device, &streams, 0, nil, &length) == noErr, length > 0,
                  let name = string(device, kAudioObjectPropertyName),
                  let uid = string(device, kAudioDevicePropertyDeviceUID) else { return nil }
            return ["id": String(device), "name": name, "uid": uid]
        }
    }

    private static func string(_ device: AudioDeviceID, _ selector: AudioObjectPropertySelector) -> String? {
        var property = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
                                                  mElement: kAudioObjectPropertyElementMain)
        var value: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(device, &property, 0, nil, &size, &value) == noErr else { return nil }
        return value?.takeRetainedValue() as String?
    }

    static func appIconInfo(for app: NSRunningApplication) -> (dataURL: String?, colorHex: String?) {
        guard let icon = app.icon else { return (nil, nil) }
        let px = 36
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: px,
            pixelsHigh: px,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ) else {
            return (nil, nil)
        }
        NSGraphicsContext.saveGraphicsState()
        if let ctx = NSGraphicsContext(bitmapImageRep: rep) {
            NSGraphicsContext.current = ctx
            ctx.imageInterpolation = .high
            icon.draw(in: NSRect(x: 0, y: 0, width: px, height: px), from: .zero, operation: .copy, fraction: 1.0)
        }
        NSGraphicsContext.restoreGraphicsState()

        let pngData = rep.representation(using: .png, properties: [:])
        let dataURL = pngData.map { "data:image/png;base64,\($0.base64EncodedString())" }

        // Sample dominant vibrant color from the rendered icon for multi-app pickup wave tinting
        var bestScore: CGFloat = 0
        var bestColor: (r: Int, g: Int, b: Int)?
        for y in stride(from: 4, to: px - 4, by: 2) {
            for x in stride(from: 4, to: px - 4, by: 2) {
                guard let c = rep.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB), c.alphaComponent > 0.65 else { continue }
                let maxC = max(c.redComponent, c.greenComponent, c.blueComponent)
                let minC = min(c.redComponent, c.greenComponent, c.blueComponent)
                let sat = maxC > 0 ? (maxC - minC) / maxC : 0
                let lum = 0.299 * c.redComponent + 0.587 * c.greenComponent + 0.114 * c.blueComponent
                // Prefer rich, visible mid-tone brand colors (skip near-white and near-black)
                guard lum > 0.16 && lum < 0.88 else { continue }
                let score = sat * (1.0 - abs(lum - 0.52))
                if score > bestScore {
                    bestScore = score
                    bestColor = (Int(round(c.redComponent * 255)), Int(round(c.greenComponent * 255)), Int(round(c.blueComponent * 255)))
                }
            }
        }
        let colorHex = bestColor.map { String(format: "#%02x%02x%02x", $0.r, $0.g, $0.b) }
        return (dataURL, colorHex)
    }

    static func testSound(melody: Bool = false) -> NSSound? {
        let rate = 16000
        let frames = melody ? 24000 : 7200
        var data = Data("RIFF".utf8)
        func add<T: FixedWidthInteger>(_ value: T) {
            var little = value.littleEndian
            withUnsafeBytes(of: &little) { data.append(contentsOf: $0) }
        }
        add(UInt32(36 + frames * 2))
        data.append(Data("WAVEfmt ".utf8))
        add(UInt32(16))
        add(UInt16(1))
        add(UInt16(1))
        add(UInt32(rate))
        add(UInt32(rate * 2))
        add(UInt16(2))
        add(UInt16(16))
        data.append(Data("data".utf8))
        add(UInt32(frames * 2))
        for sample in 0..<frames {
            let phase = Double(sample) / Double(rate)
            let envelope = min(1, Double(min(sample, frames - sample)) / 320)
            let marker = sin(2 * .pi * 660 * phase)
            if melody {
                let notes = [523.25, 659.25, 783.99, 880.0]
                let noteLength = frames / notes.count
                let note = min(sample / noteLength, notes.count - 1)
                let within = sample % noteLength
                let fade = min(1, Double(min(within, noteLength - within)) / 240)
                let musical = sin(2 * .pi * notes[note] * phase)
                add(Int16(envelope * (4100 * marker + 2300 * fade * musical)))
            } else {
                add(Int16(7000 * envelope * marker))
            }
        }
        return NSSound(data: data)
    }
}
