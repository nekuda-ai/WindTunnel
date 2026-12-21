// skyctl — a small macOS helper that lets WindTunnel drive OpenAI's Skydive app.
//
// Every command prints one JSON object on stdout (`watch` prints one per poll)
// and exits 0 on success or 1 with {"ok":false,"error":...}.
//
// Build:  xcrun swiftc -O skydive/skyctl.swift -o skydive/.bin/skyctl
// Needs:  Accessibility permission for the app that runs it (Terminal).
//
// Commands
//   doctor   [--match skydive] [--prompt]           what is running, permission, what Skydive shows
//   open     [--match] [--shortcut ctrl+opt+cmd+s] [--bundle-path P] [--manual] [--timeout 12]
//            make Skydive's text box focused: by its hotkey if --shortcut is given,
//            otherwise by opening the app like a Dock-icon click; --manual waits for you
//   snapshot [--match | --pid N]                    texts and buttons Skydive shows now
//   submit   [--match | --pid N] --text-file F [--no-verify]   paste F into the focused text box, press Return
//   watch    [--match | --pid N] [--interval 0.3] [--max-seconds 1800]   one snapshot per line until killed
//   stop     [--match | --pid N]                    press Skydive's Stop button, or Esc twice
//   quit     [--match | --pid N] [--timeout 6]      quit the Skydive app (refuses anything else)
//   front    --app-pid N                            bring another app (the test browser) to the front
//   frontmost                                       the app in front now (to give Terminal back at the end)
//   key      --chord ctrl+opt+cmd+s                 press a key combination
//   dump     [--match | --pid N]                    the whole accessibility tree, for debugging

import Cocoa
import ApplicationServices
import Vision

// MARK: - Output

func emit(_ object: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(object),
          let data = try? JSONSerialization.data(withJSONObject: object, options: []),
          let line = String(data: data, encoding: .utf8) else {
        print("{\"ok\":false,\"error\":\"could not encode output\"}")
        fflush(stdout)
        return
    }
    print(line)
    fflush(stdout)
}

func fail(_ message: String, _ extra: [String: Any] = [:]) -> Never {
    var object: [String: Any] = ["ok": false, "error": message]
    for (key, value) in extra { object[key] = value }
    emit(object)
    exit(1)
}

func nowMs() -> Double { (Date().timeIntervalSince1970 * 1000).rounded() }

// Wait while still letting AppKit deliver app launch/quit updates.
func pause(_ seconds: Double) {
    let until = Date(timeIntervalSinceNow: seconds)
    while Date() < until {
        _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.02))
        Thread.sleep(forTimeInterval: 0.02)
    }
}

func normalize(_ text: String) -> String {
    text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ").lowercased()
}

// MARK: - Arguments

let allArguments = Array(CommandLine.arguments.dropFirst())
let command = allArguments.first ?? "help"
let arguments = Array(allArguments.dropFirst())

func option(_ name: String) -> String? {
    guard let index = arguments.firstIndex(of: "--\(name)"), index + 1 < arguments.count else { return nil }
    return arguments[index + 1]
}

func hasFlag(_ name: String) -> Bool { arguments.contains("--\(name)") }

func number(_ name: String, _ fallback: Double) -> Double {
    if let text = option(name), let value = Double(text) { return value }
    return fallback
}

// MARK: - Accessibility

// Do Accessibility calls into other apps actually work for us? On macOS 27.3,
// control of other apps is granted under System & App Protection Override, and
// the old AXIsProcessTrusted check may not reflect it, so ask the system directly:
// without permission this call fails with .apiDisabled.
func axWorks() -> Bool {
    _ = RunLoop.current.run(mode: .default, before: Date())
    let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? getpid()
    let appElement = AXUIElementCreateApplication(pid)
    _ = AXUIElementSetMessagingTimeout(appElement, 1.0)
    var value: AnyObject?
    return AXUIElementCopyAttributeValue(appElement, "AXRole" as CFString, &value) == .success
}

// Result code of a system-wide query, for diagnostics (0 = success).
func systemWideCode(_ name: String) -> Int {
    let system = AXUIElementCreateSystemWide()
    _ = AXUIElementSetMessagingTimeout(system, 1.0)
    var value: AnyObject?
    return Int(AXUIElementCopyAttributeValue(system, name as CFString, &value).rawValue)
}

func isTrusted(prompt: Bool) -> Bool {
    if axWorks() { return true }
    let options = ["AXTrustedCheckOptionPrompt": prompt] as CFDictionary
    return AXIsProcessTrustedWithOptions(options)
}

