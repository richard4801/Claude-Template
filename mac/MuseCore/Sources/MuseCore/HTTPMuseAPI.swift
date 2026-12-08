import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Incremental Server-Sent Events parser (text/event-stream). Feed it lines without their line ending;
/// it returns the `data` payload when a blank line ends an event.
public struct SSEParser: Sendable {
    private var data: [String] = []
    public private(set) var eventType: String?

    public init() {}

    public mutating func feed(_ rawLine: String) -> String? {
        let line = rawLine.hasSuffix("\r") ? String(rawLine.dropLast()) : rawLine
        if line.isEmpty {
            defer { data = []; eventType = nil }
            return data.isEmpty ? nil : data.joined(separator: "\n")
        }
        if line.hasPrefix(":") { return nil }
        let field: Substring
        var value: Substring = ""
        if let c = line.firstIndex(of: ":") {
            field = line[..<c]
            value = line[line.index(after: c)...]
            if value.hasPrefix(" ") { value = value.dropFirst() }
        } else {
            field = Substring(line)
        }
        switch field {
        case "data": data.append(String(value))
        case "event": eventType = String(value)
        default: break
        }
        return nil
    }
}

/// MuseAPI over HTTP (plans/api.md): JSON over REST with a bearer token, and progress from the SSE stream at GET /v1/events.
public final class HTTPMuseAPI: MuseAPI, ClaudeVideoUploading, @unchecked Sendable {
    public let baseURL: URL
    private let session: URLSession
    private let lock = NSLock()
    private var token: String?
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    /// Performance pass: identical GETs in flight share one request; with `cacheCatalogs` (the app turns it on) the
    /// slow-changing catalogs (`CatalogCachePolicy`) are kept for a few minutes, dropped on any write, on the live events
    /// that change them, and on every (re)connect of the live stream.
    private let gets = RequestCoalescer<Data>()
    private let catalogCache = TTLCache<Data>()
    private let cacheCatalogs: Bool
    private let coalesceGets: Bool
    /// The shared GET /v1/events connection (one per server and session for the whole app).
    public let hub: LiveEventHub
    private let statsLock = NSLock()
    private var sentCount = 0
    private var cacheHits = 0

    public init(baseURL: URL, session: URLSession = .shared, cacheCatalogs: Bool = false, coalesceGets: Bool = true, hub: LiveEventHub = .shared) {
        self.baseURL = baseURL
        self.session = session
        self.cacheCatalogs = cacheCatalogs
        self.coalesceGets = coalesceGets
        self.hub = hub
    }

    /// Requests sent, GETs answered by one already in flight, and catalog cache hits (Settings → Developer's readout).
    public var requestStats: (sent: Int, joined: Int, cacheHits: Int) {
        statsLock.lock()
        defer { statsLock.unlock() }
        return (sentCount, gets.joined, cacheHits)
    }

    private func bump(_ hit: Bool) {
        statsLock.lock()
        if hit { cacheHits += 1 } else { sentCount += 1 }
        statsLock.unlock()
    }

    /// Forgets the cached catalogs (a manual Reload, a server switch).
    public func invalidateCache() { catalogCache.invalidate() }

    /// GET with coalescing and the catalog cache.
    private func get(_ path: String) async throws -> Data {
        let key = (currentToken ?? "") + " " + path
        let ttl = cacheCatalogs ? CatalogCachePolicy.ttl(for: path) : nil
        if ttl != nil, let d = catalogCache.get(key) {
            bump(true)
            return d
        }
        let version = catalogCache.version
        let d: Data
        if coalesceGets {
            d = try await gets.run(key) { [self] in try await send(request("GET", path)) }
        } else {
            d = try await send(request("GET", path))
        }
        if let ttl { catalogCache.put(key, d, ttl: ttl, ifVersion: version) }
        return d
    }

    public func setToken(_ token: String?) async { storeToken(token) }

    private func storeToken(_ t: String?) {
        lock.lock()
        token = t
        lock.unlock()
    }

    private var currentToken: String? {
        lock.lock()
        defer { lock.unlock() }
        return token
    }

    /// The signed-in session's token, in memory whether or not "Remember me" kept it in the Keychain (workstream 2: the Blender relay).
    public var sessionToken: String? { currentToken }

    // MARK: Plumbing

    public func url(_ path: String) -> URL {
        var s = baseURL.absoluteString
        if !s.hasSuffix("/") { s += "/" }
        return URL(string: s + path)!
    }

    func request(_ method: String, _ path: String, body: Data? = nil, contentType: String = "application/json") -> URLRequest {
        var r = URLRequest(url: url(path))
        r.httpMethod = method
        // Shoots and outfit sets make the images before answering, which can take a few minutes.
        let long = method == "POST" && (path == "v1/shoots" || path == "v1/outfits" || (path.hasPrefix("v1/outfits/") && path.hasSuffix("/save")))
        r.timeoutInterval = long ? 360 : 30
        // An import the server fetches itself (the fallback) or probes: a long video (up to 60 min) takes minutes. Past
        // this the import still finishes on the server and arrives as a clip event ("still_working" says so).
        if method == "POST" && path == "v1/imports" { r.timeoutInterval = 900 }
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        if let t = currentToken { r.setValue("Bearer \(t)", forHTTPHeaderField: "Authorization") }
        // Results arrive in the chat: a job started while a Claude chat is open reports back to it.
        if method == "POST", let chat = ClaudeChatLink.current { r.setValue(chat, forHTTPHeaderField: ClaudeChatLink.header) }
        if let body {
            r.httpBody = body
            r.setValue(contentType, forHTTPHeaderField: "Content-Type")
        }
        return r
    }

    private func send(_ r: URLRequest) async throws -> Data {
        bump(false)
        // Any write may change what a cached catalog says.
        if r.httpMethod != "GET" { catalogCache.invalidate() }
        let (data, resp): (Data, URLResponse?)
        do {
            (data, resp) = try await withCheckedThrowingContinuation { (cont: CheckedContinuation<(Data, URLResponse?), Error>) in
                session.dataTask(with: r) { d, r, e in
                    if let e { cont.resume(throwing: e) } else { cont.resume(returning: (d ?? Data(), r)) }
                }.resume()
            }
        } catch let e as URLError where e.code == .timedOut {
            throw ApiError("still_working", "Still working on it. It keeps going on the server, and the results will appear in the Library.")
        } catch {
            throw ApiError("offline", "Can't reach the server at \(baseURL.absoluteString)")
        }
        guard let http = resp as? HTTPURLResponse else { return data }
        if !(200..<300).contains(http.statusCode) {
            let err = try? decoder.decode(ErrorBody.self, from: data)
            throw ApiError(err?.code ?? "http_\(http.statusCode)", err?.error ?? ApiError.plainHTTP(http.statusCode), vendor: err?.vendor)
        }
        return data
    }

    private func call<T: Decodable>(_ method: String, _ path: String) async throws -> T {
        if method == "GET" { return try decode(try await get(path)) }
        return try decode(try await send(request(method, path)))
    }

    private func call<T: Decodable, B: Encodable>(_ method: String, _ path: String, _ body: B) async throws -> T {
        try decode(try await send(request(method, path, body: try encoder.encode(body))))
    }

    private func decode<T: Decodable>(_ data: Data) throws -> T {
        do {
            return try decoder.decode(T.self, from: data)
        } catch {
            throw ApiError("bad_response", "Unexpected reply from the server (\(T.self))")
        }
    }

