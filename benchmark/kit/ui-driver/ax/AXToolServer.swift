// AX tool server for the Tamma Desktop benchmark (UI driver, default since 2026-12-03).
//
// Same JSON-lines protocol and command names as the XCUITest tool server (UITests/ToolServer.swift,
// kept but off by default), with no XCUITest and no macOS Automation Mode (so no "automation is
// running" banner). Everything goes to the one Tamma Desktop process this server launched:
//   - it reads that process's Accessibility tree (AXUIElementCreateApplication(pid));
//   - click = AXPress on the element; then AXConfirm / AXPick; only if the element has no action,
//     a mouse click posted to that process (CGEventPostToPid) at the element's middle. Every
//     fallback is reported in the result ("action_fallback"), so the runner logs it as a defect;
//   - type = AXSelectedText on the focused field (WebKit inserts it as typing), or key events
//     posted to that process; key / scroll / hover / drag = events posted to that process only;
//   - a point outside the app's windows is refused; nothing is ever posted globally;
//   - screenshots and recording frames are of the app's window only (ScreenCaptureKit, a
//     desktop-independent window filter): nothing else on the screen is captured.
// It needs Accessibility and Screen Recording for the app that starts the runner (e.g. T3 Code).
//
// Configuration (environment): UIDRIVER_PORT (default 47123), UIDRIVER_APP (path to
// TammaDesktop.app), UIDRIVER_LAUNCH_ENV (JSON object: the app's environment).
// Request:  {"id": 1, "cmd": "click", "args": {"target": {"role": "button", "label": "Send"}}}
// Response: {"id": 1, "ok": true, "result": {...}}  or  {"id": 1, "ok": false, "error": "..."}
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ScreenCaptureKit

// MARK: - names

private let roleNames: [String: String] = [
  "AXApplication": "application", "AXWindow": "window", "AXSheet": "sheet", "AXDrawer": "drawer",
  "AXButton": "button", "AXRadioButton": "radio", "AXRadioGroup": "radioGroup", "AXCheckBox": "checkbox",
  "AXDisclosureTriangle": "disclosure", "AXPopUpButton": "popUpButton", "AXComboBox": "comboBox",
  "AXMenuButton": "menuButton", "AXToolbar": "toolbar", "AXTabGroup": "tabGroup", "AXTable": "table",
  "AXRow": "tableRow", "AXColumn": "tableColumn", "AXOutline": "outline", "AXBrowser": "browser",
  "AXSlider": "slider", "AXProgressIndicator": "progress", "AXBusyIndicator": "activity", "AXImage": "image",
  "AXTextField": "textField", "AXTextArea": "textView", "AXStaticText": "text", "AXLink": "link",
  "AXGroup": "group", "AXScrollArea": "scrollView", "AXScrollBar": "scrollBar", "AXWebArea": "webView",
  "AXMenuBar": "menuBar", "AXMenuBarItem": "menuBarItem", "AXMenu": "menu", "AXMenuItem": "menuItem",
  "AXList": "list", "AXCell": "cell", "AXSplitGroup": "splitGroup", "AXSplitter": "splitter",
  "AXHeading": "heading", "AXIncrementor": "stepper", "AXColorWell": "colorWell", "AXGrid": "grid",
  "AXLevelIndicator": "levelIndicator", "AXDateField": "datePicker", "AXLayoutArea": "layoutArea",
  "AXHelpTag": "helpTag", "AXValueIndicator": "valueIndicator", "AXSegmentedControl": "segmentedControl",
]
private let subroleNames: [String: String] = [
  "AXSearchField": "searchField", "AXSecureTextField": "secureTextField", "AXSwitch": "switch",
  "AXDialog": "dialog", "AXTabButton": "tab", "AXToggle": "toggle",
]
private let interactive: Set<String> = [
  "button", "radio", "checkbox", "popUpButton", "comboBox", "menuButton", "link", "textField", "secureTextField",
  "textView", "searchField", "menuItem", "tab", "switch", "toggle", "slider", "disclosure", "segmentedControl", "stepper",
]
private let menuRoles: Set<String> = ["menuBar", "menuBarItem", "menu", "menuItem"]

enum ToolError: Error, CustomStringConvertible {
  case bad(String)
  var description: String { if case .bad(let s) = self { return s }; return "error" }
}

// MARK: - AX helpers

func axAttr(_ e: AXUIElement, _ name: String) -> CFTypeRef? {
  var v: CFTypeRef?
  return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
}

func axString(_ v: CFTypeRef?) -> String {
  guard let v else { return "" }
  if let s = v as? String { return s }
  if let n = v as? NSNumber { return n.stringValue }
  if let a = v as? NSAttributedString { return a.string }
  return ""
}

func axFrame(_ e: AXUIElement) -> CGRect? {
  guard let pv = axAttr(e, kAXPositionAttribute), let sv = axAttr(e, kAXSizeAttribute) else { return nil }
  guard CFGetTypeID(pv) == AXValueGetTypeID(), CFGetTypeID(sv) == AXValueGetTypeID() else { return nil }
  var p = CGPoint.zero, s = CGSize.zero
  AXValueGetValue(pv as! AXValue, .cgPoint, &p)
  AXValueGetValue(sv as! AXValue, .cgSize, &s)
  return CGRect(origin: p, size: s)
}

func axChildren(_ e: AXUIElement) -> [AXUIElement] {
  (axAttr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}

func axActions(_ e: AXUIElement) -> [String] {
  var names: CFArray?
  guard AXUIElementCopyActionNames(e, &names) == .success else { return [] }
  return (names as? [String]) ?? []
}

/// One read of everything the tree needs from an element.
struct Info {
  var role = "", subrole = "", title = "", label = "", value = "", ident = "", placeholder = ""
  var enabled = true, selected = false, focused = false
  var frame: CGRect?
  var children: [AXUIElement] = []
  var name: String {
    if let s = subroleNames[subrole] { return s }
    if let r = roleNames[role] { return r }
    return role.hasPrefix("AX") ? String(role.dropFirst(2)).prefix(1).lowercased() + String(role.dropFirst(3)) : role
  }
}

private let infoAttrs = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute,
                         kAXIdentifierAttribute, kAXPlaceholderValueAttribute, kAXEnabledAttribute, kAXSelectedAttribute,
                         kAXFocusedAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXChildrenAttribute, "AXDOMIdentifier"] as [String]

