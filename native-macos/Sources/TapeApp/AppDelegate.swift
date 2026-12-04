import AppKit
import AVFoundation
import CoreGraphics
import Darwin
import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    private var mainWindow: NSWindow!
    private var webView: WKWebView!
    private var promptPanel: PromptPanelController!
    private var hotkeyManager: GlobalHotkeyManager!
    private let audioPreview = AudioStreamer()
    private var testSound: NSSound?
    private var captureStart: DispatchWorkItem?
    private var statusItem: NSStatusItem!
    private let audioStreamer = AudioStreamer()
    private var managedBackendProcess: Process?
    private var resolvedFrontendBaseURL: String = "http://127.0.0.1:5173"
    private var retryCount: Int = 0

    private var hideFromScreenShare = false
    private var captureToggleMenuItem: NSMenuItem?
    private var micOnlyMenuItem: NSMenuItem?
    private var screenShareMenuItem: NSMenuItem?

    private var explicitFrontendURL: String? {
        ProcessInfo.processInfo.environment["TAPE_FRONTEND_URL"]
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)

        let needAutoStartBackend = resolveFrontendAndBackend()

        setupMainWindow(showSplash: needAutoStartBackend)
        setupPromptPanel(autoLoad: !needAutoStartBackend)
        setupGlobalHotkey()
        setupMenuBar()

        audioPreview.onStatusEvent = { [weak self] kind, message in
            switch kind {
            case "preview_level":
                self?.emitNativeEvent(kind: kind, message: message)
            case "track_state":
                self?.emitNativeEvent(kind: "preview_track", message: message)
            case "capture_started":
                self?.emitNativeEvent(kind: "preview_ready", message: "")
            case "capture_failed", "source_unavailable":
                self?.emitNativeEvent(kind: "preview_error", message: message)
            default:
                break
            }
        }
        audioStreamer.onStatusEvent = { [weak self] kind, message in
            self?.emitNativeEvent(kind: kind, message: message)
        }

        mainWindow.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        if needAutoStartBackend {
            startBackendAndWaitUntilReady()
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        guard webView != nil else { return }
        emitPermissionsStatus()
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopManagedServices()
    }

    private func stopManagedServices() {
        audioPreview.stop()
        testSound?.stop()
        audioStreamer.stop()
        if let proc = managedBackendProcess, proc.isRunning {
            let pid = proc.processIdentifier
            proc.terminate()
            let deadline = Date().addingTimeInterval(0.8)
            while proc.isRunning && Date() < deadline {
                usleep(50_000)
            }
            if proc.isRunning {
                kill(pid, SIGKILL)
            }
        }
        managedBackendProcess = nil
    }

    private func isLocalPortOpen(_ port: UInt16) -> Bool {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { Darwin.close(fd) }

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")

        let res = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        return res == 0
    }

    private func findProjectRoot() -> URL? {
        let fm = FileManager.default
        let candidates = [Bundle.main.bundleURL, Bundle.main.executableURL].compactMap { $0 }
        for start in candidates {
            var cur = start
            for _ in 0..<6 {
                let uvicorn = cur.appendingPathComponent("backend/.venv/bin/uvicorn")
                if fm.isExecutableFile(atPath: uvicorn.path) {
                    return cur
                }
                cur = cur.deletingLastPathComponent()
            }
        }
        return nil
    }

    private func isTapeEndpointHealthy(urlString: String, expectedToken: String) -> Bool {
        guard let url = URL(string: urlString) else { return false }
        let sem = DispatchSemaphore(value: 0)
        var ok = false
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 0.45)
        req.httpMethod = "GET"
        URLSession.shared.dataTask(with: req) { data, resp, _ in
            defer { sem.signal() }
            guard let http = resp as? HTTPURLResponse, http.statusCode == 200,
                  let data, let text = String(data: data, encoding: .utf8) else { return }
            ok = text.contains(expectedToken)
        }.resume()
        _ = sem.wait(timeout: .now() + 0.55)
        return ok
    }

    /// 决定前端加载地址：
    /// 1. 显式环境变量 TAPE_FRONTEND_URL（如探针测试）优先；
    /// 2. 若 5173 确认运行的是 Tape 前端开发服，走 5173；
    /// 3. 否则走本地后端 18920（挂载 web/dist 正式产物），若 18920 未运行 Tape 后端则自动在后台拉起。
    private func resolveFrontendAndBackend() -> Bool {
        if let explicit = explicitFrontendURL, !explicit.isEmpty {
            resolvedFrontendBaseURL = explicit
            return false
        }
        if isLocalPortOpen(5173) && (isTapeEndpointHealthy(urlString: "http://127.0.0.1:5173/", expectedToken: "Mashi") || isTapeEndpointHealthy(urlString: "http://127.0.0.1:5173/", expectedToken: "Tape")) {
            resolvedFrontendBaseURL = "http://127.0.0.1:5173"
            return false
        }
        resolvedFrontendBaseURL = "http://127.0.0.1:18920"
        if isLocalPortOpen(18920) && isTapeEndpointHealthy(urlString: "http://127.0.0.1:18920/api/health", expectedToken: "asrEngine") {
            return false
        }
        return true
    }

    private func startBackendAndWaitUntilReady() {
        let fm = FileManager.default
        let proc = Process()
        var env = ProcessInfo.processInfo.environment
        let extraPath = "/opt/homebrew/bin:/usr/local/bin"
        env["PATH"] = extraPath + ":" + (env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin")
        env["TAPE_PARENT_PID"] = String(ProcessInfo.processInfo.processIdentifier)

        // Priority 1: Self-contained bundled Python + backend + web/dist inside Mashi.app/Contents/Resources/
        if let resURL = Bundle.main.resourceURL {
            let bundledPython = resURL.appendingPathComponent("python/bin/python3.11")
            let bundledBackend = resURL.appendingPathComponent("backend")
            let bundledMain = bundledBackend.appendingPathComponent("app/main.py")
            let bundledWebDist = resURL.appendingPathComponent("web/dist")
            let bundledSitePackages = resURL.appendingPathComponent("site-packages")

            if fm.isExecutableFile(atPath: bundledPython.path) && fm.fileExists(atPath: bundledMain.path) {
                let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
                    .appendingPathComponent("Mashi", isDirectory: true)
                let dataDir = appSupport.appendingPathComponent("data", isDirectory: true)
                try? fm.createDirectory(at: dataDir, withIntermediateDirectories: true)

                proc.executableURL = bundledPython
                proc.arguments = [
                    "-m", "uvicorn", "app.main:app",
                    "--host", "127.0.0.1",
                    "--port", "18920",
                    "--timeout-graceful-shutdown", "1",
                ]
                proc.currentDirectoryURL = bundledBackend
                env["PYTHONNOUSERSITE"] = "1"
                env["PYTHONHOME"] = resURL.appendingPathComponent("python").path
                env["PYTHONPATH"] = "\(bundledBackend.path):\(bundledSitePackages.path)"
                env["MASHI_WEB_DIST_DIR"] = bundledWebDist.path
                env["MASHI_USER_CONFIG_DIR"] = appSupport.path
                env["TAPE_DATA_DIR"] = dataDir.path
                proc.environment = env
                proc.standardOutput = FileHandle.nullDevice
                proc.standardError = FileHandle.nullDevice
                do {
                    try proc.run()
                    managedBackendProcess = proc
                } catch {
                    showFallbackError("启动内置本地引擎失败：\(error.localizedDescription)")
                    return
                }
                pollBackendReady(attemptsLeft: 80)
                return
            }
        }

        // Priority 2: Local developer checkout (backend/.venv/bin/uvicorn)
        guard let root = findProjectRoot() else {
            showFallbackError("未找到 Mashi 本地后端目录（backend/.venv/bin/uvicorn），请从项目目录运行 ./start-dev.sh。")
            return
        }
        let backendDir = root.appendingPathComponent("backend")
        let uvicornPath = backendDir.appendingPathComponent(".venv/bin/uvicorn")

        proc.executableURL = uvicornPath
        proc.arguments = ["app.main:app", "--host", "127.0.0.1", "--port", "18920", "--timeout-graceful-shutdown", "1"]
        proc.currentDirectoryURL = backendDir
        proc.environment = env
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        do {
            try proc.run()
            managedBackendProcess = proc
        } catch {
            showFallbackError("自动启动本地引擎失败：\(error.localizedDescription)")
            return
        }

        pollBackendReady(attemptsLeft: 60)
    }

    private func pollBackendReady(attemptsLeft: Int) {
        if isLocalPortOpen(18920) {
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                if let mainURL = URL(string: self.resolvedFrontendBaseURL) {
                    self.webView.load(URLRequest(url: mainURL, cachePolicy: .reloadIgnoringLocalCacheData))
                }
                if let promptURL = URL(string: "\(self.resolvedFrontendBaseURL)/#/prompt") {
                    self.promptPanel.load(url: promptURL)
                }
            }
            return
        }
        if attemptsLeft <= 0 {
            DispatchQueue.main.async { [weak self] in
                self?.showFallbackError("本地服务 127.0.0.1:18920 启动超时，请检查后端依赖或通过 ./start-dev.sh 启动查看日志。")
            }
            return
        }
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.25) { [weak self] in
            self?.pollBackendReady(attemptsLeft: attemptsLeft - 1)
        }
    }

    private func showSplashHTML() {
        let html = """
        <!doctype html><html><head><meta charset="utf-8"><style>
        body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#FAF8F5;color:#1F1E1C;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;}
        .box{text-align:center;padding:28px 36px;border-radius:14px;background:#fff;border:1px solid #E4DDD4;box-shadow:0 12px 32px -8px rgba(31,30,28,.12);}
        .dot{display:inline-block;width:9px;height:9px;border-radius:50%;background:#B64D3E;margin-right:8px;animation:p 1.2s infinite ease-in-out;}
        @keyframes p{0%,100%{opacity:.35;transform:scale(.9);}50%{opacity:1;transform:scale(1.1);}}
        h2{margin:0 0 8px;font-size:17px;font-weight:600;}
        p{margin:0;font-size:12.5px;color:#58544E;}
        </style></head><body><div class="box"><h2><span class="dot"></span>正在启动 Mashi 本地引擎…</h2><p>首次启动约需 1–2 秒，完成后自动进入会议工作台</p></div></body></html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    private func showFallbackError(_ message: String) {
        let escaped = message.replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;")
        let html = """
        <!doctype html><html><head><meta charset="utf-8"><style>
        body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#FAF8F5;color:#1F1E1C;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;}
        .box{max-width:460px;padding:26px 30px;border-radius:14px;background:#fff;border:1px solid #E7BAB1;box-shadow:0 12px 32px -8px rgba(31,30,28,.12);}
        h2{margin:0 0 10px;font-size:16px;color:#B64D3E;}
        p{margin:0;font-size:13px;line-height:1.65;color:#58544E;}
        </style></head><body><div class="box"><h2>无法连接到 Mashi 本地服务</h2><p>\(escaped)</p></div></body></html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if retryCount < 4, let url = URL(string: resolvedFrontendBaseURL) {
            retryCount += 1
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
                self?.webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
            }
            return
        }
        showFallbackError("页面加载失败（\(error.localizedDescription)）。请确认已运行 ./start-dev.sh 或重试打开 Tape.app。")
    }

    private func setupMainWindow(showSplash: Bool) {
        let rect = NSRect(x: 0, y: 0, width: 1380, height: 860)
        mainWindow = NSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        mainWindow.title = "Mashi — 会议辅助 · 自动转录与白板绘制"
        mainWindow.titleVisibility = .hidden
        mainWindow.titlebarAppearsTransparent = true
        mainWindow.backgroundColor = NSColor(calibratedRed: 0.98, green: 0.973, blue: 0.961, alpha: 1.0)
        mainWindow.sharingType = hideFromScreenShare ? .none : .readOnly
        mainWindow.center()

        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        config.userContentController.add(self, name: "tapeNative")
        webView = WKWebView(frame: rect, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.autoresizingMask = [.width, .height]
        mainWindow.contentView = webView

        if showSplash {
            showSplashHTML()
        } else if let url = URL(string: resolvedFrontendBaseURL) {
            webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
        }
    }

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void
    ) {
        guard let window = webView.window, frame.isMainFrame else {
            completionHandler(nil)
            return
        }
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { result in
            completionHandler(result == .OK ? panel.urls : nil)
        }
    }

    private func setupPromptPanel(autoLoad: Bool) {
        let promptURL = URL(string: autoLoad ? "\(resolvedFrontendBaseURL)/#/prompt" : "about:blank")!
        promptPanel = PromptPanelController(
            url: promptURL,
            hideFromScreenShare: hideFromScreenShare,
            messageHandler: self
        )
    }

    private func setupGlobalHotkey() {
        hotkeyManager = GlobalHotkeyManager(
            onTogglePrompt: { [weak self] in
                self?.promptPanel.toggle()
            },
            onPinMoment: { [weak self] in
                self?.emitNativeEvent(kind: "pin_moment", message: "")
            }
        )
        hotkeyManager.registerDefaultHotkeys()
    }

    private func setupMenuBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        updateStatusIcon(recording: false)

        let menu = NSMenu()
        menu.addItem(withTitle: "打开 Mashi 主窗口", action: #selector(showMainWindow), keyEquivalent: "o")
        menu.addItem(withTitle: "呼出/隐藏提词横幅 (⌥Space)", action: #selector(togglePromptPanel), keyEquivalent: "")
        menu.addItem(withTitle: "标记当前关键时刻 Pin (⌃⌥P)", action: #selector(triggerPinMoment), keyEquivalent: "")
        menu.addItem(.separator())

        let dualItem = NSMenuItem(
            title: "开始双轨收音（会议音频 + 麦克风）",
            action: #selector(toggleDualCapture),
            keyEquivalent: ""
        )
        menu.addItem(dualItem)
        self.captureToggleMenuItem = dualItem

        let micItem = NSMenuItem(
            title: "仅麦克风收音（面对面模式）",
            action: #selector(toggleMicOnlyCapture),
            keyEquivalent: ""
        )
        menu.addItem(micItem)
        self.micOnlyMenuItem = micItem

        menu.addItem(.separator())

        let hideItem = NSMenuItem(
            title: "防共享屏幕/录屏隐藏",
            action: #selector(toggleScreenShareProtection),
            keyEquivalent: ""
        )
        hideItem.state = hideFromScreenShare ? .on : .off
        menu.addItem(hideItem)
        self.screenShareMenuItem = hideItem

        menu.addItem(.separator())
        menu.addItem(withTitle: "退出 Mashi", action: #selector(quitApp), keyEquivalent: "q")

        statusItem.menu = menu
    }

    private func updateStatusIcon(recording: Bool) {
        guard let btn = statusItem.button else { return }
        btn.title = recording ? "● Mashi" : "○ Mashi"
    }

    @objc private func showMainWindow() {
        mainWindow.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc private func togglePromptPanel() {
        promptPanel.toggle()
    }

    @objc private func triggerPinMoment() {
        guard audioStreamer.isCapturing else { return }
        emitNativeEvent(kind: "pin_moment", message: String(audioStreamer.currentElapsedMs()))
    }

    private func updateCaptureMenu(recording: Bool) {
        updateStatusIcon(recording: recording)
        captureToggleMenuItem?.title = recording ? "停止收音" : "开始双轨收音（会议音频 + 麦克风）"
        micOnlyMenuItem?.title = recording ? "停止收音" : "仅麦克风收音（面对面模式）"
    }

    private func startCapture(_ mode: AudioStreamer.CaptureMode, resumeMeetingId: String? = nil,
                              microphone: UInt32? = nil, application: String? = nil) {
        guard !audioStreamer.isCapturing, captureStart == nil else { return }
        let settling = audioPreview.isCapturing || testSound?.isPlaying == true
        testSound?.stop()
        audioPreview.stop()
        let start = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.captureStart = nil
            self.audioStreamer.start(mode: mode, resumeMeetingId: resumeMeetingId,
                                     microphone: microphone, application: application) { [weak self] result in
                self?.updateCaptureMenu(recording: (try? result.get()) != nil)
                self?.emitPermissionsStatus()
            }
        }
        captureStart = start
        DispatchQueue.main.asyncAfter(deadline: .now() + (settling ? 0.18 : 0), execute: start)
    }

    private func stopCaptureFromMenu() {
        captureStart?.cancel()
        captureStart = nil
        emitNativeEvent(kind: "capture_stopping", message: "")
        audioStreamer.stop()
        updateCaptureMenu(recording: false)
    }

    @objc private func toggleDualCapture() {
        if audioStreamer.isCapturing { stopCaptureFromMenu() }
        else { startCapture(.dual) }
    }

    @objc private func toggleMicOnlyCapture() {
        if audioStreamer.isCapturing { stopCaptureFromMenu() }
        else { startCapture(.micOnly) }
    }

    @objc private func toggleScreenShareProtection() {
        hideFromScreenShare.toggle()
        screenShareMenuItem?.state = hideFromScreenShare ? .on : .off
        mainWindow.sharingType = hideFromScreenShare ? .none : .readOnly
        promptPanel.setHideFromScreenShare(hideFromScreenShare)
    }

    @objc private func quitApp() {
        audioStreamer.stop()
        NSApp.terminate(nil)
    }

    // MARK: - WKScriptMessageHandler (Web UI 直接控制原生收音、防录屏与独立浮窗)
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "tapeNative",
              let body = message.body as? [String: Any],
              let action = body["action"] as? String else { return }

        if action == "startWindowDrag" {
            if let event = NSApp.currentEvent {
                mainWindow.performDrag(with: event)
            }
            return
        }
        if action == "zoomWindow" {
            mainWindow.zoom(nil)
            return
        }

        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            switch action {
            case "startCapture":
                let modeStr = (body["mode"] as? String) ?? "dual"
                let mode: AudioStreamer.CaptureMode = modeStr == "appOnly" ? .appOnly : modeStr == "micOnly" ? .micOnly : .dual
                let mic = AudioDevices.inputID(for: body["microphone"] as? String)
                self.startCapture(mode, resumeMeetingId: body["resumeMeetingId"] as? String,
                                  microphone: mic, application: body["application"] as? String)
            case "changeAudioSource":
                let track = body["track"] as? String
                if track == "mic" {
                    self.audioStreamer.changeMicrophone(AudioDevices.inputID(for: body["value"] as? String))
                } else if track == "app" {
                    self.audioStreamer.changeApplication(body["value"] as? String)
                }
            case "listAudioDevices":
                let applications = NSWorkspace.shared.runningApplications.compactMap { app -> [String: String]? in
                    guard let name = app.localizedName, let id = app.bundleIdentifier, app.activationPolicy == .regular,
                          app.processIdentifier != ProcessInfo.processInfo.processIdentifier else { return nil }
                    let info = AudioDevices.appIconInfo(for: app)
                    var item = ["id": id, "name": name]
                    if let icon = info.dataURL { item["icon"] = icon }
                    if let color = info.colorHex { item["color"] = color }
                    return item
                }.sorted { $0["name", default: ""] < $1["name", default: ""] }
                let inventory = ["input": AudioDevices.list(input: true), "output": AudioDevices.list(input: false),
                                 "applications": applications]
                if let data = try? JSONSerialization.data(withJSONObject: inventory),
                   let json = String(data: data, encoding: .utf8) {
                    self.emitNativeEvent(kind: "audio_devices", message: json)
                }
            case "startAudioPreview":
                guard self.captureStart == nil, !self.audioStreamer.isCapturing, !self.audioPreview.isCapturing else { return }
                let modeName = body["mode"] as? String
                let mode: AudioStreamer.CaptureMode = modeName == "appOnly" ? .appOnly : modeName == "micOnly" ? .micOnly : .dual
                let mic = AudioDevices.inputID(for: body["microphone"] as? String)
                self.audioPreview.start(mode: mode, microphone: mic, application: body["application"] as? String,
                                        preview: true) { _ in }
            case "stopAudioPreview":
                self.testSound?.stop()
                self.audioPreview.stop()
            case "playTestTone":
                guard self.captureStart == nil, !self.audioStreamer.isCapturing, let tone = AudioDevices.testSound(melody: body["melody"] as? Bool == true) else { return }
                self.testSound?.stop()
                tone.playbackDeviceIdentifier = body["speaker"] as? String
                self.testSound = tone
                if !tone.play() {
                    self.emitNativeEvent(kind: "preview_error", message: "所选扬声器未能播放测试音")
                }
            case "stopCapture":
                self.captureStart?.cancel()
                self.captureStart = nil
                self.audioStreamer.stop()
                self.updateCaptureMenu(recording: false)
            case "setPaused":
                let paused = (body["paused"] as? Bool) ?? false
                self.audioStreamer.setPaused(paused)
                self.updateStatusIcon(recording: self.audioStreamer.isCapturing && !paused)
            case "setTrackEnabled":
                let track = (body["track"] as? String) ?? "mic"
                let enabled = (body["enabled"] as? Bool) ?? true
                self.audioStreamer.setTrackEnabled(track: track, enabled: enabled) { [weak self] active in
                    self?.emitNativeEvent(kind: "track_state", message: "\(track):\(active ? "on" : "off")")
                }
            case "checkPermissions":
                self.emitPermissionsStatus()
            case "requestPermission":
                let kind = (body["kind"] as? String) ?? "all"
                self.handleRequestPermission(kind: kind)
            case "openPrivacySettings":
                let kind = (body["kind"] as? String) ?? "screenAudio"
                self.openSystemPrivacySettings(kind: kind)
            case "setHideFromScreenShare":
                let hidden = (body["hidden"] as? Bool) ?? false
                self.hideFromScreenShare = hidden
                self.screenShareMenuItem?.state = hidden ? .on : .off
                self.mainWindow.sharingType = hidden ? .none : .readOnly
                self.promptPanel.setHideFromScreenShare(hidden)
            case "togglePromptPanel":
                self.promptPanel.toggle()
            case "focusMainWindow":
                self.showMainWindow()
            default:
                break
            }
        }
    }

    private func currentPermissionsPayload() -> [String: Any] {
        let micAuth = AVCaptureDevice.authorizationStatus(for: .audio)
        let micStatus: String
        switch micAuth {
        case .authorized: micStatus = "granted"
        case .denied: micStatus = "denied"
        case .restricted: micStatus = "restricted"
        case .notDetermined: micStatus = "not_determined"
        @unknown default: micStatus = "not_determined"
        }
        let screenGranted = CGPreflightScreenCaptureAccess()
        return [
            "mic": micStatus,
            "screenAudio": screenGranted ? "granted" : "not_granted",
            "isNativeApp": true,
        ]
    }

    private func emitPermissionsStatus() {
        let payload = currentPermissionsPayload()
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        emitNativeEvent(kind: "permissions_status", message: json)
    }

    private func openSystemPrivacySettings(kind: String) {
        let urlStr =
            kind == "mic"
            ? "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
            : "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        if let url = URL(string: urlStr) {
            NSWorkspace.shared.open(url)
        }
    }

    private func handleRequestPermission(kind: String) {
        if kind == "mic" || kind == "all" {
            let status = AVCaptureDevice.authorizationStatus(for: .audio)
            if status == .notDetermined {
                AVCaptureDevice.requestAccess(for: .audio) { [weak self] _ in
                    DispatchQueue.main.async {
                        self?.emitPermissionsStatus()
                    }
                }
            } else if status == .denied || status == .restricted {
                if kind == "mic" {
                    openSystemPrivacySettings(kind: "mic")
                }
            }
        }
        if kind == "screenAudio" || kind == "all" {
            let granted = CGPreflightScreenCaptureAccess()
            if !granted {
                _ = CGRequestScreenCaptureAccess()
                openSystemPrivacySettings(kind: "screenAudio")
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
            self?.emitPermissionsStatus()
        }
    }

    private func emitNativeEvent(kind: String, message: String) {
        let payload: [String: String] = ["kind": kind, "message": message]
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let jsonStr = String(data: data, encoding: .utf8) else { return }
        let js = "window.__tapeNativeEvent && window.__tapeNativeEvent(\(jsonStr));"
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    private func showNotice(title: String, message: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.alertStyle = .informational
        alert.runModal()
    }
}
