# native-macos

极薄 Swift macOS 原生壳（SwiftPM，macOS 14.2+）。

## 职责边界（保持极薄，不写业务排版逻辑）
1. **双轨音频采集**：`Core Audio Process Tap` 采集指定应用/系统音频 + `AVAudioEngine` 采集麦克风，输出 16 kHz mono float32 PCM 推流至本地 Python Backend。
2. **双窗口管理**：主窗口 `WKWebView`（`#/meeting`）与独立置顶浮窗 `NSPanel`（`#/prompt`，非抢焦点，默认 `sharingType = .none` 防共享屏幕）。
3. **系统集成**：全局热键注册、菜单栏常驻与收音状态显示、拉起/托管本地 Python 服务进程。