// May we send keystrokes to other apps (the paste and Return into Skydive)?
func canPostEvents(request: Bool) -> Bool {
    if CGPreflightPostEventAccess() { return true }
    return request ? CGRequestPostEventAccess() : false
}

func requireTrust() {
    if !isTrusted(prompt: true) { fail("accessibility-permission-missing") }
}

func axValue(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var value: AnyObject?
    let result = AXUIElementCopyAttributeValue(element, name as CFString, &value)
    return result == .success ? value : nil
}

func axText(_ element: AXUIElement, _ name: String) -> String? {
    guard let value = axValue(element, name) else { return nil }
    if let string = value as? String { return string }
    if let attributed = value as? NSAttributedString { return attributed.string }
    return nil
}

func axList(_ element: AXUIElement, _ name: String) -> [AXUIElement] {
    guard let value = axValue(element, name) else { return [] }
    return (value as? [AXUIElement]) ?? []
}

func axElement(_ element: AXUIElement, _ name: String) -> AXUIElement? {
    guard let value = axValue(element, name) else { return nil }
    guard CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}

func role(_ element: AXUIElement) -> String { axText(element, "AXRole") ?? "" }

func pidOf(_ element: AXUIElement) -> pid_t {
    var pid: pid_t = 0
    _ = AXUIElementGetPid(element, &pid)
    return pid
}

func setTrue(_ element: AXUIElement, _ name: String) -> Bool {
    let yes: CFTypeRef = kCFBooleanTrue
    return AXUIElementSetAttributeValue(element, name as CFString, yes) == .success
}

func focusedElement() -> AXUIElement? {
    let system = AXUIElementCreateSystemWide()
    _ = AXUIElementSetMessagingTimeout(system, 1.0)
    return axElement(system, "AXFocusedUIElement")
}

let buttonRoles: Set<String> = ["AXButton", "AXMenuButton", "AXPopUpButton", "AXCheckBox", "AXRadioButton"]
let fieldRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]

func label(_ element: AXUIElement) -> String {
    let parts = ["AXTitle", "AXDescription", "AXHelp", "AXIdentifier"]
        .compactMap { axText(element, $0) }
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }
    return parts.joined(separator: " | ")
}

// A Stop control that means "a task is running". Skydive always shows "Stop Skydive"
// and, while its text box is open, "Stop and hide composer"; neither counts.
func isStopLabel(_ text: String) -> Bool {
    text.range(of: "\\bstop\\b", options: [.regularExpression, .caseInsensitive]) != nil
        && text.range(of: "skydive", options: .caseInsensitive) == nil
        && text.range(of: "composer", options: .caseInsensitive) == nil
}

func isHideComposerLabel(_ text: String) -> Bool {
    text.range(of: "hide composer", options: .caseInsensitive) != nil
}

struct Snapshot {
    var texts: [String] = []
    var buttons: [String] = []
    var fields: [AXUIElement] = []
    var stopButtons: [AXUIElement] = []
    var hideButtons: [AXUIElement] = []
    var visited = 0
}

func walk(_ element: AXUIElement, depth: Int, into snapshot: inout Snapshot, seen: inout Set<String>) {
    if depth > 64 || snapshot.visited > 8000 { return }
    snapshot.visited += 1
    let elementRole = role(element)
    if elementRole == "AXMenuBar" || elementRole == "AXMenu" { return }
    if buttonRoles.contains(elementRole) {
        let text = label(element)
        if !text.isEmpty {
            snapshot.buttons.append(text)
            if isStopLabel(text) { snapshot.stopButtons.append(element) }
            if isHideComposerLabel(text) { snapshot.hideButtons.append(element) }
        }
    } else {
        if fieldRoles.contains(elementRole) { snapshot.fields.append(element) }
        for name in ["AXValue", "AXTitle", "AXDescription"] {
            guard let raw = axText(element, name) else { continue }
            let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if text.isEmpty || seen.contains(text) { continue }
            seen.insert(text)
            snapshot.texts.append(text)
        }
    }
    for child in axList(element, "AXChildren") {
        walk(child, depth: depth + 1, into: &snapshot, seen: &seen)
    }
}

func roots(_ appElement: AXUIElement) -> [AXUIElement] {
    let windows = axList(appElement, "AXWindows")
    if !windows.isEmpty { return windows }
    return axList(appElement, "AXChildren").filter { role($0) != "AXMenuBar" }
}

func snapshot(of app: NSRunningApplication) -> Snapshot {
    let appElement = AXUIElementCreateApplication(app.processIdentifier)
    _ = AXUIElementSetMessagingTimeout(appElement, 1.0)
    var result = Snapshot()
    var seen = Set<String>()
    for root in roots(appElement) { walk(root, depth: 0, into: &result, seen: &seen) }
    return result
}

