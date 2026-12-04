import AppKit
import WebKit

/// 独立置顶防录屏浮窗（NSPanel）：
/// - .nonactivatingPanel：在 Zoom/飞书/腾讯会议全屏上方呼出时不抢焦点、不切桌面空间
/// - sharingType = .none：开启防共享后隐藏窗口内容
final class PromptPanelController {
    private let panel: NSPanel
    private let webView: WKWebView

    init(url: URL, hideFromScreenShare: Bool = false, messageHandler: WKScriptMessageHandler? = nil) {
        // 宽幅横排提词器比例（贴近屏幕顶部摄像头下方，视野宽而不高）
        let frame = NSRect(x: 0, y: 0, width: 840, height: 320)
        panel = NSPanel(
            contentRect: frame,
            styleMask: [.titled, .closable, .nonactivatingPanel, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.isMovableByWindowBackground = true
        panel.hidesOnDeactivate = false
        panel.backgroundColor = NSColor(calibratedRed: 0.98, green: 0.973, blue: 0.961, alpha: 1.0)
        panel.sharingType = hideFromScreenShare ? .none : .readOnly

        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        if let messageHandler {
            config.userContentController.add(messageHandler, name: "tapeNative")
        }
        webView = WKWebView(frame: frame, configuration: config)
        webView.autoresizingMask = [.width, .height]
        panel.contentView = webView
        load(url: url)
    }

    func load(url: URL) {
        webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
    }

    func setHideFromScreenShare(_ hidden: Bool) {
        panel.sharingType = hidden ? .none : .readOnly
    }

    func toggle() {
        if panel.isVisible {
            panel.orderOut(nil)
        } else {
            positionNearTopCenter()
            panel.orderFrontRegardless()
            webView.evaluateJavaScript(
                "window.dispatchEvent(new CustomEvent('tape:prompt-opened'));",
                completionHandler: nil
            )
        }
    }

    private func positionNearTopCenter() {
        guard let screen = NSScreen.main else { return }
        let visible = screen.visibleFrame
        let x = visible.midX - panel.frame.width / 2
        let y = visible.maxY - panel.frame.height - 20
        panel.setFrameOrigin(NSPoint(x: x, y: y))
    }
}
