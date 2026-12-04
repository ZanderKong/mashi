import AppKit
import Carbon

/// 系统级全局热键管理器（无需 Accessibility 权限即可触发）：
/// - ⌥Space (id=1): 呼出/隐藏宽幅防录屏提词横幅
/// - ⌃⌥P    (id=2): 全局盲按标记当前关键时刻 Pin（避开 Zoom / 飞书 / 腾讯会议 / Teams / Meet 快捷键，且不向聊天框输入 π 字符）
final class GlobalHotkeyManager {
    private var promptHotKeyRef: EventHotKeyRef?
    private var pinHotKeyRef: EventHotKeyRef?
    private var eventHandlerRef: EventHandlerRef?
    private let onTogglePrompt: () -> Void
    private let onPinMoment: () -> Void

    init(onTogglePrompt: @escaping () -> Void, onPinMoment: @escaping () -> Void = {}) {
        self.onTogglePrompt = onTogglePrompt
        self.onPinMoment = onPinMoment
    }

    func registerDefaultHotkeys() {
        var eventSpec = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard),
            eventKind: UInt32(kEventHotKeyPressed)
        )

        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        InstallEventHandler(
            GetApplicationEventTarget(),
            { _, eventRef, userData in
                guard let userData, let eventRef else { return noErr }
                var hotKeyID = EventHotKeyID()
                let status = GetEventParameter(
                    eventRef,
                    EventParamName(kEventParamDirectObject),
                    EventParamType(typeEventHotKeyID),
                    nil,
                    MemoryLayout<EventHotKeyID>.size,
                    nil,
                    &hotKeyID
                )
                guard status == noErr else { return noErr }
                let manager = Unmanaged<GlobalHotkeyManager>.fromOpaque(userData).takeUnretainedValue()
                DispatchQueue.main.async {
                    if hotKeyID.id == 1 {
                        manager.onTogglePrompt()
                    } else if hotKeyID.id == 2 {
                        manager.onPinMoment()
                    }
                }
                return noErr
            },
            1,
            &eventSpec,
            selfPtr,
            &eventHandlerRef
        )

        // 1. ⌥Space -> 提词横幅 (kVK_Space = 0x31)
        let promptID = EventHotKeyID(signature: OSType(0x54415045), id: 1) // 'TAPE'
        RegisterEventHotKey(
            UInt32(kVK_Space),
            UInt32(optionKey),
            promptID,
            GetApplicationEventTarget(),
            0,
            &promptHotKeyRef
        )

        // 2. ⌃⌥P -> 全局打 Pin 关键时刻 (kVK_ANSI_P = 0x23)
        let pinID = EventHotKeyID(signature: OSType(0x54415045), id: 2)
        RegisterEventHotKey(
            UInt32(kVK_ANSI_P),
            UInt32(controlKey | optionKey),
            pinID,
            GetApplicationEventTarget(),
            0,
            &pinHotKeyRef
        )
    }

    deinit {
        if let ref = promptHotKeyRef {
            UnregisterEventHotKey(ref)
        }
        if let ref = pinHotKeyRef {
            UnregisterEventHotKey(ref)
        }
        if let handler = eventHandlerRef {
            RemoveEventHandler(handler)
        }
    }
}