func dumpTree(_ element: AXUIElement, depth: Int, budget: inout Int) -> [String: Any] {
    budget -= 1
    var node: [String: Any] = ["role": role(element)]
    let text = label(element)
    if !text.isEmpty { node["label"] = text }
    if let value = axText(element, "AXValue"), !value.isEmpty { node["value"] = String(value.prefix(300)) }
    if let subrole = axText(element, "AXSubrole") { node["subrole"] = subrole }
    if depth < 40 && budget > 0 {
        var children: [[String: Any]] = []
        for child in axList(element, "AXChildren") {
            if budget <= 0 { break }
            children.append(dumpTree(child, depth: depth + 1, budget: &budget))
        }
        if !children.isEmpty { node["children"] = children }
    }
    return node
}

// MARK: - Apps

func policyName(_ app: NSRunningApplication) -> String {
    switch app.activationPolicy {
    case .regular: return "regular"
    case .accessory: return "accessory"
    default: return "prohibited"
    }
}

func appInfo(_ app: NSRunningApplication) -> [String: Any] {
    return [
        "name": app.localizedName ?? "",
        "bundleId": app.bundleIdentifier ?? "",
        "pid": Int(app.processIdentifier),
        "path": app.bundleURL?.path ?? "",
        "policy": policyName(app),
        "active": app.isActive,
    ]
}

func runningApps(matching needle: String) -> [NSRunningApplication] {
    _ = RunLoop.current.run(mode: .default, before: Date())
    let lowered = needle.lowercased()
    return NSWorkspace.shared.runningApplications.filter { app in
        if app.isTerminated { return false }
        // Only real apps: skips background processes such as our own "npm run skydive:..." node process.
        if app.activationPolicy == .prohibited || (app.bundleIdentifier ?? "").isEmpty { return false }
        let name = (app.localizedName ?? "").lowercased()
        let bundle = (app.bundleIdentifier ?? "").lowercased()
        return name.contains(lowered) || bundle.contains(lowered)
    }
}

// The Skydive app: --pid wins, otherwise the closest name match for --match.
func findSkydive() -> NSRunningApplication? {
    if let text = option("pid"), let value = Int32(text),
       let app = NSRunningApplication(processIdentifier: value), !app.isTerminated {
        return app
    }
    let needle = option("match") ?? "skydive"
    let candidates = runningApps(matching: needle).sorted { first, second in
        if first.activationPolicy != second.activationPolicy {
            return first.activationPolicy.rawValue < second.activationPolicy.rawValue
        }
        return (first.localizedName ?? "").count < (second.localizedName ?? "").count
    }
    if let app = candidates.first { return app }
    // Fallback: the app that owns keyboard focus, if its name matches.
    if let focused = focusedElement() {
        let pid = pidOf(focused)
        if pid > 0, let app = NSRunningApplication(processIdentifier: pid) {
            let name = ((app.localizedName ?? "") + " " + (app.bundleIdentifier ?? "")).lowercased()
            if name.contains(needle.lowercased()) { return app }
        }
    }
    return nil
}

func makeFrontmost(_ app: NSRunningApplication) {
    _ = app.activate(options: [.activateAllWindows])
    _ = setTrue(AXUIElementCreateApplication(app.processIdentifier), "AXFrontmost")
}

func launch(_ path: String) {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    process.arguments = ["-a", path]
    try? process.run()
}

// MARK: - Keyboard

let keyCodes: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
    "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
    "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
    "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42,
    ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
    "delete": 51, "escape": 53, "esc": 53,
]

let modifierFlags: [String: CGEventFlags] = [
    "cmd": .maskCommand, "command": .maskCommand,
    "shift": .maskShift,
    "opt": .maskAlternate, "option": .maskAlternate, "alt": .maskAlternate,
    "ctrl": .maskControl, "control": .maskControl,
]

func postKey(_ code: CGKeyCode, down: Bool, flags: CGEventFlags) {
    let source = CGEventSource(stateID: .hidSystemState)
    guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { return }
    event.flags = flags
    event.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.015)
}

// "ctrl+opt+cmd+s" -> one key press with those modifiers held.
func press(chord: String) -> Bool {
    let parts = chord.lowercased()
        .split(separator: "+")
        .map { String($0).trimmingCharacters(in: .whitespaces) }
        .filter { !$0.isEmpty }
    guard let keyName = parts.last, let code = keyCodes[keyName] else { return false }
    var flags: CGEventFlags = []
    for name in parts.dropLast() {
        guard let flag = modifierFlags[name] else { return false }
        flags.insert(flag)
    }
    postKey(code, down: true, flags: flags)
    postKey(code, down: false, flags: flags)
    return true
}