    // AI suite (workstream 1): the JSON round trip for Suite/SuiteHTTP.swift.
    func suiteCall<T: Decodable>(_ method: String, _ path: String, body: Data? = nil) async throws -> T {
        if method == "GET" && body == nil { return try decode(try await get(path)) }
        return try decode(try await send(request(method, path, body: body)))
    }
    /// A call whose reply has nothing to read (DELETE).
    func suiteSend(_ method: String, _ path: String) async throws { _ = try await send(request(method, path)) }
    /// A reference video or audio track for a shot's input slots: editor presign (an upload in this studio) + PUT → its storage key.
    public func uploadSuiteMedia(_ file: URL, contentType: String, progress: UploadProgress?) async throws -> SuiteVideoRef {
        let body = UploadBody.file(file)
        let ticket: PresignedUpload = try await call("POST", "v1/editor/uploads/presign", EditorPresignBody(contentType: contentType, bytes: body.size, purpose: nil))
        guard let target = resolve(ticket.url) else { throw ApiError("upload_failed", "Couldn't upload the file") }
        var put = URLRequest(url: target)
        put.httpMethod = ticket.method.isEmpty ? "PUT" : ticket.method
        put.timeoutInterval = 600
        for (k, v) in ticket.headers { put.setValue(v, forHTTPHeaderField: k) }
        if put.value(forHTTPHeaderField: "Content-Type") == nil { put.setValue(contentType, forHTTPHeaderField: "Content-Type") }
        if target.host == baseURL.host, target.port == baseURL.port, let t = currentToken { put.setValue("Bearer \(t)", forHTTPHeaderField: "Authorization") }
        try await putUpload(ticket.uploadId, put, body: body, progress: progress)
        guard let f = ticket.fileUrl else { throw ApiError("upload_failed", "The upload has no address") }
        if let r = f.range(of: "/uploads/"), !f[r.upperBound...].isEmpty { return SuiteVideoRef(key: String(f[r.upperBound...])) }
        return SuiteVideoRef(url: f)
    }
    /// Recreate this edit (workstream 2): a video to analyse, presigned and uploaded like the editor's; returns its upload id.
    func uploadVideoForAnalysis(_ file: URL, contentType: String, progress: UploadProgress?) async throws -> String {
        let body = UploadBody.file(file)
        let ticket: PresignedUpload = try await call("POST", "v1/editor/uploads/presign", EditorPresignBody(contentType: contentType, bytes: body.size, purpose: nil))
        guard let target = resolve(ticket.url) else { throw ApiError("upload_failed", "Couldn't upload the video") }
        var put = URLRequest(url: target)
        put.httpMethod = ticket.method.isEmpty ? "PUT" : ticket.method
        put.timeoutInterval = 600
        for (k, v) in ticket.headers { put.setValue(v, forHTTPHeaderField: k) }
        if put.value(forHTTPHeaderField: "Content-Type") == nil { put.setValue(contentType, forHTTPHeaderField: "Content-Type") }
        if target.host == baseURL.host, target.port == baseURL.port, let t = currentToken { put.setValue("Bearer \(t)", forHTTPHeaderField: "Authorization") }
        try await putUpload(ticket.uploadId, put, body: body, progress: progress)
        return ticket.uploadId
    }
    // End AI suite (workstream 1)

    /// Server image paths ("/files/x.jpg") become absolute so the app can load them.
    func absolutize(_ ref: ImageRef) -> ImageRef {
        guard let u = ref.url, u.hasPrefix("/") else { return ref }
        var base = baseURL.absoluteString
        while base.hasSuffix("/") { base.removeLast() }
        return ImageRef(asset: ref.asset, url: base + u)
    }

    // MARK: MuseAPI

    public func signIn(_ req: SignInRequest) async throws -> AuthResponse { try await call("POST", "v1/auth/signin", req) }
    public func signUp(_ req: SignUpRequest) async throws -> AuthResponse { try await call("POST", "v1/auth/signup", req) }
    public func signOut() async throws { _ = try await send(request("POST", "v1/auth/signout", body: try encoder.encode(Empty()))) }
    public func me() async throws -> User { try await call("GET", "v1/auth/me") }

    // Tokens, members and studio settings
    public func wallet() async throws -> Wallet { try await call("GET", "v1/wallet") }
    public func createInvite(_ req: InviteRequest) async throws -> Invite { try await call("POST", "v1/invites", req) }
    public func listMembers() async throws -> [Member] { try await call("GET", "v1/members") }
    public func updateMember(id: String, _ patch: MemberPatch) async throws -> Member { try await call("PATCH", "v1/members/\(id)", patch) }
    public func sendTokens(_ move: TokenMove) async throws -> TokenMoveResult {
        try await call("POST", "v1/wallets/transfer", TransferBody(toUserId: move.userId, tokens: move.tokens, note: move.note, vendor: move.vendor))
    }
    public func takeBackTokens(_ move: TokenMove) async throws -> TokenMoveResult {
        try await call("POST", "v1/wallets/reclaim", ReclaimBody(fromUserId: move.userId, tokens: move.tokens, note: move.note, vendor: move.vendor))
    }
    public func imageEngine() async throws -> ImageEngine { try await call("GET", "v1/settings/image-engine") }
    public func setImageEngine(_ req: ImageEngineRequest) async throws -> ImageEngine { try await call("PATCH", "v1/settings/image-engine", req) }
    public func studioSettings() async throws -> StudioSettings { try await call("GET", "v1/settings/studio") }
    public func updateStudioSettings(_ patch: StudioSettingsPatch) async throws -> StudioSettings { try await call("PATCH", "v1/settings/studio", patch) }
    public func listModels() async throws -> [MuseModel] { try await call("GET", "v1/models") }
    public func createModel(_ req: CreateModelRequest) async throws -> MuseModel { try await call("POST", "v1/models", req) }
    public func setSlot(modelId: String, slot: String, _ req: SetSlotRequest) async throws -> MuseModel { try await call("PUT", "v1/models/\(modelId)/slots/\(slot)", req) }
    public func fillAngles(modelId: String) async throws -> FillAnglesResponse { try await call("POST", "v1/models/\(modelId)/fill-angles", Empty()) }
    /// Owner only (WS13): the sheet's missing angles on this image model.
    public func fillAngles(modelId: String, imageModel: String) async throws -> FillAnglesResponse {
        struct Body: Encodable { var imageModel: String }
        return try await call("POST", "v1/models/\(modelId)/fill-angles", Body(imageModel: imageModel))
    }
    /// Retake with AI on one sheet photo: an edit of the current photo (kept until the new one comes out; the old one
    /// stays in Sheet versions). `imageModel`: the owner's model pick (WS13), as fillAngles.
    public func retakeSlot(modelId: String, slot: String, imageModel: String? = nil) async throws -> FillAnglesResponse {
        struct Body: Encodable { var imageModel: String? }
        return try await call("POST", "v1/models/\(modelId)/slots/\(slot)/retake", Body(imageModel: imageModel))
    }
    public func listOutfits() async throws -> [Outfit] { try await call("GET", "v1/outfits") }
    public func createOutfit(_ req: CreateOutfitRequest) async throws -> Outfit { try await call("POST", "v1/outfits", req) }
    public func outfitEstimate(_ req: CreateOutfitRequest) async throws -> OutfitEstimate {
        var r = req
        r.dryRun = true
        return try await call("POST", "v1/outfits", r)
    }
    public func saveOutfit(outfitId: String, name: String?) async throws -> Outfit { try await call("POST", "v1/outfits/\(Self.pathKey(outfitId))/save", OutfitName(name: name)) }
    public func renameOutfit(id: String, name: String) async throws -> Outfit { try await call("PATCH", "v1/outfits/\(Self.pathKey(id))", OutfitName(name: name)) }
    public func deleteOutfit(id: String) async throws { _ = try await send(request("DELETE", "v1/outfits/\(Self.pathKey(id))")) }
    public func fillOutfit(id: String, imageModel: String?) async throws -> OutfitFill {
        try await call("POST", "v1/outfits/\(Self.pathKey(id))/fill", OutfitFillBody(imageModel: imageModel))
    }
    private struct OutfitName: Encodable { var name: String? }
    private struct OutfitFillBody: Encodable { var imageModel: String? }
    public func addOutfitFaces(id: String, imageModel: String?) async throws -> OutfitFill {
        try await call("POST", "v1/outfits/\(Self.pathKey(id))/faces", OutfitFillBody(imageModel: imageModel))
    }
    public func redoOutfit(id: String, picture: String, imageModel: String?, note: String?) async throws -> OutfitFill {
        let n = note?.trimmingCharacters(in: .whitespacesAndNewlines)
        return try await call("POST", "v1/outfits/\(Self.pathKey(id))/redo", OutfitRedoBody(angle: picture, imageModel: imageModel, note: n?.isEmpty == false ? n : nil))
    }
    public func redoOutfitPrice(id: String, picture: String, imageModel: String?) async throws -> Double {
        let r: OutfitRedoPrice = try await call("POST", "v1/outfits/\(Self.pathKey(id))/redo", OutfitRedoBody(angle: picture, imageModel: imageModel, dryRun: true))
        return r.cost
    }
    private struct OutfitRedoBody: Encodable { var angle: String; var imageModel: String?; var note: String? = nil; var dryRun: Bool? = nil }
    private struct OutfitRedoPrice: Decodable { var cost: Double }
    public func reorderOutfit(id: String, moves: [OutfitMove]) async throws -> OutfitReorder {
        var r: OutfitReorder = try await call("POST", "v1/outfits/\(Self.pathKey(id))/reorder", OutfitReorderBody(moves: moves))
        r.outfit = absolutize(r.outfit)
        return r
    }
    private struct OutfitReorderBody: Encodable { var moves: [OutfitMove] }
    public func setOutfitPicture(id: String, picture: String, image: ImageRef) async throws -> OutfitSlotSet {
        var r: OutfitSlotSet = try await call("POST", "v1/outfits/\(Self.pathKey(id))/slot", OutfitSlotBody(slot: picture, image: image))
        r.outfit = absolutize(r.outfit)
        return r
    }
    private struct OutfitSlotBody: Encodable { var slot: String; var image: ImageRef }

