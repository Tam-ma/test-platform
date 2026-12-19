// XCUITest tool server for the Tamma Desktop benchmark (UI driver).
//
// One test method, `testServe`, that stays running and takes JSON commands over a local TCP
// socket (127.0.0.1, one client at a time, one JSON object per line). Every input is a real
// XCUITest event aimed at the Tamma Desktop copy this server launched, and nothing else:
//   - targets are that app's elements (XCUIApplication queries), or points anchored to its
//     window; a point outside the window's frame is refused;
//   - before any input the app is brought to the front, so a click or key never lands in
//     another app's window, even while the person keeps using the Mac;
//   - there is no full-screen capture. The only recording is Xcode's own UI-test recording in
//     the .xcresult bundle; `screenshot` captures the app's window only.
//
// Configuration comes from the test runner's environment. xcodebuild passes any variable named
// TEST_RUNNER_<NAME> to the runner as <NAME>:
//   UIDRIVER_PORT        TCP port (default 47123)
//   UIDRIVER_APP         path to TammaDesktop.app (else UIDRIVER_BUNDLE_ID, default dev.tamma.desktop)
//   UIDRIVER_LAUNCH_ENV  JSON object of environment variables for the app (TAMMA_HOME, PATH, ...)
//
// Request:  {"id": 1, "cmd": "click", "args": {"target": {"role": "button", "label": "Send"}}}
// Response: {"id": 1, "ok": true, "result": {...}}  or  {"id": 1, "ok": false, "error": "..."}
//
// Targets: {"ref": "e12"} (from the last tree), {"id": "..."} (accessibility identifier),
// {"role": "button", "label": "Send", "index": 0}, {"label_contains": "...", "role": "..."},
// or {"x": 100, "y": 200} (screen points inside the app's window, a fallback). Every result
// says how the target was resolved, so the caller can record coordinate fallbacks.
import AppKit
import XCTest

private let typeNames: [XCUIElement.ElementType: String] = [
  .any: "any", .other: "other", .application: "application", .group: "group", .window: "window",
  .sheet: "sheet", .drawer: "drawer", .alert: "alert", .dialog: "dialog", .button: "button",
  .radioButton: "radio", .radioGroup: "radioGroup", .checkBox: "checkbox", .disclosureTriangle: "disclosure",
  .popUpButton: "popUpButton", .comboBox: "comboBox", .menuButton: "menuButton", .toolbarButton: "toolbarButton",
  .popover: "popover", .keyboard: "keyboard", .key: "key", .navigationBar: "navigationBar", .tabBar: "tabBar",
  .tabGroup: "tabGroup", .toolbar: "toolbar", .statusBar: "statusBar", .table: "table", .tableRow: "tableRow",
  .tableColumn: "tableColumn", .outline: "outline", .outlineRow: "outlineRow", .browser: "browser",
  .collectionView: "collectionView", .slider: "slider", .pageIndicator: "pageIndicator",
  .progressIndicator: "progress", .activityIndicator: "activity", .segmentedControl: "segmentedControl",
  .picker: "picker", .pickerWheel: "pickerWheel", .switch: "switch", .toggle: "toggle", .link: "link",
  .image: "image", .icon: "icon", .searchField: "searchField", .scrollView: "scrollView", .scrollBar: "scrollBar",
  .staticText: "text", .textField: "textField", .secureTextField: "secureTextField", .datePicker: "datePicker",
  .textView: "textView", .menu: "menu", .menuItem: "menuItem", .menuBar: "menuBar", .menuBarItem: "menuBarItem",
  .map: "map", .webView: "webView", .incrementArrow: "incrementArrow", .decrementArrow: "decrementArrow",
  .timeline: "timeline", .ratingIndicator: "rating", .valueIndicator: "valueIndicator", .splitGroup: "splitGroup",
  .splitter: "splitter", .relevanceIndicator: "relevance", .colorWell: "colorWell", .helpTag: "helpTag",
  .matte: "matte", .dockItem: "dockItem", .ruler: "ruler", .rulerMarker: "rulerMarker", .grid: "grid",
  .levelIndicator: "levelIndicator", .cell: "cell", .layoutArea: "layoutArea", .layoutItem: "layoutItem",
  .handle: "handle", .stepper: "stepper", .tab: "tab", .touchBar: "touchBar", .statusItem: "statusItem",
]
private let typeByName: [String: XCUIElement.ElementType] = Dictionary(uniqueKeysWithValues: typeNames.map { ($1, $0) })