func setClipboard(_ text: String) {
    let pasteboard = NSPasteboard.general
    _ = pasteboard.clearContents()
    _ = pasteboard.setString(text, forType: .string)
}

// Is the focused element a text box inside this app?
// The element with keyboard focus inside one app (works where system-wide queries are refused).
func appFocusedElement(_ app: NSRunningApplication) -> AXUIElement? {
    let appElement = AXUIElementCreateApplication(app.processIdentifier)
    _ = AXUIElementSetMessagingTimeout(appElement, 1.0)
    return axElement(appElement, "AXFocusedUIElement")
}

// Does this app get the keyboard now? System-wide focus when macOS answers it,
// otherwise whether the app is the active (frontmost) one.
func ownsKeyboard(_ app: NSRunningApplication) -> Bool {
    if let focused = focusedElement() { return pidOf(focused) == app.processIdentifier }
    _ = RunLoop.current.run(mode: .default, before: Date())
    if app.isActive { return true }
    return NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier
}

func isFocused(_ element: AXUIElement) -> Bool {
    return (axValue(element, "AXFocused") as? Bool) ?? false
}

// Is a text box inside this app focused, and does the app get the keyboard?
// Skydive may not report a focused element to the app, so also accept a text
// box that says it is focused.
func focusedField(in app: NSRunningApplication) -> AXUIElement? {
    guard ownsKeyboard(app) else { return nil }
    if let focused = appFocusedElement(app), fieldRoles.contains(role(focused)) { return focused }
    return snapshot(of: app).fields.first(where: { isFocused($0) })
}

func axPoint(_ element: AXUIElement, _ name: String) -> CGPoint? {
    guard let value = axValue(element, name), CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero
    return AXValueGetValue(value as! AXValue, .cgPoint, &point) ? point : nil
}

func axSize(_ element: AXUIElement, _ name: String) -> CGSize? {
    guard let value = axValue(element, name), CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
    var size = CGSize.zero
    return AXValueGetValue(value as! AXValue, .cgSize, &size) ? size : nil
}

func center(of element: AXUIElement) -> CGPoint? {
    guard let origin = axPoint(element, "AXPosition"), let size = axSize(element, "AXSize"),
          size.width > 0, size.height > 0 else { return nil }
    return CGPoint(x: origin.x + size.width / 2, y: origin.y + size.height / 2)
}

// One left click at a screen point (used only to put the cursor in Skydive's
// text box before a task starts, never while Skydive works).
func click(at point: CGPoint) {
    let source = CGEventSource(stateID: .hidSystemState)
    for type in [CGEventType.mouseMoved, CGEventType.leftMouseDown, CGEventType.leftMouseUp] {
        if let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: .left) {
            event.post(tap: .cghidEventTap)
        }
        Thread.sleep(forTimeInterval: 0.06)
    }
}

func actionNames(_ element: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(element, &names) == .success, let list = names as? [String] else { return [] }
    return list
}

// Did Skydive take the task? Its text box emptied (or went away), or a Stop control appeared.
func taskTaken(_ app: NSRunningApplication, field: AXUIElement, head: String) -> Bool {
    let now = snapshot(of: app)
    if !now.stopButtons.isEmpty { return true }
    if now.fields.isEmpty { return true }
    if let value = axText(field, "AXValue") { return !normalize(value).contains(head) }
    return false
}

func sendButtons(_ app: NSRunningApplication) -> [AXUIElement] {
    var result: [AXUIElement] = []
    func visit(_ element: AXUIElement, _ depth: Int) {
        if depth > 64 || result.count > 3 { return }
        if buttonRoles.contains(role(element)) {
            let text = label(element)
            if text.range(of: "\\b(send|submit|start|run|go)\\b", options: [.regularExpression, .caseInsensitive]) != nil
                && text.range(of: "stop", options: .caseInsensitive) == nil {
                result.append(element)
            }
        }
        for child in axList(element, "AXChildren") { visit(child, depth + 1) }
    }
    for root in roots(AXUIElementCreateApplication(app.processIdentifier)) { visit(root, 0) }
    return result
}