func axInfo(_ e: AXUIElement) -> Info {
  var out = Info()
  var raw: CFArray?
  guard AXUIElementCopyMultipleAttributeValues(e, infoAttrs as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &raw) == .success,
        let vals = raw as? [AnyObject], vals.count == infoAttrs.count else { return out }
  func ok(_ v: AnyObject) -> CFTypeRef? {
    let cf = v as CFTypeRef
    if CFGetTypeID(cf) == AXValueGetTypeID() && AXValueGetType(cf as! AXValue) == .axError { return nil }
    return cf
  }
  out.role = axString(ok(vals[0]))
  out.subrole = axString(ok(vals[1]))
  out.title = axString(ok(vals[2]))
  out.label = axString(ok(vals[3]))
  out.value = axString(ok(vals[4]))
  out.ident = axString(ok(vals[5]))
  if out.ident.isEmpty { out.ident = axString(ok(vals[13])) }
  out.placeholder = axString(ok(vals[6]))
  if let b = ok(vals[7]) as? Bool { out.enabled = b }
  if let b = ok(vals[8]) as? Bool { out.selected = b }
  if let b = ok(vals[9]) as? Bool { out.focused = b }
  if let pv = ok(vals[10]), let sv = ok(vals[11]), CFGetTypeID(pv) == AXValueGetTypeID(), CFGetTypeID(sv) == AXValueGetTypeID() {
    var p = CGPoint.zero, s = CGSize.zero
    AXValueGetValue(pv as! AXValue, .cgPoint, &p)
    AXValueGetValue(sv as! AXValue, .cgSize, &s)
    out.frame = CGRect(origin: p, size: s)
  }
  out.children = (ok(vals[12]) as? [AXUIElement]) ?? []
  return out
}

func blocking<T>(_ f: @escaping () async throws -> T) throws -> T {
  let sem = DispatchSemaphore(value: 0)
  var result: Result<T, Error>?
  Task.detached {
    do { result = .success(try await f()) } catch { result = .failure(error) }
    sem.signal()
  }
  sem.wait()
  return try result!.get()
}

// MARK: - server

struct Ref {
  let element: AXUIElement
  let role: String
  let label: String
  let ident: String
  let index: Int
  let frame: CGRect
}

final class Server {
  let port: UInt16
  let appURL: URL?
  var launchEnv: [String: String]
  var bundleId = "dev.tamma.desktop"
  var pid: pid_t = 0
  var running: NSRunningApplication?
  var appEl: AXUIElement?
  var refs: [String: Ref] = [:]
  // window-only recording frames
  let frameQueue = DispatchQueue(label: "frames")
  var frameTimer: DispatchSourceTimer?
  var frameDir: String?
  var frameWidth: CGFloat = 1440
  var frameCount = 0
  var frameErrors = 0
  var scWindow: SCWindow?
  var activateForKeys = false
  // Focus guard: Tamma Desktop brings itself to the front on its own (at start, after a folder is
  // chosen, ...). Each time, the focus goes straight back to the app the person last used.
  var lastOtherApp: NSRunningApplication?
  var allowActivationUntil = Date.distantPast
  var focusReturns: [[String: Any]] = []
  let focusLock = NSLock()
  var lastActionErrors: [String] = []

