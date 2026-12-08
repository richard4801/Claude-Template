import MuseCore
import Observation
import SwiftUI

/// Settings → Providers (owner-approved 2026-11-09; WS5's contract, MuseCore Providers.swift).
@Observable @MainActor
final class ProvidersState {
    var kinds: [ProviderKind] = []
    var accounts: [ProviderAccount] = []
    /// false: the server has no key store yet (PROVIDER_KEYS_SECRET unset): keys can't be added.
    var keysReady = true
    var loaded = false
    var loadError: String?
    /// The provider whose models are listed.
    var selected: String?
    /// The provider's model browser is open (owner 2026-11-28: open a provider → search → select → Add model).
    var browsing = false
    var catalog: [ProviderCatalogModel] = []
    /// Why the provider's model list didn't load (shown with Retry).
    var catalogError: String?
    var customs: [ProviderCustomModel] = []
    var search = ""
    /// "all" | "video" | "image".
    var filter = "all"
    var loadingModels = false
    /// The browser's selected model (its ref) and the Use-for ticks Add model will send.
    var selectedRef: String?
    var pendingUses: Set<String> = []
    /// Your models: the selected added model (its id).
    var selectedModel: String?
    /// Adding a model or saving its uses right now; and the inspector's plain error.
    var busy = false
    var inspectorError: String?
    /// The Add provider sheet: open, its step (1 the provider, 2 the key), whether it replaces a provider's key, the
    /// provider, and the key being typed (never stored).
    var adding = false
    var addStep = 1
    var addKind = "replicate"
    var replacing: String?
    var keyText = ""
    var saving = false
    var formError: String?
}

extension AppStore {
    var providersAPI: (any ProvidersAPI)? { api as? any ProvidersAPI }

    func loadProviders() async {
        guard isOwner, let api = providersAPI else { return }
        let s = providersState
        do {
            async let k = api.providerKinds()
            async let a = api.providers()
            let (kinds, accounts) = try await (k, a)
            s.kinds = kinds.kinds
            s.accounts = accounts.providers
            s.keysReady = kinds.keysReady && accounts.keysReady
            s.loadError = nil
            if let sel = s.selected, !s.accounts.contains(where: { $0.id == sel }) { s.selected = nil; s.browsing = false }
            if s.addKind.isEmpty || !s.kinds.contains(where: { $0.kind == s.addKind }) { s.addKind = s.kinds.first?.kind ?? "replicate" }
        } catch let e as ApiError where e.code == "not_found" || e.code == "http_404" {
            s.loadError = "This server doesn't support your own providers yet."
        } catch {
            s.loadError = ProviderText.message(error)
        }
        s.loaded = true
        await loadProviderModels()
    }

    /// The studio's added models (Your models) and, while the browser is open, the provider's catalog (search and
    /// filter applied).
    func loadProviderModels() async {
        let s = providersState
        guard let api = providersAPI else { return }
        if let c = try? await api.customModels() { s.customs = c }
        guard s.browsing, let id = s.selected else { return }
        s.loadingModels = true
        defer { s.loadingModels = false }
        do {
            let kind: String? = s.filter == "video" || s.filter == "image" ? s.filter : nil
            let p = try await api.providerModels(id, query: s.search, kind: kind, cursor: nil)
            guard s.selected == id else { return }
            s.catalog = p.models
            s.catalogError = nil
            if let ref = s.selectedRef, !p.models.contains(where: { $0.ref == ref }) { s.selectedRef = nil }
        } catch {
            guard s.selected == id else { return }
            s.catalog = []
            s.catalogError = ProviderText.message(error)
        }
    }

    /// Opens a provider's model browser.
    func openProviderBrowser(_ id: String) {
        let s = providersState
        if s.selected != id { s.catalog = []; s.selectedRef = nil; s.search = "" }
        s.selected = id
        s.browsing = true
        s.catalogError = nil
        s.inspectorError = nil
        s.selectedModel = nil
        Task { await loadProviderModels() }
    }

    func closeProviderBrowser() {
        let s = providersState
        s.browsing = false
        s.selectedRef = nil
        s.inspectorError = nil
    }