// Skydive's own app plus any other running apps whose bundle id contains --also
// (e.g. com.openai.sky.dive also covers Skydive Helper, which draws Skydive's
// on-screen bubbles). Texts and buttons are merged.
func mergedSnapshot(_ app: NSRunningApplication) -> Snapshot {
    var merged = snapshot(of: app)
    guard let also = option("also"), !also.isEmpty else { return merged }
    for other in runningApps(matching: also) where other.processIdentifier != app.processIdentifier {
        let extra = snapshot(of: other)
        for text in extra.texts where !merged.texts.contains(text) { merged.texts.append(text) }
        merged.buttons += extra.buttons
        merged.stopButtons += extra.stopButtons
        merged.visited += extra.visited
    }
    return merged
}

// Text on screen inside a region ("x,y,w,h" in points), read with Apple's Vision OCR.
// A backup for replies Skydive shows only on screen. Needs screen-recording access.
func ocrLines(region: String, saveTo: String? = nil, fast: Bool = false) -> [String] {
    let path = saveTo ?? (NSTemporaryDirectory() + "skyctl-ocr-\(getpid()).png")
    let capture = Process()
    capture.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    // "screen" = the whole main display; otherwise a region "x,y,w,h".
    capture.arguments = region == "screen" ? ["-x", "-m", "-t", "png", path] : ["-x", "-R", region, "-t", "png", path]
    do { try capture.run(); capture.waitUntilExit() } catch { return [] }
    guard let image = NSImage(contentsOfFile: path),
          let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else { return [] }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = fast ? .fast : .accurate
    request.usesLanguageCorrection = false
    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    do { try handler.perform([request]) } catch { return [] }
    return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
}

// Talk to the person at the Mac directly (stdout is read by the harness).
func tellOperator(_ text: String) {
    if let tty = FileHandle(forWritingAtPath: "/dev/tty") {
        tty.write(("\u{7}\n" + text + "\n").data(using: .utf8) ?? Data())
        try? tty.close()
    }
    NSSound.beep()
}

func isSettable(_ element: AXUIElement, _ name: String) -> Bool {
    var settable: DarwinBoolean = false
    return AXUIElementIsAttributeSettable(element, name as CFString, &settable) == .success && settable.boolValue
}

func focusReport(_ app: NSRunningApplication?) -> [String: Any] {
    _ = RunLoop.current.run(mode: .default, before: Date())
    var report: [String: Any] = [
        "frontmost": NSWorkspace.shared.frontmostApplication?.localizedName ?? "",
        "systemWideFocusCode": systemWideCode("AXFocusedUIElement"),
    ]
    if let app = app {
        report["skydiveActive"] = app.isActive
        if let focused = appFocusedElement(app) {
            report["skydiveFocusedRole"] = role(focused)
            report["skydiveFocusedLabel"] = label(focused)
        }
    }
    return report
}

// MARK: - Commands