/// Element types a person can act on. Unnamed ones are reported as accessibility defects.
private let interactive: Set<XCUIElement.ElementType> = [
  .button, .radioButton, .checkBox, .popUpButton, .comboBox, .menuButton, .toolbarButton, .link,
  .textField, .secureTextField, .textView, .searchField, .menuItem, .tab, .switch, .toggle, .slider,
  .disclosureTriangle, .segmentedControl, .stepper, .cell, .outlineRow, .tableRow,
]

private struct Ref {
  let type: XCUIElement.ElementType
  let identifier: String
  let label: String
  let index: Int
  let frame: CGRect
}

private enum ToolError: Error, CustomStringConvertible {
  case bad(String)
  var description: String { if case .bad(let s) = self { return s }; return "error" }
}

final class ToolServer: XCTestCase {
  private var app: XCUIApplication!
  private var refs: [String: Ref] = [:]
  private var issues: [String] = []
  private let pollInterval: TimeInterval = 0.25
  // Window-only recording frames (option): screenshots of the app's own window, never the screen.
  private var frameDir: String?
  private var frameInterval: TimeInterval = 0.5
  private var frameWidth: CGFloat = 1440
  private var lastFrame = Date.distantPast
  private var frameCount = 0
  private var frameErrors = 0
  private var bundleId = "dev.tamma.desktop"
  private var launchedByUs = false

  override func setUp() {
    continueAfterFailure = true
  }

  // XCUITest reports a failed action (element not hittable, not found) as a test issue. Keep the
  // message for the command's answer; the server keeps running.
  override func record(_ issue: XCTIssue) {
    print("UIDRIVER ISSUE \(issue.compactDescription)")
    issues.append(issue.compactDescription)
    if issues.count > 50 { issues.removeFirst(issues.count - 50) }
  }

  func testServe() throws {
    do {
      try serve()
    } catch {
      print("UIDRIVER FAILED \(error)")
      FileHandle.standardOutput.synchronizeFile()
      throw error
    }
  }

  private func serve() throws {
    let env = ProcessInfo.processInfo.environment
    let port = UInt16(env["UIDRIVER_PORT"] ?? "47123") ?? 47123
    app = makeApp(env)

    let server = socket(AF_INET, SOCK_STREAM, 0)
    guard server >= 0 else { throw ToolError.bad("socket() failed") }
    var yes: Int32 = 1
    setsockopt(server, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))
    var addr = sockaddr_in()
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = port.bigEndian
    addr.sin_addr.s_addr = inet_addr("127.0.0.1")
    let bound = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(server, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
    guard bound == 0 else { throw ToolError.bad("bind(127.0.0.1:\(port)) failed: errno \(errno)") }
    listen(server, 1)
    print("UIDRIVER READY port=\(port)")
    FileHandle.standardOutput.synchronizeFile()

    var quit = false
    while !quit {
      // Wait for a client.
      var client: Int32 = -1
      while client < 0 {
        if waitReadable(server, timeout: pollInterval) {
          client = accept(server, nil, nil)
        } else {
          tickFrames()
        }
      }
      var buffer = Data()
      clientLoop: while true {
        if !waitReadable(client, timeout: pollInterval) { tickFrames(); continue }
        var chunk = [UInt8](repeating: 0, count: 65536)
        let n = read(client, &chunk, chunk.count)
        if n <= 0 { break clientLoop }
        buffer.append(contentsOf: chunk[0..<n])
        while let nl = buffer.firstIndex(of: 0x0A) {
          let line = buffer.subdata(in: buffer.startIndex..<nl)
          buffer.removeSubrange(buffer.startIndex...nl)
          guard !line.isEmpty else { continue }
          let (reply, stop) = handle(line)
          var out = (try? JSONSerialization.data(withJSONObject: reply, options: [])) ?? Data("{\"ok\":false,\"error\":\"encode\"}".utf8)
          out.append(0x0A)
          out.withUnsafeBytes { p in
            var off = 0
            while off < out.count {
              let w = write(client, p.baseAddress! + off, out.count - off)
              if w <= 0 { break }
              off += w
            }
          }
          if stop { quit = true; break clientLoop }
        }
      }
      close(client)
    }
    close(server)
  }