    /// Images: presign → PUT → confirm. A server without presigned uploads (server/mock), or a PUT that can't reach storage, falls back to multipart.
    public func uploadImage(name: String, data: Data, mime: String, progress: UploadProgress?) async throws -> ImageRef {
        progress?(0)
        if let ref: ImageRef = try await presigned(kind: "image", contentType: mime, body: .data(data), meta: nil, progress: progress) {
            progress?(1)
            return absolutize(ref)
        }
        var form = Multipart()
        form.addFile("file", filename: name, mime: mime, data: data)
        let ref: ImageRef = try decode(try await send(request("POST", "v1/uploads/images", body: form.finish(), contentType: form.contentType)))
        progress?(1)
        return absolutize(ref)
    }

    /// Clips: with a file, presign → PUT → confirm {meta}; without one (the sample clips), or as the fallback, multipart.
    public func uploadClip(_ meta: ClipMeta, file: URL?, progress: UploadProgress?) async throws -> Clip {
        progress?(0)
        if let file, let clip: Clip = try await presigned(kind: "clip", contentType: HTTPMuseAPI.videoType(file), body: .file(file), meta: meta, progress: progress) {
            progress?(1)
            return absolutize(clip)
        }
        var form = Multipart()
        form.addField("meta", value: try encoder.encode(meta), mime: "application/json")
        if let file { form.addFile("file", filename: file.lastPathComponent, mime: HTTPMuseAPI.videoType(file), data: try Data(contentsOf: file)) }
        let clip: Clip = try decode(try await send(request("POST", "v1/uploads/clips", body: form.finish(), contentType: form.contentType)))
        progress?(1)
        return absolutize(clip)
    }

    static func videoType(_ file: URL) -> String {
        switch file.pathExtension.lowercased() {
        case "mov", "qt": return "video/quicktime"
        case "m4v": return "video/x-m4v"
        case "webm": return "video/webm"
        default: return "video/mp4"
        }
    }

    enum UploadBody: Sendable {
        case data(Data)
        case file(URL)
        var size: Int? {
            switch self {
            case .data(let d): return d.count
            case .file(let u): return (try? FileManager.default.attributesOfItem(atPath: u.path)[.size] as? NSNumber)?.intValue
            }
        }
    }

    /// presign → PUT the bytes → confirm. Returns nil when the server has no presigned uploads or the PUT can't reach storage,
    /// so the caller can use the multipart upload instead. Errors from confirm (and from presign other than "not there") are thrown.
    func presigned<T: Decodable>(kind: String, contentType: String, body: UploadBody, meta: ClipMeta?, progress: UploadProgress?) async throws -> T? {
        guard let uploadId = try await presignAndPut(kind: kind, contentType: contentType, body: body, progress: progress) else { return nil }
        return try await call("POST", "v1/uploads/\(uploadId)/confirm", ConfirmBody(meta: meta))
    }

    /// presign → PUT, without confirm. The upload id, or nil when the server has no presigned uploads or storage can't be reached.
    func presignAndPut(kind: String, contentType: String, body: UploadBody, progress: UploadProgress?) async throws -> String? {
        let ticket: PresignedUpload
        do {
            ticket = try await call("POST", "v1/uploads/presign", PresignBody(kind: kind, contentType: contentType, bytes: body.size))
        } catch let e as ApiError where e.code == "not_found" || e.code == "http_404" || e.code == "bad_response" {
            return nil
        }
        // Local storage (dev servers) answers with a link to this API, possibly relative: resolve it against the base URL.
        guard let target = resolve(ticket.url) else { return nil }
        var put = URLRequest(url: target)
        put.httpMethod = ticket.method.isEmpty ? "PUT" : ticket.method
        put.timeoutInterval = 600
        for (k, v) in ticket.headers { put.setValue(v, forHTTPHeaderField: k) }
        if put.value(forHTTPHeaderField: "Content-Type") == nil { put.setValue(contentType, forHTTPHeaderField: "Content-Type") }
        if target.host == baseURL.host, target.port == baseURL.port, let t = currentToken { put.setValue("Bearer \(t)", forHTTPHeaderField: "Authorization") }
        do {
            try await putUpload(ticket.uploadId, put, body: body, progress: progress)
        } catch {
            // A large file says why (the form fallback would load it all into memory); a small one falls back as before.
            if MultipartUpload.usesParts(size: body.size) { throw error }
            return nil
        }
        return ticket.uploadId
    }

    /// A video for a Claude chat message (plans/claude-video-vision.md): an upload of kind "clip", presigned, PUT and
    /// confirmed with its meta. → its upload id, marked as a video. Confirm also lists it among the studio's clips.
    public func uploadClaudeVideo(_ file: URL, meta: ClipMeta, contentType: String, progress: UploadProgress?) async throws -> ClaudeAttachment {
        try await uploadClaudeVideo(file, meta: meta, contentType: contentType, progress: progress, onRetry: nil)
    }

