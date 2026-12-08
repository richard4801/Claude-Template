import AppKit
import MuseCore
import SwiftUI

// User actions, grouped by screen. Everything that touches the backend goes through `api`.

extension AppStore {
    // MARK: Clip

    func pickClip() {
        if let u = MediaImport.pick(MediaImport.videoTypes, multiple: false, prompt: "Use clip").first { importClip(u) }
    }

    func importClip(_ url: URL) {
        guard MediaImport.isVideo(url) else {
            showToast("That isn't a video. Drop an .mp4 or .mov clip.")
            return
        }
        perform { [self] in
            let (meta, thumb) = try await MediaImport.clipInfo(url)
            // Up to 60 minutes and 2 GB (owner 2026-11-16, edit footage); said before anything is uploaded.
            let bytes = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize
            if let why = ImportLimitText.problem(durationSec: meta.durationSec, bytes: bytes) { throw ApiError("import_limit", why) }
            let c = try await withUploadProgress("Uploading \(url.lastPathComponent)") { p in try await self.api.uploadClip(meta, file: url, progress: p) }
            clip = c
            clipFile = url
            clipVideo = url
            clipThumb = thumb.map { ImageRef(url: $0.absoluteString) }
            if c.ok {
                showToast("Clip checked · \(Pricing.trimNum(c.durationSec))s · \(c.width)×\(c.height). Ready to generate.")
            } else {
                showToast("This clip needs fixing before you can generate. See the clip check.")
            }
        }
    }

    /// The bundled sample clips are demo mode's only (no sample performer on a server).
    func useSampleClip(bad: Bool, quiet: Bool = false) async {
        guard isDemo else { return }
        do {
            let c = try await api.uploadClip(bad ? SampleData.badMeta : SampleData.sampleMeta, file: nil)
            clip = c
            clipFile = nil
            clipThumb = nil
            clipVideo = nil
        } catch {
            if !quiet { showToast((error as? ApiError)?.friendlyMessage ?? error.localizedDescription) }
        }
    }

    // MARK: Models

    func selectModel(_ m: MuseModel) {
        if m.isDraft || m.filled == 0 {
            showToast("\(m.shortName) is a draft. Add face close-ups to use her.", action: "Open") { [weak self] in self?.openProfile(m.id) }
            return
        }
        modelId = m.id
        if outfits(for: m).isEmpty { showToast("\(m.shortName) has no outfits yet.", action: "Add outfit") { [weak self] in self?.openOutfitSheet(for: m.id) } }
    }

    /// ⌘↵ and the Generate button. Blocked only when the balance is too low; failing clip checks just show a disclaimer.
    func generate() {
        if lowBalance {
            notEnough("for this render")
            return
        }
        guard !generating else { return }
        guard let m = currentModel, let o = currentOutfit, let c = clip else {
            showToast("Pick a model, an outfit and a clip first")
            return
        }
        let cost = totalCost
        if warnOverBudget && cost > balance.perJobLimit {
            let fix = quality.isReplicate ? "Pick a lower quality or fewer takes." : "Try fewer takes, or Draft."
            showToast("This render costs \(Pricing.money(cost)), over your \(Pricing.money(balance.perJobLimit)) per-job cap. \(fix)")
            return
        }
        let title = "\(m.shortName) · \(o.name)"
        var req: JobRequest
        if quality.isReplicate {
            // Draft / Standard / HD: the whole clip, no steps, lip sync or background photo.
            req = JobRequest.replicate(title: title, modelId: m.id, outfitId: o.id, clipId: c.id, quality: quality, takes: takeCount, keepAudio: keepAudio,
                                       clipSeconds: c.durationSec)
        } else {
            // Edit / Fast · beta: always the whole clip with the default steps.
            req = JobRequest.addOn(quality, title: title, modelId: m.id, outfitId: o.id, clipId: c.id, takes: takeCount, keepAudio: keepAudio,
                                   lipSync: lipSync, background: background, backgroundMotion: motion, clipSeconds: c.durationSec)
        }
        // Prompt scripts (workstream 4): "Performer is speaking" (off: the server sends the clip without its sound, no lip-sync).
        req.speaking = speaking
        req.engineModel = enginePick(.swap)?.model // the owner's swap model (WS6)
        submit(req, cost: cost, takes: takeCount)
    }

    private func submit(_ req: JobRequest, cost: Double, takes n: Int) {
        guard !generating else { return }
        generating = true
        perform { [self] in
            defer { generating = false }
            let j = try await api.createJob(req)
            upsert(j)
            // The stage follows it: blurred preview with its progress, then the takes playing.
            stageJobIds.append(j.id)
            stageTakeId = nil
            balance = try await api.balance()
            showToast("Rendering \(n > 1 ? "\(n) takes" : "1 take") · \(Pricing.money(cost)). You'll get a notification when it's done.", action: "Open queue") { [weak self] in
                self?.go(.queue)
            }
        }
    }

    func upsert(_ j: Job) {
        if let i = jobs.firstIndex(where: { $0.id == j.id }) { jobs[i] = j } else { jobs.insert(j, at: 0) }
    }

