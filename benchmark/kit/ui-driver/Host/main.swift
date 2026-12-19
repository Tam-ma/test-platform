// Placeholder host app. The UI-test bundle needs a target app to build against; it never
// drives this app. The tool server attaches to Tamma Desktop by URL / bundle id instead.
import AppKit
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
app.run()