    /// The same, for big files (upload_local_file, ci_5c0e35ee5488): the PUT is tried up to `ClaudeUploadRetry.maxAttempts`
    /// times on the same link (a dropped or stalled connection; `onRetry` hears each new try), a failure says why, and
    /// confirm (the server reads the whole file back to fingerprint it) gets `ClaudeUploadRetry.confirmTimeout`.
    public func uploadClaudeVideo(_ file: URL, meta: ClipMeta, contentType: String, progress: UploadProgress?,
                                  onRetry: (@Sendable (Int) -> Void)?) async throws -> ClaudeAttachment {
        let body = UploadBody.file(file)
        let ticket: PresignedUpload = try await call("POST", "v1/uploads/presign", PresignBody(kind: "clip", contentType: contentType, bytes: body.size))
        guard let target = resolve(ticket.url) else { throw ApiError("upload_failed", "Couldn't upload the video: the server gave no upload address.") }
        var put = URLRequest(url: target)
        put.httpMethod = ticket.method.isEmpty ? "PUT" : ticket.method
        put.timeoutInterval = 600
        for (k, v) in ticket.headers { put.setValue(v, forHTTPHeaderField: k) }
        if put.value(forHTTPHeaderField: "Content-Type") == nil { put.setValue(contentType, forHTTPHeaderField: "Content-Type") }
        if target.host == baseURL.host, target.port == baseURL.port, let t = currentToken { put.setValue("Bearer \(t)", forHTTPHeaderField: "Authorization") }
        let req = put
        // Edit footage up to 2 GB: in resumable parts (their own retries); a smaller video: the PUT, retried as before.
        if MultipartUpload.usesParts(size: body.size) { try await putUpload(ticket.uploadId, req, body: body, progress: progress) }
        else { try await ClaudeUploadRetry.run(onRetry: onRetry) { try await self.putBytes(req, body: body, progress: progress) } }
        var confirm = request("POST", "v1/uploads/\(Self.pathKey(ticket.uploadId))/confirm", body: try encoder.encode(ConfirmBody(meta: meta)))
        confirm.timeoutInterval = ClaudeUploadRetry.confirmTimeout
        _ = try await send(confirm)
        return ClaudeAttachment(uploadId: ticket.uploadId, mimeType: contentType, bytes: body.size, video: true)
    }

    /// A sound for upload_local_file: the editor upload, its PUT retried like a video's, with progress.
    public func uploadClaudeAudio(_ file: URL, contentType: String, progress: UploadProgress?, onRetry: (@Sendable (Int) -> Void)?) async throws -> String {
        let body = UploadBody.file(file)
        let ticket: PresignedUpload = try await call("POST", "v1/editor/uploads/presign", EditorPresignBody(contentType: contentType, bytes: body.size, purpose: nil))
        guard let target = resolve(ticket.url) else { throw ApiError("upload_failed", "Couldn't upload the sound: the server gave no upload address.") }
        var put = URLRequest(url: target)
        put.httpMethod = ticket.method.isEmpty ? "PUT" : ticket.method
        put.timeoutInterval = 600
        for (k, v) in ticket.headers { put.setValue(v, forHTTPHeaderField: k) }
        if put.value(forHTTPHeaderField: "Content-Type") == nil { put.setValue(contentType, forHTTPHeaderField: "Content-Type") }
        if target.host == baseURL.host, target.port == baseURL.port, let t = currentToken { put.setValue("Bearer \(t)", forHTTPHeaderField: "Authorization") }
        let req = put
        try await ClaudeUploadRetry.run(onRetry: onRetry) { try await self.putBytes(req, body: body, progress: progress) }
        return ticket.uploadId
    }
    /// Confirm's reply (a clip) is not needed here: any JSON object reads.
    private struct ClaudeVideoConfirmed: Decodable {}

    // MARK: Edit suite (workstream 3): Editor v2 jobs, uploads, LUT check, v2 versions

    private struct EditorPresignBody: Encodable { var contentType: String; var bytes: Int?; var purpose: String? }
    private struct LutValidateBody: Encodable { var uploadId: String }
    private struct StateReply: Decodable { var state: String? }

    public func editorEstimate(_ req: EditorJobRequest) async throws -> EditorEstimate { try await call("POST", "v1/editor/estimate", req) }
    public func editorFeatures() async throws -> EditorFeatures? { try await call("GET", "v1/editor/features") }
    public func startEditorJob(_ req: EditorJobRequest) async throws -> EditorJob { try await call("POST", "v1/editor/jobs", req) }
    public func editorJob(id: String) async throws -> EditorJob { try await call("GET", "v1/editor/jobs/\(Self.pathKey(id))") }
    public func cancelEditorJob(id: String) async throws { let _: StateReply = try await call("DELETE", "v1/editor/jobs/\(Self.pathKey(id))") }
    public func editKits() async throws -> [EditKit] { let r: EditKitList = try await call("GET", "v1/editor/kits"); return r.kits }
    public func saveEditKit(name: String, kit: EditV2.StyleKit) async throws -> EditKit { try await call("POST", "v1/editor/kits", EditKitBody(name: name, kit: kit)) }
    public func updateEditKit(id: String, name: String?, kit: EditV2.StyleKit?) async throws -> EditKit {
        try await call("PATCH", "v1/editor/kits/\(Self.pathKey(id))", EditKitBody(name: name, kit: kit))
    }
    public func deleteEditKit(id: String) async throws { _ = try await send(request("DELETE", "v1/editor/kits/\(Self.pathKey(id))")) }
    public func editorContent() async throws -> ContentCatalog? {
        do { return try await call("GET", "v1/editor/content") as ContentCatalog } catch let e as ApiError where e.code == "not_found" || e.code == "http_404" { return nil }
    }
    public func editorContentFile(_ path: String, version: String) async throws -> URL {
        let dst = try ContentFiles.local(path, version: version)
        if FileManager.default.fileExists(atPath: dst.path) { return dst }
        // Public and static: no token, and the redirect to storage is followed.
        var r = URLRequest(url: url("v1/editor/content/files/" + path))
        r.timeoutInterval = 60
        let data = try await send(r)
        try ContentFiles.store(data, at: dst)
        return dst
    }
    public func validateLut(uploadId: String) async throws -> LutValidation { try await call("POST", "v1/editor/luts/validate", LutValidateBody(uploadId: uploadId)) }
    public func checkFont(uploadId: String) async throws -> FontCheck { try await call("POST", "v1/editor/uploads/font-check", LutValidateBody(uploadId: uploadId)) }

    public func uploadEditorFile(_ file: URL, contentType: String, purpose: String?, progress: UploadProgress?) async throws -> String {
        let body = UploadBody.file(file)
        let ticket: PresignedUpload = try await call("POST", "v1/editor/uploads/presign", EditorPresignBody(contentType: contentType, bytes: body.size, purpose: purpose))
        guard let target = resolve(ticket.url) else { throw ApiError("upload_failed", "Couldn't upload the file") }
        var put = URLRequest(url: target)
        put.httpMethod = ticket.method.isEmpty ? "PUT" : ticket.method
        put.timeoutInterval = 600
        for (k, v) in ticket.headers { put.setValue(v, forHTTPHeaderField: k) }
        if put.value(forHTTPHeaderField: "Content-Type") == nil { put.setValue(contentType, forHTTPHeaderField: "Content-Type") }
        if target.host == baseURL.host, target.port == baseURL.port, let t = currentToken { put.setValue("Bearer \(t)", forHTTPHeaderField: "Authorization") }
        try await putUpload(ticket.uploadId, put, body: body, progress: progress)
        return ticket.uploadId
    }

    public func createTakeVersionV2(takeId: String, _ req: TakeVersionV2Request) async throws -> Take {
        // A blank project's first save (no source take): POST /v1/edits makes it a new Library video.
        if takeId == EditV2.blankSourceId { return absolutize(try await call("POST", "v1/edits", req)) }
        return absolutize(try await call("POST", "v1/takes/\(Self.pathKey(takeId))/versions", req))
    }

    // MARK: Edit sessions (workstream 3): the live edit shared with Claude (plans/api.md "Edit sessions")

    private struct UndoBody: Encodable { var entryId: Int; var device: String }
    private struct FrameBody: Encodable { var uploadId: String }
    private struct ApproveBody: Encodable { var approve: Bool }
    private struct OkReply: Decodable { var ok: Bool? }