  // MARK: - plumbing

  private func makeApp(_ env: [String: String]) -> XCUIApplication {
    let a: XCUIApplication
    if let path = env["UIDRIVER_APP"], !path.isEmpty {
      a = XCUIApplication(url: URL(fileURLWithPath: path))
      bundleId = Bundle(url: URL(fileURLWithPath: path))?.bundleIdentifier ?? bundleId
    } else {
      bundleId = env["UIDRIVER_BUNDLE_ID"] ?? bundleId
      a = XCUIApplication(bundleIdentifier: bundleId)
    }
    if let raw = env["UIDRIVER_LAUNCH_ENV"], let data = raw.data(using: .utf8),
       let obj = try? JSONSerialization.jsonObject(with: data) as? [String: String] {
      a.launchEnvironment = obj
    }
    return a
  }

  private func waitReadable(_ fd: Int32, timeout: TimeInterval) -> Bool {
    var p = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
    let r = poll(&p, 1, Int32(timeout * 1000))
    return r > 0
  }

  private func handle(_ line: Data) -> ([String: Any], Bool) {
    guard let obj = try? JSONSerialization.jsonObject(with: line) as? [String: Any] else {
      return (["ok": false, "error": "bad json"], false)
    }
    let id = obj["id"] ?? NSNull()
    let cmd = obj["cmd"] as? String ?? ""
    let args = obj["args"] as? [String: Any] ?? [:]
    issues.removeAll()
    let started = Date()
    do {
      var result = try dispatch(cmd, args)
      if !issues.isEmpty { result["xcui_issues"] = issues }
      result["ms"] = Int(Date().timeIntervalSince(started) * 1000)
      // An XCUITest issue during an action means the action did not happen as asked.
      if !issues.isEmpty && !["tree", "find", "screenshot", "ping", "status", "window_frames"].contains(cmd) {
        return (["id": id, "ok": false, "error": issues.joined(separator: " | "), "result": result], cmd == "quit")
      }
      return (["id": id, "ok": true, "result": result], cmd == "quit")
    } catch {
      return (["id": id, "ok": false, "error": "\(error)", "xcui_issues": issues], false)
    }
  }

