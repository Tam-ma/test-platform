// place-window: put one app's window on the main display, by its process id.
//
//   place-window --trusted              is this process allowed to use Accessibility? (no prompt)
//   place-window <pid>                  move that process's main window onto the main display
//
// It sets only the window's Accessibility position attribute (kAXPositionAttribute) of the
// given process. No mouse or key events, nothing on any other app. Prints one JSON line.
// macOS holds the app that started the runner responsible for Accessibility (for example
// "T3 Code (Beta)"); without that permission it prints {"ok":false,"error":"not_trusted"}.
import ApplicationServices
import CoreGraphics
import Foundation

func out(_ d: [String: Any], _ code: Int32) -> Never {
  let data = (try? JSONSerialization.data(withJSONObject: d)) ?? Data("{}".utf8)
  print(String(data: data, encoding: .utf8) ?? "{}")
  exit(code)
}

func rect(_ r: CGRect) -> [Int] { [Int(r.minX), Int(r.minY), Int(r.width), Int(r.height)] }

let args = CommandLine.arguments
let trusted = AXIsProcessTrusted()
if args.count >= 2 && args[1] == "--trusted" { out(["ok": trusted, "trusted": trusted], trusted ? 0 : 3) }
guard args.count >= 2, let pid = Int32(args[1]) else { out(["ok": false, "error": "usage: place-window <pid> | --trusted"], 2) }
if !trusted { out(["ok": false, "error": "not_trusted"], 3) }

// Global display coordinates: origin at the main display's top-left, y down (same as AX).
let main = CGDisplayBounds(CGMainDisplayID())
let appEl = AXUIElementCreateApplication(pid)
var value: CFTypeRef?
guard AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &value) == .success, let windows = value as? [AXUIElement], !windows.isEmpty else {
  out(["ok": false, "error": "no_window", "pid": pid], 4)
}

func frame(_ w: AXUIElement) -> CGRect? {
  var pv: CFTypeRef?, sv: CFTypeRef?
  guard AXUIElementCopyAttributeValue(w, kAXPositionAttribute as CFString, &pv) == .success,
        AXUIElementCopyAttributeValue(w, kAXSizeAttribute as CFString, &sv) == .success else { return nil }
  var p = CGPoint.zero, s = CGSize.zero
  AXValueGetValue(pv as! AXValue, .cgPoint, &p)
  AXValueGetValue(sv as! AXValue, .cgSize, &s)
  return CGRect(origin: p, size: s)
}

// The largest window is the app's main window.
let sized = windows.compactMap { w -> (AXUIElement, CGRect)? in frame(w).map { (w, $0) } }
guard let (win, before) = sized.max(by: { $0.1.width * $0.1.height < $1.1.width * $1.1.height }) else {
  out(["ok": false, "error": "no_window_frame", "pid": pid], 4)
}
// Centred on the main display, below the menu bar.
var target = CGPoint(x: main.minX + max(0, (main.width - before.width) / 2), y: main.minY + max(40, (main.height - before.height) / 2))
let v = AXValueCreate(.cgPoint, &target)!
let r = AXUIElementSetAttributeValue(win, kAXPositionAttribute as CFString, v)
if r != .success { out(["ok": false, "error": "set_position_failed", "ax_error": r.rawValue, "before": rect(before), "main_display": rect(main)], 5) }
Thread.sleep(forTimeInterval: 0.5)
let after = frame(win) ?? .zero
let inside = main.contains(after)
out(["ok": inside, "before": rect(before), "after": rect(after), "main_display": rect(main), "moved": before.origin != after.origin, "error": inside ? NSNull() : "not_inside_main_display"] as [String: Any], inside ? 0 : 6)