  init() {
    let env = ProcessInfo.processInfo.environment
    port = UInt16(env["UIDRIVER_PORT"] ?? "47123") ?? 47123
    appURL = env["UIDRIVER_APP"].flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0) }
    if let u = appURL, let b = Bundle(url: u)?.bundleIdentifier { bundleId = b }
    launchEnv = [:]
    activateForKeys = env["UIDRIVER_ACTIVATE_FOR_KEYS"] == "1"
    lastOtherApp = NSWorkspace.shared.frontmostApplication
    if let raw = env["UIDRIVER_LAUNCH_ENV"], let d = raw.data(using: .utf8), let o = try? JSONSerialization.jsonObject(with: d) as? [String: String] { launchEnv = o }
  }

  func startFocusGuard() {
    NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] note in
      guard let self, let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
      if self.pid == 0 || app.processIdentifier != self.pid {
        if app.processIdentifier != getpid() { self.lastOtherApp = app }
        return
      }
      // Tamma became the frontmost app.
      if Date() < self.allowActivationUntil { return }
      guard let back = self.lastOtherApp, !back.isTerminated, back.processIdentifier != self.pid else { return }
      let ok = back.activate(options: [])
      self.focusLock.lock()
      self.focusReturns.append(["at": ISO8601DateFormatter().string(from: Date()), "given_back_to": back.localizedName ?? "previous app", "ok": ok])
      self.focusLock.unlock()
    }
  }

  // ---- socket loop (a background thread; the main thread runs the run loop) ----

  func serve() {
    let server = socket(AF_INET, SOCK_STREAM, 0)
    var yes: Int32 = 1
    setsockopt(server, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))
    var addr = sockaddr_in()
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = port.bigEndian
    addr.sin_addr.s_addr = inet_addr("127.0.0.1")
    let bound = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(server, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
    guard bound == 0 else { print("UIDRIVER FAILED bind(127.0.0.1:\(port)) errno \(errno)"); fflush(stdout); exit(1) }
    listen(server, 1)
    print("UIDRIVER READY port=\(port) kind=ax trusted=\(AXIsProcessTrusted())")
    fflush(stdout)
    var quit = false
    while !quit {
      let client = accept(server, nil, nil)
      if client < 0 { continue }
      var buffer = Data()
      clientLoop: while true {
        var chunk = [UInt8](repeating: 0, count: 65536)
        let n = read(client, &chunk, chunk.count)
        if n <= 0 { break clientLoop }
        buffer.append(contentsOf: chunk[0..<n])
        while let nl = buffer.firstIndex(of: 0x0A) {
          let line = buffer.subdata(in: buffer.startIndex..<nl)
          buffer.removeSubrange(buffer.startIndex...nl)
          guard !line.isEmpty else { continue }
          let (reply, stop) = handle(line)
          var out = (try? JSONSerialization.data(withJSONObject: reply)) ?? Data("{\"ok\":false,\"error\":\"encode\"}".utf8)
          out.append(0x0A)
          out.withUnsafeBytes { p in
            var off = 0
            while off < out.count { let w = write(client, p.baseAddress! + off, out.count - off); if w <= 0 { break }; off += w }
          }
          if stop { quit = true; break clientLoop }
        }
      }
      close(client)
    }
    close(server)
    stopFrames()
    exit(0)
  }

  func handle(_ line: Data) -> ([String: Any], Bool) {
    guard let obj = try? JSONSerialization.jsonObject(with: line) as? [String: Any] else { return (["ok": false, "error": "bad json"], false) }
    let id = obj["id"] ?? NSNull()
    let cmd = obj["cmd"] as? String ?? ""
    let args = obj["args"] as? [String: Any] ?? [:]
    let started = Date()
    do {
      var r = try dispatch(cmd, args)
      r["ms"] = Int(Date().timeIntervalSince(started) * 1000)
      return (["id": id, "ok": true, "result": r], cmd == "quit")
    } catch {
      return (["id": id, "ok": false, "error": "\(error)"], false)
    }
  }

  func dispatch(_ cmd: String, _ a: [String: Any]) throws -> [String: Any] {
    if pid == 0 && !["ping", "status", "launch", "quit", "wait", "terminate", "window_frames"].contains(cmd) {
      throw ToolError.bad("launch the app first (launch_app)")
    }
    switch cmd {
    case "ping": return ["pong": true, "state": state(), "kind": "ax", "trusted": AXIsProcessTrusted()]
    case "status":
      focusLock.lock(); let fr = focusReturns; focusLock.unlock()
      return ["state": state(), "pid": Int(pid), "windows": windows().count, "frames": frameCount, "frame_errors": frameErrors, "focus_returns": fr]
    case "launch": return try launch(a)
    case "activate": return ["activated": try bringToFront()]
    case "terminate": return terminate(a)
    case "tree": return try tree(a)
    case "find": return try find(a)
    case "screenshot": return try screenshot(a)
    case "move":
      let p = CGPoint(x: num(a["x"]), y: num(a["y"]))
      try checkInside(p)
      postMouse(.mouseMoved, at: p)
      return ["at": [p.x, p.y], "method": "cgevent-to-pid"]
    case "hover":
      let t = try resolve(a["target"])
      try checkInside(t.point)
      postMouse(.mouseMoved, at: t.point)
      return t.info.merging(["method": "cgevent-to-pid"]) { $1 }
    case "click": return try click(a["target"], double: false)
    case "double_click": return try click(a["target"], double: true)
    case "right_click": return try rightClick(a["target"])
    case "type": return try typeText(a)
    case "focus": return try focusElement(a["target"])
    case "value": return try value(a["target"])
    case "select":
      // Select an element without a click: AXSelected on it (rows, cells), or AXSelectedChildren /
      // AXSelectedRows on its parent list (icon views, tables).
      let t = try resolve(a["target"])
      guard let e = t.element else { throw ToolError.bad("select needs an element") }
      var tried: [String] = []
      var errSel = AXUIElementSetAttributeValue(e, kAXSelectedAttribute as CFString, kCFBooleanTrue)
      tried.append("AXSelected=\(errSel.rawValue)")
      var el: AXUIElement? = e
      for _ in 0...3 where errSel != .success {
        guard let p = axAttr(el!, kAXParentAttribute).map({ $0 as! AXUIElement }) else { break }
        for attr in [kAXSelectedChildrenAttribute, kAXSelectedRowsAttribute] {
          let r = AXUIElementSetAttributeValue(p, attr as CFString, [el!] as CFArray)
          tried.append("\(attr)@\(axInfo(p).name)=\(r.rawValue)")
          if r == .success { errSel = .success; break }
        }
        el = p
      }
      return t.info.merging(["selected": errSel == .success, "method": tried.joined(separator: " ")]) { $1 }
    case "key":
      let spec = a["key"] as? String ?? ""
      // Cmd+A is a menu command, and macOS gives menu commands only to the front app: posted to the
      // process it does nothing. Select the focused field's text through accessibility instead.
      if ["cmd+a", "command+a"].contains(spec.lowercased()), let f = focused(), Server.editable.contains(axInfo(f).name) {
        guard selectAll(f) else { throw ToolError.bad("could not select the text of the focused field") }
        return ["key": spec, "activated": false, "method": "AXSelectedTextRange"]
      }
      let front = try keyFocus(a)
      try postKey(spec)
      return ["key": spec, "activated": front, "method": "cgevent-to-pid"]
    case "scroll":
      let dx = num(a["dx"] ?? 0), dy = num(a["dy"] ?? 0)
      var info: [String: Any] = [:]
      var p: CGPoint
      if a["target"] != nil {
        let t = try resolve(a["target"])
        p = t.point
        info = t.info
      } else {
        guard let w = windows().first, let f = axFrame(w) else { throw ToolError.bad("the app has no window to scroll") }
        p = CGPoint(x: f.midX, y: f.midY)
      }
      try checkInside(p)
      postMouse(.mouseMoved, at: p)
      if let e = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: Int32(dy), wheel2: Int32(dx), wheel3: 0) {
        e.location = p
        e.postToPid(pid)
      }
      return info.merging(["scrolled": [dx, dy], "method": "cgevent-to-pid"]) { $1 }
    case "drag":
      let from = try resolve(a["from"]), to = try resolve(a["to"])
      try checkInside(from.point)
      try checkInside(to.point)
      let focus = keepFocus {
        postMouse(.leftMouseDown, at: from.point)
        for i in 1...10 {
          let f = CGFloat(i) / 10
          postMouse(.leftMouseDragged, at: CGPoint(x: from.point.x + (to.point.x - from.point.x) * f, y: from.point.y + (to.point.y - from.point.y) * f))
          Thread.sleep(forTimeInterval: 0.02)
        }
        postMouse(.leftMouseUp, at: to.point)
      }
      return ["from": from.info, "to": to.info, "method": "cgevent-to-pid", "action_fallback": "drag by mouse events (no accessibility action for a drag)", "fallback_reason": "drag has no accessibility action"].merging(focus) { $1 }
    case "wait_for": return try waitFor(a)
    case "wait":
      let s = min(max(num(a["seconds"] ?? 1), 0), 600)
      Thread.sleep(forTimeInterval: s)
      return ["waited_s": s]
    case "window_frames": return try windowFrames(a)
    case "quit":
      stopFrames()
      return ["bye": true]
    default: throw ToolError.bad("unknown command \(cmd)")
    }
  }

  // ---- the app ----

  func state() -> String {
    guard pid != 0, let r = running else { return "not_running" }
    if r.isTerminated { return "not_running" }
    return r.isActive ? "foreground" : "background"
  }

  func launch(_ a: [String: Any]) throws -> [String: Any] {
    guard let url = appURL else { throw ToolError.bad("UIDRIVER_APP is not set") }
    if pid != 0, let r = running, !r.isTerminated { throw ToolError.bad("the app is already running (pid \(pid)); terminate it first") }
    // Another copy of the same (benchmark) bundle only. Since Desktop #264 (v0.1.25) the
    // single-instance lock is per data folder, so the person's own app may stay open.
    let others = NSWorkspace.shared.runningApplications.filter { !$0.isTerminated && $0.bundleIdentifier == bundleId }
    if !others.isEmpty {
      throw ToolError.bad("Another benchmark copy of Tamma Desktop is already running (pid \(others.map { String($0.processIdentifier) }.joined(separator: ", "))). Not launching.")
    }
    var env = launchEnv
    if let extra = a["env"] as? [String: String] { env.merge(extra) { $1 } } // this launch only
    let previous = NSWorkspace.shared.frontmostApplication
    let cfg = NSWorkspace.OpenConfiguration()
    cfg.environment = env
    cfg.activates = false // never take the focus from the person at the computer
    cfg.createsNewApplicationInstance = true
    cfg.addsToRecentItems = false
    let app: NSRunningApplication = try blocking { try await NSWorkspace.shared.openApplication(at: url, configuration: cfg) }
    running = app
    pid = app.processIdentifier
    let el = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(el, 5)
    appEl = el
    refs.removeAll()
    scWindow = nil
    let timeout = min(max(num(a["timeout"] ?? 30), 1), 120)
    let end = Date().addingTimeInterval(timeout)
    while windows().isEmpty && Date() < end { Thread.sleep(forTimeInterval: 0.25) }
    // Tamma Desktop makes itself frontmost when it starts; hand the focus back to the app the
    // person at the computer was using.
    var gaveBack: Any = NSNull()
    Thread.sleep(forTimeInterval: 0.5)
    if app.isActive, let prev = previous, prev.processIdentifier != pid, !prev.isTerminated {
      gaveBack = prev.activate(options: []) ? (prev.localizedName ?? "previous app") : "refused"
    }
    return ["state": state(), "window": !windows().isEmpty, "pid": Int(pid), "activated": false, "focus_given_back_to": gaveBack]
  }

  /// Quit the app the normal way. Tamma Desktop hides its window on a macOS quit request while it
  /// owns a running daemon, so the app's own quit button (`quit_button`, e.g. "Quit Tamma") is
  /// pressed first (AXPress) when it exists; then a macOS quit request. A button whose name
  /// contains one of `confirm` is pressed once it shows. `force` (default true) force-quits after
  /// `wait` seconds.
  func terminate(_ a: [String: Any]) -> [String: Any] {
    guard pid != 0, let r = running else { return ["state": "not_running", "skipped": "not launched by this server"] }
    let wait = min(max(num(a["wait"] ?? 30), 1), 120)
    let force = (a["force"] as? Bool) ?? true
    let confirm = (a["confirm"] as? [String]) ?? []
    var answered: String?
    var via = "quit request"
    if let qb = a["quit_button"] as? String, !qb.isEmpty, !r.isTerminated,
       let m = (try? query(["role": "button", "label_contains": qb]))?.first, AXUIElementPerformAction(m.0, "AXPress" as CFString) == .success {
      via = "the app's \(qb) button"
      let end = Date().addingTimeInterval(5)
      while !r.isTerminated && kill(pid, 0) == 0 && Date() < end {
        Thread.sleep(forTimeInterval: 0.25)
        // The app may ask "quit while work is running?": answer it here too, not only after the
        // macOS quit request. A label equal to the quit button itself is never pressed again.
        if answered == nil && !confirm.isEmpty && !r.isTerminated {
          for label in confirm where label != qb {
            if let c = (try? query(["role": "button", "label_contains": label]))?.first(where: { ($0.1.label.isEmpty ? $0.1.title : $0.1.label) != qb }),
               axActions(c.0).contains("AXPress"), AXUIElementPerformAction(c.0, "AXPress" as CFString) == .success {
              answered = c.1.label.isEmpty ? c.1.title : c.1.label
              break
            }
          }
        }
      }
    }
    if !r.isTerminated && kill(pid, 0) == 0 {
      r.terminate()
      let end = Date().addingTimeInterval(wait)
      while !r.isTerminated && kill(pid, 0) == 0 && Date() < end {
        Thread.sleep(forTimeInterval: 0.5)
        if answered == nil && !confirm.isEmpty && !r.isTerminated {
          for label in confirm {
            if let m = (try? query(["role": "button", "label_contains": label]))?.first, axActions(m.0).contains("AXPress"),
               AXUIElementPerformAction(m.0, "AXPress" as CFString) == .success {
              answered = m.1.label.isEmpty ? m.1.title : m.1.label
              break
            }
          }
        }
      }
    }
    var forced = false
    // isTerminated lags the real exit: only force-quit a process that is still alive.
    if !r.isTerminated && kill(pid, 0) == 0 && force {
      r.forceTerminate()
      forced = true
      let end = Date().addingTimeInterval(10)
      while !r.isTerminated && kill(pid, 0) == 0 && Date() < end { Thread.sleep(forTimeInterval: 0.25) }
    }
    if !r.isTerminated && kill(pid, 0) == 0 {
      return ["state": state(), "forced": forced, "still_running": true, "prompt_answered": answered ?? NSNull()]
    }
    stopFrames()
    pid = 0
    appEl = nil
    refs.removeAll()
    return ["state": "not_running", "forced": forced, "via": forced ? "force quit" : via, "prompt_answered": answered ?? NSNull()]
  }

  func windows() -> [AXUIElement] {
    guard let el = appEl else { return [] }
    return (axAttr(el, kAXWindowsAttribute) as? [AXUIElement]) ?? []
  }

  /// Key events are posted to the Tamma process only. With `activate` (default: the server's
  /// UIDRIVER_ACTIVATE_FOR_KEYS, "0" = never) the app is brought to the front first.
  func keyFocus(_ a: [String: Any]) throws -> Bool {
    let want = (a["activate"] as? Bool) ?? activateForKeys
    return want ? try bringToFront() : false
  }

  /// Bring the app to the front (only for keyboard input, which needs the app's key window).
  func bringToFront() throws -> Bool {
    guard let r = running, !r.isTerminated else { throw ToolError.bad("the app is not running") }
    if r.isActive { return false }
    allowActivationUntil = Date().addingTimeInterval(30)
    r.activate()
    let end = Date().addingTimeInterval(3)
    while !r.isActive && Date() < end { Thread.sleep(forTimeInterval: 0.05) }
    guard r.isActive else { throw ToolError.bad("could not bring the app to the front; no keys sent") }
    return true
  }

  /// A point must be inside one of the app's own windows. Nothing goes anywhere else.
  func checkInside(_ p: CGPoint) throws {
    var frames: [String] = []
    for w in windows() {
      guard let f = axFrame(w) else { continue }
      frames.append("\(Int(f.minX)),\(Int(f.minY)) \(Int(f.width))x\(Int(f.height))")
      if f.insetBy(dx: 1, dy: 1).contains(p) { return }
    }
    if frames.isEmpty { throw ToolError.bad("the app has no window; point refused") }
    throw ToolError.bad("point \(Int(p.x)),\(Int(p.y)) is outside the Tamma window (\(frames.joined(separator: "; "))); refused")
  }

  /// A click posted to an inactive app makes it active (AppKit activates on mouse-down). Hand the
  /// focus straight back to the app the person was using. Returns how long Tamma held it (s).
  func keepFocus(_ body: () -> Void) -> [String: Any] {
    let prev = NSWorkspace.shared.frontmostApplication
    body()
    guard let r = running, let p = prev, p.processIdentifier != pid else { return [:] }
    let t0 = Date()
    let end = t0.addingTimeInterval(0.4)
    while !r.isActive && Date() < end { Thread.sleep(forTimeInterval: 0.02) }
    if !r.isActive { return ["focus_taken": false] }
    let ok = p.activate(options: [])
    let end2 = Date().addingTimeInterval(1)
    while r.isActive && Date() < end2 { Thread.sleep(forTimeInterval: 0.02) }
    return ["focus_taken": true, "focus_given_back_to": ok ? (p.localizedName ?? "previous app") : "refused", "focus_held_s": Double(round(Date().timeIntervalSince(t0) * 100) / 100)]
  }

  func postMouse(_ type: CGEventType, at p: CGPoint, button: CGMouseButton = .left, clickState: Int64 = 1) {
    guard let e = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: p, mouseButton: button) else { return }
    e.setIntegerValueField(.mouseEventClickState, value: clickState)
    e.postToPid(pid)
  }

  // ---- tree / find / targets ----

  func tree(_ a: [String: Any]) throws -> [String: Any] {
    guard let root = appEl else { throw ToolError.bad("the app is not running") }
    let maxNodes = Int(num(a["max_nodes"] ?? 600))
    let textLimit = Int(num(a["text_limit"] ?? 240))
    let includeMenu = (a["include_menu"] as? Bool) ?? false
    let all = (a["all"] as? Bool) ?? false
    refs.removeAll()
    var seen: [String: Int] = [:]
    var nodes: [[String: Any]] = []
    var lines: [String] = []
    var unnamed: [[String: Any]] = []
    var count = 0
    var truncated = false
    var visited = 0

    func visit(_ e: AXUIElement, depth: Int) {
      if truncated || depth > 60 { return }
      visited += 1
      if visited > 20000 { truncated = true; return }
      let i = axInfo(e)
      let role = i.name
      if role == "menuBar" && !includeMenu { return }
      let key = "\(role)\u{0}\(i.ident)\u{0}\(i.label)\u{0}\(i.title)"
      let idx = seen[key, default: 0]
      seen[key] = idx + 1
      let hasText = !i.label.isEmpty || !i.ident.isEmpty || !i.value.isEmpty || !i.title.isEmpty || !i.placeholder.isEmpty
      let keep = all || hasText || interactive.contains(role) || ["window", "sheet", "dialog", "webView"].contains(role)
      var childDepth = depth
      if keep, role != "application", let f = i.frame, f.width > 0, f.height > 0 {
        if count >= maxNodes { truncated = true; return }
        count += 1
        let ref = "e\(count)"
        refs[ref] = Ref(element: e, role: role, label: i.label.isEmpty ? i.title : i.label, ident: i.ident, index: idx, frame: f)
        let frame = [Int(f.minX), Int(f.minY), Int(f.width), Int(f.height)]
        var node: [String: Any] = ["ref": ref, "role": role, "depth": depth, "frame": frame, "enabled": i.enabled]
        if !i.label.isEmpty { node["label"] = clip(i.label, textLimit) }
        if !i.ident.isEmpty { node["id"] = i.ident }
        if !i.value.isEmpty { node["value"] = clip(i.value, textLimit) }
        if !i.title.isEmpty { node["title"] = clip(i.title, textLimit) }
        if !i.placeholder.isEmpty { node["placeholder"] = clip(i.placeholder, textLimit) }
        if i.selected { node["selected"] = true }
        if i.focused { node["focused"] = true }
        nodes.append(node)
        var line = String(repeating: " ", count: min(depth, 12)) + "\(ref) \(role)"
        if !i.label.isEmpty { line += " \"\(clip(i.label, textLimit))\"" }
        if !i.title.isEmpty && i.title != i.label { line += " title=\"\(clip(i.title, textLimit))\"" }
        if !i.ident.isEmpty { line += " id=\(i.ident)" }
        if !i.value.isEmpty && i.value != i.label { line += " value=\"\(clip(i.value, textLimit))\"" }
        if !i.placeholder.isEmpty { line += " placeholder=\"\(clip(i.placeholder, 80))\"" }
        if !i.enabled { line += " (disabled)" }
        if i.selected { line += " (selected)" }
        if i.focused { line += " (focused)" }
        line += " @\(frame[0]),\(frame[1]) \(frame[2])x\(frame[3])"
        if interactive.contains(role) && i.label.isEmpty && i.ident.isEmpty && i.title.isEmpty && i.placeholder.isEmpty {
          line += " [UNNAMED]"
          unnamed.append(["ref": ref, "role": role, "frame": frame, "value": clip(i.value, 80)])
        }
        lines.append(line)
        childDepth = depth + 1
      }
      for c in i.children { visit(c, depth: childDepth) }
    }
    visit(root, depth: 0)
    return ["state": state(), "count": count, "truncated": truncated, "nodes": nodes, "lines": lines.joined(separator: "\n"), "unnamed": unnamed]
  }

  /// Every element matching role / id / label / label_contains, in tree order.
  func query(_ t: [String: Any]) throws -> [(AXUIElement, Info)] {
    guard let root = appEl else { throw ToolError.bad("the app is not running") }
    let role = (t["role"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    let id = (t["id"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    let label = (t["label"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    let contains = (t["label_contains"] as? String).flatMap { $0.isEmpty ? nil : $0.lowercased() }
    var out: [(AXUIElement, Info)] = []
    var visited = 0
    func visit(_ e: AXUIElement, depth: Int) {
      if depth > 60 || visited > 20000 { return }
      visited += 1
      let i = axInfo(e)
      if i.name == "menuBar" && role.map({ !menuRoles.contains($0) }) ?? true { return }
      var match = i.name != "application"
      if let r = role, i.name != r { match = false }
      if let x = id, i.ident != x { match = false }
      if let l = label, i.label != l && i.title != l { match = false }
      if let c = contains, !(i.label.lowercased().contains(c) || i.title.lowercased().contains(c) || i.value.lowercased().contains(c)) { match = false }
      if match, let f = i.frame, f.width > 0, f.height > 0 { out.append((e, i)) }
      for c in i.children { visit(c, depth: depth + 1) }
    }
    visit(root, depth: 0)
    return out
  }

  func find(_ a: [String: Any]) throws -> [String: Any] {
    let q = try query(a)
    let list = q.prefix(20).enumerated().map { (n, m) -> [String: Any] in
      let f = m.1.frame ?? .zero
      return ["index": n, "role": m.1.name, "label": clip(m.1.label.isEmpty ? m.1.title : m.1.label, 200), "id": m.1.ident, "frame": [Int(f.minX), Int(f.minY), Int(f.width), Int(f.height)], "enabled": m.1.enabled, "actions": axActions(m.0)]
    }
    return ["count": q.count, "matches": list]
  }

  struct Resolved {
    let element: AXUIElement?
    let point: CGPoint
    let info: [String: Any]
  }

  func resolve(_ any: Any?) throws -> Resolved {
    guard let t = any as? [String: Any] else { throw ToolError.bad("missing target") }
    if let ref = t["ref"] as? String {
      guard let r = refs[ref] else { throw ToolError.bad("unknown ref \(ref): take a new tree first") }
      // The element itself, while it still exists; else found again by what it is.
      if axAttr(r.element, kAXRoleAttribute) != nil, let f = axFrame(r.element) {
        return Resolved(element: r.element, point: CGPoint(x: f.midX, y: f.midY), info: ["resolved_by": "ref", "ref": ref, "role": r.role, "label": clip(r.label, 120), "id": r.ident])
      }
      let again = try query(["role": r.role, "label": r.label.isEmpty ? nil : r.label, "id": r.ident.isEmpty ? nil : r.ident].compactMapValues { $0 })
      if !(r.label.isEmpty && r.ident.isEmpty), again.count > r.index, let f = again[r.index].1.frame {
        return Resolved(element: again[r.index].0, point: CGPoint(x: f.midX, y: f.midY), info: ["resolved_by": r.ident.isEmpty ? "role+label" : "id", "ref": ref, "role": r.role, "label": clip(r.label, 120), "id": r.ident])
      }
      throw ToolError.bad("ref \(ref) is gone (the screen changed): take a new tree")
    }
    if t["x"] != nil && t["y"] != nil && t["role"] == nil && t["id"] == nil && t["label"] == nil && t["label_contains"] == nil {
      let p = CGPoint(x: num(t["x"]), y: num(t["y"]))
      try checkInside(p)
      return Resolved(element: nil, point: p, info: ["resolved_by": "coordinates", "at": [Int(p.x), Int(p.y)], "fallback_reason": "caller gave coordinates"])
    }
    let q = try query(t)
    let index = Int(num(t["index"] ?? 0))
    guard q.count > index, let f = q[index].1.frame else { throw ToolError.bad("no element matches \(describe(t)) (found \(q.count))") }
    let m = q[index]
    return Resolved(element: m.0, point: CGPoint(x: f.midX, y: f.midY), info: ["resolved_by": t["id"] != nil ? "id" : "role+label", "matches": q.count, "role": m.1.name, "label": clip(m.1.label.isEmpty ? m.1.title : m.1.label, 120), "id": m.1.ident])
  }

  // ---- actions ----

  /// Where an element lives: Tamma's own web UI, or a native macOS panel (the folder dialog).
  func context(of e: AXUIElement?) -> String {
    var cur = e
    for _ in 0..<60 {
      guard let c = cur else { break }
      let i = axInfo(c)
      if i.name == "webView" { return "tamma_web_ui" }
      if i.name == "sheet" || i.ident == "open-panel" { return "native_dialog" }
      if i.name == "window" { return "native_window" }
      cur = axAttr(c, kAXParentAttribute).map { $0 as! AXUIElement }
    }
    // The parents end before any web view: a native panel (the folder dialog's items do this).
    return "native_dialog"
  }

  func click(_ target: Any?, double: Bool) throws -> [String: Any] {
    let t = try resolve(target)
    if let e = t.element {
      // A click presses; a double click opens (folders in the macOS folder dialog).
      let order = double ? ["AXOpen", "AXPress", "AXConfirm"] : ["AXPress", "AXConfirm", "AXPick", "AXOpen"]
      // The element itself first, then up to 3 parents (a label inside a row or cell).
      var el: AXUIElement? = e
      var errors: [String] = []
      defer { lastActionErrors = errors }
      for level in 0...3 {
        guard let cur = el else { break }
        let acts = axActions(cur)
        for (n, act) in order.enumerated() where acts.contains(act) {
          let err = AXUIElementPerformAction(cur, act as CFString)
          if err != .success { errors.append("\(act)@\(level)=\(err.rawValue)") }
          if err == .success {
            var r = t.info.merging(["method": level == 0 ? act : "\(act) on parent \(level)"]) { $1 }
            if n > 0 || level > 0 {
              r["action_fallback"] = level == 0 ? act : "\(act) on the element's parent (\(axInfo(cur).name))"
              r["fallback_reason"] = level == 0 ? "the element has no \(order[0]); used \(act)" : "the element has no action of its own"
              r["where"] = context(of: e)
            }
            return r
          }
        }
        el = axAttr(cur, kAXParentAttribute).map { $0 as! AXUIElement }
        if let p = el, ["window", "sheet", "webView", "application"].contains(axInfo(p).name) { break }
      }
    }
    // No accessibility action: a click posted to the app at the element.
    try checkInside(t.point)
    let field = editableAt(t.point, element: t.element)
    let focus = keepFocus {
      postMouse(.mouseMoved, at: t.point)
      for n in 1...(double ? 2 : 1) {
        postMouse(.leftMouseDown, at: t.point, clickState: Int64(n))
        postMouse(.leftMouseUp, at: t.point, clickState: Int64(n))
      }
    }
    // A click posted to an app that is not in front does not give a text field the keyboard focus.
    if let f = field, !axInfo(f).focused { AXUIElementSetAttributeValue(f, kAXFocusedAttribute as CFString, kCFBooleanTrue) }
    let why = t.element == nil ? "caller gave coordinates" : "no accessibility action worked (actions: \(t.element.map { axActions($0).joined(separator: ",") } ?? ""); errors: \(lastActionErrors.joined(separator: " ")))"
    return t.info.merging(["method": "cgevent-to-pid", "action_fallback": "mouse click posted to the app", "fallback_reason": why, "where": context(of: t.element)]) { $1 }.merging(focus) { $1 }
  }


  func rightClick(_ target: Any?) throws -> [String: Any] {
    let t = try resolve(target)
    if let e = t.element, axActions(e).contains("AXShowMenu"), AXUIElementPerformAction(e, "AXShowMenu" as CFString) == .success {
      return t.info.merging(["method": "AXShowMenu"]) { $1 }
    }
    try checkInside(t.point)
    let focus = keepFocus {
      postMouse(.rightMouseDown, at: t.point, button: .right)
      postMouse(.rightMouseUp, at: t.point, button: .right)
    }
    return t.info.merging(["method": "cgevent-to-pid", "action_fallback": "right click posted to the app", "fallback_reason": "the element has no AXShowMenu", "where": context(of: t.element)]) { $1 }.merging(focus) { $1 }
  }

  private static let editable: Set<String> = ["textField", "textView", "searchField", "secureTextField", "comboBox"]

  /// The focused text field: the app's focused element, or (when that is the web view) the
  /// focused editable element inside it.
  func focused() -> AXUIElement? {
    guard let el = appEl else { return nil }
    // An app that is not in front names no focused element; the field itself still says it is focused.
    let named = axAttr(el, kAXFocusedUIElementAttribute).map { $0 as! AXUIElement }
    if let f = named, Server.editable.contains(axInfo(f).name) { return f }
    let f = named ?? el
    var found: AXUIElement?
    var visited = 0
    func visit(_ e: AXUIElement, _ depth: Int) {
      if found != nil || depth > 60 || visited > 20000 { return }
      visited += 1
      let i = axInfo(e)
      if i.focused && Server.editable.contains(i.name) { found = e; return }
      for c in i.children { visit(c, depth + 1) }
    }
    visit(f, 0)
    return found ?? named
  }

  /// The text field at a point of the app (or `element` itself when it is one).
  func editableAt(_ p: CGPoint, element: AXUIElement?) -> AXUIElement? {
    if let e = element { return Server.editable.contains(axInfo(e).name) ? e : nil }
    guard let root = appEl else { return nil }
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(root, Float(p.x), Float(p.y), &hit) == .success else { return nil }
    var cur = hit
    for _ in 0..<4 {
      guard let c = cur else { return nil }
      if Server.editable.contains(axInfo(c).name) { return c }
      cur = axAttr(c, kAXParentAttribute).map { $0 as! AXUIElement }
    }
    return nil
  }

  /// Select all text of a field; true when the field says it is selected (or is empty).
  func selectAll(_ e: AXUIElement) -> Bool {
    let length = axString(axAttr(e, kAXValueAttribute)).utf16.count
    if length == 0 { return true }
    var range = CFRange(location: 0, length: length)
    guard let v = AXValueCreate(.cfRange, &range) else { return false }
    guard AXUIElementSetAttributeValue(e, kAXSelectedTextRangeAttribute as CFString, v) == .success else { return false }
    Thread.sleep(forTimeInterval: 0.05)
    guard let now = axAttr(e, kAXSelectedTextRangeAttribute) else { return false }
    var got = CFRange()
    return AXValueGetValue(now as! AXValue, .cfRange, &got) && got.length >= length
  }

  func selectedLength(_ e: AXUIElement) -> Int {
    var got = CFRange()
    guard let now = axAttr(e, kAXSelectedTextRangeAttribute), AXValueGetValue(now as! AXValue, .cfRange, &got) else { return 0 }
    return got.length
  }

  /// The whole text of one element (the tree cuts long values).
  func value(_ target: Any?) throws -> [String: Any] {
    guard let t = target as? [String: Any] else { throw ToolError.bad("value needs a target") }
    guard let m = try query(t).first else { return ["found": false] }
    guard let v = axAttr(m.0, kAXValueAttribute) else { throw ToolError.bad("the element has no readable value") }
    return ["found": true, "value": axString(v), "role": m.1.name]
  }

  /// Give an element (or a window / sheet) keyboard focus inside the app, without bringing the app
  /// to the front: AXFocused on the element; for a window or sheet also AXMain and AXRaise.
  func focusElement(_ target: Any?) throws -> [String: Any] {
    let t = try resolve(target)
    guard let e = t.element else { throw ToolError.bad("focus needs an element, not a point") }
    let role = axInfo(e).name
    var done: [String] = []
    if ["window", "sheet", "dialog"].contains(role) {
      if AXUIElementSetAttributeValue(e, kAXMainAttribute as CFString, kCFBooleanTrue) == .success { done.append("AXMain") }
      if AXUIElementPerformAction(e, kAXRaiseAction as CFString) == .success { done.append("AXRaise") }
    }
    if AXUIElementSetAttributeValue(e, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success { done.append("AXFocused") }
    return t.info.merging(["method": done.joined(separator: "+"), "focused": axInfo(e).focused]) { $1 }
  }

  func typeText(_ a: [String: Any]) throws -> [String: Any] {
    let text = a["text"] as? String ?? ""
    var info: [String: Any] = [:]
    if a["target"] != nil {
      let t = try resolve(a["target"])
      info = t.info
      if let e = t.element {
        let i = axInfo(e)
        if ["textField", "textView", "searchField", "secureTextField", "comboBox"].contains(i.name) {
          AXUIElementSetAttributeValue(e, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        } else {
          _ = try click(a["target"], double: false)
        }
      } else {
        _ = try click(a["target"], double: false)
      }
      Thread.sleep(forTimeInterval: 0.15)
    }
    // Without a focused field the text goes nowhere (or triggers shortcuts): say so, do not type.
    let field = focused().flatMap { Server.editable.contains(axInfo($0).name) ? $0 : nil }
    if field == nil { throw ToolError.bad("no text field has the keyboard focus; nothing was typed. Click the field first, or give it as the target") }
    let valueBefore = field.map { axString(axAttr($0, kAXValueAttribute)) }
    let replacing = field.map { selectedLength($0) > 0 } ?? false
    let visible = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    var methods: [String] = []
    var activated = false
    // Lines are inserted as text; each "\n" presses Return.
    let parts = text.components(separatedBy: "\n")
    for (n, part) in parts.enumerated() {
      if !part.isEmpty {
        var done = false
        if let f = focused() {
          let before = axString(axAttr(f, kAXValueAttribute))
          if AXUIElementSetAttributeValue(f, kAXSelectedTextAttribute as CFString, part as CFString) == .success {
            Thread.sleep(forTimeInterval: 0.05)
            let after = axString(axAttr(f, kAXValueAttribute))
            if after != before && after.contains(part) { done = true; methods.append("AXSelectedText") }
          }
          if !done {
            var settable = DarwinBoolean(false)
            if AXUIElementIsAttributeSettable(f, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue,
               AXUIElementSetAttributeValue(f, kAXValueAttribute as CFString, (before + part) as CFString) == .success {
              Thread.sleep(forTimeInterval: 0.05)
              if axString(axAttr(f, kAXValueAttribute)).contains(part) { done = true; methods.append("AXValue") }
            }
          }
        }
        if !done {
          activated = try keyFocus(a) || activated
          for ch in part {
            postUnicode(String(ch))
          }
          methods.append("keys-to-pid")
        }
      }
      if n < parts.count - 1 {
        activated = try keyFocus(a) || activated
        try postKey("return")
        methods.append("return-key")
      }
    }
    // A field whose text can be read must show a change. Not after a last Return: that may have
    // submitted the text and emptied the field again.
    if visible, !replacing, !text.hasSuffix("\n"), let f = field, let before = valueBefore, axAttr(f, kAXRoleAttribute) != nil {
      var after = axString(axAttr(f, kAXValueAttribute))
      let end = Date().addingTimeInterval(1)
      while after == before && Date() < end { Thread.sleep(forTimeInterval: 0.1); after = axString(axAttr(f, kAXValueAttribute)) }
      if after == before { throw ToolError.bad("the text did not reach the field (its text did not change)") }
    }
    // Key events posted to the app are one of the two ways to type (not a fallback): WebKit's
    // combo boxes take no accessibility text.
    return info.merging(["typed": text.count, "method": methods.joined(separator: "+"), "activated": activated]) { $1 }
  }

  func postUnicode(_ s: String) {
    let chars = Array(s.utf16)
    for down in [true, false] {
      guard let e = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down) else { continue }
      e.keyboardSetUnicodeString(stringLength: chars.count, unicodeString: chars)
      e.postToPid(pid)
    }
    Thread.sleep(forTimeInterval: 0.008)
  }

  func postKey(_ spec: String) throws {
    let (code, flags) = try parseKey(spec)
    for down in [true, false] {
      guard let e = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else { continue }
      e.flags = flags
      e.postToPid(pid)
    }
    Thread.sleep(forTimeInterval: 0.03)
  }

  func waitFor(_ a: [String: Any]) throws -> [String: Any] {
    let timeout = min(max(num(a["timeout"] ?? 10), 0), 900)
    let gone = (a["gone"] as? Bool) ?? false
    guard let target = a["target"] as? [String: Any] else { throw ToolError.bad("wait_for needs a target") }
    let started = Date()
    let end = started.addingTimeInterval(timeout)
    while true {
      let q = try query(target)
      let exists = q.count > Int(num(target["index"] ?? 0))
      if exists != gone { return ["found": !gone, "gone": gone, "after_s": Date().timeIntervalSince(started)] }
      if Date() >= end { return ["found": false, "timed_out": true, "after_s": timeout] }
      Thread.sleep(forTimeInterval: 0.5)
    }
  }

  // ---- window-only images (ScreenCaptureKit) ----

  func currentSCWindow() throws -> SCWindow {
    if let w = scWindow { return w }
    let p = pid
    let content: SCShareableContent = try blocking { try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false) }
    let mine = content.windows.filter { $0.owningApplication?.processID == p && $0.windowLayer == 0 && $0.frame.width > 200 }
    guard let w = mine.max(by: { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }) else {
      throw ToolError.bad("the app's window is not available for capture (Screen Recording permission for the app that runs the runner?)")
    }
    scWindow = w
    return w
  }

  func captureWindow(width: CGFloat) throws -> CGImage {
    let w = try currentSCWindow()
    let filter = SCContentFilter(desktopIndependentWindow: w)
    let cfg = SCStreamConfiguration()
    let scale = min(2.0, max(0.25, width / max(1, w.frame.width)))
    cfg.width = Int(w.frame.width * scale)
    cfg.height = Int(w.frame.height * scale)
    cfg.showsCursor = false
    do {
      return try blocking { try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) }
    } catch {
      scWindow = nil // the window may have been re-created
      throw error
    }
  }

  func jpeg(_ img: CGImage, quality: Double) -> Data? {
    NSBitmapImageRep(cgImage: img).representation(using: .jpeg, properties: [.compressionFactor: quality])
  }

  func screenshot(_ a: [String: Any]) throws -> [String: Any] {
    let width = CGFloat(num(a["width"] ?? 1400))
    let img = try captureWindow(width: width)
    guard let data = jpeg(img, quality: 0.75) else { throw ToolError.bad("could not encode the screenshot") }
    let f = windows().first.flatMap(axFrame) ?? .zero
    return ["jpeg_base64": data.base64EncodedString(), "scope": "window", "points": [img.width, img.height], "window_frame": [Int(f.minX), Int(f.minY), Int(f.width), Int(f.height)]]
  }

  func windowFrames(_ a: [String: Any]) throws -> [String: Any] {
    if (a["on"] as? Bool) ?? true {
      stopFrames()
      let root = ProcessInfo.processInfo.environment["UIDRIVER_FRAMES_ROOT"] ?? NSTemporaryDirectory()
      let dir = (root as NSString).appendingPathComponent("tamma-ax-frames-\(Int(Date().timeIntervalSince1970))")
      try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
      frameDir = dir
      frameWidth = CGFloat(num(a["width"] ?? 1440))
      frameCount = 0
      frameErrors = 0
      let interval = max(0.2, num(a["interval"] ?? 0.5))
      let timer = DispatchSource.makeTimerSource(queue: frameQueue)
      timer.schedule(deadline: .now(), repeating: interval)
      timer.setEventHandler { [weak self] in self?.tickFrame() }
      frameTimer = timer
      timer.resume()
      return ["dir": dir, "frames": frameCount, "errors": frameErrors]
    }
    let dir = frameDir
    stopFrames()
    return ["dir": dir ?? NSNull(), "frames": frameCount, "errors": frameErrors]
  }

  func tickFrame() {
    guard let dir = frameDir, pid != 0, let r = running, !r.isTerminated else { return }
    do {
      let img = try captureWindow(width: frameWidth)
      guard let data = jpeg(img, quality: 0.6) else { frameErrors += 1; return }
      let name = String(format: "%@/f%07d_%013.0f.jpg", dir, frameCount, Date().timeIntervalSince1970 * 1000)
      if FileManager.default.createFile(atPath: name, contents: data) { frameCount += 1 } else { frameErrors += 1 }
    } catch {
      frameErrors += 1
    }
  }

  func stopFrames() {
    frameTimer?.cancel()
    frameTimer = nil
    frameQueue.sync {}
    frameDir = nil
  }

  // ---- small helpers ----

  func parseKey(_ spec: String) throws -> (CGKeyCode, CGEventFlags) {
    let codes: [String: CGKeyCode] = [
      "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15,
      "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
      "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44,
      "n": 45, "m": 46, ".": 47, "`": 50,
      "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
      "forwarddelete": 117, "home": 115, "end": 119, "pageup": 116, "pagedown": 121, "left": 123, "right": 124, "down": 125, "up": 126,
    ]
    var flags: CGEventFlags = []
    var key: CGKeyCode?
    for raw in spec.lowercased().split(separator: "+").map(String.init) {
      switch raw {
      case "cmd", "command": flags.insert(.maskCommand)
      case "shift": flags.insert(.maskShift)
      case "alt", "option", "opt": flags.insert(.maskAlternate)
      case "ctrl", "control": flags.insert(.maskControl)
      case "fn": flags.insert(.maskSecondaryFn)
      default:
        guard let c = codes[raw] else { throw ToolError.bad("unknown key \(raw)") }
        key = c
      }
    }
    guard let k = key else { throw ToolError.bad("no key in \(spec)") }
    return (k, flags)
  }
}

func num(_ v: Any?) -> Double {
  if let d = v as? Double { return d }
  if let i = v as? Int { return Double(i) }
  if let n = v as? NSNumber { return n.doubleValue }
  if let s = v as? String, let d = Double(s) { return d }
  return 0
}

func clip(_ s: String, _ n: Int) -> String {
  let one = s.replacingOccurrences(of: "\n", with: " ⏎ ")
  return one.count > n ? String(one.prefix(n)) + "…" : one
}

func describe(_ t: [String: Any]) -> String { t.map { "\($0.key)=\($0.value)" }.sorted().joined(separator: " ") }

// MARK: - main

if CommandLine.arguments.dropFirst().elementsEqual(["--probe-permissions"]) {
  let session = CGSessionCopyCurrentDictionary() as? [String: Any]
  print("Console session:", session?["kCGSSessionOnConsoleKey"] ?? "unknown")
  print("Screen locked:", session?["CGSSessionScreenIsLocked"] ?? "unspecified")
  print("Accessibility trusted:", AXIsProcessTrusted())
  print("Screen capture authorized:", CGPreflightScreenCaptureAccess())
  exit(0)
}

if !AXIsProcessTrusted() {
  print("UIDRIVER FAILED not_trusted: allow Accessibility for the app that runs the runner")
  fflush(stdout)
  exit(3)
}
// A window-server connection for ScreenCaptureKit; no Dock icon, no menu, never active.
NSApplication.shared.setActivationPolicy(.prohibited)
let server = Server()
server.startFocusGuard()
Thread.detachNewThread { server.serve() }
RunLoop.main.run()