  private func dispatch(_ cmd: String, _ a: [String: Any]) throws -> [String: Any] {
    // Input and reading only ever go to the copy this server launched, never to another copy
    // (the person's own Tamma Desktop) that the same bundle id would also match.
    if !launchedByUs && !["ping", "status", "launch", "quit", "wait", "terminate", "window_frames"].contains(cmd) {
      throw ToolError.bad("launch the app first (launch_app)")
    }
    switch cmd {
    case "ping":
      return ["pong": true, "state": stateName(app.state)]
    case "status":
      return ["state": stateName(app.state), "windows": app.windows.count, "frames": frameCount, "frame_errors": frameErrors]
    case "launch":
      // XCUIApplication.launch() quits a running copy of the app first. Never let that hit a
      // copy this server did not start (the person's own Tamma Desktop).
      if app.state == .notRunning {
        let others = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
        if !others.isEmpty {
          throw ToolError.bad("Tamma Desktop is already running (pid \(others.map { String($0.processIdentifier) }.joined(separator: ", "))). Not launching: launching would quit that copy.")
        }
      }
      // An "env" override applies to this launch only (the runner's placement check uses a
      // scratch data folder); the next launch gets the run's own environment again.
      let base = app.launchEnvironment
      if let env = a["env"] as? [String: String] { app.launchEnvironment = base.merging(env) { $1 } }
      app.launch()
      app.launchEnvironment = base
      launchedByUs = true
      let ok = app.windows.firstMatch.waitForExistence(timeout: (a["timeout"] as? Double) ?? 30)
      return ["state": stateName(app.state), "window": ok]
    case "activate":
      app.activate()
      return ["state": stateName(app.state)]
    case "terminate":
      // Only ever quit the copy this server launched.
      guard launchedByUs else { return ["state": stateName(app.state), "skipped": "not launched by this server"] }
      if app.state != .notRunning { app.terminate() }
      return ["state": stateName(app.state)]
    case "tree":
      return try tree(a)
    case "find":
      return try find(a)
    case "screenshot":
      return try screenshot(a)
    case "move":
      let c = try coordinate(x: num(a["x"]), y: num(a["y"]))
      let front = try bringToFront()
      c.hover()
      return ["at": [num(a["x"]), num(a["y"])], "activated": front]
    case "hover":
      let t = try resolve(a["target"])
      let front = try bringToFront()
      t.act { $0.hover() } coord: { $0.hover() }
      return t.info.merging(["activated": front]) { $1 }
    case "click":
      let t = try resolve(a["target"])
      let front = try bringToFront()
      t.act { $0.click() } coord: { $0.click() }
      return t.info.merging(["activated": front]) { $1 }
    case "double_click":
      let t = try resolve(a["target"])
      let front = try bringToFront()
      t.act { $0.doubleClick() } coord: { $0.doubleClick() }
      return t.info.merging(["activated": front]) { $1 }
    case "right_click":
      let t = try resolve(a["target"])
      let front = try bringToFront()
      t.act { $0.rightClick() } coord: { $0.rightClick() }
      return t.info.merging(["activated": front]) { $1 }
    case "type":
      let text = a["text"] as? String ?? ""
      if let target = a["target"] {
        let t = try resolve(target)
        let front = try bringToFront()
        t.act { $0.click(); $0.typeText(text) } coord: { $0.click(); self.app.typeText(text) }
        return t.info.merging(["typed": text.count, "activated": front]) { $1 }
      }
      let front = try bringToFront()
      app.typeText(text)
      return ["typed": text.count, "activated": front]
    case "key":
      let (key, flags) = try parseKey(a["key"] as? String ?? "")
      let front = try bringToFront()
      app.typeKey(key, modifierFlags: flags)
      return ["key": a["key"] as? String ?? "", "activated": front]
    case "scroll":
      let dx = CGFloat(num(a["dx"] ?? 0)), dy = CGFloat(num(a["dy"] ?? 0))
      if let target = a["target"] {
        let t = try resolve(target)
        let front = try bringToFront()
        t.act { $0.scroll(byDeltaX: dx, deltaY: dy) } coord: { $0.scroll(byDeltaX: dx, deltaY: dy) }
        return t.info.merging(["activated": front]) { $1 }
      }
      let w = app.windows.firstMatch
      guard w.exists else { throw ToolError.bad("the app has no window to scroll") }
      let front = try bringToFront()
      w.scroll(byDeltaX: dx, deltaY: dy)
      return ["scrolled": [dx, dy], "activated": front]
    case "drag":
      let from = try resolve(a["from"]), to = try resolve(a["to"])
      let front = try bringToFront()
      from.coord.click(forDuration: 0.2, thenDragTo: to.coord)
      return ["from": from.info, "to": to.info, "activated": front]
    case "wait_for":
      return try waitFor(a)
    case "wait":
      let s = min(max(num(a["seconds"] ?? 1), 0), 600)
      let end = Date().addingTimeInterval(s)
      while Date() < end { tickFrames(); Thread.sleep(forTimeInterval: min(0.1, max(0, end.timeIntervalSinceNow))) }
      return ["waited_s": s]
    case "window_frames":
      // Recording of the app's window only: a screenshot of that window at a fixed interval,
      // written into this runner's own temporary folder (the runner is sandboxed). The caller
      // collects the files from "dir" and joins them into a video. {"on": false} stops it.
      if (a["on"] as? Bool) ?? true {
        let dir = (NSTemporaryDirectory() as NSString).appendingPathComponent("frames-\(Int(Date().timeIntervalSince1970))")
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        frameDir = dir
        frameInterval = max(0.2, num(a["interval"] ?? 0.5))
        frameWidth = CGFloat(num(a["width"] ?? 1440))
        frameCount = 0
        frameErrors = 0
        tickFrames(force: true)
        return ["dir": dir, "frames": frameCount, "errors": frameErrors]
      }
      let dir = frameDir
      frameDir = nil
      return ["dir": dir ?? NSNull(), "frames": frameCount, "errors": frameErrors]
    case "quit":
      frameDir = nil
      return ["bye": true]
    default:
      throw ToolError.bad("unknown command \(cmd)")
    }
  }

  // MARK: - window-only frames