    /// Loads a finished clip job's settings back into the AI Suite's Swap ("Retake with changes"): the classic studio is
    /// gone (owner 2026-11-08), Swap is where a model goes into a clip now.
    func loadIntoSwap(_ j: Job) {
        modelId = j.modelId
        outfitIdByModel[j.modelId] = j.outfitId
        quality = videoFeatures.isAvailable(j.videoQuality) ? j.videoQuality : quality
        takeCount = Pricing.clampTakes(j.request.takes)
        keepAudio = j.request.keepAudio
        lipSync = j.request.lipSync
        background = j.request.background
        motion = j.request.backgroundMotion
        openTool(.swap)
    }

    /// Upscale a finished take (1080p / 2K / 4K): a job held at the size's price × the take's length, followed like any render.
    /// `409 upscale_unavailable` (not offered for this size, or not any more): say so and re-read the sizes.
    func upscale(_ take: Take, size: UpscaleSize) {
        guard !upscaling else { return }
        upscaling = true
        Task { @MainActor [self] in
            defer { upscaling = false }
            do {
                let j = try await api.upscale(takeId: take.id, UpscaleRequest(size: size.id, engineModel: enginePick(.upscale)?.model))
                upsert(j)
                balance = try await api.balance()
                showToast("Upscaling to \(size.label) · \(Pricing.money(j.cost)). You'll get a notification when it's done.", action: "Open queue") { [weak self] in
                    self?.go(.queue)
                }
            } catch let e as ApiError {
                if let m = UpscaleOffer.refusal(e) {
                    showToast(m)
                    if let s = try? await api.studioSettings() { studioSettings = s }
                } else {
                    handle(e)
                }
            } catch {
                showToast(error.localizedDescription)
            }
        }
    }

    // MARK: Queue

    func runQueue() {
        perform { [self] in
            try await api.runQueue()
            showToast("Starting the queue")
        }
    }

    func retry(_ j: Job) {
        if j.isPhoto { // WS19: a Photo run is made again from the Photo composer (its request isn't a job request)
            hiddenFailures.insert(j.id)
            openTool(.photo)
            return
        }
        perform { [self] in
            let n = try await api.createJob(j.request)
            upsert(n)
            hiddenFailures.insert(j.id)
            balance = try await api.balance()
            showToast("Retrying \(j.title) · \(Pricing.money(n.cost))")
        }
    }

    /// Recover (owner only, free): a job the provider made and charged for but the server couldn't save is fetched again
    /// by its saved request id (POST /v1/jobs/:id/recover). Never a new run; the take arrives as usual.
    func recover(_ j: Job) {
        guard isOwner, j.canRecover else { return }
        perform { [self] in
            try await api.recoverJob(id: j.id)
            if let i = jobs.firstIndex(where: { $0.id == j.id }) {
                jobs[i].state = "running"
                jobs[i].error = nil
                jobs[i].errorCode = nil
            }
            showToast("Recovering \(TakeText.displayTitle(j.title)) · free")
        }
    }

    /// Dismiss is stored on the server (the job's hiddenAt), so it holds after a relaunch or a deploy. It used to hide the
    /// row in memory only, and every failure came back on the next launch (owner bug 2026-11-11).
    func dismissFailure(_ j: Job) {
        withAnimation { _ = hiddenFailures.insert(j.id) }
        Task { [self] in
            do {
                try await api.removeJob(id: j.id)
                withAnimation { jobs.removeAll { $0.id == j.id } }
            } catch let e as ApiError where e.code == "not_found" || e.code == "http_404" {
                withAnimation { jobs.removeAll { $0.id == j.id } } // already gone on the server
            } catch {
                withAnimation { _ = hiddenFailures.remove(j.id) }
                showToast("Couldn't dismiss it · try again")
            }
        }
    }

    /// "Clear all failed": every failed job off the Queue for good, in one call.
    func clearFailures() {
        let ids = Set(visibleFailures.map(\.id))
        guard !ids.isEmpty else { return }
        withAnimation { hiddenFailures.formUnion(ids) }
        perform { [self] in
            do {
                let cleared = Set(try await api.clearFailedJobs())
                withAnimation { jobs.removeAll { cleared.contains($0.id) } } // a member's view of others' failures stays hidden here only
            } catch {
                withAnimation { hiddenFailures.subtract(ids) }
                throw error
            }
        }
    }

    func runAgain(_ j: Job) {
        perform { [self] in
            let n = try await api.createJob(j.request)
            upsert(n)
            balance = try await api.balance()
            showToast("Added to the queue")
        }
    }

    func removeJob(_ j: Job) {
        guard !j.isRunning else {
            showToast("This job is rendering. It can be removed when it finishes.")
            return
        }
        perform { [self] in
            try await api.removeJob(id: j.id)
            withAnimation { jobs.removeAll { $0.id == j.id } }
        }
    }

    func watch(_ j: Job) {
        if let t = takes(of: j).first { openTake(t.id) } else { showToast(j.isDone ? "No take found for this job" : j.progressLine) }
    }

    func copy(_ text: String, toast message: String = "Prompt copied") {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        showToast(message)
    }

    // MARK: Gallery and result

    func openTake(_ id: String) {
        guard !id.isEmpty else { return }
        openTakeId = id
        fresh.remove(id)
        go(.result)
    }

