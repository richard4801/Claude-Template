// Claude on the owner's plan (plans/claude-editing.md C–D; plans/api.md "Claude on the owner's plan").
// Wired from BlenderRelayService.configure / stop (workstream 2), so AppStore stays untouched:
//     ClaudeCodeService.shared.configure(baseURL:isOwner:token:) after sign-in; .stop() on sign-out.
// Demo mode (no HTTP API) runs a scripted Claude Code stream against FakeClaudeAPI; a member never runs it.

import AppKit
import AVFoundation
import Combine
import Foundation
import MuseCore

/// The Mac runner for Claude chat: finds Anthropic's Claude Code (signed in to the owner's subscription; MUSE never reads its
/// credentials), runs each turn headless through ClaudeRelay, mirrors it to the server, heartbeats every 20 s with the install
/// state, and answers the phone's turns (live `claude` `{op: "turn"}` + catch-up) one at a time per thread.
@MainActor
final class ClaudeCodeService: ObservableObject {
    static let shared = ClaudeCodeService()

    /// What the chat views and the Connections section listen to.
    enum Feed: Sendable {
        /// A `claude` live event from the server (echoes of this Mac's own running turns are filtered out).
        case live(ClaudeLiveEvent)
        /// This Mac's Claude Code stream for a thread.
        case local(threadId: String, turnId: String?, ClaudeEvent)
    }

    @Published private(set) var info = ClaudeCodeInfo()
    @Published private(set) var executable: String?
    @Published private(set) var checking = false
    @Published private(set) var checkedOnce = false
    @Published private(set) var status: ClaudeStatus?
    @Published private(set) var relayState = ClaudeRelayState()
    @Published private(set) var lastError: String?
    /// Signed in as the owner (or demo mode): the chat can run.
    @Published private(set) var configured = false
    @Published private(set) var isDemo = false
    @Published private(set) var isOwner = false

    private(set) var api: (any ClaudeAPI)?
    private(set) var baseURL: URL?
    private var relay: ClaudeRelay?
    private var loops: [Task<Void, Never>] = []
    private var pollTask: Task<Void, Never>?
    private var listeners: [UUID: AsyncStream<Feed>.Continuation] = [:]
    private var tokens = ClaudeTokenCache()
    private var activeObserver: NSObjectProtocol?
    /// Phone turns this Mac ran: their `{op: "event"}` echoes from the server are dropped (the local stream showed them).
    private var ranTurns: Set<String> = []
    private static let demoAPI = FakeClaudeAPI()
    /// Demo mode: seconds between the scripted reply's lines (review mode slows it to close a chat mid-reply).
    static var demoLineDelay = 0.12

    init() {}

    // MARK: Wiring

    /// After sign-in / reconnect. A different server restarts it; no server = demo mode.
    func configure(baseURL: URL?, isOwner: Bool, token: @escaping @Sendable () -> String?) {
        let demo = baseURL == nil
        if configured, baseURL == self.baseURL, isOwner == self.isOwner, demo == isDemo { return }
        stop()
        self.isOwner = isOwner
        // One Claude (owner, 2026-11-11): every member runs Claude Code on their own Claude plan too; the server gives
        // their connection members' tools only.
        self.baseURL = baseURL
        isDemo = demo
        if let baseURL {
            api = HTTPClaudeAPI(baseURL: baseURL, token: token)
        } else {
            api = Self.demoAPI
        }
        configured = true
        start()
    }

    func stop() {
        loops.forEach { $0.cancel() }
        loops = []
        pollTask?.cancel()
        pollTask = nil
        if let relay { Task { await relay.close() } }
        relay = nil
        api = nil
        status = nil
        relayState = ClaudeRelayState()
        configured = false
        tokens = ClaudeTokenCache()
        if let o = activeObserver { NotificationCenter.default.removeObserver(o) }
        activeObserver = nil
    }