  private func tickFrames(force: Bool = false) {
    guard let dir = frameDir else { return }
    if !force && Date().timeIntervalSince(lastFrame) < frameInterval { return }
    lastFrame = Date()
    guard app.state == .runningForeground || app.state == .runningBackground else { return }
    let w = app.windows.firstMatch
    guard w.exists else { return }
    let shot = w.screenshot()
    guard shot.image.size.width > 10, let jpeg = scaledJpeg(shot.image, width: frameWidth, quality: 0.6) else { frameErrors += 1; return }
    let name = String(format: "%@/f%07d_%013.0f.jpg", dir, frameCount, Date().timeIntervalSince1970 * 1000)
    if FileManager.default.createFile(atPath: name, contents: jpeg) { frameCount += 1 } else { frameErrors += 1 }
  }

  // MARK: - keeping input inside the app

  /// Brings the launched copy to the front before any input, so the system delivers the click or
  /// key to its window and never to whatever window the person has in front. Returns true when it
  /// had to activate the app.
  private func bringToFront() throws -> Bool {
    guard app.state == .runningForeground || app.state == .runningBackground else {
      throw ToolError.bad("the app is not running")
    }
    if app.state == .runningForeground { return false }
    app.activate()
    let end = Date().addingTimeInterval(5)
    while app.state != .runningForeground && Date() < end { Thread.sleep(forTimeInterval: 0.1) }
    guard app.state == .runningForeground else { throw ToolError.bad("could not bring the app to the front; no input sent") }
    return true
  }

  private func scaledJpeg(_ image: NSImage, width: CGFloat, quality: Double) -> Data? {
    guard let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else { return nil }
    let scale = min(1, width / CGFloat(cg.width))
    let w = Int(CGFloat(cg.width) * scale), h = Int(CGFloat(cg.height) * scale)
    guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
    ctx.interpolationQuality = .medium
    ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
    guard let scaled = ctx.makeImage() else { return nil }
    return NSBitmapImageRep(cgImage: scaled).representation(using: .jpeg, properties: [.compressionFactor: quality])
  }

  // MARK: - accessibility tree

  private func tree(_ a: [String: Any]) throws -> [String: Any] {
    let maxNodes = Int(num(a["max_nodes"] ?? 600))
    let textLimit = Int(num(a["text_limit"] ?? 240))
    let includeMenu = (a["include_menu"] as? Bool) ?? false
    let all = (a["all"] as? Bool) ?? false
    guard app.state == .runningForeground || app.state == .runningBackground else {
      return ["state": stateName(app.state), "nodes": [], "lines": "(the app is not running)"]
    }
    let snap = try app.snapshot()
    refs.removeAll()
    var seen: [String: Int] = [:]
    var nodes: [[String: Any]] = []
    var lines: [String] = []
    var unnamed: [[String: Any]] = []
    var count = 0
    var truncated = false

    func visit(_ s: XCUIElementSnapshot, depth: Int) {
      if s.elementType == .menuBar && !includeMenu { return }
      let label = s.label, ident = s.identifier
      let value = (s.value as? String) ?? (s.value.map { "\($0)" } ?? "")
      let title = s.title, ph = s.placeholderValue ?? ""
      let key = "\(s.elementType.rawValue)\u{0}\(ident)\u{0}\(label)"
      let idx = seen[key, default: 0]
      seen[key] = idx + 1
      let hasText = !label.isEmpty || !ident.isEmpty || !value.isEmpty || !title.isEmpty || !ph.isEmpty
      let keep = all || hasText || interactive.contains(s.elementType) || s.elementType == .window || s.elementType == .sheet || s.elementType == .dialog || s.elementType == .alert
      var childDepth = depth
      if keep && s.frame.width > 0 && s.frame.height > 0 {
        if count >= maxNodes { truncated = true; return }
        count += 1
        let ref = "e\(count)"
        refs[ref] = Ref(type: s.elementType, identifier: ident, label: label, index: idx, frame: s.frame)
        let role = typeNames[s.elementType] ?? "type\(s.elementType.rawValue)"
        let f = s.frame
        let frame = [Int(f.minX), Int(f.minY), Int(f.width), Int(f.height)]
        var node: [String: Any] = ["ref": ref, "role": role, "depth": depth, "frame": frame, "enabled": s.isEnabled]
        if !label.isEmpty { node["label"] = clip(label, textLimit) }
        if !ident.isEmpty { node["id"] = ident }
        if !value.isEmpty { node["value"] = clip(value, textLimit) }
        if !title.isEmpty { node["title"] = clip(title, textLimit) }
        if !ph.isEmpty { node["placeholder"] = clip(ph, textLimit) }
        if s.isSelected { node["selected"] = true }
        nodes.append(node)
        var line = String(repeating: " ", count: min(depth, 12)) + "\(ref) \(role)"
        if !label.isEmpty { line += " \"\(clip(label, textLimit))\"" }
        if !title.isEmpty && title != label { line += " title=\"\(clip(title, textLimit))\"" }
        if !ident.isEmpty { line += " id=\(ident)" }
        if !value.isEmpty && value != label { line += " value=\"\(clip(value, textLimit))\"" }
        if !ph.isEmpty { line += " placeholder=\"\(clip(ph, 80))\"" }
        if !s.isEnabled { line += " (disabled)" }
        if s.isSelected { line += " (selected)" }
        line += " @\(frame[0]),\(frame[1]) \(frame[2])x\(frame[3])"
        if interactive.contains(s.elementType) && label.isEmpty && ident.isEmpty && title.isEmpty && ph.isEmpty {
          line += " [UNNAMED]"
          unnamed.append(["ref": ref, "role": role, "frame": frame, "value": clip(value, 80)])
        }
        lines.append(line)
        childDepth = depth + 1
      }
      for c in s.children { visit(c, depth: childDepth) }
    }
    visit(snap, depth: 0)
    return ["state": stateName(app.state), "count": count, "truncated": truncated, "nodes": nodes, "lines": lines.joined(separator: "\n"), "unnamed": unnamed]
  }