    private func es(_ id: String) -> String { "v1/edit-sessions/\(Self.pathKey(id))" }
    public func openEditSession(_ req: EditSessionOpenRequest) async throws -> EditSession { try await call("POST", "v1/edit-sessions", req) }
    public func editSession(id: String) async throws -> EditSession { try await call("GET", es(id)) }
    public func editSessionState(id: String) async throws -> EditSessionState { try await call("GET", "\(es(id))/state") }
    public func pushEditPatch(sessionId: String, _ req: EditPatchRequest) async throws -> EditChangeResult { try await call("POST", "\(es(sessionId))/patch", req) }
    public func undoEditChange(sessionId: String, entryId: Int, device: String) async throws -> EditChangeResult {
        try await call("POST", "\(es(sessionId))/undo", UndoBody(entryId: entryId, device: device))
    }
    public func announceEditPresence(sessionId: String, _ p: EditPresence) async throws { let _: OkReply = try await call("POST", "\(es(sessionId))/presence", p) }
    public func leaveEditSession(sessionId: String, device: String) async throws {
        let _: OkReply = try await call("DELETE", "\(es(sessionId))/presence/\(Self.pathKey(device))")
    }
    public func uploadEditFrame(png: Data) async throws -> String {
        guard let id = try await presignAndPut(kind: "image", contentType: "image/png", body: .data(png), progress: nil) else {
            throw ApiError("upload_failed", "Couldn't upload the frame")
        }
        return id
    }
    public func answerEditFrame(sessionId: String, requestId: String, uploadId: String) async throws {
        let _: OkReply = try await call("POST", "\(es(sessionId))/frames/\(Self.pathKey(requestId))", FrameBody(uploadId: uploadId))
    }
    public func answerEditAppRequest(sessionId: String, requestId: String, _ answer: EditAppRequestAnswer) async throws {
        let _: EditAppRequest = try await call("POST", "\(es(sessionId))/requests/\(Self.pathKey(requestId))", answer)
    }
    public func answerEditPending(sessionId: String, pendingId: String, approve: Bool) async throws -> EditPending {
        try await call("POST", "\(es(sessionId))/pending/\(Self.pathKey(pendingId))", ApproveBody(approve: approve))
    }
    public func closeEditSession(id: String) async throws { let _: OkReply = try await call("POST", "\(es(id))/close", Empty()) }
    public func recentEditSessions(limit: Int) async throws -> [EditSession] {
        try await call("GET", "v1/edit-sessions?recent=1&limit=\(max(1, min(50, limit)))")
    }
    public func saveEditSessionView(sessionId: String, _ view: EditSessionView) async throws {
        let _: EditSessionViewReply = try await call("POST", "\(es(sessionId))/view", EditSessionViewRequest(view: view))
    }
    // End edit sessions (workstream 3)

    // MARK: Video editor (edited versions of a take)


    /// The edited .mp4 (presigned `clip`, PUT, no confirm: confirming would add it to the clip library) and its JPEG thumbnail
    /// (presigned `image`, PUT). A thumbnail that can't be uploaded is left out (the server then uses the source's).
    public func uploadEditedVideo(_ video: EditedVideo, progress: UploadProgress?) async throws -> EditedUpload {
        progress?(0)
        guard let id = try await presignAndPut(kind: "clip", contentType: "video/mp4", body: .file(video.file), progress: { p in progress?(p * 0.97) }) else {
            throw ApiError("upload_failed", "Couldn't upload the edit. Check your connection and try again.")
        }
        var thumbId: String?
        if let jpeg = video.thumbJPEG {
            thumbId = try? await presignAndPut(kind: "image", contentType: "image/jpeg", body: .data(jpeg), progress: nil)
        }
        progress?(1)
        return EditedUpload(uploadId: id, thumbUploadId: thumbId)
    }

    public func createTakeVersion(takeId: String, _ req: TakeVersionRequest) async throws -> Take {
        absolutize(try await call("POST", "v1/takes/\(Self.pathKey(takeId))/versions", req))
    }

    public func takeVersions(takeId: String) async throws -> [Take] {
        (try await call("GET", "v1/takes/\(Self.pathKey(takeId))/versions") as [Take]).map(absolutize)
    }

    func resolve(_ link: String) -> URL? {
        if link.hasPrefix("/") { return url(String(link.dropFirst())) }
        return URL(string: link)
    }

    private func putBytes(_ r: URLRequest, body: UploadBody, progress: UploadProgress?) async throws {
        _ = try await putBytesResponse(r, body: body, progress: progress)
    }