    /// A catalog row selected: the inspector shows it, its Use-for ticks as the server suggests (or as added).
    func selectCatalogModel(_ m: ProviderCatalogModel) {
        let s = providersState
        s.selectedRef = m.ref
        s.inspectorError = nil
        let uses = customModel(for: m)?.uses ?? m.uses
        s.pendingUses = Set(ProviderUse.onIds(uses))
    }

    /// Your models: a row selected (nil closes the inspector).
    func selectCustomModel(_ id: String?) {
        let s = providersState
        s.selectedModel = id
        s.inspectorError = nil
    }

    func openProviderForm(replacing id: String? = nil) {
        let s = providersState
        s.replacing = id
        if let id, let p = s.accounts.first(where: { $0.id == id }) { s.addKind = p.kind }
        // Replacing a key goes straight to the key; adding starts with the provider list.
        s.addStep = id == nil ? 1 : 2
        s.keyText = ""
        s.formError = nil
        s.adding = true
    }

    func closeProviderForm() {
        let s = providersState
        s.adding = false
        s.addStep = 1
        s.keyText = ""
        s.replacing = nil
        s.formError = nil
    }

    /// The sheet's step 1: a provider picked.
    func pickProviderKind(_ kind: String) {
        let s = providersState
        s.addKind = kind
        s.formError = nil
        s.keyText = ""
        s.addStep = 2
    }

    /// Saves the key (checked by the server first). The typed key is cleared whatever happens.
    /// Saves the pasted key; `useServerKey` connects a serverKey provider (Higgsfield) with the server's own account instead.
    func saveProviderKey(useServerKey: Bool = false) {
        let s = providersState
        guard let api = providersAPI, !s.saving else { return }
        let key = s.keyText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty || useServerKey else { s.formError = "Paste the key first."; return }
        s.saving = true
        Task {
            defer {
                s.saving = false
                s.keyText = ""
            }
            do {
                let p: ProviderAccount
                if let id = s.replacing {
                    p = try await api.replaceProviderKey(id, apiKey: key)
                } else {
                    p = try await api.addProvider(kind: s.addKind, apiKey: useServerKey ? "" : key, label: nil)
                }
                let replaced = s.replacing != nil
                s.adding = false
                s.addStep = 1
                s.replacing = nil
                s.formError = nil
                showToast(useServerKey ? "\(p.label) connected" : "\(p.label) key saved, ending \(p.keyLast4.replacingOccurrences(of: "…", with: ""))")
                await loadProviders()
                // A new provider opens on its models: the next step is to pick one.
                if !replaced { openProviderBrowser(p.id) }
            } catch {
                s.formError = ProviderText.message(error)
            }
        }
    }

    func removeProvider(_ p: ProviderAccount) {
        guard let api = providersAPI else { return }
        Task {
            do {
                try await api.removeProvider(p.id)
                showToast("\(p.label) removed. Its models left the AI Suite.")
                providersState.selected = nil
                providersState.browsing = false
                await loadProviders()
                await loadEngines(force: true)
            } catch {
                showToast(ProviderText.message(error))
            }
        }
    }

    /// The studio's custom model for a catalog entry.
    func customModel(for m: ProviderCatalogModel) -> ProviderCustomModel? {
        let s = providersState
        if let id = m.added?.id { return s.customs.first { $0.id == id } }
        return s.customs.first { $0.ref == m.ref && $0.providerId == s.selected }
    }

    /// Add model (one call): adds it with the ticked uses and switches it on when it's set up. A model that still needs
    /// setting up is added switched off; its setup lines show under Your models.
    func addCatalogModel(_ m: ProviderCatalogModel) {
        let s = providersState
        guard let api = providersAPI, let pid = s.selected, !s.busy else { return }
        let uses = m.uses.map(\.use).filter(s.pendingUses.contains)
        s.busy = true
        s.inspectorError = nil
        Task {
            defer { s.busy = false }
            do {
                let c = try await api.addProviderModel(pid, ref: m.ref, displayName: nil, uses: m.uses.isEmpty ? nil : uses, enabled: m.ready && (m.uses.isEmpty || !uses.isEmpty))
                let modes = ProviderUse.summary(c.uses)
                showToast(c.needsSetup ? "\(c.shownName) added · it needs setting up" : modes.isEmpty ? "\(c.shownName) added" : "\(c.shownName) added · \(modes)")
                await loadProviderModels()
                await loadProviders()
                await loadEngines(force: true)
            } catch {
                s.inspectorError = ProviderText.message(error)
            }
        }
    }