  private func find(_ a: [String: Any]) throws -> [String: Any] {
    let q = try query(a)
    let n = min(q.count, 20)
    var out: [[String: Any]] = []
    for i in 0..<n {
      let e = q.element(boundBy: i)
      let f = e.frame
      out.append(["index": i, "role": typeNames[e.elementType] ?? "?", "label": clip(e.label, 200), "id": e.identifier, "frame": [Int(f.minX), Int(f.minY), Int(f.width), Int(f.height)], "hittable": e.isHittable])
    }
    return ["count": q.count, "matches": out]
  }

  /// The app's front window only. There is no full-screen capture.
  private func screenshot(_ a: [String: Any]) throws -> [String: Any] {
    let scope = "window"
    let w = app.windows.firstMatch
    guard w.exists else { throw ToolError.bad("the app has no window to capture") }
    let frame = w.frame
    let shot = w.screenshot()
    let width = CGFloat(num(a["width"] ?? 1400))
    guard let jpeg = scaledJpeg(shot.image, width: width, quality: 0.75) else { throw ToolError.bad("could not encode the screenshot") }
    let size = shot.image.size
    return ["jpeg_base64": jpeg.base64EncodedString(), "scope": scope, "points": [Int(size.width), Int(size.height)], "window_frame": [Int(frame.minX), Int(frame.minY), Int(frame.width), Int(frame.height)]]
  }

  private func waitFor(_ a: [String: Any]) throws -> [String: Any] {
    let timeout = min(max(num(a["timeout"] ?? 10), 0), 900)
    let gone = (a["gone"] as? Bool) ?? false
    let end = Date().addingTimeInterval(timeout)
    let started = Date()
    guard let target = a["target"] as? [String: Any] else { throw ToolError.bad("wait_for needs a target") }
    while true {
      let q = try query(target)
      let exists = q.count > 0 && q.element(boundBy: Int(num(target["index"] ?? 0))).exists
      if exists != gone {
        return ["found": !gone, "gone": gone, "after_s": Date().timeIntervalSince(started)]
      }
      if Date() >= end { return ["found": false, "timed_out": true, "after_s": timeout] }
      tickFrames()
      Thread.sleep(forTimeInterval: 0.5)
    }
  }

  // MARK: - targets

  private struct Resolved {
    let element: XCUIElement?
    let coord: XCUICoordinate
    let info: [String: Any]
    func act(_ onElement: (XCUIElement) -> Void, coord onCoord: (XCUICoordinate) -> Void) {
      if let e = element { onElement(e) } else { onCoord(coord) }
    }
  }