    func togglePick(_ id: String) {
        if picked.contains(id) { picked.removeAll { $0 == id } } else { picked = Array((picked + [id]).suffix(4)) }
    }

    func openCompare() {
        guard picked.count >= 2 else { return }
        withAnimation(MotionStyle.of(themeID).animation) { comparing = true }
    }

    func compareFromResult() {
        guard let t = openedTake else { return }
        let others = takes.filter { $0.id != t.id && $0.isVideo == t.isVideo }.prefix(2).map(\.id)
        picked = [t.id] + others
        comparing = true
        go(.gallery)
    }

    func approve(_ t: Take) {
        guard !t.isFinal else { return }
        perform { [self] in
            let u = try await api.setTakeStatus(id: t.id, status: "final")
            if let i = takes.firstIndex(where: { $0.id == u.id }) { takes[i] = u }
            showToast("Moved to Final")
        }
    }

    func unapprove(_ t: Take) {
        perform { [self] in
            let u = try await api.setTakeStatus(id: t.id, status: "test")
            if let i = takes.firstIndex(where: { $0.id == u.id }) { takes[i] = u }
            showToast("Moved back to Tests")
        }
    }

    /// Delete a take (Result → Discard, Gallery → Delete take). It can't be undone, so it asks first.
    func discard(_ t: Take) {
        let alert = NSAlert()
        alert.messageText = "Delete \(t.caption)?"
        alert.informativeText = t.isFinal ? "It's in Final in your Library. This can't be undone." : "This can't be undone."
        alert.addButton(withTitle: "Delete take")
        alert.addButton(withTitle: "Keep")
        alert.buttons.first?.hasDestructiveAction = true
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        perform { [self] in
            try await api.deleteTake(id: t.id)
            takes.removeAll { $0.id == t.id }
            picked.removeAll { $0 == t.id }
            showToast("Take deleted")
            go(.gallery)
        }
    }

