// Called only after device-source.mjs has authorized the scratch Set, staged
// and loaded the control, and shut down its runtime. Max writes the AMXD.
import AppKit
import ApplicationServices

struct Failure: Error, CustomStringConvertible {
  let description: String
  init(_ text: String) { description = text }
}
let args = Array(CommandLine.arguments.dropFirst())
guard args.count == 6 else { exit(2) }
let liveURL = URL(fileURLWithPath: args[0])
let maxURL = URL(fileURLWithPath: args[1])
let sourceURL = URL(fileURLWithPath: args[2])
let deviceURL = URL(fileURLWithPath: args[3])
func running(_ url: URL) -> NSRunningApplication? {
  guard let identifier = Bundle(url: url)?.bundleIdentifier else { return nil }
  return NSRunningApplication.runningApplications(withBundleIdentifier: identifier).first {
    $0.bundleURL?.resolvingSymlinksInPath().path == url.resolvingSymlinksInPath().path
  }
}
func attr(_ element: AXUIElement, _ key: String) -> AnyObject? {
  var result: CFTypeRef?
  return AXUIElementCopyAttributeValue(element, key as CFString, &result) == .success ? result : nil
}
func label(_ e: AXUIElement, _ key: String) -> String { attr(e, key) as? String ?? "" }
func children(_ e: AXUIElement) -> [AXUIElement] { attr(e, "AXChildren") as? [AXUIElement] ?? [] }
func find(_ e: AXUIElement, _ predicate: (AXUIElement) -> Bool) -> AXUIElement? {
  if predicate(e) { return e }
  for child in children(e) { if let found = find(child, predicate) { return found } }
  return nil
}
func wait<T>(_ why: String, seconds: Double = 8, _ query: () -> T?) throws -> T {
  let until = Date().addingTimeInterval(seconds)
  repeat {
    if let result = query() { return result }
    RunLoop.current.run(until: Date().addingTimeInterval(0.12))
  } while Date() < until
  throw Failure(why)
}
func press(_ e: AXUIElement?, _ why: String, action: String = "AXPress") throws {
  guard let e, AXUIElementPerformAction(e, action as CFString) == .success else {
    throw Failure(why)
  }
}
func windows(_ app: AXUIElement) -> [AXUIElement] { attr(app, "AXWindows") as? [AXUIElement] ?? [] }
func document(_ window: AXUIElement) -> URL? {
  URL(string: label(window, "AXDocument"))?.standardizedFileURL
}
func editor(_ app: AXUIElement, _ url: URL) -> AXUIElement? {
  windows(app).first { document($0) == url.standardizedFileURL }
}
// Max creates menu children lazily. System Events resolves the named command
// even when the corresponding submenu has not yet appeared in the AX tree.
func maxMenu(_ menu: String, _ item: String) throws {
  guard let max = running(maxURL) else { throw Failure("the Live-owned Max editor closed") }
  let script = """
    on run argv
      set editorPid to (item 3 of argv) as integer
      set menuName to item 1 of argv
      set commandName to item 2 of argv
      tell application "System Events" to tell (first application process whose unix id is editorPid)
        set frontmost to true
        repeat 40 times
          if exists menu item commandName of menu 1 of menu bar item menuName of menu bar 1 then exit repeat
          delay 0.1
        end repeat
        set targetItem to menu item commandName of menu 1 of menu bar item menuName of menu bar 1
        if not (enabled of targetItem) then error ("disabled Max command: " & commandName)
        perform action "AXPress" of targetItem
      end tell
    end run
    """
  let task = Process()
  task.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
  task.arguments = ["-e", script, menu, item, String(max.processIdentifier)]
  task.standardOutput = FileHandle.nullDevice
  try task.run()
  task.waitUntilExit()
  guard task.terminationStatus == 0 else {
    throw Failure("Max could not perform " + menu + " > " + item)
  }
}
func focus(_ app: AXUIElement, _ url: URL) throws -> AXUIElement {
  let w = try wait("missing editor for " + url.lastPathComponent, seconds: 20) { editor(app, url) }
  running(maxURL)?.activate(options: [.activateAllWindows])
  try press(w, "cannot raise the expected Max editor", action: "AXRaise")
  return try wait("the expected Max document did not become active") {
    guard let main = windows(app).first(where: { label($0, "AXSubrole") == "AXStandardWindow" }),
      document(main) == url.standardizedFileURL
    else { return nil }
    return main
  }
}
func key(_ app: NSRunningApplication, _ code: CGKeyCode, command: Bool = true) {
  for down in [true, false] {
    let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
    event?.flags = command ? .maskCommand : []
    event?.postToPid(app.processIdentifier)
    Thread.sleep(forTimeInterval: 0.04)
  }
  Thread.sleep(forTimeInterval: 0.18)
}
func frame(_ e: AXUIElement) -> CGRect? {
  guard let p = attr(e, "AXPosition"), let s = attr(e, "AXSize"),
    CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID()
  else { return nil }
  var origin = CGPoint.zero
  var size = CGSize.zero
  AXValueGetValue(p as! AXValue, .cgPoint, &origin)
  AXValueGetValue(s as! AXValue, .cgSize, &size)
  return CGRect(origin: origin, size: size)
}
func snowflake(_ window: AXUIElement) throws {
  // Max 9.1.5 exposes the snowflake as an unnamed toolbar button. Resolve
  // the actual button against the bound document's frame, never a screen click.
  guard let bounds = frame(window) else { throw Failure("cannot locate the device toolbar") }
  let point = CGPoint(x: bounds.minX + 124, y: bounds.maxY - 17)
  let button = find(window) { e in
    guard label(e, "AXRole") == "AXButton", let box = frame(e) else { return false }
    return box.width <= 35 && box.height <= 35 && box.contains(point)
  }
  try press(button, "Max 9.1.5 Freeze toolbar button unavailable")
}
func editable(_ app: AXUIElement, _ url: URL) throws {
  var w = try focus(app, url)
  if label(w, "AXTitle").contains("presentation") {
    try maxMenu("View", "Presentation")
    w = try wait("still in Presentation") {
      editor(app, url).flatMap { label($0, "AXTitle").contains("presentation") ? nil : $0 }
    }
  }
  if !label(w, "AXTitle").contains("unlocked") {
    try maxMenu("View", "Edit")
  }
  _ = try wait("patcher did not enter edit mode") {
    editor(app, url).flatMap { label($0, "AXTitle").contains("unlocked") ? $0 : nil }
  }
}
func close(_ app: AXUIElement, _ url: URL) throws {
  guard let window = editor(app, url), let button = attr(window, "AXCloseButton") else { return }
  // Max can open its save sheet and return AXCannotComplete for the press.
  // The sheet can outlive its parent window in the accessibility tree.
  _ = AXUIElementPerformAction(button as! AXUIElement, "AXPress" as CFString)
  let message = "Save changes to " + url.lastPathComponent + " before closing?"
  _ = try wait("cannot close scratch Max document " + url.lastPathComponent, seconds: 15) {
    () -> Bool? in
    for root in windows(app) {
      if find(
        root,
        {
          label($0, "AXRole") == "AXStaticText"
            && [label($0, "AXTitle"), label($0, "AXValue")].contains(message)
        }) != nil
      {
        let discard = find(
          root,
          {
            label($0, "AXRole") == "AXButton"
              && ["Don't Save", "Don’t Save"].contains(label($0, "AXTitle"))
          })
        if let discard { _ = AXUIElementPerformAction(discard, "AXPress" as CFString) }
        return nil
      }
    }
    return editor(app, url) == nil ? true : nil
  }
}
func authorizeScratch() throws {
  let check = Process()
  check.executableURL = URL(fileURLWithPath: args[4])
  check.arguments = [args[5], "--editor-preflight"]
  check.standardOutput = FileHandle.nullDevice
  try check.run()
  check.waitUntilExit()
  guard check.terminationStatus == 0 else {
    throw Failure("lost authorization for the scratch Set")
  }
}
func run() throws {
  try authorizeScratch()
  guard let live = running(liveURL) else { throw Failure("authorized Live is no longer running") }
  live.activate(options: [.activateAllWindows])
  let host = AXUIElementCreateApplication(live.processIdentifier)
  let group = try wait("cannot find Arranger on the verified control track") {
    find(
      host,
      { e in
        label(e, "AXRole") == "AXGroup" && label(e, "AXIdentifier").hasPrefix("TrackView.Device[")
          && ["AXTitle", "AXValue", "AXDescription"].contains { label(e, $0) == "Arranger" }
      })
  }
  try press(
    find(group, { label($0, "AXIdentifier").hasSuffix(".TitleBar.ShowOptions") }),
    "missing Arranger Show Options")
  let edit = try wait("missing Edit in Max") {
    find(host, { label($0, "AXRole") == "AXMenuItem" && label($0, "AXTitle") == "Edit in Max" })
  }
  try press(edit, "could not choose Edit in Max")
  let max = try wait("Live did not launch bundled Max", seconds: 40) { running(maxURL) }
  let app = AXUIElementCreateApplication(max.processIdentifier)
  var failure: Error?
  do {
    let dest = try focus(app, deviceURL)
    let open = Process()
    open.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    open.arguments = ["-a", maxURL.path, sourceURL.path]
    try open.run()
    open.waitUntilExit()
    guard open.terminationStatus == 0 else { throw Failure("could not open authored source") }
    try editable(app, sourceURL)
    let clipboard = NSPasteboard.general
    let beforeCopy = clipboard.changeCount
    key(max, 0)  // Select All in the full authored patching view.
    try maxMenu("Edit", "Copy")
    let copied = try wait("Max did not copy the selected patcher") {
      clipboard.changeCount == beforeCopy ? nil : clipboard.changeCount
    }
    _ = try focus(app, deviceURL)
    try authorizeScratch()
    try snowflake(dest)
    try editable(app, deviceURL)
    key(max, 0)
    try maxMenu("Edit", "Delete")
    guard clipboard.changeCount == copied else { throw Failure("clipboard changed before paste") }
    try maxMenu("Edit", "Paste")
    try authorizeScratch()
    try snowflake(try focus(app, deviceURL))
    try maxMenu("File", "Save")
    Thread.sleep(forTimeInterval: 1)
  } catch { failure = error }
  var errors = [failure.map { String(describing: $0) }].compactMap { $0 }
  for url in [sourceURL, deviceURL] {
    do { try close(app, url) } catch { errors.append(String(describing: error)) }
  }
  if !errors.isEmpty { throw Failure(errors.joined(separator: "; ")) }
}
do { try run() } catch {
  FileHandle.standardError.write(Data((String(describing: error) + "\n").utf8))
  exit(1)
}
