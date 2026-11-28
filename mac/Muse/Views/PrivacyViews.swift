import MuseCore
import SwiftUI

// Member privacy (owner 2026-11-28; AppStore+Privacy.swift): Mine / Everyone on the owner's lists, the maker's name on
// someone else's item, and the two checklists that hand models over (a member's models; a model's people).

/// "Mine | Everyone" on Library, Queue, the Suite feed and Posts. Owner only: a member never sees it.
struct OwnerScopeSeg: View {
    @Environment(AppStore.self) private var store
    var screen: OwnerScope.Screen

    var body: some View {
        if store.isOwner {
            RSeg(OwnerScope.allCases.map { ($0, $0.label) },
                 selection: Binding(get: { store.ownerScope(screen) }, set: { store.setOwnerScope($0, for: screen) }))
                .fixedSize()
                .help("Show your own work, or everyone's in the studio")
        }
    }
}

/// "Made by maya": quiet, under an item someone else made (Everyone only).
struct MakerLine: View {
    @Environment(\.theme) private var t
    var text: String?

    var body: some View {
        if let text { Text(text).scaled(t.scale.caption, t.roles.ink2).lineLimit(1) }
    }
}

/// One row of a hand-over checklist: a thumbnail or initial, a name, a tick.
private struct PickRow: View {
    @Environment(\.theme) private var t
    var cover: ImageRef?
    var initial: String
    var name: String
    var detail: String?
    var on: Bool
    var toggle: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: toggle) {
            HStack(spacing: Space.s3) {
                Group {
                    if let cover { MuseImage(ref: cover) } else {
                        t.roles.field.overlay(Text(initial).font(t.scale.caption.font.weight(.medium)).foregroundStyle(t.roles.ink2))
                    }
                }
                .frame(width: 32, height: 32).clipShape(Circle())
                VStack(alignment: .leading, spacing: 0) {
                    Text(name).scaled(t.scale.body, t.roles.ink).lineLimit(1)
                    if let detail { Text(detail).scaled(t.scale.caption, t.roles.ink2).lineLimit(1) }
                }
                Spacer(minLength: Space.s2)
                Ph(on ? "check-square" : "square", 18).foregroundStyle(on ? t.roles.accent : t.roles.ink2)
            }
            .padding(.horizontal, Space.s2).padding(.vertical, Space.s1)
            .background(RoundedRectangle(cornerRadius: t.radii.control).fill(hover ? t.roles.field.opacity(0.6) : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .accessibilityLabel(name)
        .accessibilityValue(on ? "On" : "Off")
    }
}

/// Members → Assign models: the studio's models, ticked for the ones this member can use.
struct AssignModelsSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.theme) private var t
    var memberId: String
    var done: () -> Void

    var body: some View {
        let member = store.members.first { $0.id == memberId }
        let ids = Set(member?.assignedModels.map(\.id) ?? [])
        let list = store.models.filter { !$0.isDraft && !$0.archived }
        VStack(alignment: .leading, spacing: Space.s3) {
            Text(PrivacyText.assignedTitle(member?.shortName ?? "they")).scaled(t.scale.body, t.roles.ink)
                .fixedSize(horizontal: false, vertical: true)
            if list.isEmpty {
                Text("The studio has no models yet.").scaled(t.scale.caption, t.roles.ink2)
            } else {
                ScrollView {
                    VStack(spacing: 2) {
                        ForEach(list) { m in
                            PickRow(cover: m.cover, initial: m.initial, name: m.name, detail: nil, on: ids.contains(m.id)) {
                                if let member { store.setMemberModel(member, modelId: m.id, on: !ids.contains(m.id)) }
                            }
                        }
                    }
                }
                .frame(maxHeight: 320)
            }
            HStack {
                Spacer()
                RButton("Done", kind: .action, small: true, action: done)
            }
        }
        .padding(Space.s4)
        .frame(width: 340)
    }
}

/// A model's page → Share…: the studio's members, ticked for the ones who can use it.
struct ShareModelSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.theme) private var t
    var modelId: String
    var done: () -> Void

    var body: some View {
        let model = store.models.first { $0.id == modelId }
        let ids = Set(model?.memberIds ?? [])
        let people = store.members.filter { !$0.isOwner && !$0.disabled }
        VStack(alignment: .leading, spacing: Space.s3) {
            Text("Who can use \(model?.shortName ?? "this model")").scaled(t.scale.body, t.roles.ink)
            Text("They see only their own takes.").scaled(t.scale.caption, t.roles.ink2)
            if people.isEmpty {
                Text("No members yet · invite someone in Settings → Members.").scaled(t.scale.caption, t.roles.ink2)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                ScrollView {
                    VStack(spacing: 2) {
                        ForEach(people) { p in
                            PickRow(cover: nil, initial: String(p.shortName.prefix(1)).uppercased(), name: p.shortName, detail: p.email,
                                    on: ids.contains(p.id)) {
                                if let model { store.setModelShared(model, userId: p.id, on: !ids.contains(p.id)) }
                            }
                        }
                    }
                }
                .frame(maxHeight: 320)
            }
            HStack {
                Spacer()
                RButton("Done", kind: .action, small: true, action: done)
            }
        }
        .padding(Space.s4)
        .frame(width: 340)
        .task { store.loadMembers() }
    }
}

/// The model page's "Shared with maya, theo · Share…" line (owner), and "Made by maya" when a member made it.
struct ModelSharingLine: View {
    @Environment(AppStore.self) private var store
    @Environment(\.theme) private var t
    var model: MuseModel
    @State private var open = false

    var body: some View {
        if store.isOwner {
            let inline = SnapshotRunner.state.overlay == "share_model"
            VStack(alignment: .leading, spacing: Space.s2) {
                HStack(spacing: Space.s2) {
                    Ph("users", 13).foregroundStyle(t.roles.ink2)
                    Text("Shared with \(store.sharedWithLine(model))").scaled(t.scale.caption, t.roles.ink2).lineLimit(1)
                    LinkText(text: "Share…") { open = true }
                        .popover(isPresented: $open, arrowEdge: .bottom) { ShareModelSheet(modelId: model.id) { open = false } }
                    if let by = store.modelMadeBy(model) {
                        Text("·").scaled(t.scale.caption, t.roles.ink2)
                        Text(by).scaled(t.scale.caption, t.roles.ink2).lineLimit(1)
                    }
                }
                // Review mode: a popover is its own window, so the checklist is drawn in place.
                if inline && SnapshotRunner.dir != nil {
                    ShareModelSheet(modelId: model.id) {}
                        .background(RoundedRectangle(cornerRadius: t.radii.container).fill(t.roles.raised))
                        .overlay(RoundedRectangle(cornerRadius: t.radii.container).stroke(t.roles.hairline))
                }
            }
            .task { store.loadMembers() }
        }
    }
}