    /// Saves the take to ~/Downloads/MUSE. No label is added: labels are the user's choice when posting (plans/socials.md).
    /// A real render (videoUrl) is downloaded as its .mp4.
    func export(_ t: Take) {
        if let v = t.videoUrl, let src = URL(string: v) {
            perform { [self] in
                let file = try await downloadVideo(src, fileName: SaveFileName.forTake(t, ext: src.pathExtension.isEmpty ? "mp4" : src.pathExtension.lowercased()))
                showToast("Exported \(t.mediaLine ?? "video")", action: "Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting([file]) }
            }
            return
        }
        let file = exportFile(t)
        showToast(file == nil ? "Couldn't save it to Downloads" : "Saved to Downloads › MUSE", action: file == nil ? nil : "Show in Finder") {
            if let file { NSWorkspace.shared.activateFileViewerSelecting([file]) }
        }
    }

    func retake(_ t: Take) {
        // A Suite take: its exact composer comes back (Reuse settings, plans/ai-suite-design.md).
        if reuseSettings(t) { return }
        if t.isVideo, let j = job(for: t) {
            loadIntoSwap(j)
        } else if t.isVideo {
            openTool(.swap)
        } else {
            openPhoto(model: model(for: t)?.id) // a still: the AI suite's Photo tool (workstream 3)
        }
    }

    // MARK: Profile

    func openProfile(_ id: String) {
        if id != profileModelId {
            profileTab = .profile
            profilePlaceId = nil
        }
        profileModelId = id
        go(.profile)
    }

    func uploadImage(_ url: URL) async throws -> ImageRef {
        let (data, mime) = try MediaImport.imagePayload(url)
        let ref = try await withUploadProgress("Uploading \(url.lastPathComponent)") { p in try await self.api.uploadImage(name: url.lastPathComponent, data: data, mime: mime, progress: p) }
        if let u = ref.url, u.hasPrefix("file:") || u.hasPrefix("data:"), let img = NSImage(contentsOf: url) { ImageCache.shared.put(u, img) }
        return ref
    }

    func replaceSlot(_ m: MuseModel, _ angle: SheetAngle, with url: URL? = nil) {
        guard let u = url ?? MediaImport.pick(MediaImport.imageTypes, multiple: false, prompt: "Use image").first else { return }
        guard MediaImport.isImage(u) else { showToast("That isn't an image"); return }
        perform { [self] in
            let ref = try await uploadImage(u)
            let updated = try await api.setSlot(modelId: m.id, slot: angle.rawValue, SetSlotRequest(image: ref, source: "upload"))
            replaceModel(updated)
            showToast("\(angle.label) replaced")
        }
    }

    func uploadSheet(_ m: MuseModel, urls given: [URL]? = nil) {
        let urls = (given ?? MediaImport.pick(MediaImport.imageTypes, multiple: true, prompt: "Add to sheet")).filter(MediaImport.isImage)
        guard !urls.isEmpty else { return }
        let free = SheetAngle.allCases.filter { m.slot($0.rawValue)?.image == nil }
        var plan = MediaImport.sortIntoSlots(urls, free: free)
        if plan.isEmpty { plan = MediaImport.sortIntoSlots(urls, free: SheetAngle.allCases) }
        perform { [self] in
            var last = m
            for (angle, u) in plan {
                let ref = try await uploadImage(u)
                last = try await api.setSlot(modelId: m.id, slot: angle.rawValue, SetSlotRequest(image: ref, source: "upload"))
            }
            replaceModel(last)
            showToast("Added \(plan.count) image\(plan.count == 1 ? "" : "s") to \(m.shortName)'s sheet")
        }
    }

    func retakeSlot(_ m: MuseModel, _ angle: SheetAngle) {
        perform { [self] in
            // The server retakes the current photo (her figure and pose come from it); it changes only when the new one comes out.
            if let http = api as? HTTPMuseAPI {
                let r = try await http.retakeSlot(modelId: m.id, slot: angle.rawValue, imageModel: enginePick(.character)?.model)
                replaceModel(r.model)
                balance = try await api.balance()
                showToast("Retaking \(angle.label.lowercased()) · keeps her figure · \(PhotoPricing.label(r.cost))")
                return
            }
            // Demo mode: clear the slot, then "fill missing angles" makes just that one.
            _ = try await api.setSlot(modelId: m.id, slot: angle.rawValue, SetSlotRequest(image: nil, source: "generated"))
            let r = try await fillAnglesWithPick(m.id)
            replaceModel(r.model)
            balance = try await api.balance()
            showToast("Retaking \(angle.label.lowercased()) from your other images · \(PhotoPricing.label(r.cost))")
        }
    }

    func replaceModel(_ m: MuseModel) {
        if let i = models.firstIndex(where: { $0.id == m.id }) { models[i] = m } else { models.append(m) }
    }

    func addNever(_ m: MuseModel, _ item: String) {
        let v = item.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !v.isEmpty else { return }
        var list = neverList(m)
        if !list.contains(v) { list.append(v) }
        saveNeverList(m, list)
    }

    func removeNever(_ m: MuseModel, at i: Int) {
        var list = neverList(m)
        guard list.indices.contains(i) else { return }
        list.remove(at: i)
        saveNeverList(m, list)
    }

    func duplicate(_ m: MuseModel) {
        perform { [self] in
            var copy = try await api.createModel(CreateModelRequest(name: "\(m.name) copy", age: m.age, niche: m.niche, personality: m.personality, notes: m.notes))
            for s in m.slots where s.image != nil {
                copy = try await api.setSlot(modelId: copy.id, slot: s.key, SetSlotRequest(image: s.image, source: s.source))
            }
            replaceModel(copy)
            neverOverrides[copy.id] = neverList(m)
            showToast("Model duplicated", action: "Open") { [weak self] in self?.openProfile(copy.id) }
        }
    }

    func shareProfileCard(_ m: MuseModel) {
        let text = "\(m.name) · \(m.niche)\n\(m.personality)\nMade with MUSE · AI-generated character"
        copy(text, toast: "Profile card copied")
    }

    // MARK: New model

    func createNext() {
        withAnimation(MotionStyle.of(themeID).animation) { create.step = 2 }
    }

    func createBack() {
        withAnimation(MotionStyle.of(themeID).animation) { create.step = 1 }
    }

    func cancelCreate() {
        create = CreateDraft()
        go(.models)
    }

    func addDraftImages(_ urls: [URL]) {
        let imgs = urls.filter(MediaImport.isImage)
        guard !imgs.isEmpty else {
            if !urls.isEmpty { showToast("Only images go on the character sheet") }
            return
        }
        let free = SheetAngle.allCases.filter { create.slots[$0] == nil }
        let plan = MediaImport.sortIntoSlots(imgs, free: free)
        if plan.isEmpty { showToast("All seven slots are full. Replace one from its menu."); return }
        Task { [weak self] in
            for (angle, u) in plan {
                withAnimation(.spring(response: 0.35, dampingFraction: 0.75)) { self?.create.slots[angle] = .local(u) }
                try? await Task.sleep(nanoseconds: 180_000_000)
            }
            if let self, let id = self.create.modelId {
                for (angle, u) in plan { self.pushDraftSlot(id, angle, u) }
            }
        }
        if plan.count < imgs.count { showToast("\(imgs.count - plan.count) image\(imgs.count - plan.count == 1 ? "" : "s") left over: all slots are full") }
    }

    func setDraftSlot(_ angle: SheetAngle, _ url: URL? = nil) {
        guard let u = url ?? MediaImport.pick(MediaImport.imageTypes, multiple: false, prompt: "Use image").first else { return }
        guard MediaImport.isImage(u) else { showToast("That isn't an image"); return }
        withAnimation { create.slots[angle] = .local(u) }
        if let id = create.modelId { pushDraftSlot(id, angle, u) }
    }

    func clearDraftSlot(_ angle: SheetAngle) {
        withAnimation { create.slots[angle] = nil }
        if let id = create.modelId {
            perform { [self] in replaceModel(try await api.setSlot(modelId: id, slot: angle.rawValue, SetSlotRequest(image: nil))) }
        }
    }

    /// "You can move any image to another slot": swaps two slots.
    func moveDraftSlot(_ from: SheetAngle, to: SheetAngle) {
        guard from != to else { return }
        let a = create.slots[from], b = create.slots[to]
        withAnimation {
            create.slots[to] = a
            create.slots[from] = b
        }
        if let id = create.modelId {
            perform { [self] in
                for (angle, slot) in [(to, a), (from, b)] {
                    var req = SetSlotRequest(image: nil)
                    switch slot {
                    case .local(let u)?: req = SetSlotRequest(image: try await uploadImage(u))
                    case .remote(let ref, let ai)?: req = SetSlotRequest(image: ref, source: ai ? "generated" : "upload")
                    case .busy?: continue
                    case nil: break
                    }
                    let updated = try await api.setSlot(modelId: id, slot: angle.rawValue, req)
                    replaceModel(updated)
                }
            }
        }
    }

    private func pushDraftSlot(_ id: String, _ angle: SheetAngle, _ u: URL) {
        perform { [self] in
            let ref = try await uploadImage(u)
            replaceModel(try await api.setSlot(modelId: id, slot: angle.rawValue, SetSlotRequest(image: ref)))
            create.slots[angle] = .remote(ref, ai: false)
        }
    }

    /// Creates the model on the backend (once) and uploads every local slot.
    private func ensureDraftModel() async throws -> String {
        let id: String
        if let existing = create.modelId {
            id = existing
        } else {
            let m = try await api.createModel(CreateModelRequest(name: create.name, age: create.age, niche: create.niche, personality: create.personality, notes: create.notes))
            replaceModel(m)
            create.modelId = m.id
            id = m.id
        }
        for angle in SheetAngle.allCases {
            if case .local(let u) = create.slots[angle] {
                let ref = try await uploadImage(u)
                replaceModel(try await api.setSlot(modelId: id, slot: angle.rawValue, SetSlotRequest(image: ref)))
                create.slots[angle] = .remote(ref, ai: false)
            }
        }
        return id
    }

    func fillMissing() {
        let missing = SheetAngle.allCases.filter { create.slots[$0] == nil }
        guard !missing.isEmpty else { return }
        let cost = sheetAnglesEstimate(missing.count)
        if cost > balance.balance { notEnough(""); return }
        withAnimation { for a in missing { create.slots[a] = .busy } }
        perform { [self] in
            do {
                let id = try await ensureDraftModel()
                let r = try await fillAnglesWithPick(id)
                replaceModel(r.model)
                syncDraftSlots(from: r.model)
                balance = try await api.balance()
            } catch {
                for a in missing where create.slots[a] == .busy { create.slots[a] = nil }
                throw error
            }
        }
    }

    /// Model events update the draft's slots (busy → AI images).
    func syncDraftSlots(from m: MuseModel) {
        guard m.id == create.modelId else { return }
        for s in m.slots {
            guard let angle = SheetAngle(rawValue: s.key) else { continue }
            if s.busy {
                create.slots[angle] = .busy
            } else if let img = s.image {
                if case .local = create.slots[angle] { continue }
                withAnimation(.spring(response: 0.4, dampingFraction: 0.75)) { create.slots[angle] = .remote(img, ai: s.isAI) }
            }
        }
    }

    func createSave() {
        guard !create.busy else { return }
        let name = create.name.trimmingCharacters(in: .whitespaces).isEmpty ? "New model" : create.name
        let n = create.filled
        perform { [self] in
            let id = try await ensureDraftModel()
            create = CreateDraft()
            showToast("\(name) saved with \(n)/\(SheetAngle.allCases.count) shots\(n < SheetAngle.allCases.count ? " · you can add the rest any time" : "")", action: "Open") { [weak self] in self?.openProfile(id) }
            go(.models)
        }
    }

    // MARK: Outfit sets

    func openOutfitSheet(for modelId: String?) {
        guard let id = modelId ?? currentModel?.id else { return }
        withAnimation(.spring(response: 0.35, dampingFraction: 0.85)) { outfitSheet = OutfitDraft(modelId: id) }
    }

    /// Images sent: what the outfit's front would send now (her images, Claude's choice), plus the product photo to upload.
    func refreshOutfitSent() async {
        guard let d = outfitSheet, d.mode != .own, d.state != .busy else { return }
        var req = CreateOutfitRequest(modelId: d.modelId, name: "", mode: d.mode.rawValue, description: d.description)
        req.imageModel = enginePick(.outfit)?.model
        if d.sentReset { req.sentImages = .null }
        guard var s = (try? await api.outfitEstimate(req))?.sentImages else { return }
        if !s.changed { // the product photos go after her images (uploaded when the angles are made)
            s.images += d.images.map { SentImage(image: ImageRef(url: $0.absoluteString), role: "product", label: "product photo", why: "the product photo") }
        }
        if outfitSheet?.modelId == d.modelId { outfitSheet?.sent = s }
    }

    func outfitGenerate() {
        guard var d = outfitSheet, d.state != .busy else { return }
        if d.mode == .describe && d.description.trimmingCharacters(in: .whitespaces).isEmpty {
            showToast("Describe the outfit first")
            return
        }
        if d.mode == .photo && d.images.isEmpty {
            showToast("Drop a product photo first")
            return
        }
        if d.mode == .own && d.own.first == nil {
            showToast("Add the front photo first")
            return
        }
        if outfitSetEstimate > balance.balance { // My own set pays for its face close-ups too
            notEnough("")
            return
        }
        d.state = .busy
        outfitSheet = d
        let draft = d
        perform { [self] in
            do {
                // "My own set": each box is its own angle (front, ¾, side, back); a skipped one is sent empty, never shifted.
                var refs: [ImageRef?] = []
                if draft.mode == .own {
                    for u in draft.own {
                        if let u { refs.append(try await uploadImage(u)) } else { refs.append(nil) }
                    }
                } else {
                    for u in draft.images { refs.append(try await uploadImage(u)) }
                }
                // §5: a name from the start (what was typed, the product photo's file name, else "Outfit · 11 Nov"); it
                // can be changed in the preview before it's added. Never "Product look" / "My set".
                let typed = draft.name.trimmingCharacters(in: .whitespacesAndNewlines)
                let name = typed.isEmpty ? OutfitNaming.suggestion(description: draft.mode == .describe ? draft.description : "",
                                                                   fileName: draft.mode == .own ? nil : draft.images.first?.lastPathComponent) : typed
                if outfitSheet?.modelId == draft.modelId { outfitSheet?.name = name }
                var req = CreateOutfitRequest(modelId: draft.modelId, name: String(name.prefix(OutfitNaming.maxLength)), mode: draft.mode.rawValue,
                                              description: draft.description, images: refs)
                req.imageModel = enginePick(.outfit)?.model // the owner's model (WS6); My own set uses it for the face close-ups
                if let base = draft.base, base.keeping { req.base = base } // §6: keep pieces from her base photos
                if draft.sentReset { req.sentImages = .null } // images sent: the person reset Claude's choice
                let o = try await api.createOutfit(req)
                if let i = outfits.firstIndex(where: { $0.id == o.id }) { outfits[i] = o } else { outfits.append(o) }
                outfitSheet?.outfitId = o.id
                if o.state == "preview" || o.state == "ready" {
                    outfitSheet?.angles = o.angles
                    outfitSheet?.faces = OutfitPictures.refs(o).suffix(3).map { $0 }
                    outfitSheet?.state = .done
                }
                balance = try await api.balance()
            } catch {
                outfitSheet?.state = .idle
                throw error
            }
        }
    }

    func outfitSave() {
        guard let d = outfitSheet, let oid = d.outfitId else { return }
        let name = d.name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else {
            showToast("Give the outfit a name")
            return
        }
        perform { [self] in
            let o = try await api.saveOutfit(outfitId: oid, name: String(name.prefix(OutfitNaming.maxLength)))
            outfitPage[d.modelId] = 0 // newest first: it's on page 1
            if let i = outfits.firstIndex(where: { $0.id == o.id }) { outfits[i] = o } else { outfits.append(o) }
            if let i = models.firstIndex(where: { $0.id == d.modelId }), !models[i].outfitIds.contains(o.id) { models[i].outfitIds.append(o.id) }
            outfitIdByModel[d.modelId] = o.id
            let who = models.first { $0.id == d.modelId }?.shortName ?? "your model"
            withAnimation { outfitSheet = nil }
            // The outfit set generator's way on (was Photoshoot's Outfit tool): Photo with her and this outfit (workstream 3).
            showToast("Added to \(who)'s outfits", action: "Use in Photo") { [weak self] in self?.openPhoto(model: d.modelId, outfit: o.id) }
        }
    }

    // MARK: Credits and developer

    /// The owner records a top-up of the studio balance ("Added $20"). Servers without the studio balance (server/mock) take
    /// the older POST /v1/balance/topup. Returns through `done` so the form can clear itself.
    func addTopUp(amount: Double, note: String, paidAt: Date?, done: @escaping @MainActor () -> Void = {}) {
        let rec = TopUpRecord(amountUsd: amount, note: note, paidAt: paidAt.map { Int64(min($0, Date()).timeIntervalSince1970 * 1000) })
        guard rec.isValid else {
            showToast("Enter an amount between $0.01 and $10,000")
            return
        }
        guard !topUpBusy else { return }
        topUpBusy = true
        perform { [self] in
            defer { topUpBusy = false }
            do {
                studioBalance = try await api.recordTopUp(rec)
            } catch let e as ApiError where e.code == "not_found" || e.code == "http_404" {
                _ = try await api.topUp(TopUpRequest(amount: rec.amountUsd, note: rec.note))
            }
            balance = try await api.balance()
            wallet = try? await api.wallet()
            showToast("Added \(Pricing.money(rec.amountUsd)) to the studio balance")
            done()
        }
    }

    // MARK: Uploads

    /// Runs an upload and shows its progress in the title bar.
    func withUploadProgress<T>(_ label: String, _ work: (@escaping UploadProgress) async throws -> T) async throws -> T {
        uploadLabel = label
        uploadProgress = 0
        defer { uploadProgress = nil }
        let report: UploadProgress = { [weak self] v in
            Task { @MainActor in
                guard let self, self.uploadProgress != nil else { return }
                self.uploadProgress = max(self.uploadProgress ?? 0, v)
            }
        }
        return try await work(report)
    }

    /// Downloads `src` into `folder` (default ~/Downloads/MUSE) as `fileName`, or "name (2).ext" when that exists: never
    /// over another file (ci_7972a1d67e72).
    func downloadVideo(_ src: URL, fileName: String, folder: URL? = nil, what: String = "video") async throws -> URL {
        let fm = FileManager.default
        guard let dir = folder ?? fm.urls(for: .downloadsDirectory, in: .userDomainMask).first?.appendingPathComponent("MUSE", isDirectory: true) else {
            throw ApiError("export_failed", "Can't find the Downloads folder")
        }
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let tmp: URL
        do {
            tmp = try await URLSession.shared.download(from: src).0
        } catch {
            throw ApiError("download_failed", "Couldn't download the \(what)")
        }
        return try SaveFileName.moveUnique(tmp, named: fileName, into: dir)
    }

    /// Not enough money for something: members are told to ask the owner; owners get a link to their balance.
    func notEnough(_ what: String) {
        if isMember {
            showToast(notEnoughMessage)
        } else {
            showToast("Not enough balance" + (what.isEmpty ? "" : " \(what)"), action: "Credit") { [weak self] in self?.go(.credits) }
        }
    }

    // MARK: Studio (owner)

    func loadMembers(force: Bool = false) {
        // Members are kept current by `member` and `wallet` events: refetch only when the list is over a minute old (or on Refresh).
        guard force || !listFreshness.isFresh("members", maxAge: Self.listMaxAge) else { return }
        perform { [self] in
            members = try await api.listMembers()
            wallet = try? await api.wallet()
            listFreshness.mark("members")
        }
    }

    /// Send credit: dollars in the UI, whole tokens ($0.01) on the wire, rounded to the nearest cent.
    /// `vendor` (per-vendor money): the credit goes onto that vendor; nil = unassigned credit, as before.
    func sendCredit(to m: Member, usd: Double, note: String, vendor: String? = nil) {
        let move = TokenMove(userId: m.id, usd: usd, tokenUsd: balance.tokenUsd, note: note, vendor: vendor)
        guard move.tokens > 0 else { showToast("Enter an amount to send, like 5.00"); return }
        perform { [self] in
            let r = try await api.sendTokens(move)
            applyMove(r)
            let on = vendor.map { " on \(VendorText.name($0))" } ?? ""
            showToast("Sent \(Pricing.money(usd))\(on) to \(m.email) · their balance is \(Pricing.money(r.member.usd))")
            if vendor != nil { await loadBalances() }
        }
    }

    func takeBackCredit(from m: Member, usd: Double, note: String, vendor: String? = nil) {
        let move = TokenMove(userId: m.id, usd: usd, tokenUsd: balance.tokenUsd, note: note, vendor: vendor)
        guard move.tokens > 0 else { showToast("Enter an amount to take back, like 5.00"); return }
        perform { [self] in
            let r = try await api.takeBackTokens(move)
            applyMove(r)
            let on = vendor.map { " of \(VendorText.name($0)) credit" } ?? ""
            showToast("Took back \(Pricing.money(usd))\(on) from \(m.email) · their balance is \(Pricing.money(r.member.usd))")
            if vendor != nil { await loadBalances() }
        }
    }

    /// The system share sheet with the invite message (the server's shareText, or the same text built here).
    func shareInvite(_ inv: Invite) {
        let text = inv.shareMessage(publicURL: publicServerURL)
        guard let view = NSApp.keyWindow?.contentView else {
            copy(text, toast: "Invite message copied")
            return
        }
        let picker = NSSharingServicePicker(items: [text])
        let anchor = NSRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
        picker.show(relativeTo: anchor, of: view, preferredEdge: .minY)
    }

    private func applyMove(_ r: TokenMoveResult) {
        wallet = r.wallet
        replaceMember(r.member)
        Task { [weak self] in
            guard let self, let b = try? await self.api.balance() else { return }
            self.balance = b
        }
    }

    func replaceMember(_ m: Member) {
        if let i = members.firstIndex(where: { $0.id == m.id }) { members[i] = m } else { members.append(m) }
    }

    /// nil puts the member back on the studio's default daily cap.
    func setDailyCap(_ m: Member, _ usd: Double?) {
        perform { [self] in
            let updated = try await api.updateMember(id: m.id, MemberPatch(capPerDay: usd.map { .set($0) } ?? .reset))
            replaceMember(updated)
            showToast("\(m.email) · daily cap \(Pricing.money(updated.capPerDay))")
        }
    }

    func setDisabled(_ m: Member, _ disabled: Bool) {
        perform { [self] in
            let updated = try await api.updateMember(id: m.id, MemberPatch(disabled: disabled))
            replaceMember(updated)
            showToast(disabled ? "\(m.email) is switched off and signed out" : "\(m.email) can sign in again")
        }
    }

    func createInvite(email: String) {
        perform { [self] in
            lastInvite = try await api.createInvite(InviteRequest(email: email))
        }
    }

    func updateStudio(_ patch: StudioSettingsPatch) {
        perform { [self] in
            studioSettings = try await api.updateStudioSettings(patch)
            balance = try await api.balance()
        }
    }

    func setImageEngine(provider: String, model: String?, url: String?) {
        perform { [self] in
            imageEngine = try await api.setImageEngine(ImageEngineRequest(provider: provider, model: model, url: url))
            showToast("Image engine: \(ImageEngine.providers.first { $0.id == provider }?.label ?? provider)")
        }
    }

    func setFailNext() {
        perform { [self] in
            try await api.setFailNext(true)
            showToast("The next render will fail partway")
        }
    }

    func testConnection() {
        perform { [self] in
            if let http = api as? HTTPMuseAPI {
                var r = URLRequest(url: http.url("health"))
                r.timeoutInterval = 15
                let ok: Bool
                do {
                    let (_, resp) = try await URLSession.shared.data(for: r)
                    ok = (resp as? HTTPURLResponse)?.statusCode == 200
                } catch {
                    throw ApiError("offline", "Can't reach the server at \(http.baseURL.absoluteString)")
                }
                if !ok { throw ApiError("offline", "The server at \(http.baseURL.host ?? "") isn't healthy right now") }
            }
            let b = try await api.balance()
            offlineMessage = nil
            showToast("Connected · balance \(Pricing.money(b.balance))")
        }
    }

    // MARK: Command palette

    struct PaletteCommand {
        let title: String
        let icon: String
        let shortcut: String
        let run: () -> Void
    }

    var paletteCommands: [PaletteCommand] {
        var all: [PaletteCommand] = [
            PaletteCommand(title: "New shot", icon: "video", shortcut: "⌘N") { [weak self] in self?.openTool(.shot) },
            PaletteCommand(title: "Photo", icon: "camera", shortcut: "") { [weak self] in self?.openTool(.photo) }, // the AI suite's Photo tool (workstream 3)
            PaletteCommand(title: "Templates", icon: "square.on.square.dashed", shortcut: "⇧⌘T") { [weak self] in self?.openTemplates() },
            PaletteCommand(title: "New template", icon: "plus.square.on.square", shortcut: "") { [weak self] in self?.newTemplate() },
            PaletteCommand(title: "New model", icon: "person.badge.plus", shortcut: "") { [weak self] in self?.go(.create) },
            PaletteCommand(title: "Home", icon: "house", shortcut: "⌘1") { [weak self] in self?.go(.home) },
            PaletteCommand(title: "Models", icon: "person", shortcut: "⌘2") { [weak self] in self?.go(.models) },
            PaletteCommand(title: "Queue", icon: "list.bullet.below.rectangle", shortcut: "⌘5") { [weak self] in self?.go(.queue) },
            PaletteCommand(title: "Library", icon: "square.grid.2x2", shortcut: "⌘6") { [weak self] in self?.go(.gallery) },
            PaletteCommand(title: "Posts", icon: "paperplane", shortcut: "⌘7") { [weak self] in self?.go(.posts) },
            PaletteCommand(title: "Identity LoRA", icon: "sparkles", shortcut: "") { [weak self] in
                guard let self, let m = self.profileModel ?? self.currentModel else { return }
                self.openLora(m.id)
            },
            PaletteCommand(title: "Settings", icon: "slider.horizontal.3", shortcut: "⌘,") { [weak self] in self?.go(.settings) },
            PaletteCommand(title: "Credit", icon: "dollarsign.circle", shortcut: "") { [weak self] in self?.go(.credits) },
            PaletteCommand(title: "New outfit set", icon: "tshirt", shortcut: "") { [weak self] in self?.openOutfitSheet(for: nil) },
            PaletteCommand(title: "Choose a clip…", icon: "film", shortcut: "") { [weak self] in self?.openTool(.swap); self?.pickClip() },
            PaletteCommand(title: "Run queue", icon: "play.fill", shortcut: "") { [weak self] in self?.runQueue() },
        ]
        if isOwner {
            let owner: [PaletteCommand] = [
                PaletteCommand(title: "Members", icon: "person.2", shortcut: "⌘8") { [weak self] in self?.openSettings(.members) },
                PaletteCommand(title: "Invite someone", icon: "envelope", shortcut: "") { [weak self] in self?.openSettings(.members) },
                PaletteCommand(title: "Spend caps", icon: "building.2", shortcut: "") { [weak self] in self?.openSettings(.spending) },
                PaletteCommand(title: "Models", icon: "cpu", shortcut: "") { [weak self] in self?.openSettings(.spending) },
                PaletteCommand(title: "Add a top-up", icon: "plus.circle", shortcut: "") { [weak self] in self?.go(.credits) },
            ]
            all += owner
        }
        all += ThemeID.allCases.map { id in
            PaletteCommand(title: "Theme: \(id.name)", icon: "paintpalette", shortcut: "") { [weak self] in self?.setTheme(id) }
        } + [
            PaletteCommand(title: "Toggle pro mode (show prompts)", icon: "sparkles", shortcut: "") { [weak self] in
                guard let self else { return }
                self.pro.toggle()
                self.showToast(self.pro ? "Pro mode on: prompts are shown" : "Pro mode off")
            },
        ]
        let q = paletteQuery.trimmingCharacters(in: .whitespaces).lowercased()
        return q.isEmpty ? all : all.filter { $0.title.lowercased().contains(q) }
    }

    func openPalette() {
        guard user != nil else { return }
        paletteQuery = ""
        paletteIndex = 0
        withAnimation(.easeOut(duration: 0.15)) { paletteOpen = true }
    }

    func closePalette() {
        withAnimation(.easeIn(duration: 0.12)) { paletteOpen = false }
    }

    func runPalette(_ i: Int) {
        let cmds = paletteCommands
        guard cmds.indices.contains(i) else { return }
        closePalette()
        cmds[i].run()
    }
}
