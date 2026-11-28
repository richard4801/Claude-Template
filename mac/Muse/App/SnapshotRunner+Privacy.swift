import AppKit
import MuseCore
import SwiftUI

// Member privacy (owner 2026-11-28): Members with their models, the Assign models checklist, a model's Shared with and
// its Share checklist, Mine / Everyone on Library and Queue, and a member's Models with nothing handed to them, at
// 1280 × 800 in two themes (`mac_privacy_<theme>_<name>.png`). The checklists are popovers (their own windows), so
// review mode draws them in place.
extension SnapshotRunner {
    static func privacyShots(_ store: AppStore, dir: URL) async {
        guard let w = mainWindow else { return }
        let full = w.frame
        w.setFrame(NSRect(x: full.minX, y: full.maxY - 800, width: 1280, height: 800), display: true)
        defer { w.setFrame(full, display: true) }
        state.overlay = nil
        store.go(.home)
        store.loadMembers(force: true)
        try? await Task.sleep(for: .seconds(2))
        // Demo hand-over: the first member gets two models, the second the first model too.
        let people = store.members.filter { !$0.isOwner }
        let ready = store.models.filter { !$0.isDraft }
        if let a = people.first {
            for m in ready.prefix(2) where !a.assignedModels.contains(where: { $0.id == m.id }) { store.setMemberModel(a, modelId: m.id, on: true) }
        }
        if people.count > 1, let m = ready.first, !(store.models.first { $0.id == m.id }?.memberIds.contains(people[1].id) ?? false) {
            store.setModelShared(m, userId: people[1].id, on: true)
        }
        try? await Task.sleep(for: .seconds(1))
        let modelId = ready.first?.id ?? SampleData.demo
        let shots: [(String, @MainActor () -> Void)] = [
            ("members", { store.openSettings(.members) }),
            ("members_assign", { state.overlay = "assign_models"; store.openSettings(.members) }),
            ("model_shared", { store.openProfile(modelId) }),
            ("model_share_sheet", { state.overlay = "share_model"; store.openProfile(modelId) }),
            ("library_mine", { store.setOwnerScope(.mine, for: .library); store.go(.gallery) }),
            ("library_everyone", { store.setOwnerScope(.all, for: .library); store.go(.gallery) }),
            ("queue_everyone", { store.setOwnerScope(.all, for: .queue); store.go(.queue) }),
            ("member_no_models", { state.overlay = "member_no_models"; store.go(.models) }),
        ]
        for theme in [ThemeID.c, .a] {
            store.themeID = theme
            try? await Task.sleep(for: .seconds(1))
            for (name, show) in shots {
                NSLog("[snapshot] privacy %@ %@", name, theme.rawValue)
                state.overlay = nil
                show()
                try? await Task.sleep(for: .seconds(1.5))
                capture(dir.appendingPathComponent("mac_privacy_\(theme.rawValue)_\(name).png"))
            }
        }
        state.overlay = nil
        for s in [OwnerScope.Screen.library, .queue] { store.setOwnerScope(.mine, for: s) }
        store.themeID = .a
        store.go(.home)
    }
}