  /// A query over the whole app for role / identifier / label / label_contains.
  private func query(_ t: [String: Any]) throws -> XCUIElementQuery {
    var type = XCUIElement.ElementType.any
    if let r = t["role"] as? String, !r.isEmpty {
      guard let ty = typeByName[r] else { throw ToolError.bad("unknown role \(r); use one of: \(typeByName.keys.sorted().joined(separator: ", "))") }
      type = ty
    }
    var q = app.descendants(matching: type)
    if let id = t["id"] as? String, !id.isEmpty { q = q.matching(identifier: id) }
    if let l = t["label"] as? String, !l.isEmpty { q = q.matching(NSPredicate(format: "label == %@ OR title == %@", l, l)) }
    if let l = t["label_contains"] as? String, !l.isEmpty { q = q.matching(NSPredicate(format: "label CONTAINS[c] %@ OR title CONTAINS[c] %@ OR value CONTAINS[c] %@", l, l, l)) }
    return q
  }

  private func resolve(_ any: Any?) throws -> Resolved {
    guard let t = any as? [String: Any] else { throw ToolError.bad("missing target") }
    if let ref = t["ref"] as? String {
      guard let r = refs[ref] else { throw ToolError.bad("unknown ref \(ref): take a new tree first") }
      // Re-find the element by what it is, not where it was.
      if !r.identifier.isEmpty || !r.label.isEmpty {
        var q = app.descendants(matching: r.type)
        if !r.identifier.isEmpty { q = q.matching(identifier: r.identifier) }
        if !r.label.isEmpty { q = q.matching(NSPredicate(format: "label == %@", r.label)) }
        if q.count > r.index {
          let e = q.element(boundBy: r.index)
          if e.exists {
            try checkInside(e)
            let by = !r.identifier.isEmpty ? "id" : "role+label"
            return Resolved(element: e, coord: e.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)), info: ["resolved_by": by, "ref": ref, "role": typeNames[r.type] ?? "?", "label": clip(r.label, 120), "id": r.identifier])
          }
        }
      }
      // No name to find it by (or it moved): fall back to where the tree last saw it.
      let c = try coordinate(x: Double(r.frame.midX), y: Double(r.frame.midY))
      return Resolved(element: nil, coord: c, info: ["resolved_by": "coordinates", "ref": ref, "role": typeNames[r.type] ?? "?", "label": clip(r.label, 120), "id": r.identifier, "fallback_reason": r.identifier.isEmpty && r.label.isEmpty ? "element has no accessible name or identifier" : "element not found again by its name", "at": [Int(r.frame.midX), Int(r.frame.midY)]])
    }
    if t["x"] != nil && t["y"] != nil && t["role"] == nil && t["id"] == nil && t["label"] == nil && t["label_contains"] == nil {
      let x = num(t["x"]), y = num(t["y"])
      return Resolved(element: nil, coord: try coordinate(x: x, y: y), info: ["resolved_by": "coordinates", "at": [Int(x), Int(y)], "fallback_reason": "caller gave coordinates"])
    }
    let q = try query(t)
    let index = Int(num(t["index"] ?? 0))
    let count = q.count
    guard count > index else { throw ToolError.bad("no element matches \(describe(t)) (found \(count))") }
    let e = q.element(boundBy: index)
    try checkInside(e)
    let by = t["id"] != nil ? "id" : "role+label"
    return Resolved(element: e, coord: e.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)), info: ["resolved_by": by, "matches": count, "role": typeNames[e.elementType] ?? "?", "label": clip(e.label, 120), "id": e.identifier])
  }

  /// The app's own menus sit outside its window (menu bar, open menus); acting on them by element is fine.
  private let menuTypes: Set<XCUIElement.ElementType> = [.menuBar, .menuBarItem, .menu, .menuItem]

  /// An element is acted on at the middle of its frame. Refuse it when that point is outside every
  /// window of the app (WebKit can report wrong frames, for example on a second display), so a click
  /// never lands in another app's window.
  private func checkInside(_ e: XCUIElement) throws {
    if menuTypes.contains(e.elementType) { return }
    let f = e.frame
    let p = CGPoint(x: f.midX, y: f.midY)
    let windows = app.windows
    var frames: [String] = []
    for i in 0..<windows.count {
      let w = windows.element(boundBy: i)
      guard w.exists else { continue }
      let wf = w.frame
      frames.append("\(Int(wf.minX)),\(Int(wf.minY)) \(Int(wf.width))x\(Int(wf.height))")
      if wf.contains(p) { return }
    }
    throw ToolError.bad("the element's middle \(Int(p.x)),\(Int(p.y)) is outside the Tamma window (\(frames.joined(separator: "; "))); refused. If the window is on a second display, its element frames can be wrong.")
  }

  /// A point given in the tree's coordinates, anchored to the app window that contains it.
  /// A point outside every window of the app is refused: input never goes outside the app.
  private func coordinate(x: Double, y: Double) throws -> XCUICoordinate {
    let p = CGPoint(x: x, y: y)
    let windows = app.windows
    var frames: [String] = []
    for i in 0..<windows.count {
      let w = windows.element(boundBy: i)
      guard w.exists else { continue }
      let f = w.frame
      frames.append("\(Int(f.minX)),\(Int(f.minY)) \(Int(f.width))x\(Int(f.height))")
      // Inset by one point so an edge point cannot round onto the next window.
      if f.insetBy(dx: 1, dy: 1).contains(p) {
        return w.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x - Double(f.minX), dy: y - Double(f.minY)))
      }
    }
    if frames.isEmpty { throw ToolError.bad("the app has no window; coordinates refused") }
    throw ToolError.bad("point \(Int(x)),\(Int(y)) is outside the Tamma window (\(frames.joined(separator: "; "))); refused")
  }

  private func parseKey(_ spec: String) throws -> (String, XCUIElement.KeyModifierFlags) {
    var flags: XCUIElement.KeyModifierFlags = []
    var key = ""
    for raw in spec.lowercased().split(separator: "+").map(String.init) {
      switch raw {
      case "cmd", "command": flags.insert(.command)
      case "shift": flags.insert(.shift)
      case "alt", "option", "opt": flags.insert(.option)
      case "ctrl", "control": flags.insert(.control)
      case "fn": flags.insert(.function)
      case "return", "enter": key = XCUIKeyboardKey.return.rawValue
      case "escape", "esc": key = XCUIKeyboardKey.escape.rawValue
      case "tab": key = XCUIKeyboardKey.tab.rawValue
      case "space": key = XCUIKeyboardKey.space.rawValue
      case "delete", "backspace": key = XCUIKeyboardKey.delete.rawValue
      case "forwarddelete": key = XCUIKeyboardKey.forwardDelete.rawValue
      case "up": key = XCUIKeyboardKey.upArrow.rawValue
      case "down": key = XCUIKeyboardKey.downArrow.rawValue
      case "left": key = XCUIKeyboardKey.leftArrow.rawValue
      case "right": key = XCUIKeyboardKey.rightArrow.rawValue
      case "home": key = XCUIKeyboardKey.home.rawValue
      case "end": key = XCUIKeyboardKey.end.rawValue
      case "pageup": key = XCUIKeyboardKey.pageUp.rawValue
      case "pagedown": key = XCUIKeyboardKey.pageDown.rawValue
      default:
        if raw.count == 1 { key = raw } else { throw ToolError.bad("unknown key \(raw)") }
      }
    }
    if key.isEmpty { throw ToolError.bad("no key in \(spec)") }
    return (key, flags)
  }

  private func describe(_ t: [String: Any]) -> String {
    t.map { "\($0.key)=\($0.value)" }.sorted().joined(separator: " ")
  }

  private func num(_ v: Any?) -> Double {
    if let d = v as? Double { return d }
    if let i = v as? Int { return Double(i) }
    if let n = v as? NSNumber { return n.doubleValue }
    if let s = v as? String, let d = Double(s) { return d }
    return 0
  }

  private func clip(_ s: String, _ n: Int) -> String {
    let one = s.replacingOccurrences(of: "\n", with: " ⏎ ")
    return one.count > n ? String(one.prefix(n)) + "…" : one
  }

  private func stateName(_ s: XCUIApplication.State) -> String {
    switch s {
    case .notRunning: return "not_running"
    case .runningBackground: return "background"
    case .runningForeground: return "foreground"
    default: return "unknown"
    }
  }
}
