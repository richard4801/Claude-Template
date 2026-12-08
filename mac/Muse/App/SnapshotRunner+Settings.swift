import AppKit
import MuseCore
import SwiftUI

// Settings (owner-approved redesign 2026-11-09, plans/settings-redesign.md): every section at 1280 × 800 in the four
// themes (`mac_settings_<theme>_<section>.png`), Providers' add-a-key form and a connected provider with its models,
// Studio's Prompts page and AI & spending's Default models, plus a click-through of each section (SnapshotRunner+Walk).
extension SnapshotRunner {
    static func settingsShots(_ store: AppStore, dir: URL) async {
        guard let w = mainWindow else { return }
        let full = w.frame
        w.setFrame(NSRect(x: full.minX, y: full.maxY - 800, width: 1280, height: 800), display: true)
        defer {
            UserDefaults.standard.set(false, forKey: "showAdvancedSettings")
            w.setFrame(full, display: true)
        }
        // Settle first: a theme change and a screen change in the same tick, right after a resize, can leave the
        // previous screen drawn (run 42523890409).
        state.overlay = nil
        store.go(.home)
        try? await Task.sleep(for: .seconds(2))
        UserDefaults.standard.set(true, forKey: "showAdvancedSettings")
        // Connected demo providers for the Providers shots (owner 2026-11-28): WaveSpeed with Seedance on for Shot,
        // Seedream for the image modes and Hunyuan Custom that needs setting up; fal with Kling. MAGI-2 is left to add,
        // so the browser shot shows the common path (search "magi" → select → Add model).
        var wave: String?, fal: String?
        if let api = store.providersAPI {
            let have = (try? await api.providers().providers) ?? []
            wave = have.first { $0.kind == "wavespeed" }?.id
            fal = have.first { $0.kind == "fal" }?.id
            if wave == nil, let p = try? await api.addProvider(kind: "wavespeed", apiKey: "ws_demo_key_0000_9c1e", label: nil) {
                wave = p.id
                _ = try? await api.addProviderModel(p.id, ref: "bytedance/seedance-v1-pro-t2v-1080p", displayName: nil, uses: ["shot"], enabled: true)
                _ = try? await api.addProviderModel(p.id, ref: "bytedance/seedream-v4", displayName: nil, uses: ["photo", "outfit", "character"], enabled: true)
                _ = try? await api.addProviderModel(p.id, ref: "wavespeed-ai/hunyuan-custom-ref2v", displayName: nil, uses: nil, enabled: nil)
            }
            if fal == nil, let p = try? await api.addProvider(kind: "fal", apiKey: "fal_demo_key_0000_4f2a", label: nil) {
                fal = p.id
                _ = try? await api.addProviderModel(p.id, ref: "fal-ai/kling-video/v2.5-turbo/pro/text-to-video", displayName: nil, uses: ["shot"], enabled: true)
            }
        }
        let ps = store.providersState
        /// A provider's browser: its id kept so the search isn't reset, then the search, then the selected model.
        func browse(_ id: String?, search: String, select ref: String, uses: Set<String>) {
            guard let id else { return }
            store.openSettings(.providers)
            ps.selected = id
            ps.search = search
            ps.filter = "all"
            store.openProviderBrowser(id)
            ps.selectedRef = ref
            ps.pendingUses = uses
        }
        let wavespeedSeedance = { ps.customs.first { $0.ref == "bytedance/seedance-v1-pro-t2v-1080p" }?.id }
        let shots: [(String, @MainActor () -> Void)] = [
            ("account", { store.openSettings(.account) }),
            ("studio", { store.openSettings(.studio) }),
            ("studio_prompts", { store.openSettings(.studio); store.settingsPrompts = true }),
            ("members", { store.openSettings(.members) }),
            // Per-vendor money (2026-12-08): the owner's Balances, a member's (review-only flag: demo signs in as the
            // owner), and a member's credit by vendor drawn in place (a popover in the app).
            ("balances", { store.openSettings(.balances) }),
            ("balances_member", { state.overlay = "balances_member"; store.openSettings(.balances) }),
            ("members_vendors", { state.overlay = "member_vendors"; store.openSettings(.members) }),
            ("spending", { store.openSettings(.spending) }),
            ("spending_models", { store.openSettings(.spending); state.scrollTo = "settings.models" }),
            ("providers", { store.openSettings(.providers) }),
            ("providers_model", { store.openSettings(.providers); store.selectCustomModel(wavespeedSeedance()) }),
            ("providers_browse", { browse(wave, search: "magi", select: "sand-ai/magi-2/video-to-video", uses: ["swap"]) }),
            // Bundle 49: an added model's own controls in its provider's browser (on; needs setup; off with no price).
            ("providers_browse_added", { browse(wave, search: "seedance", select: "bytedance/seedance-v1-pro-t2v-1080p", uses: []) }),
            ("providers_browse_added_setup", { browse(wave, search: "hunyuan", select: "wavespeed-ai/hunyuan-custom-ref2v", uses: []) }),
            ("providers_browse_added_no_price", { state.overlay = "added_no_price"
                browse(wave, search: "seedance", select: "bytedance/seedance-v1-pro-t2v-1080p", uses: []) }),
            ("providers_browse_all", { browse(wave, search: "", select: "google/veo3.1", uses: ["shot"]) }),
            ("providers_add", { store.openSettings(.providers); store.openProviderForm() }),
            ("providers_add_key", { store.openSettings(.providers); store.openProviderForm(); store.pickProviderKind("wavespeed") }),
            ("providers_empty", { state.overlay = "providers_empty"; store.openSettings(.providers) }),
            ("providers_refused", { state.overlay = "providers_refused"; store.openSettings(.providers) }),
            ("providers_catalog_error", { state.overlay = "providers_catalog_error"; browse(fal, search: "", select: "", uses: []) }),
            ("apps", { store.openSettings(.apps) }),
            ("advanced", { store.openSettings(.advanced) }),
        ]
        for theme in [ThemeID.c, .a, .b, .d] {
            store.themeID = theme
            try? await Task.sleep(for: .seconds(1))
            store.openSettings(.account)
            try? await Task.sleep(for: .seconds(2))
            for (name, show) in shots {
                NSLog("[snapshot] settings %@ %@", name, theme.rawValue)
                state.scrollTo = nil
                state.overlay = nil
                store.closeProviderForm()
                store.closeProviderBrowser()
                store.selectCustomModel(nil)
                ps.search = ""
                store.settingsPrompts = false
                show()
                try? await Task.sleep(for: .seconds(1.2))
                capture(dir.appendingPathComponent("mac_settings_\(theme.rawValue)_\(name).png"))
            }
        }
        store.closeProviderForm()
        store.closeProviderBrowser()
        store.selectCustomModel(nil)
        state.overlay = nil
        store.settingsPrompts = false
        state.scrollTo = nil
        store.themeID = .a
    }
}