    /// The PUT, with the storage's response (a multipart part's ETag is read from it).
    private func putBytesResponse(_ r: URLRequest, body: UploadBody, progress: UploadProgress?) async throws -> HTTPURLResponse? {
        let resp: URLResponse?
        #if canImport(FoundationNetworking)
        // swift-corelibs-foundation: no per-task delegates, so no progress until the end (Linux builds only, for tests).
        let data: Data
        switch body {
        case .data(let d): data = d
        case .file(let u): data = try Data(contentsOf: u)
        }
        resp = try await withCheckedThrowingContinuation { (cont: CheckedContinuation<URLResponse?, Error>) in
            session.uploadTask(with: r, from: data) { _, r, e in
                if let e { cont.resume(throwing: e) } else { cont.resume(returning: r) }
            }.resume()
        }
        #else
        let delegate = UploadProgressDelegate(progress)
        switch body {
        case .data(let d): resp = try await session.upload(for: r, from: d, delegate: delegate).1
        case .file(let u): resp = try await session.upload(for: r, fromFile: u, delegate: delegate).1
        }
        #endif
        if let http = resp as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            throw ApiError("http_\(http.statusCode)", "Upload refused (\(http.statusCode))")
        }
        return resp as? HTTPURLResponse
    }

    /// An upload's bytes: a file of 100 MB or more in parts (MultipartUpload: resumable, 64 MB in memory at a time),
    /// anything smaller, or a server without the parts routes, in the single presigned PUT `put`.
    private func putUpload(_ uploadId: String, _ put: URLRequest, body: UploadBody, progress: UploadProgress?) async throws {
        if case .file(let file) = body, let size = body.size, MultipartUpload.usesParts(size: size) {
            let start: MultipartUpload.Ticket
            do {
                start = try await call("POST", "v1/uploads/\(Self.pathKey(uploadId))/multipart", MultipartUpload.StartBody(bytes: size))
            } catch let e as ApiError where e.code == "not_found" || e.code == "http_404" {
                return try await putBytes(put, body: body, progress: progress) // an older server: one PUT, as before
            }
            try await putParts(uploadId, file: file, size: size, start: start, progress: progress)
            return
        }
        try await putBytes(put, body: body, progress: progress)
    }

    private func putParts(_ uploadId: String, file: URL, size: Int, start: MultipartUpload.Ticket, progress: UploadProgress?) async throws {
        let mp = start.multipartId, id = Self.pathKey(uploadId)
        let q = mp.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? mp
        var urls: [Int: String] = [:], etags: [Int: String] = [:]
        for p in start.parts { urls[p.n] = p.url }
        let meter = MultipartUpload.Meter(total: size)
        // Tries since the last part that went through: a long upload gets a fresh budget after each part that arrives,
        // and a resume that fails (the network still down) spends from the same budget instead of ending the upload.
        var attempt = 0, inFlight: Int?
        while true {
            do {
                for n in 1...max(1, start.partCount) where etags[n] == nil {
                    try Task.checkCancellation()
                    inFlight = n
                    guard let link = urls[n], let target = resolve(link) else { throw ApiError("upload_failed", "Couldn't upload the file: the server gave no address for part \(n).") }
                    let range = MultipartUpload.range(part: n, partSize: start.partSize, total: size)
                    let chunk = try MultipartUpload.read(file, range)
                    var put = URLRequest(url: target)
                    put.httpMethod = "PUT"
                    put.timeoutInterval = 600 // idle time; a part keeps going while bytes move
                    if target.host == baseURL.host, target.port == baseURL.port, let t = currentToken { put.setValue("Bearer \(t)", forHTTPHeaderField: "Authorization") }
                    let count = range.count
                    let resp = try await putBytesResponse(put, body: .data(chunk), progress: { f in meter.sending(n, bytes: Int(Double(count) * f)); progress?(meter.fraction) })
                    guard let etag = resp?.value(forHTTPHeaderField: "ETag"), !etag.isEmpty else {
                        meter.drop(n)
                        throw ApiError("upload_failed", "The storage didn't confirm part \(n) of the file.")
                    }
                    etags[n] = etag
                    meter.finish(n, bytes: count)
                    inFlight = nil
                    attempt = 0
                    progress?(meter.fraction)
                }
                break
            } catch {
                // The failed part's bytes no longer count until it is sent again (progress never overstates).
                if let n = inFlight { meter.drop(n); inFlight = nil; progress?(meter.fraction) }
                var failure: Error = error
                while true {
                    attempt += 1
                    guard !(failure is CancellationError), attempt < MultipartUpload.maxAttempts, MultipartUpload.retryable(failure) else {
                        if failure is CancellationError { _ = try? await send(request("DELETE", "v1/uploads/\(id)/multipart?multipartId=\(q)")) }
                        throw failure
                    }
                    try await Task.sleep(nanoseconds: UInt64(MultipartUpload.pause(attempt: attempt) * 1_000_000_000))
                    // Resume: what the storage already has, and fresh links for the rest.
                    do {
                        let now: MultipartUpload.Ticket = try await call("GET", "v1/uploads/\(id)/multipart?multipartId=\(q)")
                        for d in now.done ?? [] { etags[d.n] = d.etag; meter.finish(d.n, bytes: d.size) }
                        for p in now.parts { urls[p.n] = p.url }
                        break
                    } catch { failure = error }
                }
            }
        }
        let parts = etags.sorted { $0.key < $1.key }.map { MultipartUpload.CompleteBody.P(n: $0.key, etag: $0.value) }
        var done = request("POST", "v1/uploads/\(id)/multipart/complete", body: try encoder.encode(MultipartUpload.CompleteBody(multipartId: mp, parts: parts)))
        done.timeoutInterval = 300 // the storage joins the parts
        _ = try await send(done)
        progress?(1)
    }

    public func updateModel(id: String, _ req: UpdateModelRequest) async throws -> MuseModel { try await call("PATCH", "v1/models/\(id)", req) }
    public func deleteModel(id: String) async throws { _ = try await send(request("DELETE", "v1/models/\(id)")) }

    // Identity LoRA
    public func lora(modelId: String) async throws -> Lora { absolutize(try await call("GET", "v1/models/\(modelId)/lora")) }
    public func buildLoraCandidates(modelId: String) async throws -> Lora { absolutize(try await call("POST", "v1/models/\(modelId)/lora/candidates", Empty())) }
    public func setLoraCandidate(modelId: String, candidateId: String, keep: Bool) async throws -> Lora {
        absolutize(try await call("PATCH", "v1/models/\(modelId)/lora/candidates/\(candidateId)", LoraCandidateRequest(keep: keep)))
    }
    public func trainLora(modelId: String) async throws -> Lora { absolutize(try await call("POST", "v1/models/\(modelId)/lora/train", Empty())) }
    public func setLoraUse(modelId: String, use: Bool) async throws -> Lora { absolutize(try await call("PATCH", "v1/models/\(modelId)/lora", LoraPatchRequest(use: use))) }

    public func retrainLora(modelId: String) async throws -> Lora { absolutize(try await call("PATCH", "v1/models/\(modelId)/lora", LoraPatchRequest(state: "review"))) }

    func absolutize(_ l: Lora) -> Lora {
        var out = l
        for i in out.candidates.indices { out.candidates[i].image = absolutize(out.candidates[i].image) }
        return out
    }

    // Social accounts and posts
    public func listAccounts(modelId: String) async throws -> [Account] { try await call("GET", "v1/models/\(modelId)/accounts") }
    public func connectAccount(modelId: String, platform: Platform) async throws -> ConnectResult {
        let data = try await send(request("POST", "v1/models/\(modelId)/accounts/\(platform.rawValue)/connect", body: try encoder.encode(Empty())))
        do { return try ConnectResult.decode(data, decoder: decoder) } catch { throw ApiError("bad_response", "Unexpected reply from the server (connect)") }
    }
    public func disconnectAccount(modelId: String, platform: Platform) async throws {
        _ = try await send(request("DELETE", "v1/models/\(modelId)/accounts/\(platform.rawValue)"))
    }
    public func listPosts(state: String?) async throws -> [Post] { try await listPosts(state: state, scope: nil) }
    public func listPosts(state: String?, scope: OwnerScope?) async throws -> [Post] {
        var base = "v1/posts"
        if let state, let q = state.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) { base += "?state=\(q)" }
        let list: [Post] = try await call("GET", OwnerScope.path(base, scope))
        return list.map(absolutize)
    }
    public func createPost(_ req: CreatePostRequest) async throws -> Post { absolutize(try await call("POST", "v1/posts", req)) }

    func absolutize(_ p: Post) -> Post {
        var out = p
        out.thumb = p.thumb.map(absolutize)
        return out
    }
    public func deletePost(id: String) async throws { _ = try await send(request("DELETE", "v1/posts/\(id)")) }

    public func listJobs() async throws -> [Job] { try await listJobs(scope: nil) }
    public func listJobs(scope: OwnerScope?) async throws -> [Job] { (try await call("GET", OwnerScope.path("v1/jobs", scope)) as [Job]).map(absolutize) }
    public func createJob(_ req: JobRequest) async throws -> Job { absolutize(try await call("POST", "v1/jobs", req)) }
    public func removeJob(id: String) async throws { _ = try await send(request("DELETE", "v1/jobs/\(id)")) }

    public func clearFailedJobs() async throws -> [String] {
        struct Cleared: Decodable { let ids: [String] }
        return try decoder.decode(Cleared.self, from: try await send(request("POST", "v1/jobs/clear-failed", body: try encoder.encode(Empty())))).ids
    }

    public func recoverJob(id: String) async throws {
        _ = try await send(request("POST", "v1/jobs/\(id)/recover", body: try encoder.encode(Empty())))
    }

    public func runQueue() async throws {
        // In plans/api.md since 2026-11-04. Older servers start jobs on their own and answer 404, which is ignored.
        do { _ = try await send(request("POST", "v1/queue/run", body: try encoder.encode(Empty()))) } catch let e as ApiError where e.code == "http_404" || e.code == "not_found" {}
    }

    public func listTakes() async throws -> [Take] { try await listTakes(scope: nil) }
    public func listTakes(scope: OwnerScope?) async throws -> [Take] { (try await call("GET", OwnerScope.path("v1/takes", scope)) as [Take]).map(absolutize) }
    public func setTakeStatus(id: String, status: String) async throws -> Take { absolutize(try await call("PATCH", "v1/takes/\(id)", SetTakeStatusRequest(status: status))) }
    public func deleteTake(id: String) async throws { _ = try await send(request("DELETE", "v1/takes/\(id)")) }
    public func shoot(_ req: ShootRequest) async throws -> [Take] { (try await call("POST", "v1/shoots", req) as [Take]).map(absolutize) }
    public func shootPreview(_ req: ShootRequest) async throws -> ShootPreview { try await call("POST", "v1/shoots/preview", req) }

    public func prompts() async throws -> PromptLibrary { try await call("GET", "v1/prompts") }
    public func setPrompt(key: String, text: String) async throws -> PromptEntry { try await call("PUT", "v1/prompts/\(Self.pathKey(key))", SetPromptRequest(text: text)) }
    public func resetPrompt(key: String) async throws -> PromptEntry { try await call("DELETE", "v1/prompts/\(Self.pathKey(key))") }
    public func previewPrompt(_ req: PromptPreviewRequest) async throws -> PromptPreview { try await call("POST", "v1/prompts/preview", req) }

    // Prompt scripts (workstream 4)
    public func promptScripts() async throws -> PromptScriptsList { try await call("GET", "v1/prompt-scripts") }
    public func promptScript(id: String) async throws -> ScriptView { try await call("GET", "v1/prompt-scripts/\(Self.pathKey(id))") }
    public func savePromptScript(id: String, rules: [ScriptRule]) async throws -> ScriptView {
        try await call("PUT", "v1/prompt-scripts/\(Self.pathKey(id))", SaveScriptRequest(rules: rules))
    }
    public func resetPromptScript(id: String) async throws -> ScriptView { try await call("DELETE", "v1/prompt-scripts/\(Self.pathKey(id))") }
    public func previewPromptScript(_ req: ScriptPreviewRequest) async throws -> ScriptPreview { try await call("POST", "v1/prompt-scripts/preview", req) }

    /// Library keys are dotted ("shoot.camera"); anything else is percent-encoded for the path.
    static func pathKey(_ key: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: ".-_")
        return key.addingPercentEncoding(withAllowedCharacters: allowed) ?? key
    }

    /// Relative video and image links ("/uploads/x.mp4") become absolute.
    func absolutize(_ t: Take) -> Take {
        var out = t
        out.thumb = absolutize(t.thumb)
        if let v = t.videoUrl, v.hasPrefix("/") { out.videoUrl = absolutize(ImageRef(url: v)).url }
        return out
    }

    func absolutize(_ j: Job) -> Job {
        var out = j
        out.thumb = j.thumb.map(absolutize)
        return out
    }
    // Photo templates
    public func listTemplates(_ query: TemplateQuery) async throws -> [MuseTemplate] {
        var c = URLComponents()
        c.queryItems = query.queryItems
        return (try await call("GET", "v1/templates" + (c.percentEncodedQuery.map { "?" + $0 } ?? "")) as [MuseTemplate]).map(absolutize)
    }
    public func template(id: String) async throws -> MuseTemplate { absolutize(try await call("GET", "v1/templates/\(id)")) }
    public func createTemplate(_ req: CreateTemplateRequest) async throws -> MuseTemplate { absolutize(try await call("POST", "v1/templates", req)) }
    public func templateDraft(fromShotId: String) async throws -> TemplateDraft {
        var d: TemplateDraft = try await call("POST", "v1/templates/draft", TemplateDraftRequest(fromShotId: fromShotId))
        d.cover = d.cover.map(absolutize)
        return d
    }
    public func updateTemplate(id: String, _ patch: TemplatePatch) async throws -> MuseTemplate { absolutize(try await call("PATCH", "v1/templates/\(id)", patch)) }
    public func deleteTemplate(id: String) async throws { _ = try await send(request("DELETE", "v1/templates/\(id)")) }
    public func duplicateTemplate(id: String) async throws -> MuseTemplate { absolutize(try await call("POST", "v1/templates/\(id)/duplicate", Empty())) }
    public func setTemplateFavourite(id: String, _ on: Bool) async throws -> MuseTemplate {
        on ? absolutize(try await call("POST", "v1/templates/\(id)/favourite", Empty())) : absolutize(try await call("DELETE", "v1/templates/\(id)/favourite"))
    }
    public func templatePrompt(id: String, _ req: TemplatePromptRequest) async throws -> TemplatePrompt { try await call("POST", "v1/templates/\(id)/prompt", req) }

    func absolutize(_ t: MuseTemplate) -> MuseTemplate {
        var t = t
        t.cover = t.cover.map(absolutize)
        t.recent = t.recent?.map { r in
            var r = r
            r.thumb = absolutize(r.thumb)
            return r
        }
        return t
    }

    public func warmGpu() async throws -> WarmGpu { try await call("GET", "v1/gpu/warm") }
    public func setWarmGpu(_ req: WarmGpuRequest) async throws -> WarmGpu { try await call("POST", "v1/gpu/warm", req) }

    public func balance() async throws -> Balance { try await call("GET", "v1/balance") }
    public func topUp(_ req: TopUpRequest) async throws -> Balance { try await call("POST", "v1/balance/topup", req) }
    public func studioBalance() async throws -> StudioBalance { try await call("GET", "v1/studio/balance") }
    public func recordTopUp(_ req: TopUpRecord) async throws -> StudioBalance { try await call("POST", "v1/studio/topups", req) }
    public func upscale(takeId: String, _ req: UpscaleRequest) async throws -> Job { absolutize(try await call("POST", "v1/takes/\(takeId)/upscale", req)) }
    // MARK: Model tools

    public func imageModels() async throws -> [StepModel] { (try await call("GET", "v1/image-models") as ImageModelsResponse).steps }
    public func setImageModel(step: ImageStep, _ req: SetImageModelRequest) async throws -> StepModel { try await call("PUT", "v1/image-models/\(step.rawValue)", req) }
    public func resetImageModel(step: ImageStep) async throws -> StepModel { try await call("DELETE", "v1/image-models/\(step.rawValue)") }
    public func imageModelCatalog(_ query: CatalogQuery) async throws -> CatalogResponse {
        var c = URLComponents()
        c.queryItems = query.queryItems
        return try await call("GET", "v1/image-models/catalog" + (c.percentEncodedQuery.map { "?" + $0 } ?? ""))
    }
    public func imageModelCollections() async throws -> [CatalogCollectionRef] { try await call("GET", "v1/image-models/collections") }
    public func imageModelDetail(id: String, step: ImageStep) async throws -> ModelDetail {
        var c = URLComponents()
        c.queryItems = [URLQueryItem(name: "id", value: id), URLQueryItem(name: "step", value: step.rawValue)]
        return try await call("GET", "v1/image-models/model?" + (c.percentEncodedQuery ?? ""))
    }

    public func enhanceEstimate(modelId: String, _ req: EnhanceRequest) async throws -> ToolEstimate { try await call("POST", "v1/models/\(modelId)/enhance/estimate", req) }
    public func enhance(modelId: String, _ req: EnhanceRequest) async throws -> ToolRun { absolutize(try await call("POST", "v1/models/\(modelId)/enhance", req)) }
    public func dressUpEstimate(modelId: String, _ req: DressUpEstimateRequest) async throws -> ToolEstimate {
        try await call("POST", "v1/models/\(modelId)/dress-up/estimate", req)
    }
    public func dressUp(modelId: String, _ req: DressUpRequest) async throws -> ToolRun { absolutize(try await call("POST", "v1/models/\(modelId)/dress-up", req)) }
    public func listToolRuns(_ query: ToolRunQuery) async throws -> [ToolRun] {
        var c = URLComponents()
        c.queryItems = [query.modelId.map { URLQueryItem(name: "modelId", value: $0) }, query.kind.map { URLQueryItem(name: "kind", value: $0) }].compactMap { $0 }
        let q = (c.queryItems?.isEmpty ?? true) ? "" : "?" + (c.percentEncodedQuery ?? "")
        return (try await call("GET", "v1/tool-runs" + q) as [ToolRun]).map(absolutize)
    }
    public func toolRun(id: String) async throws -> ToolRun { absolutize(try await call("GET", "v1/tool-runs/\(id)")) }
    public func decideToolItem(runId: String, slot: String, _ req: ToolDecisionRequest) async throws -> ToolRun {
        absolutize(try await call("PATCH", "v1/tool-runs/\(runId)/items/\(slot)", req))
    }
    public func pickToolRun(runId: String, pick: String) async throws -> ToolRun { absolutize(try await call("POST", "v1/tool-runs/\(runId)/pick", ToolPickRequest(pick: pick))) }
    public func retryToolItem(runId: String, slot: String, engine: String?) async throws -> ToolRun {
        absolutize(try await call("POST", "v1/tool-runs/\(runId)/items/\(slot)/retry", ToolRetryRequest(engine: engine)))
    }
    public func applyToolRun(runId: String, _ req: ToolApplyRequest) async throws -> ToolApplyResponse {
        var r: ToolApplyResponse = try await call("POST", "v1/tool-runs/\(runId)/apply", req)
        r.run = absolutize(r.run)
        r.model = absolutize(r.model)
        r.outfit = r.outfit.map(absolutize)
        return r
    }
    public func discardToolRun(runId: String) async throws { _ = try await send(request("DELETE", "v1/tool-runs/\(runId)")) }
    public func sheetVersions(modelId: String) async throws -> [SheetVersion] {
        (try await call("GET", "v1/models/\(modelId)/sheet-versions") as [SheetVersion]).map { v in
            var v = v
            v.slots = v.slots.map(absolutize)
            return v
        }
    }
    public func restoreSheetVersion(modelId: String, versionId: String) async throws -> MuseModel {
        absolutize(try await call("POST", "v1/models/\(modelId)/sheet-versions/\(versionId)/restore", Empty()))
    }
    public func archiveModel(id: String) async throws -> MuseModel { absolutize(try await call("POST", "v1/models/\(id)/archive", Empty())) }
    public func unarchiveModel(id: String) async throws -> MuseModel { absolutize(try await call("POST", "v1/models/\(id)/unarchive", Empty())) }
    public func listArchivedModels() async throws -> [MuseModel] { (try await call("GET", "v1/models?archived=true") as [MuseModel]).map(absolutize) }

    func absolutize(_ r: ImageRef?) -> ImageRef? { r.map(absolutize) }
    /// A clip's thumb ("/uploads/…" for imports) made absolute, so the Swap slot and canvas can show it.
    public func absolutize(_ c: Clip) -> Clip {
        var x = c
        x.thumb = absolutize(c.thumb)
        return x
    }
    func absolutize(_ s: SheetSlot) -> SheetSlot {
        var s = s
        s.image = absolutize(s.image)
        return s
    }
    func absolutize(_ m: MuseModel) -> MuseModel {
        var m = m
        m.slots = m.slots.map(absolutize)
        return m
    }
    func absolutize(_ o: Outfit) -> Outfit {
        var o = o
        o.angles = o.angles.map(absolutize)
        o.faces = o.faces?.map(absolutize)
        return o
    }
    func absolutize(_ run: ToolRun) -> ToolRun {
        var run = run
        run.options.outfitImage = absolutize(run.options.outfitImage)
        run.items = run.items.map { i in
            var i = i
            i.before = absolutize(i.before)
            i.results = ToolResults(a: absolutize(i.results.a), b: absolutize(i.results.b))
            return i
        }
        return run
    }

    public func setFailNext(_ fail: Bool) async throws { _ = try await send(request("POST", "v1/dev/fail-next", body: try encoder.encode(DevFailRequest(failNext: fail)))) }

    /// Events from GET /v1/events. Reconnects with back-off while the subscriber is listening. On Apple platforms every
    /// subscriber shares the app's one connection (`LiveEventHub`); Linux builds (tests) poll instead.
    public func events() -> AsyncStream<ApiEvent> {
        if hub.canStream {
            return hub.events(baseURL: baseURL, token: currentToken, session: session, buffer: 256) { [weak self] f -> ApiEvent? in
                guard let self else { return nil }
                switch f {
                case .connected:
                    self.catalogCache.invalidate()
                    return ApiEvent(type: ApiEvent.connected)
                case .payload(let p):
                    guard let e = self.liveEvent(p) else { return nil }
                    if let stale = CatalogCachePolicy.stale(forEvent: e.type) {
                        if !stale.isEmpty { self.catalogCache.invalidate(stale) }
                    } else {
                        self.catalogCache.invalidate()
                    }
                    return e
                case .disconnected:
                    return nil
                }
            }
        }
        return AsyncStream(bufferingPolicy: .bufferingNewest(256)) { cont in
            let task = Task { [weak self] in
                var attempt = 0
                while !Task.isCancelled, let self {
                    // A stream that opened and later dropped retries after 1 s; one that can't connect backs off to 10 s.
                    let opened = OpenFlag()
                    do {
                        try await self.stream { e in
                            if e.type == ApiEvent.connected { opened.set() }
                            cont.yield(e)
                        }
                        attempt = 0
                    } catch {
                        attempt = opened.value ? 0 : attempt + 1
                    }
                    if Task.isCancelled { break }
                    try? await Task.sleep(nanoseconds: UInt64(min(10, attempt + 1)) * 1_000_000_000)
                }
                cont.finish()
            }
            cont.onTermination = { _ in task.cancel() }
        }
    }

    /// Restarts the shared live stream (a network change, wake from sleep).
    public func reconnectEvents() { hub.reconnect(baseURL: baseURL) }

    /// The shared live stream is open and heard from the server lately (it sends a keep-alive every 10 s).
    public var liveStreamHealthy: Bool { hub.isHealthy(baseURL: baseURL) }

    /// One SSE payload as an event, with its server paths made absolute.
    func liveEvent(_ payload: String) -> ApiEvent? {
        guard var e = try? decoder.decode(ApiEvent.self, from: Data(payload.utf8)) else { return nil }
        if let l = e.lora { e.lora = absolutize(l) }
        if let p = e.post { e.post = absolutize(p) }
        if let j = e.job { e.job = absolutize(j) }
        if let t = e.tool { e.tool = absolutize(t) }
        if let m = e.model { e.model = absolutize(m) }
        if let o = e.outfit { e.outfit = absolutize(o) }
        if let t = e.take { e.take = absolutize(t) }
        if let t = e.template { e.template = absolutize(t) }
        e.takes = e.takes.map(absolutize)
        return e
    }

    /// The polling fallback for builds without a streaming transport (Linux, for tests).
    private func stream(_ yield: @escaping (ApiEvent) -> Void) async throws {
        #if canImport(FoundationNetworking)
        // swift-corelibs-foundation has no streaming bytes API; poll instead (Linux builds only, for tests).
        yield(ApiEvent(type: ApiEvent.connected))
        while !Task.isCancelled {
            let jobs = try await listJobs()
            for j in jobs where j.isActive { yield(ApiEvent(type: "job", job: j)) }
            yield(ApiEvent(type: "balance", balance: try await balance()))
            if let g = try? await warmGpu() { yield(ApiEvent(type: "gpu", gpu: g)) }
            try await Task.sleep(nanoseconds: 1_000_000_000)
        }
        #else
        // Apple platforms stream through the shared hub (`events()`); this fallback is never reached there.
        throw ApiError("offline", "Live updates aren't available")
        #endif
    }
}