    private func start() {
        guard let api else { return }
        // Events from the relay's background tasks arrive here in order through one stream.
        let (events, sink) = AsyncStream<(String, String?, ClaudeEvent)>.makeStream(bufferingPolicy: .unbounded)
        let (states, stateSink) = AsyncStream<ClaudeRelayState>.makeStream(bufferingPolicy: .bufferingNewest(8))
        let relay = ClaudeRelay(api: api, makeRunner: { [weak self] in await self?.makeRunner() },
                                blender: { [weak self] in await self?.blenderServer() },
                                onEvent: { sink.yield(($0, $1, $2)) }, onState: { stateSink.yield($0) },
                                files: { [weak self] in await self?.filesOn ?? false })
        self.relay = relay
        let base = baseURL
        Task { await relay.setAssetBase(base) } // phone turns' image links, when relative
        loops = [
            Task { [weak self] in
                for await (tid, turn, e) in events {
                    guard let self else { break }
                    if let turn { self.ranTurns.insert(turn) }
                    if case .tool(let id, _, _, _, _) = e { self.toolThreads[id] = tid }
                    if case .done = e { self.endFileAsks(threadId: tid, message: "The turn ended before you answered.") }
                    if case .done(_, _, let model?) = e, model != self.info.model { self.info.model = model }
                    self.broadcast(.local(threadId: tid, turnId: turn, e))
                }
            },
            Task { [weak self] in
                for await s in states { self?.relayState = s }
            },
            Task { [weak self] in await self?.listen(api, relay) },
            Task { [weak self] in
                await self?.recheck()
                if self?.isDemo == false { await self?.heartbeatLoop(api, relay) }
            },
        ]
        Task { await refreshStatus() }
        activeObserver = NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in await self?.recheck() }
        }
    }

    // MARK: Install and sign-in

    private var environment: [String: String] {
        ClaudeCommand.environment(ProcessInfo.processInfo.environment, executable: executable ?? "/usr/local/bin/claude", home: NSHomeDirectory())
    }

    /// `claude --version` + `claude auth status` (Re-check, app activation, after Install / Sign in).
    func recheck() async {
        // Performance (build 704): this runs on every app activation, and each @Published set re-renders every view watching
        // the service even when the value is the same: only changes are set.
        if isDemo {
            let demo = ClaudeCodeInfo(installed: true, signedIn: true, version: "demo", model: info.model ?? "claude-sonnet-demo")
            if info != demo { info = demo }
            if !checkedOnce { checkedOnce = true }
            return
        }
        guard !checking else { return }
        checking = true
        defer {
            checking = false
            if !checkedOnce { checkedOnce = true }
        }
        let exe = ClaudeCodeLocator.find(home: NSHomeDirectory(), path: ProcessInfo.processInfo.environment["PATH"])
        if executable != exe { executable = exe }
        var next = await ClaudeShell.probe(executable: exe, environment: environment)
        next.model = info.model
        let changed = next.installed != info.installed || next.signedIn != info.signedIn
        if info != next { info = next }
        if changed, let api, configured { _ = try? await api.heartbeat(info) }
    }

    /// Install runs Anthropic's official installer in a Terminal window the owner sees.
    func openInstall() { openTerminal(name: "Install Claude Code.command", script: ClaudeCodeLocator.installScript()) }

    /// Sign in opens Claude's own sign-in (`claude auth login`) in Terminal.
    func openSignIn() {
        guard let exe = executable ?? ClaudeCodeLocator.find(home: NSHomeDirectory(), path: ProcessInfo.processInfo.environment["PATH"]) else {
            openInstall()
            return
        }
        openTerminal(name: "Sign in to Claude.command", script: ClaudeCodeLocator.signInScript(executable: exe))
    }

    private func openTerminal(name: String, script: String) {
        let dir = ClaudeTurnRunner.defaultRoot
        let file = dir.appendingPathComponent(name)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try Data(script.utf8).write(to: file)
            try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: file.path)
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            p.arguments = ["-a", "Terminal", file.path]
            try p.run()
            lastError = nil
        } catch {
            lastError = "Couldn't open Terminal: \(error.localizedDescription)"
            return
        }
        // Watch for the change for a few minutes (the app may stay frontmost).
        pollTask?.cancel()
        let before = info
        pollTask = Task { [weak self] in
            for _ in 0..<45 {
                try? await Task.sleep(nanoseconds: 4_000_000_000)
                guard let self, !Task.isCancelled else { return }
                await self.recheck()
                if self.info.installed != before.installed || self.info.signedIn != before.signedIn, self.info.ready { return }
            }
        }
    }

    // MARK: Server

    func refreshStatus() async {
        guard let api else { return }
        if let s = try? await api.status() { status = s }
    }

    /// Members' Claude in the app (owner): the switch and the members' model. A refusal stays as lastError.
    func setMembersClaude(_ patch: ClaudeMembersPatch) async {
        guard let api = api as? any ClaudeMembersAPI else { return }
        do {
            status = try await api.setMembersClaude(patch)
            lastError = nil
        } catch {
            lastError = (error as? ApiError)?.message ?? error.localizedDescription
        }
    }

    func setApiFallback(_ on: Bool) async {
        guard let api else { return }
        do {
            status = try await api.setApiFallback(on)
            lastError = nil
        } catch {
            lastError = (error as? ApiError)?.message ?? error.localizedDescription
        }
    }

    private func heartbeatLoop(_ api: any ClaudeAPI, _ relay: ClaudeRelay) async {
        while !Task.isCancelled {
            do {
                let reply = try await api.heartbeat(info)
                await relay.offer(reply.pending)
            } catch {
                if !Task.isCancelled { lastError = "Heartbeat: \((error as? ApiError)?.message ?? error.localizedDescription)" }
            }
            try? await Task.sleep(nanoseconds: 20_000_000_000)
        }
    }

    private func listen(_ api: any ClaudeAPI, _ relay: ClaudeRelay) async {
        for await e in api.events() {
            if Task.isCancelled { break }
            switch e {
            case .connected:
                if let turns = try? await api.pendingTurns() { await relay.offer(turns) }
                if let asks = try? await api.pendingPermissions() { for a in asks { await handlePermission(a) } }
                if let calls = try? await api.pendingUiCalls() { for c in calls { Task { await handleUiCall(c) } } }
                await refreshStatus()
            case .permission(let a):
                await handlePermission(a)
            case .permissionEnd(let id):
                fileAsks.removeAll { $0.id == id }
            case .result(let r):
                resultArrived(r)
            case .uiCall(let c):
                activity.began(c) // the Claude panel's activity strip
                orb.uiCallBegan(c.id, at: Self.now)
                Task { await handleUiCall(c) }
            case .uiCallEnd(let id):
                activity.ended(id)
                orb.uiCallEnded(id, at: Self.now)
            case .turn(let t):
                await relay.offer([t])
            case .stop(let id):
                await relay.stop(turnId: id)
            case .status(let s):
                status = s
            case .event(let tid, let turnId, _):
                // Only this Mac runs Claude Code: its own turns (no turnId) and the phone turns it ran come back from the
                // server too, and the local stream already showed them (the echo can land after the run has ended).
                if relayState.running[tid] != nil || turnId == nil || ranTurns.contains(turnId ?? "") { continue }
            default:
                break
            }
            broadcast(.live(e))
        }
    }

    // MARK: Turns

    private func makeRunner() -> ClaudeTurnRunner? {
        guard let api, info.ready else { return nil }
        if isDemo {
            return ClaudeTurnRunner(api: api, launcher: ClaudeScriptedLauncher(delay: Self.demoLineDelay), tokens: tokens, executable: "claude",
                                    root: FileManager.default.temporaryDirectory.appendingPathComponent("MUSE-demo-claude"), environment: [:])
        }
        guard let exe = executable else { return nil }
        return ClaudeTurnRunner(api: api, tokens: tokens, executable: exe, environment: environment)
    }

    /// Blender's MCP server joins the run while the Blender relay is on (and uv is installed).
    private func blenderServer() -> ClaudeCommand.Blender? {
        guard !isDemo, BlenderRelayService.shared.running,
              let uvx = ClaudeCodeLocator.findUvx(home: NSHomeDirectory(), path: ProcessInfo.processInfo.environment["PATH"]) else { return nil }
        return ClaudeCommand.Blender(uvx: uvx)
    }

    /// Opens (or creates) the thread of a camera or edit session.
    func openThread(contextKind: String, contextId: String) async throws -> ClaudeThreadDetail {
        guard let api else { throw ApiError("offline", "Sign in to your MUSE server first") }
        let t = try await api.thread(contextKind: contextKind, contextId: contextId)
        let d = try await api.threadDetail(t.id)
        await relay?.remember(threadId: t.id, claudeSessionId: d.thread.claudeSessionId, brief: d.thread.brief ?? t.brief)
        return d
    }

    func threadDetail(_ id: String) async throws -> ClaudeThreadDetail {
        guard let api else { throw ApiError("offline", "Sign in to your MUSE server first") }
        return try await api.threadDetail(id)
    }

    // MARK: Chat sessions (WS18)

    /// A chat picked from the list (or remembered): its messages, and its Claude Code session and brief for the next turn.
    func loadThread(_ id: String) async throws -> ClaudeThreadDetail {
        guard let api else { throw ApiError("offline", "Sign in to your MUSE server first") }
        let d = try await api.threadDetail(id)
        await relay?.remember(threadId: d.thread.id, claudeSessionId: d.thread.claudeSessionId, brief: d.thread.brief)
        return d
    }

    /// The place's chats, newest first (`not_found` on an older server: one chat per place).
    func threads(key: String) async throws -> [ClaudeThread] {
        guard let api else { throw ApiError("offline", "Sign in to your MUSE server first") }
        return try await api.threads(key: key)
    }

    /// A new chat about the same context, opened.
    func newThread(contextKind: String, contextId: String) async throws -> ClaudeThreadDetail {
        guard let api else { throw ApiError("offline", "Sign in to your MUSE server first") }
        let t = try await api.newThread(contextKind: contextKind, contextId: contextId)
        return try await loadThread(t.id)
    }

    func renameThread(_ id: String, title: String) async throws -> ClaudeThread {
        guard let api else { throw ApiError("offline", "Sign in to your MUSE server first") }
        return try await api.renameThread(id, title: title)
    }

    func deleteThread(_ id: String) async throws {
        guard let api else { throw ApiError("offline", "Sign in to your MUSE server first") }
        if relayState.running[id] != nil { await relay?.stop(threadId: id) }
        try await api.deleteThread(id)
    }

    /// A turn typed on this Mac (queued behind the thread's running turn).
    func send(threadId: String, text: String, files: [ClaudeAttachmentFile] = []) {
        guard let relay else { return }
        ClaudeUiOverlay.shared.reset() // the person wrote again: Claude may use MUSE's screen again after an Esc
        Task { await relay.submit(threadId: threadId, text: text, files: files) }
    }

    /// Stop: this Mac's run of the thread, or (a turn running elsewhere) ask the server to stop it.
    func stop(threadId: String, remoteTurnId: String?) {
        endFileAsks(threadId: threadId, message: "Stopped.")
        if relayState.running[threadId] != nil {
            Task { await relay?.stop(threadId: threadId) }
        } else if let id = remoteTurnId, let api {
            Task { try? await api.stopTurn(id) }
        }
    }

    /// Step 6b: the person's default model and a chat's own, for the next Claude Code run (--model).
    func relayDefaultModel(_ m: String?) async { await relay?.setDefaultModel(m) }
    func relayChatModel(threadId: String, _ m: String?) async { await relay?.setModel(threadId: threadId, m) }
    /// Effort (`--effort`): the models' levels and the person's last choice, and a chat's own pick.
    func relayEffortCatalog(_ list: ClaudeModelList) async { await relay?.setEffortCatalog(list) }
    func relayChatEffort(threadId: String, _ e: String?, last: String?) async {
        await relay?.setEffort(threadId: threadId, e)
        if e != nil { await relay?.setLastEffort(last) }
    }

    func isRunning(threadId: String) -> Bool { relayState.running[threadId] != nil }
    func isAnsweringPhone(threadId: String) -> Bool { relayState.running[threadId]?.fromPhone == true }
    var answeringFromPhone: Bool { relayState.answeringFromPhone }

    /// The studio API key fallback (camera threads only): ChatEvents like the camera chat.
    func apiTurn(threadId: String, text: String) -> AsyncThrowingStream<ChatEvent, Error>? { api?.apiTurn(threadId: threadId, text: text) }

    /// A server link ("/uploads/…") made absolute; data: and http(s) URLs as they are.
    func resolve(_ url: String) -> String {
        guard url.hasPrefix("/"), let base = baseURL else { return url }
        var s = base.absoluteString
        if s.hasSuffix("/") { s.removeLast() }
        return s + url
    }

    // MARK: Files on this Mac (Allow once · Allow always · Deny)

    /// One approval card: Claude Code's question, the chat it belongs to and what the card says.
    struct FileAsk: Identifiable, Hashable {
        let ask: ClaudePermissionAsk
        let threadId: String?
        let card: ClaudeFileCard
        var id: String { ask.id }
    }

    @Published private(set) var fileSettings = ClaudeFileSettings()
    @Published private(set) var fileAsks: [FileAsk] = []
    private var personId: String?
    /// Claude Code's tool_use id → the chat whose run made it (the question names the tool_use id).
    private var toolThreads: [String: String] = [:]

    var filesOn: Bool { fileSettings.mode == .ask }

    /// The signed-in person: their own file settings on this Mac.
    func setPerson(_ id: String?) {
        guard id != personId else { return }
        personId = id
        fileAsks = []
        guard let id, let d = UserDefaults.standard.data(forKey: ClaudeFileSettings.key(userId: id)),
              let s = try? JSONDecoder().decode(ClaudeFileSettings.self, from: d) else {
            fileSettings = ClaudeFileSettings()
            return
        }
        // Folders allowed per chat (before 2026-11-12) move to the one "Always allowed" list.
        fileSettings = s.migrated(home: NSHomeDirectory())
        if fileSettings != s { saveFileSettings() }
    }

    private func saveFileSettings() {
        guard let personId, let d = try? JSONEncoder().encode(fileSettings) else { return }
        UserDefaults.standard.set(d, forKey: ClaudeFileSettings.key(userId: personId))
    }

    func setFileMode(_ m: ClaudeFileMode) {
        fileSettings.mode = m
        saveFileSettings()
        if m == .off { for a in fileAsks { answerFile(a.id, .deny) } }
    }

    func removeAllowedFolder(_ folder: String) {
        fileSettings.removeFolder(folder)
        saveFileSettings()
    }

    func removeCommandRule(_ id: String) {
        fileSettings.removeRule(id)
        saveFileSettings()
    }

    /// Settings → Claude: "Shell commands" off (Remove), or its scope (inside the folders and temp, or anywhere).
    func removeShellCommands() {
        fileSettings.removeShell()
        saveFileSettings()
    }

    func setShellScope(_ scope: ClaudeShellScope) {
        fileSettings.shellScope = scope
        saveFileSettings()
        recheckFileAsks()
    }

    /// Settings → Claude: "Full access" (bundle-26), after its one confirmation; open cards it now covers go through.
    func setFullAccess(_ on: Bool) {
        fileSettings.fullAccess = on
        saveFileSettings()
        recheckFileAsks()
    }

    /// Settings → Claude: "Let Claude run code it writes" (bundle-24); open cards it now covers go through.
    func setRunCode(_ on: Bool) {
        fileSettings.runCode = on
        saveFileSettings()
        recheckFileAsks()
    }

    func removeAlwaysTool(_ name: String) {
        fileSettings.removeTool(name)
        saveFileSettings()
    }

    /// "Ask before anything": every rule stays on the list but none counts; open cards lose their "Allow always".
    func setAskEverything(_ on: Bool) {
        fileSettings.askEverything = on
        saveFileSettings()
        recheckFileAsks()
    }

    /// The verdict with this person's list, reading the Mac for folder arguments and an interpreter's script.
    private func fileVerdict(_ a: ClaudePermissionAsk, cwd: String) -> ClaudeFileVerdict {
        let s = fileSettings
        return ClaudeFilePolicy.verdict(a, mode: s.mode, folders: s.activeFolders, cwd: cwd, home: NSHomeDirectory(),
                                        rules: s.activeRules, askAll: s.askAll, shell: s.activeShell, tools: s.activeTools, runCode: s.activeRunCode, fullAccess: s.activeFullAccess,
                                        isDirectory: { p in var d: ObjCBool = false; return FileManager.default.fileExists(atPath: p, isDirectory: &d) && d.boolValue },
                                        readScript: { p in
                                            guard let n = (try? FileManager.default.attributesOfItem(atPath: p)[.size] as? NSNumber)?.intValue, n <= 512 * 1024 else { return nil }
                                            return try? String(contentsOfFile: p, encoding: .utf8)
                                        },
                                        fileExists: { FileManager.default.fileExists(atPath: $0) })
    }

    private static func cwd(_ threadId: String?) -> String {
        ClaudeTurnRunner.defaultRoot.appendingPathComponent(threadId ?? "", isDirectory: true).path
    }

    /// After the list changed: open cards it now covers go through, the others show what they offer now.
    private func recheckFileAsks() {
        for a in fileAsks {
            switch fileVerdict(a.ask, cwd: Self.cwd(a.threadId)) {
            case .allow: answerFile(a.id, .allowOnce)
            case .ask(let card) where card != a.card:
                if let i = fileAsks.firstIndex(where: { $0.id == a.id }) { fileAsks[i] = FileAsk(ask: a.ask, threadId: a.threadId, card: card) }
            default: break
            }
        }
    }

    /// The cards of one chat (a question this Mac can't place goes to the chat running here).
    func fileAsks(threadId: String) -> [FileAsk] { fileAsks.filter { $0.threadId == threadId } }

    private func handlePermission(_ a: ClaudePermissionAsk) async {
        guard let api, !fileAsks.contains(where: { $0.id == a.id }) else { return }
        // Only the Mac running that turn answers (each of the person's Macs hears the question).
        let tid = a.toolUseId.flatMap { toolThreads[$0] } ?? relayState.running.first { !$0.value.fromPhone }?.key
        guard let tid else {
            // A phone turn running here has nobody at the Mac to answer: say so at once instead of waiting.
            if relayState.running.values.contains(where: { $0.fromPhone }) {
                try? await api.answerPermission(a.id, allow: false, message: "Files on the Mac need you at the Mac: ask again from MUSE on your Mac.")
            }
            return
        }
        let cwd = Self.cwd(tid)
        switch fileVerdict(a, cwd: cwd) {
        case .allow where a.toolName == "Upload":
            // Off the event loop: a big file takes minutes, and every other question (Bash, Read…) waits behind this
            // loop meanwhile until Claude Code gives up on it (ci_1d271380f0de).
            Task { await uploadLocal(a, cwd: cwd) }
        case .allow where a.toolName == "Save":
            // save_to_mac into an always-allowed folder: no card; off the event loop like an upload.
            Task { await saveLocal(a, cwd: cwd) }
        case .allow:
            try? await api.answerPermission(a.id, allow: true, message: nil)
        case .deny(let why):
            try? await api.answerPermission(a.id, allow: false, message: why)
        case .ask(let card):
            fileAsks.append(FileAsk(ask: a, threadId: tid, card: card))
            // The server tells Claude the card is up (waiting for the person), not lost.
            Task { try? await api.permissionProgress(a.id, .asking) }
        }
    }

    /// The person's answer on a card. "Allow always" saves the card's folder, or its command rule and the folders the
    /// command reaches, for every chat on this Mac (Settings → Claude lists them); open cards it now covers go through.
    func answerFile(_ id: String, _ answer: ClaudePermissionAnswer) {
        guard let a = fileAsks.first(where: { $0.id == id }) else { return }
        fileAsks.removeAll { $0.id == id }
        if answer == .always, !fileSettings.askAll, a.card.alwaysLabel != nil {
            // The KIND (ci_c64e3cab2c7f): shell commands, a MUSE tool by name, or the project folder's files.
            if a.card.shell {
                fileSettings.allowShell()
                for f in a.card.ruleFolders { fileSettings.allowFolder(f) }
            } else if let tool = a.card.tool {
                fileSettings.allowTool(tool)
            } else if let rule = a.card.rule {
                fileSettings.allowRule(rule)
                for f in a.card.ruleFolders { fileSettings.allowFolder(f) }
            } else if let f = a.card.folder {
                fileSettings.allowFolder(f)
            }
            saveFileSettings()
            recheckFileAsks()
        }
        let allow = answer != .deny
        guard let api, !reviewAsks.contains(id) else { reviewAsks.remove(id); return }
        if allow, a.ask.toolName == "Upload" {
            let cwd = Self.cwd(a.threadId)
            Task { await uploadLocal(a.ask, cwd: cwd) }
            return
        }
        if allow, a.ask.toolName == "Save" {
            let cwd = Self.cwd(a.threadId)
            Task { await saveLocal(a.ask, cwd: cwd) }
            return
        }
        Task { try? await api.answerPermission(id, allow: allow, message: allow ? nil : "The person said no.") }
    }

    /// upload_local_file, after the yes: the file goes up the chat's way (an image: presign, PUT, confirm, so the server
    /// strips its metadata; a video as a clip with its length and size; a sound as an editor audio upload, ci_de89873ab1de),
    /// and the upload goes back to Claude. A video or sound is read first: an .mp4 with sound only goes up as audio.
    private func uploadLocal(_ a: ClaudePermissionAsk, cwd: String) async {
        guard let api else { return }
        var raw = ""
        if case .object(let o)? = a.input, case .string(let p)? = o["file_path"] { raw = p }
        let path = ClaudeFilePolicy.resolve(raw, cwd: cwd, home: NSHomeDirectory())
        let url = URL(fileURLWithPath: path)
        let name = url.lastPathComponent
        func fail(_ why: String) async { try? await api.answerPermission(a.id, allow: false, message: why) }
        guard !ClaudeFilePolicy.isSecret(path) else { return await fail(ClaudeFilePolicy.credentialRefusal) }
        guard var type = ClaudeFilePolicy.uploadType(path) else { return await fail(ClaudeFilePolicy.uploadRefusal) }
        let size = (try? FileManager.default.attributesOfItem(atPath: path)[.size] as? NSNumber)?.intValue
        guard let size else { return await fail("There's no file at \(path).") }
        var file = url
        if type.kind != .image {
            // What it really is: an audio-only .mp4 is a sound; raw AAC named .mp4 is read through a copy named .aac.
            let probed = await EditMediaProbe.probe(url)
            guard let p = probed, let t = ClaudeFilePolicy.uploadType(sniffed: p.verdict) else { return await fail(MediaSniff.unreadable) }
            type = t
            file = p.url
        }
        // Claude sees where it stands (upload_status): bytes so far, the try, then the server checking the file.
        let reporter = ClaudeUploadReporter(total: size) { p in try? await api.permissionProgress(a.id, p) }
        await reporter.started()
        do {
            let result: ClaudeLocalUpload
            switch type.kind {
            case .video:
                guard size <= ClaudeFilePolicy.uploadVideoMaxBytes else { return await fail(ClaudeFilePolicy.uploadRefusal) }
                guard let up = api as? any ClaudeVideoUploading, let info = await ChatVideoProbe.read(file) else { return await fail(MediaSniff.unreadable) }
                let att = try await up.uploadClaudeVideo(file, meta: info.meta(name: name), contentType: type.mime,
                                                         progress: reporter.progress, onRetry: reporter.retry)
                result = ClaudeLocalUpload(uploadId: att.uploadId, kind: type.resultKind, url: att.url, name: name)
            case .audio:
                guard size <= ClaudeFilePolicy.uploadAudioMaxBytes else { return await fail(ClaudeFilePolicy.uploadRefusal) }
                guard let up = api as? any ClaudeAudioUploading else { return await fail("This server can't take sound from Claude yet.") }
                // The server fills the file's link (an editor upload has no confirm step).
                guard let d = try? await AVURLAsset(url: file).load(.duration).seconds, d.isFinite, d > 0 else { return await fail(MediaSniff.unreadable) }
                let id = try await up.uploadClaudeAudio(file, contentType: type.mime, progress: reporter.progress, onRetry: reporter.retry)
                result = ClaudeLocalUpload(uploadId: id, kind: type.resultKind, url: nil, name: name, durationSec: (d * 1000).rounded() / 1000)
            case .image:
                guard size <= SuiteClaudeAttachments.maxBytes else { return await fail(ClaudeFilePolicy.uploadRefusal) }
                guard let up = api as? any ClaudeImageUploading else { return await fail("This server can't take images from Claude yet.") }
                let att = try await up.uploadClaudeImage(name: name, data: try Data(contentsOf: url), mime: type.mime)
                result = ClaudeLocalUpload(uploadId: att.uploadId, kind: type.resultKind, url: att.url, name: name)
            }
            try await api.finishUpload(a.id, result)
        } catch {
            await fail("Couldn't upload \(name): \((error as? ApiError)?.message ?? error.localizedDescription)")
        }
    }

    /// save_to_mac, after the yes (or into an always-allowed folder): downloads the studio file in original quality into
    /// the folder, under the first free name (never over another file, ci_7972a1d67e72), and tells Claude the local path.
    /// The policy is checked again here (the folder, keys, the link) before anything is written.
    private func saveLocal(_ a: ClaudePermissionAsk, cwd: String) async {
        guard let api else { return }
        func fail(_ why: String) async { try? await api.answerPermission(a.id, allow: false, message: why) }
        let home = NSHomeDirectory()
        guard let t = ClaudeFilePolicy.saveTarget(a, cwd: cwd, home: home) else { return await fail("Nothing to save.") }
        guard !ClaudeFilePolicy.isSecret(t.folder), !ClaudeFilePolicy.isSecret(t.folder + "/" + t.fileName) else { return await fail(ClaudeFilePolicy.credentialRefusal) }
        guard ClaudeFilePolicy.saveFolderAllowed(t.folder, folders: fileSettings.activeFolders, home: home) else { return await fail(ClaudeFilePolicy.saveFolderRefusal) }
        guard ClaudeFilePolicy.saveLinkOK(t.url) else { return await fail(ClaudeFilePolicy.saveLinkRefusal) }
        let base = (api as? HTTPClaudeAPI)?.baseURL
        let link: URL? = t.url.hasPrefix("/") ? base.flatMap { URL(string: t.url, relativeTo: $0)?.absoluteURL } : URL(string: t.url)
        guard let link else { return await fail(ClaudeFilePolicy.saveLinkRefusal) }
        // Claude sees "downloading" (with the size when the server knew it) while the file comes down.
        Task { try? await api.permissionProgress(a.id, ClaudePermissionProgress(phase: "downloading", sentBytes: 0, totalBytes: t.bytes)) }
        let fm = FileManager.default
        let dir = URL(fileURLWithPath: t.folder, isDirectory: true)
        do {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            let (tmp, resp) = try await URLSession.shared.download(from: link)
            if let h = resp as? HTTPURLResponse, !(200..<300).contains(h.statusCode) {
                try? fm.removeItem(at: tmp)
                return await fail("Couldn't download \(t.what) (the server said \(h.statusCode)). Nothing was saved.")
            }
            let dst = try SaveFileName.moveUnique(tmp, named: t.fileName, into: dir)
            let bytes = (try? fm.attributesOfItem(atPath: dst.path)[.size] as? NSNumber)?.intValue
            try await api.finishSave(a.id, ClaudeLocalSave(path: dst.path, bytes: bytes, name: dst.lastPathComponent))
        } catch {
            await fail("Couldn't save \(t.fileName): \((error as? ApiError)?.message ?? error.localizedDescription)")
        }
    }

    /// Review mode (Mac CI): a card made from a question nobody asked; its answer goes nowhere.
    private var reviewAsks: Set<String> = []
    func reviewShowAsk(_ a: ClaudePermissionAsk, threadId: String) -> ClaudeFileVerdict {
        let v = fileVerdict(a, cwd: Self.cwd(threadId))
        if case .ask(let card) = v {
            reviewAsks.insert(a.id)
            fileAsks.removeAll { $0.id == a.id }
            fileAsks.append(FileAsk(ask: a, threadId: threadId, card: card))
        }
        return v
    }
    /// Review mode: this person's list, set as a test needs it.
    func reviewSetFileSettings(_ s: ClaudeFileSettings) {
        fileSettings = s
        saveFileSettings()
    }

    /// A stopped or finished turn: its open cards end as a no (nothing is done without an answer).
    private func endFileAsks(threadId: String, message: String) {
        let mine = fileAsks.filter { $0.threadId == threadId }
        guard !mine.isEmpty else { return }
        fileAsks.removeAll { $0.threadId == threadId }
        guard let api else { return }
        for a in mine { Task { try? await api.answerPermission(a.id, allow: false, message: message) } }
    }

    // MARK: Claude operates the MUSE window (ui_snapshot / ui_act / ui_wait)

    private var uiCallsSeen: Set<String> = []
    /// This Mac, for claiming a call (one of the person's Macs does it).
    private static let deviceId: String = {
        let k = "muse.deviceId"
        if let id = UserDefaults.standard.string(forKey: k) { return id }
        let id = UUID().uuidString
        UserDefaults.standard.set(id, forKey: k)
        return id
    }()

    var uiControlOn: Bool { fileSettings.uiOn }

    /// What Claude is doing in the window now (the Claude panel's strip: "Opening Swap… setting outfit…").
    @Published private(set) var activity = ClaudeActivity()

    /// "Esc to stop" pressed on the strip: the same as Esc on the window.
    func stopUiFromPanel() {
        ClaudeUiOverlay.shared.stopFromPanel()
        activity.stop()
        orb.stopped()
    }

    // MARK: Claude's orb (one state machine, MuseCore ClaudeOrb): fed by real events only

    /// Not @Published (build 704): only the orbs and the panel's edge draw it, through ClaudeOrbBox, so its changes no longer
    /// re-render every view that watches this service.
    private(set) var orb = ClaudeOrb() { didSet { ClaudeOrbBox.shared.set(orb) } }
    /// Claude's finished turns in the open chat (live chips ask again after each reply).
    @Published private(set) var turnsEnded = 0
    static var now: Double { Date().timeIntervalSinceReferenceDate }

    /// The open chat's stream (this Mac's own turns and other devices' turns).
    func orbEvent(_ e: ClaudeEvent) {
        let now = Self.now
        switch e {
        case .user: orb.turnStarted()
        case .text, .assistant, .tool, .image:
            // Every token used to publish `orb`: every view watching this service re-rendered per token.
            if orb.chunkChangesAnything(at: now) { orb.chunk(at: now) }
        case .done(let ok, _, _):
            orb.turnEnded(ok: ok, at: now)
            turnsEnded &+= 1
            if !ok { orbErrorEnds() }
        }
    }
    func orbTurnStarted() { orb.turnStarted() }
    /// A change landed in the chat (What I changed, an applied edit): a flash.
    func orbChange() { orb.changeApplied(at: Self.now) }
    /// Approve cards, file questions and Claude's questions still waiting for the person.
    func orbWaiting(_ n: Int) { if orb.waitingCount != n { orb.waiting(n) } }
    func orbJob(running: Bool, failed: Bool) {
        guard orb.jobRunning != running || failed else { return }
        orb.job(running: running, failed: failed, at: Self.now)
        if failed { orbErrorEnds() }
    }
    func orbTyping(_ on: Bool) { if orb.typing != on { orb.typing = on } }
    /// The error tint ends on its own after its hold: redraw then (the orb's timeline is paused while it is still).
    private func orbErrorEnds() {
        Task {
            try? await Task.sleep(nanoseconds: UInt64((ClaudeOrb.errorHold + 0.1) * 1_000_000_000))
            ClaudeOrbBox.shared.redraw()
        }
    }

    /// Settings → Claude: "Let Claude operate MUSE's screen" (per person, on by default).
    func setUiControl(_ on: Bool) {
        fileSettings.uiControl = on
        saveFileSettings()
        if !on { ClaudeUiOverlay.shared.hide() }
    }

    private func handleUiCall(_ c: UiCall) async {
        guard let api, uiCallsSeen.insert(c.id).inserted else { return }
        // The Mac in front claims at once; another of the person's Macs waits a moment so the one they're using wins.
        if !NSApp.isActive { try? await Task.sleep(nanoseconds: 1_500_000_000) }
        guard (try? await api.claimUiCall(c.id, device: Self.deviceId)) == true else { return }
        let answer: UiAnswer
        do {
            guard fileSettings.uiOn else { throw UiError.off }
            try ClaudeUiOverlay.shared.checkNotStopped()
            answer = try await runUi(c)
        } catch let e as UiError {
            answer = UiAnswer(error: e)
        } catch {
            answer = UiAnswer(error: UiError(.failed, "MUSE couldn't do that: \(error.localizedDescription)"))
        }
        try? await api.answerUiCall(c.id, answer)
        activity.ended(c.id)
        orb.uiCallEnded(c.id, ok: answer.error == nil, at: Self.now)
        if answer.error != nil { orbErrorEnds() }
    }

    private func runUi(_ c: UiCall) async throws -> UiAnswer {
        let bridge = MuseUiBridge.shared
        if let w = bridge.window() { ClaudeUiOverlay.shared.active(on: w) }
        switch try UiRequest.parse(c) {
        case .snapshot(let shot, let within):
            let (json, image) = try bridge.snapshot(screenshot: shot, within: within, page: nil)
            return UiAnswer(result: json, image: image)
        case .act(let action, let target, let value):
            return UiAnswer(result: try await bridge.act(action: action, target: target, value: value))
        case .wait(let f, let target, let timeout):
            return UiAnswer(result: try await bridge.wait(for: f, target: target, timeout: timeout))
        }
    }

    // MARK: Results arrive in the chat

    /// Results that came while the Claude panel was closed (the dot on the Claude button).
    @Published private(set) var unseenResults = 0
    private var results = ClaudeResultBatcher()
    private var resultTimer: Task<Void, Never>?

    func clearUnseenResults() { unseenResults = 0 }

    func setResultMode(_ m: ClaudeResultMode) {
        fileSettings.results = m
        saveFileSettings()
    }

    /// Something started from one of this person's chats finished. Only the Mac that runs this person's Claude Code acts
    /// (every Mac of theirs hears it); with "Just notify me", or Claude Code not ready, it only tells them.
    func resultArrived(_ r: ClaudeJobResult) {
        if ClaudeChatLink.current == nil { unseenResults += 1 } // the panel is closed
        // One of the person's Macs answers: the one showing that chat claims at once, any other after a pause.
        guard let key = r.id, let api else { return accept(r) }
        let here = ClaudeChatLink.current == r.chatId
        Task { [weak self] in
            if !here { try? await Task.sleep(nanoseconds: 3_000_000_000) }
            guard (try? await api.claimResult(key)) ?? false else { return }
            self?.accept(r)
        }
    }

    private func accept(_ r: ClaudeJobResult) {
        let look = fileSettings.resultMode == .look && info.ready && relay != nil
        if !look {
            Notifier.shared.post(title: r.failed ? "Didn't finish" : "Result arrived", body: r.line)
            return
        }
        results.add(r, now: Date().timeIntervalSince1970)
        guard resultTimer == nil else { return }
        resultTimer = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                guard let self else { return }
                for b in self.results.due(now: Date().timeIntervalSince1970) { self.lookAt(b.chatId, b.results) }
                if self.results.isEmpty { self.resultTimer = nil; return }
            }
        }
    }

    /// One follow-up turn per chat and batch: queued behind a turn that is running; it never takes the person's focus.
    private func lookAt(_ chatId: String, _ batch: [ClaudeJobResult]) {
        guard let relay else { return }
        let text = ClaudeResultBatcher.message(batch)
        Task { await relay.submit(threadId: chatId, text: text) }
        let first = batch[0]
        Notifier.shared.post(title: batch.allSatisfy(\.failed) ? "Claude is looking at what went wrong" : "Claude looked at your \(first.isPhoto ? "photos" : first.kind)",
                             body: batch.map(\.line).joined(separator: " · "))
    }

    // MARK: Feed

    func feed() -> AsyncStream<Feed> {
        AsyncStream(bufferingPolicy: .bufferingNewest(1024)) { cont in
            let id = UUID()
            listeners[id] = cont
            cont.onTermination = { [weak self] _ in Task { @MainActor in self?.listeners[id] = nil } }
        }
    }

    private func broadcast(_ f: Feed) {
        for l in listeners.values { l.yield(f) }
    }
}