switch command {
case "doctor":
    let trusted = isTrusted(prompt: hasFlag("prompt"))
    let needle = option("match") ?? "skydive"
    var report: [String: Any] = [
        "ok": trusted,
        "trusted": trusted,
        "axApi": AXIsProcessTrusted(),
        "axWorks": axWorks(),
        "postEvents": canPostEvents(request: hasFlag("prompt")),
        "screenCapture": CGPreflightScreenCaptureAccess() || (hasFlag("prompt") && CGRequestScreenCaptureAccess()),
        "macos": ProcessInfo.processInfo.operatingSystemVersionString,
        "matches": runningApps(matching: needle).map(appInfo),
        "chatgpt": runningApps(matching: "chatgpt").map(appInfo),
        "openai": runningApps(matching: "openai").map(appInfo),
    ]
    if trusted, let app = findSkydive() {
        let snap = snapshot(of: app)
        report["skydive"] = appInfo(app)
        report["windows"] = axList(AXUIElementCreateApplication(app.processIdentifier), "AXWindows").count
        report["texts"] = Array(snap.texts.prefix(80))
        report["buttons"] = Array(snap.buttons.prefix(80))
        report["fields"] = snap.fields.count
        report["visited"] = snap.visited
    }
    if trusted, let focused = focusedElement() {
        report["focused"] = ["role": role(focused), "pid": Int(pidOf(focused))] as [String: Any]
    }
    if !trusted { report["error"] = "accessibility-permission-missing" }
    emit(report)
    exit(trusted ? 0 : 1)

case "open":
    // Three ways to bring Skydive up:
    //   --shortcut X   press Skydive's hotkey
    //   (default)      open the Skydive app like clicking its Dock icon (no hotkey needed)
    //   --manual       wait for the operator to open it
    requireTrust()
    let shortcut = option("shortcut") ?? ""
    let manual = hasFlag("manual")
    let useShortcut = !manual && !shortcut.isEmpty
    let useDock = !manual && shortcut.isEmpty
    let deadline = Date(timeIntervalSinceNow: number("timeout", 12))
    var presses = 0
    var lastPress = Date.distantPast
    var launched = false
    var focusTries = 0
    var clicked = false
    var appPath = option("bundle-path") ?? ""
    // Already open with a text box? Focus it instead of pressing the shortcut,
    // because pressing it again would hide Skydive.
    if let app = findSkydive() {
        if let url = app.bundleURL { appPath = url.path }
        if let field = focusedField(in: app) {
            emit(["ok": true, "app": appInfo(app), "role": role(field), "presses": 0, "launched": false])
            exit(0)
        }
        if let field = snapshot(of: app).fields.first {
            makeFrontmost(app)
            _ = setTrue(field, "AXFocused")
            pause(0.4)
            if let focused = focusedField(in: app) {
                emit(["ok": true, "app": appInfo(app), "role": role(focused), "presses": 0, "launched": false])
                exit(0)
            }
        }
    }
    if useShortcut {
        if !press(chord: shortcut) { fail("bad-shortcut: \(shortcut)") }
        presses = 1
        lastPress = Date()
    } else if useDock {
        if appPath.isEmpty { fail("skydive-app-unknown: open Skydive once from the ChatGPT sidebar, then try again") }
        launch(appPath)
        launched = true
        presses = 1
        lastPress = Date()
    }
    while Date() < deadline {
        pause(0.25)
        guard let app = findSkydive() else {
            // Not running and the shortcut did nothing: start the app, then press again below.
            if useShortcut, !launched, !appPath.isEmpty, Date().timeIntervalSince(lastPress) > 3 {
                launch(appPath)
                launched = true
                lastPress = Date()
            }
            continue
        }
        if let url = app.bundleURL { appPath = url.path }
        if let field = focusedField(in: app) {
            emit(["ok": true, "app": appInfo(app), "role": role(field), "presses": presses, "launched": launched])
            exit(0)
        }
        let snap = snapshot(of: app)
        if let field = snap.fields.first {
            if focusTries < 2 {
                focusTries += 1
                makeFrontmost(app)
                if let window = axElement(field, "AXWindow") {
                    _ = AXUIElementPerformAction(window, "AXRaise" as CFString)
                    _ = setTrue(window, "AXMain")
                    _ = setTrue(window, "AXFocused")
                }
                _ = setTrue(field, "AXFocused")
                continue
            }
            if !manual, !clicked, let point = center(of: field) {
                makeFrontmost(app)
                click(at: point)
                clicked = true
                pause(0.5)
                if let ready = focusedField(in: app) {
                    emit(["ok": true, "app": appInfo(app), "role": role(ready), "presses": presses, "launched": launched,
                          "clicked": true, "focusConfirmed": true])
                    exit(0)
                }
                // Clicked into the box but macOS gives no focus signal. Report ready but
                // unconfirmed: submit checks the paste landed in this box before Return.
                if ownsKeyboard(app) {
                    emit(["ok": true, "app": appInfo(app), "role": role(field), "presses": presses, "launched": launched,
                          "clicked": true, "focusConfirmed": false])
                    exit(0)
                }
            }
        }
        if (useShortcut || useDock) && presses < 3 && Date().timeIntervalSince(lastPress) > 3 {
            if useShortcut { _ = press(chord: shortcut) } else if !appPath.isEmpty { launch(appPath) }
            presses += 1
            lastPress = Date()
            focusTries = 0
        }
    }
    fail("skydive-not-ready", [
        "presses": presses,
        "launched": launched,
        "matches": runningApps(matching: option("match") ?? "skydive").map(appInfo),
        "focus": focusReport(findSkydive()),
    ])

case "snapshot":
    requireTrust()
    guard let app = findSkydive() else { fail("skydive-not-running") }
    let snap = mergedSnapshot(app)
    var result: [String: Any] = ["ok": true, "t": nowMs(), "pid": Int(app.processIdentifier), "texts": snap.texts,
          "buttons": snap.buttons, "stop": !snap.stopButtons.isEmpty, "fields": snap.fields.count]
    if let region = option("ocr-region") { result["ocr"] = ocrLines(region: region, saveTo: option("ocr-save")) }
    result["screenCapture"] = CGPreflightScreenCaptureAccess()
    emit(result)

case "submit":
    requireTrust()
    guard let file = option("text-file"),
          let content = try? String(contentsOfFile: file, encoding: .utf8) else { fail("submit: missing --text-file") }
    guard let app = findSkydive() else { fail("skydive-not-running") }
    let confirmed = focusedField(in: app)
    guard let field = confirmed ?? (ownsKeyboard(app) ? snapshot(of: app).fields.first : nil) else {
        fail("skydive-text-box-not-focused")
    }
    let previous = NSPasteboard.general.string(forType: .string)
    setClipboard(content)
    pause(0.05)
    _ = press(chord: "cmd+a")
    pause(0.1)
    let pasteAt = nowMs()
    _ = press(chord: "cmd+v")
    let head = String(normalize(content).prefix(24))
    var verified = "unreadable"
    let verifyUntil = Date(timeIntervalSinceNow: 1.5)
    repeat {
        pause(0.15)
        if let value = axText(field, "AXValue") {
            verified = normalize(value).contains(head) ? "yes" : "no"
        }
    } while verified == "no" && Date() < verifyUntil
    // Press Return only if the task is visibly in Skydive's box (or focus was confirmed).
    if (verified == "no" || (verified == "unreadable" && confirmed == nil)) && !hasFlag("no-verify") {
        if let previous = previous { setClipboard(previous) }
        fail("skydive-paste-not-landed")
    }
    // Send it. Return first; if Skydive does not take the task, try its other ways
    // of sending, one at a time, checking after each so it is never sent twice.
    var sentBy = ""
    var returnAt = 0.0
    // Skydive may ignore keys sent by software, so after Return try ways that go in
    // like the paste did: paste a line break, or insert one through Accessibility.
    // Skydive takes a real Return but ignored every automatic way of sending in our
    // tests, so by default ask the person at the Mac at once; --auto-send tries first.
    var methods = hasFlag("auto-send")
        ? ["return", "paste-newline", "ax-newline", "send-button", "confirm", "cmd-return", "keypad-enter"] : []
    if hasFlag("ask-operator") { methods.append("operator") }
    for method in methods {
        var at = nowMs()
        switch method {
        case "return": _ = press(chord: "return")
        case "paste-newline":
            setClipboard("\n")
            pause(0.05)
            at = nowMs()
            _ = press(chord: "cmd+v")
        case "ax-newline":
            guard isSettable(field, "AXSelectedText") else { continue }
            let newline: CFTypeRef = "\n" as CFString
            _ = AXUIElementSetAttributeValue(field, "AXSelectedText" as CFString, newline)
        case "operator":
            tellOperator(">>> NOW: click at the end of the text in Skydive's box and press Return. Then hands off. <<<")
            let until = Date(timeIntervalSinceNow: 60)
            var lastFull = Date()
            while Date() < until {
                Thread.sleep(forTimeInterval: 0.05)
                let seen = nowMs()
                var taken = false
                if let value = axText(field, "AXValue") { taken = !normalize(value).contains(head) }
                if !taken && Date().timeIntervalSince(lastFull) >= 0.5 {
                    lastFull = Date()
                    taken = taskTaken(app, field: field, head: head)
                }
                if taken { sentBy = method; at = seen; break }
            }
            if !sentBy.isEmpty { returnAt = at }
            continue
        case "send-button":
            guard let button = sendButtons(app).first else { continue }
            _ = AXUIElementPerformAction(button, "AXPress" as CFString)
        case "confirm":
            guard actionNames(field).contains("AXConfirm") else { continue }
            _ = AXUIElementPerformAction(field, "AXConfirm" as CFString)
        case "cmd-return": _ = press(chord: "cmd+return")
        default:
            postKey(76, down: true, flags: [])
            postKey(76, down: false, flags: [])
        }
        let until = Date(timeIntervalSinceNow: 3.0)
        while Date() < until {
            pause(0.2)
            if taskTaken(app, field: field, head: head) { sentBy = method; break }
        }
        if !sentBy.isEmpty { returnAt = at; break }
    }
    if sentBy.isEmpty {
        let diagnostics: [String: Any] = [
            "t_paste": pasteAt,
            "fieldRole": role(field),
            "fieldActions": actionNames(field),
            "valueSettable": isSettable(field, "AXValue"),
            "selectedTextSettable": isSettable(field, "AXSelectedText"),
            "fieldValue": String((axText(field, "AXValue") ?? "").prefix(120)),
            "buttons": snapshot(of: app).buttons,
            "focus": focusReport(app),
        ]
        // Leave nothing behind that a stray Return could start later. Cut goes in the
        // same way the paste did (a menu shortcut), so it works where keys may not.
        _ = press(chord: "cmd+a")
        pause(0.1)
        _ = press(chord: "cmd+x")
        pause(0.2)
        if let previous = previous { setClipboard(previous) }
        fail("skydive-did-not-send", diagnostics)
    }
    if let previous = previous { setClipboard(previous) }
    emit(["ok": true, "t_paste": pasteAt, "t_return": returnAt, "verified": verified, "sent_by": sentBy])

case "watch":
    requireTrust()
    let interval = number("interval", 0.3)
    let end = Date(timeIntervalSinceNow: number("max-seconds", 1800))
    let ocrRegion = option("ocr-region")
    let ocrEvery = number("ocr-every", 0)
    var lastOCR = Date.distantPast
    var ocr: [String] = []
    var ocrAt = 0.0
    var app = findSkydive()
    while Date() < end {
        if app == nil || app?.isTerminated == true { app = findSkydive() }
        guard let current = app, !current.isTerminated else {
            emit(["t": nowMs(), "running": false, "texts": [String](), "buttons": [String](), "stop": false])
            pause(interval)
            continue
        }
        let snap = mergedSnapshot(current)
        if let region = ocrRegion, Date().timeIntervalSince(lastOCR) >= ocrEvery {
            // Stamp the moment of the screenshot, not when reading it finished.
            ocrAt = nowMs()
            // Careful (accurate) reading: the fast mode missed Skydive's bubble in some frames.
            ocr = ocrLines(region: region, fast: hasFlag("ocr-fast"))
            lastOCR = Date()
        }
        emit(["t": nowMs(), "running": true, "pid": Int(current.processIdentifier), "texts": snap.texts,
              "buttons": snap.buttons, "stop": !snap.stopButtons.isEmpty, "visited": snap.visited, "ocr": ocr, "ocrAt": ocrAt])
        pause(interval)
    }
    exit(0)

case "stop":
    requireTrust()
    guard let app = findSkydive() else {
        emit(["ok": true, "method": "not-running"])
        exit(0)
    }
    let snap = snapshot(of: app)
    if let button = snap.stopButtons.first,
       AXUIElementPerformAction(button, "AXPress" as CFString) == .success {
        emit(["ok": true, "method": "button"])
        exit(0)
    }
    if let button = snap.hideButtons.first,
       AXUIElementPerformAction(button, "AXPress" as CFString) == .success {
        emit(["ok": true, "method": "hide-composer"])
        exit(0)
    }
    makeFrontmost(app)
    pause(0.15)
    _ = press(chord: "escape")
    pause(0.1)
    _ = press(chord: "escape")
    emit(["ok": true, "method": "escape"])

case "quit":
    guard let app = findSkydive() else {
        emit(["ok": true, "terminated": true, "note": "not running"])
        exit(0)
    }
    let identity = (app.localizedName ?? "") + " " + (app.bundleIdentifier ?? "")
    if identity.range(of: "skydive", options: .caseInsensitive) == nil
        && identity.range(of: "sky.dive", options: .caseInsensitive) == nil {
        fail("refusing to quit \(app.localizedName ?? "this app"): it is not the Skydive app")
    }
    _ = app.terminate()
    let deadline = Date(timeIntervalSinceNow: number("timeout", 6))
    while Date() < deadline && !app.isTerminated { pause(0.1) }
    emit(["ok": true, "terminated": app.isTerminated])

case "front":
    requireTrust()
    guard let text = option("app-pid"), let value = Int32(text) else { fail("front: missing --app-pid") }
    if let app = NSRunningApplication(processIdentifier: value) {
        makeFrontmost(app)
    } else {
        _ = setTrue(AXUIElementCreateApplication(value), "AXFrontmost")
    }
    pause(0.3)
    emit(["ok": true])

case "frontmost":
    _ = RunLoop.current.run(mode: .default, before: Date())
    guard let app = NSWorkspace.shared.frontmostApplication else { fail("no frontmost app") }
    emit(["ok": true, "app": appInfo(app)])

case "key":
    requireTrust()
    guard let chord = option("chord"), press(chord: chord) else { fail("key: bad --chord") }
    emit(["ok": true])

case "dump":
    requireTrust()
    guard let app = findSkydive() else { fail("skydive-not-running") }
    let appElement = AXUIElementCreateApplication(app.processIdentifier)
    var budget = 4000
    let trees = roots(appElement).map { dumpTree($0, depth: 0, budget: &budget) }
    emit(["ok": true, "app": appInfo(app), "focus": focusReport(app), "roots": trees])

default:
    emit(["ok": false, "error": "usage: skyctl <doctor|open|snapshot|submit|watch|stop|quit|front|frontmost|key|dump> [options]"])
    exit(command == "help" ? 0 : 1)
}