struct Empty: Codable {}

/// Set once the event stream has opened.
final class OpenFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var on = false
    func set() { lock.lock(); on = true; lock.unlock() }
    var value: Bool { lock.lock(); defer { lock.unlock() }; return on }
}

#if !canImport(FoundationNetworking)
/// Reports a PUT's bytes sent as 0…1.
final class UploadProgressDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let progress: UploadProgress?
    init(_ progress: UploadProgress?) { self.progress = progress }
    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        guard totalBytesExpectedToSend > 0 else { return }
        progress?(min(1, Double(totalBytesSent) / Double(totalBytesExpectedToSend)))
    }
}
#endif

/// multipart/form-data body builder.
struct Multipart {
    let boundary = "muse-\(UUID().uuidString)"
    private var body = Data()

    var contentType: String { "multipart/form-data; boundary=\(boundary)" }

    mutating func addField(_ name: String, value: Data, mime: String? = nil) {
        body.append("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"\r\n")
        if let mime { body.append("Content-Type: \(mime)\r\n") }
        body.append("\r\n")
        body.append(value)
        body.append("\r\n")
    }

    mutating func addFile(_ name: String, filename: String, mime: String, data: Data) {
        let safe = filename.replacingOccurrences(of: "\"", with: "")
        body.append("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"; filename=\"\(safe)\"\r\nContent-Type: \(mime)\r\n\r\n")
        body.append(data)
        body.append("\r\n")
    }

    mutating func finish() -> Data {
        var out = body
        out.append("--\(boundary)--\r\n")
        return out
    }
}

private extension Data {
    mutating func append(_ s: String) { append(s.data(using: .utf8)!) }
}