    /// Use for (owner 2026-11-28): an added model's mode ticked or unticked. Shown at once; on failure it goes back and
    /// the server's reason shows in plain words. The model then appears in (or leaves) that mode's picker by itself.
    func setModelUse(_ c: ProviderCustomModel, use: String, on: Bool) {
        let s = providersState
        guard let api = providersAPI, let i = s.customs.firstIndex(where: { $0.id == c.id }) else { return }
        let before = s.customs[i]
        var next = before
        next.uses = before.uses.map { (u: ProviderUse) -> ProviderUse in var x = u; if x.use == use { x.on = on }; return x }
        s.customs[i] = next
        s.inspectorError = nil
        Task {
            do {
                let saved = try await api.updateCustomModel(c.id, enabled: nil, displayName: nil, swap: nil, uses: ProviderUse.onIds(next.uses))
                if let j = s.customs.firstIndex(where: { $0.id == saved.id }) { s.customs[j] = saved }
                await loadEngines(force: true)
            } catch {
                if let j = s.customs.firstIndex(where: { $0.id == before.id }) { s.customs[j] = before }
                s.inspectorError = ProviderText.message(error)
            }
        }
    }

    /// An added model switched on or off (optimistic, rolled back with the plain error).
    func setCustomModelEnabled(_ c: ProviderCustomModel, on: Bool) {
        let s = providersState
        guard let api = providersAPI, let i = s.customs.firstIndex(where: { $0.id == c.id }) else { return }
        let before = s.customs[i]
        s.customs[i].enabled = on
        Task {
            do {
                let saved = try await api.updateCustomModel(c.id, enabled: on, displayName: nil)
                if let j = s.customs.firstIndex(where: { $0.id == saved.id }) { s.customs[j] = saved }
                await loadProviders()
                await loadEngines(force: true)
            } catch {
                if let j = s.customs.firstIndex(where: { $0.id == before.id }) { s.customs[j] = before }
                showToast(ProviderText.message(error))
            }
        }
    }

    /// Turn on (bundle 49): an added model that's off for a reason, switched on from its provider's browser. A refusal
    /// stays in the inspector in the server's words (no price, needs setting up).
    func turnOnCustomModel(_ c: ProviderCustomModel) {
        let s = providersState
        guard let api = providersAPI, !s.busy else { return }
        s.busy = true
        s.inspectorError = nil
        Task {
            defer { s.busy = false }
            do {
                let saved = try await api.updateCustomModel(c.id, enabled: true, displayName: nil)
                if let j = s.customs.firstIndex(where: { $0.id == saved.id }) { s.customs[j] = saved }
                await loadProviders()
                await loadEngines(force: true)
            } catch {
                s.inspectorError = ProviderText.turnOnMessage(error)
            }
        }
    }

    /// "In Your models": back to the Providers page with this model selected.
    func showInYourModels(_ c: ProviderCustomModel) {
        closeProviderBrowser()
        selectCustomModel(c.id)
    }

    func renameCustomModel(_ c: ProviderCustomModel, to name: String) {
        guard let api = providersAPI else { return }
        let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !n.isEmpty, n != c.displayName else { return }
        Task {
            do {
                _ = try await api.updateCustomModel(c.id, enabled: nil, displayName: n)
                await loadProviderModels()
                await loadEngines(force: true)
            } catch {
                showToast(ProviderText.message(error))
            }
        }
    }

    func removeCustomModel(_ c: ProviderCustomModel) {
        guard let api = providersAPI else { return }
        let s = providersState
        Task {
            do {
                try await api.removeCustomModel(c.id)
                if s.selectedModel == c.id { s.selectedModel = nil }
                showToast("\(c.shownName) removed")
                await loadProviderModels()
                await loadProviders()
                await loadEngines(force: true)
            } catch {
                showToast(ProviderText.message(error))
            }
        }
    }
}
