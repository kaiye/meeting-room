import AppKit
import WebKit

@main
@MainActor
final class MeetingRoomApp: NSObject, NSApplicationDelegate, NSWindowDelegate,
                            WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
    private let origin = URL(string: "http://127.0.0.1:18349")!
    private let liveURL = URL(string: "ws://127.0.0.1:18349/api/v1/live")!
    private let recorder = LiveRecorder()
    private var window: NSWindow!
    private var web: WKWebView!
    private var statusItem: NSStatusItem!
    private var loaded = false
    private var loading = false
    private var wantsRecordingPage = false
    private var serviceLabel: NSTextField!

    static func main() {
        let app = NSApplication.shared
        let delegate = MeetingRoomApp()
        app.delegate = delegate
        app.run()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        let config = WKWebViewConfiguration()
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "meetingRoomDesktop")
        web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        serviceLabel = NSTextField(wrappingLabelWithString: desktopText("Connecting to Meeting Room…", "正在连接 Meeting Room 后台服务…"))
        serviceLabel.alignment = .center
        let splash = NSView()
        splash.addSubview(serviceLabel)
        serviceLabel.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            serviceLabel.centerXAnchor.constraint(equalTo: splash.centerXAnchor),
            serviceLabel.centerYAnchor.constraint(equalTo: splash.centerYAnchor),
            serviceLabel.widthAnchor.constraint(lessThanOrEqualToConstant: 520),
        ])
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.minSize = NSSize(width: 780, height: 550)
        window.title = "Meeting Room"
        window.contentView = splash
        window.delegate = self
        window.center()
        configureMenu()
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        recorder.onChange = { [weak self] in self?.updateMenu() }
        recorder.onEvent = { [weak self] event in
            self?.web.callAsyncJavaScript(
                "window.dispatchEvent(new CustomEvent('meeting-room-native-recording', {detail: event}))",
                arguments: ["event": event], in: nil, in: .page, completionHandler: nil
            )
        }
        updateMenu()
        do { try startServer() }
        catch {
            serviceLabel.stringValue = error.localizedDescription
            window.makeKeyAndOrderFront(nil)
            return
        }
        showMeetingRoom()
    }

    private let server = Process()
    private let lifetime = Pipe()
    private let instanceID = UUID().uuidString

    private func startServer() throws {
        let fm = FileManager.default
        let resources = Bundle.main.resourceURL!
        let data = try fm.url(for: .applicationSupportDirectory, in: .userDomainMask,
                              appropriateFor: nil, create: true).appendingPathComponent("Meeting Room")
        let asr = data.appendingPathComponent("asr-service")
        try fm.createDirectory(at: asr, withIntermediateDirectories: true)
        for source in try fm.contentsOfDirectory(at: resources.appendingPathComponent("asr-service"),
                                                  includingPropertiesForKeys: nil) {
            let dest = asr.appendingPathComponent(source.lastPathComponent)
            try Data(contentsOf: source).write(to: dest, options: .atomic)
        }
        let log = data.appendingPathComponent("desktop.log")
        if !fm.fileExists(atPath: log.path) { fm.createFile(atPath: log.path, contents: nil) }
        let handle = try FileHandle(forWritingTo: log)
        try handle.seekToEnd()
        server.standardOutput = handle
        server.standardError = handle
        server.standardInput = lifetime
        server.currentDirectoryURL = data
        server.executableURL = resources.appendingPathComponent("meeting-room-server")
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = resources.path + ":" + asr.appendingPathComponent(".venv/bin").path + ":/usr/bin:/bin:/usr/sbin:/sbin"
        env["MEETING_ROOM_DESKTOP"] = instanceID
        env["MEETING_ROOM_ADDR"] = origin.host! + ":" + String(origin.port!)
        env["MEETING_ROOM_DATA_DIR"] = data.path
        env["MEETING_ROOM_ASR_DIR"] = asr.path
        env["MEETING_ROOM_MODEL_DIR"] = data.appendingPathComponent("models").path
        env["MEETING_ROOM_WEB_DIR"] = resources.appendingPathComponent("web").path
        server.environment = env
        try server.run()
    }

    func applicationWillTerminate(_ notification: Notification) {
        if server.isRunning { server.terminate() }
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        guard frame.isMainFrame, let url = frame.request.url, isLocal(url) else { completionHandler(nil); return }
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { result in completionHandler(result == .OK ? panel.urls : nil) }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        showMeetingRoom()
        return true
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        return false
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard recorder.state != .idle else { return .terminateNow }
        let alert = NSAlert()
        alert.messageText = desktopText("Recording in progress", "这场录音尚未结束")
        alert.informativeText = desktopText("Stop the recording and wait for it to save before quitting.", "请先停止录音，等待保存，再退出 Meeting Room。")
        alert.addButton(withTitle: desktopText("Return to meeting", "返回会议"))
        showMeetingRoom()
        alert.beginSheetModal(for: window)
        return .terminateCancel
    }

    @objc private func showMeetingRoom() {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        if loaded, recorder.state != .idle || wantsRecordingPage {
            revealRecordingPage()
        }
        if !loaded { connect() }
    }

    @objc private func openRecordingPage() {
        wantsRecordingPage = true
        showMeetingRoom()
    }

    private func revealRecordingPage() {
        wantsRecordingPage = false
        web.evaluateJavaScript("""
            if (location.hash !== '#/') location.hash = '#/';
            window.dispatchEvent(new Event('meeting-room-desktop-visible'));
            """, completionHandler: nil)
    }

    private func connect() {
        guard !loading else { return }
        loading = true
        Task {
            let healthURL = origin.appendingPathComponent("healthz")
            for _ in 0..<30 {
                let request = URLRequest(url: healthURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 1)
                if let (_, response) = try? await URLSession.shared.data(for: request),
                   (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "X-Meeting-Room-Instance") == instanceID {
                    web.load(URLRequest(url: origin))
                    return
                }
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
            loading = false
            serviceLabel.stringValue = desktopText("Could not connect to the local server. Check desktop.log in Application Support/Meeting Room.", "无法连接后台服务。请检查服务日志，再从菜单栏重新打开窗口。")
        }
    }

    private func configureMenu() {
        let mainMenu = NSMenu()
        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: desktopText("Quit Meeting Room", "退出 Meeting Room"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)
        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: desktopText("Edit", "编辑"))
        for (title, action, key) in [(desktopText("Undo", "撤销"), "undo:", "z"), (desktopText("Cut", "剪切"), "cut:", "x"),
                                     (desktopText("Copy", "复制"), "copy:", "c"), (desktopText("Paste", "粘贴"), "paste:", "v"),
                                     (desktopText("Select All", "全选"), "selectAll:", "a")] {
            editMenu.addItem(withTitle: title, action: NSSelectorFromString(action), keyEquivalent: key)
        }
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)
        NSApp.mainMenu = mainMenu
    }

    private func updateMenu() {
        let state = recorder.state
        statusItem.button?.image = NSImage(systemSymbolName: state == .idle ? "waveform" : "mic.fill",
                                          accessibilityDescription: "Meeting Room")
        statusItem.button?.contentTintColor = state == .recording ? .systemRed : nil
        let menu = NSMenu()
        menu.addItem(item(desktopText("Open Meeting Room", "打开 Meeting Room"), #selector(showMeetingRoom)))
        if state == .idle {
            menu.addItem(item(desktopText("New recording…", "新建录音…"), #selector(openRecordingPage)))
        } else {
            menu.addItem(.separator())
            let labels: [LiveRecorder.State: String] = [
                .starting: desktopText("Starting", "正在开始"), .recording: desktopText("Recording", "录音中"), .paused: desktopText("Paused", "已暂停"), .stopping: desktopText("Finishing", "正在收尾"),
            ]
            menu.addItem(NSMenuItem(title: "\(labels[state] ?? "") · \(recorder.title)", action: nil, keyEquivalent: ""))
            if state == .recording || state == .paused {
                menu.addItem(item(state == .paused ? desktopText("Resume recording", "继续录音") : desktopText("Pause recording", "暂停录音"), #selector(togglePause)))
                menu.addItem(item(desktopText("Stop recording", "停止录音"), #selector(stopRecording)))
            }
        }
        menu.addItem(.separator())
        menu.addItem(withTitle: desktopText("Quit Meeting Room", "退出 Meeting Room"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        statusItem.menu = menu
    }

    private func item(_ title: String, _ action: Selector) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
        item.target = self
        return item
    }

    @objc private func togglePause() {
        if recorder.state == .paused {
            do { try recorder.resume() }
            catch { recorder.emitError(error.localizedDescription) }
        } else {
            recorder.pause()
        }
    }

    @objc private func stopRecording() { recorder.stop() }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loaded = true
        loading = false
        window.contentView = web
        if wantsRecordingPage { revealRecordingPage() }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        loading = false
        if !loaded { serviceLabel.stringValue = desktopText("Could not load Meeting Room. Reopen the window from the menu bar.", "会议页面加载失败。请从菜单栏重新打开窗口。") }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigation: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let url = navigation.request.url, isLocal(url), navigation.targetFrame?.isMainFrame == true {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
            if navigation.navigationType == .linkActivated, let url = navigation.request.url,
               ["http", "https", "mailto"].contains(url.scheme ?? "") {
                NSWorkspace.shared.open(url)
            }
        }
    }

    private func isLocal(_ url: URL) -> Bool {
        url.scheme == origin.scheme && url.host == origin.host && url.port == origin.port
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, let url = message.frameInfo.request.url, isLocal(url),
              let body = message.body as? [String: Any], let action = body["action"] as? String else {
            replyHandler(nil, desktopText("Unrecognized desktop action", "无法识别的桌面指令"))
            return
        }
        Task {
            do {
                switch action {
                case "language":
                    UserDefaults.standard.set(body["language"] as? String == "zh" ? "zh" : "en", forKey: "interfaceLanguage")
                    configureMenu()
                    updateMenu()
                    replyHandler(true, nil)
                case "start":
                    guard let options = body["options"] as? [String: Any] else { throw Failure(desktopText("Missing meeting details", "缺少会议信息")) }
                    let id = try await recorder.start(at: liveURL, options: options)
                    replyHandler(id, nil)
                case "pause": recorder.pause(); replyHandler(true, nil)
                case "resume": try recorder.resume(); replyHandler(true, nil)
                case "stop": recorder.stop(); replyHandler(true, nil)
                case "downloadSummary":
                    guard let title = body["title"] as? String, let text = body["text"] as? String else {
                        throw Failure(desktopText("Missing summary", "缺少纪要内容"))
                    }
                    let downloads = try FileManager.default.url(for: .downloadsDirectory, in: .userDomainMask,
                                                               appropriateFor: nil, create: true)
                    let file = try SummaryExport.save(title: title, text: text, in: downloads)
                    replyHandler(file.lastPathComponent, nil)
                default: throw Failure(desktopText("Unsupported desktop action", "不支持的桌面指令"))
                }
            } catch {
                replyHandler(nil, error.localizedDescription)
            }
        }
    }
}
