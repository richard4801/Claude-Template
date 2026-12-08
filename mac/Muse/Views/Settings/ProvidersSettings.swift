import AppKit
import MuseCore
import SwiftUI

/// Settings → Providers (owner 2026-11-28: "Adding a new provider should be easy, with few clicks; pick a model I want and
/// add it to whichever mode I want, like Swap"). Three places, grouped by space:
/// - Providers: one row per connected provider; Add provider opens a two-step sheet (pick the provider, paste the key).
/// - A provider's model browser: search and Image / Video, the live list, and an inspector beside it with the model's
///   price, availability and Use for; Add model adds it with those uses and switches it on in one call.
/// - Your models: the added models by provider, each with its switch and its uses; the same inspector edits them.
struct ProvidersSettings: View {
    @Environment(AppStore.self) private var store
    @Environment(\.theme) private var t

    var body: some View {
        let s = store.providersState
        VStack(alignment: .leading, spacing: 0) {
            if !s.keysReady {
                InlineNotice("Provider keys aren't set up on the server yet. Adding a key works once they are.", tone: .caution)
                    .padding(.bottom, Space.s4)
            }
            if let e = s.loadError {
                ErrorState("Providers didn't load", e, actionTitle: "Try again") { Task { await store.loadProviders() } }
            } else if !s.loaded {
                SkeletonRows(count: 3, thumb: false)
            } else if s.browsing, let p = s.accounts.first(where: { $0.id == s.selected }) {
                ProviderBrowser(account: p)
            } else {
                ProvidersHome()
            }
        }
        .task { await store.loadProviders() }
        // The add sheet. Review shots draw it on the page (a sheet is its own window, which the capture misses).
        .sheet(isPresented: Binding(get: { s.adding && SnapshotRunner.dir == nil }, set: { if !$0 { store.closeProviderForm() } })) {
            AddProviderSheet().environment(store).environment(\.theme, t)
        }
        .overlay(alignment: .top) {
            if s.adding && SnapshotRunner.dir != nil {
                AddProviderSheet()
                    .background(RoundedRectangle(cornerRadius: t.radii.container, style: .continuous).fill(t.roles.canvas))
                    .overlay(RoundedRectangle(cornerRadius: t.radii.container, style: .continuous).strokeBorder(t.roles.hairline, lineWidth: 1))
                    .shadow(color: .black.opacity(0.18), radius: 24, y: 8)
                    .padding(.top, Space.s4)
            }
        }
    }
}

// MARK: Providers and Your models

/// The page: the connected providers, then the models added from them.
struct ProvidersHome: View {
    @Environment(AppStore.self) private var store
    @Environment(\.theme) private var t
    @State private var removing: ProviderAccount?

    var body: some View {
        let s = store.providersState
        // Review shots only (SnapshotRunner): the empty state with the demo providers connected.
        if s.accounts.isEmpty || SnapshotRunner.state.overlay == "providers_empty" {
            EmptyState("No providers yet", "Connect a provider to add models from it. Each run still asks before it spends.",
                       actionTitle: "Add provider", actionKind: .action) { store.openProviderForm() }
                .disabled(!s.keysReady)
        } else {
            VStack(alignment: .leading, spacing: 0) {
                SectionTitle("Providers", top: 0) {
                    RButton("Add provider", kind: .action, small: true, off: !s.keysReady) { store.openProviderForm() }
                }
                ForEach(s.accounts) { p in ProviderRow(account: p, removing: $removing) }
                YourModels()
            }
            .confirmationDialog(removing.map { "Remove \($0.label)?" } ?? "", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
                                presenting: removing) { p in
                Button("Remove provider", role: .destructive) { store.removeProvider(p) }
                Button("Keep", role: .cancel) {}
            } message: { _ in
                Text("Its key is deleted and its models leave the AI Suite.")
            }
        }
    }
}

/// A connected provider: its name, key (last 4) and state, and how many models are added. Click to browse its models.
struct ProviderRow: View {
    @Environment(AppStore.self) private var store
    @Environment(\.theme) private var t
    var account: ProviderAccount
    @Binding var removing: ProviderAccount?
    @State private var hover = false

    var body: some View {
        let p = account
        // Review shots only: one provider shown with its key refused.
        let refused = p.status == "invalid" || (SnapshotRunner.state.overlay == "providers_refused" && p.kind == "fal")
        HStack(spacing: Space.s3) {
            Button { store.openProviderBrowser(p.id) } label: {
                HStack(spacing: Space.s3) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(p.label).scaled(t.scale.body, t.roles.ink).lineLimit(1)
                        HStack(spacing: Space.s2) {
                            Text(p.serverKey ? "Studio account" : "Key ••••\(p.keyLast4.replacingOccurrences(of: "…", with: ""))")
                            Text(refused ? "Key refused" : "OK").foregroundStyle(refused ? t.roles.danger : t.roles.ink2)
                        }
                        .scaled(t.scale.caption, t.roles.ink2)
                    }
                    Spacer(minLength: Space.s3)
                    Text(p.models.added == 1 ? "1 model" : "\(p.models.added) models").monospacedDigit().scaled(t.scale.caption, t.roles.ink2)
                    Ph("caret-right", 14).foregroundStyle(t.roles.ink2)
                }
                .padding(.horizontal, Space.s3)
                .frame(minHeight: 48)
                .background(RoundedRectangle(cornerRadius: t.radii.control, style: .continuous).fill(hover ? t.roles.field : .clear))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .onHover { hover = $0 }
            .help("Browse \(p.label) models")
            .accessibilityLabel("\(p.label), \(refused ? "key refused" : "connected"), \(p.models.added) models")
            .accessibilityHint("Opens its models")
            if refused {
                RButton("Replace key", kind: .quiet, small: true, off: !store.providersState.keysReady) { store.openProviderForm(replacing: p.id) }
            }
        }
        .contextMenu {
            Button("Browse models") { store.openProviderBrowser(p.id) }
            Button("Replace key…") { store.openProviderForm(replacing: p.id) }
            Divider()
            Button("Remove provider…", role: .destructive) { removing = p }
        }
    }
}

/// Your models: the added models by provider, each with its switch and its uses; selecting one opens its inspector.
struct YourModels: View {
    @Environment(AppStore.self) private var store
    @Environment(\.theme) private var t

    var body: some View {
        let s = store.providersState
        let withModels = s.accounts.filter { p in s.customs.contains { $0.providerId == p.id } }
        SectionTitle("Your models")
        if withModels.isEmpty {
            Text("No models added yet. Open a provider to pick one.").scaled(t.scale.caption, t.roles.ink2).padding(.vertical, Space.s2)
        } else {
            HStack(alignment: .top, spacing: Space.s6) {
                VStack(alignment: .leading, spacing: Space.s4) {
                    ForEach(withModels) { p in
                        VStack(alignment: .leading, spacing: 0) {
                            Text(p.label).scaled(t.scale.label, t.roles.ink2).padding(.bottom, Space.s1)
                            ForEach(s.customs.filter { $0.providerId == p.id }) { c in CustomModelRow(model: c, selected: s.selectedModel == c.id) }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if let id = s.selectedModel, let c = s.customs.first(where: { $0.id == id }) {
                    CustomModelInspector(model: c).frame(width: 300, alignment: .leading)
                }
            }
        }
    }
}

/// An added model: its name, its uses ("Shot, Swap") or what it still needs, and its switch.
struct CustomModelRow: View {
    @Environment(AppStore.self) private var store
    @Environment(\.theme) private var t
    var model: ProviderCustomModel
    var selected: Bool
    @State private var hover = false

    var body: some View {
        let c = model
        let modes = ProviderUse.summary(c.uses)
        HStack(spacing: Space.s3) {
            Button { store.selectCustomModel(selected ? nil : c.id) } label: {
                HStack(spacing: Space.s3) {
                    VStack(alignment: .leading, spacing: 2) {
                        // Under its provider's heading: the model's own name (the inspector shows "Name · Provider").
                        Text(c.displayName).scaled(t.scale.body, t.roles.ink).lineLimit(1)
                        Text(c.needsSetup ? "Needs setting up" : modes.isEmpty ? "Not used anywhere yet" : modes)
                            .scaled(t.scale.caption, c.needsSetup ? t.roles.caution : t.roles.ink2).lineLimit(1)
                    }
                    Spacer(minLength: Space.s3)
                    Text(ProviderText.priceLine(c.price, kind: c.kind)).monospacedDigit().scaled(t.scale.caption, t.roles.ink2)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(selected ? "Close" : "Edit \(c.shownName)")
            .accessibilityLabel("\(c.shownName), \(c.needsSetup ? "needs setting up" : modes.isEmpty ? "not used anywhere" : modes)")
            .accessibilityAddTraits(selected ? .isSelected : [])
            RSwitch(label: "Use \(c.shownName)", isOn: Binding(get: { c.enabled }, set: { store.setCustomModelEnabled(c, on: $0) }))
                .disabled(c.needsSetup && !c.enabled)
        }
        .padding(.horizontal, Space.s3)
        .frame(minHeight: 48)
        .background(RoundedRectangle(cornerRadius: t.radii.control, style: .continuous).fill(selected || hover ? t.roles.field : .clear))
        .onHover { hover = $0 }
    }
}

/// An added model's inspector: price, availability, what it still needs, Use for (saved as it's ticked), Rename, Remove.
struct CustomModelInspector: View {
    @Environment(AppStore.self) private var store
    @Environment(\.theme) private var t
    var model: ProviderCustomModel
    @State private var renaming = false
    @State private var newName = ""
    @State private var removing = false

    var body: some View {
        let c = model
        VStack(alignment: .leading, spacing: Space.s4) {
            ModelHeading(name: c.shownName, sub: c.ref, kind: c.kind, price: c.price, note: c.availabilityNote)
            // Kept near the top so they're in view in an 800 pt window (run 770).
            HStack(spacing: Space.s3) {
                RButton("Rename", kind: .quiet, small: true) { newName = c.displayName; renaming = true }
                RButton("Remove model", kind: .danger, small: true) { removing = true }
            }
            if c.needsSetup && !c.setup.isEmpty {
                VStack(alignment: .leading, spacing: Space.s1) {
                    Text("Needs setting up").scaled(t.scale.label, t.roles.caution)
                    ForEach(c.setup, id: \.self) { Text($0).scaled(t.scale.caption, t.roles.ink2).fixedSize(horizontal: false, vertical: true) }
                }
            }
            if !c.uses.isEmpty {
                UseForList(uses: c.uses, busy: false) { use, on in store.setModelUse(c, use: use, on: on) }
            }
            if let e = store.providersState.inspectorError { InlineNotice(e, tone: .caution) }
        }
        .alert("Rename model", isPresented: $renaming) {
            TextField("Name", text: $newName)
            Button("Rename") { store.renameCustomModel(c, to: newName) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The name you see in the model pickers.")
        }
        .confirmationDialog("Remove \(c.shownName)?", isPresented: $removing) {
            Button("Remove model", role: .destructive) { store.removeCustomModel(c) }
            Button("Keep", role: .cancel) {}
        } message: {
            Text("It leaves every model picker. You can add it again from its provider.")
        }
    }
}

/// Bundle 49 (owner 2026-12-08): an added model's own controls in its provider's browser, so Remove model is where the
/// owner looks. Status ("Added · on"), its switch, why it's off and Turn on, Use for, Rename, Remove, and the way to Your
/// models. WaveSpeed models that follow the source video are priced per second since prod 361f342; ones added before keep
/// their old price (or none) until removed and added again, hence Remove model in reach here.
struct AddedModelControls: View {
    @Environment(AppStore.self) private var store
    @Environment(\.theme) private var t
    var model: ProviderCustomModel
    @State private var renaming = false
    @State private var newName = ""
    @State private var removing = false

    var body: some View {
        // Review only: the switched-off-without-a-price state (models added before per-second pricing look like this).
        let c = SnapshotRunner.state.overlay == "added_no_price" ? { var x = model; x.price = nil; x.enabled = false; return x }() : model
        let s = store.providersState
        let reason = ProviderText.offReason(c)
        VStack(alignment: .leading, spacing: Space.s4) {
            HStack(spacing: Space.s3) {
                Text(ProviderText.addedStatus(c)).scaled(t.scale.label, c.enabled ? t.roles.positive : t.roles.ink2)
                Spacer(minLength: Space.s2)
                if reason == nil {
                    RSwitch(label: "Use \(c.shownName)", isOn: Binding(get: { c.enabled }, set: { store.setCustomModelEnabled(c, on: $0) }))
                }
            }
            if let reason {
                VStack(alignment: .leading, spacing: Space.s2) {
                    Text(reason).scaled(t.scale.caption, t.roles.caution).fixedSize(horizontal: false, vertical: true)
                    if c.needsSetup {
                        ForEach(c.setup, id: \.self) { Text($0).scaled(t.scale.caption, t.roles.ink2).fixedSize(horizontal: false, vertical: true) }
                    }
                    RButton(s.busy ? "Turning on…" : "Turn on", kind: .action, small: true, off: s.busy) { store.turnOnCustomModel(c) }
                }
            }
            if let e = s.inspectorError { InlineNotice(e, tone: .caution) }
            // Kept near the top so they're in view in an 800 pt window (run 770).
            HStack(spacing: Space.s3) {
                RButton("Rename", kind: .quiet, small: true) { newName = c.displayName; renaming = true }
                RButton("Remove model", kind: .danger, small: true) { removing = true }
            }
            // In view in an 800 pt window, above the list of modes (review run 48067828199).
            LinkText("In Your models") { store.showInYourModels(c) }
                .help("Back to Providers with \(c.shownName) selected")
                .padding(.top, -Space.s2)
            if !c.uses.isEmpty { UseForList(uses: c.uses, busy: false) { use, on in store.setModelUse(c, use: use, on: on) } }
        }
        .alert("Rename model", isPresented: $renaming) {
            TextField("Name", text: $newName)
            Button("Rename") { store.renameCustomModel(c, to: newName) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The name you see in the model pickers.")
        }
        .confirmationDialog("Remove \(c.shownName)?", isPresented: $removing) {
            Button("Remove model", role: .destructive) { store.removeCustomModel(c) }
            Button("Keep", role: .cancel) {}
        } message: {
            Text("It leaves every model picker. You can add it again from its provider.")
        }
    }
}

// MARK: A provider's model browser

/// Search, Image / Video, the provider's live model list, and the selected model's inspector beside it.
struct ProviderBrowser: View {
    @Environment(AppStore.self) private var store
    @Environment(\.theme) private var t
    var account: ProviderAccount
    @State private var removing = false

    var body: some View {
        let s = store.providersState
        let p = account
        VStack(alignment: .leading, spacing: 0) {
            Crumb(parent: "Providers", title: p.label) { store.closeProviderBrowser() }
            HStack(alignment: .firstTextBaseline, spacing: Space.s3) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(p.label) models").scaled(t.scale.heading, t.roles.ink).accessibilityAddTraits(.isHeader)
                    Text(p.status == "invalid" ? "\(p.label) refused this key · replace it to add models" : ProviderText.line(p))
                        .scaled(t.scale.caption, p.status == "invalid" ? t.roles.danger : t.roles.ink2)
                }
                Spacer(minLength: Space.s3)
                RButton("Replace key", kind: .plain, small: true, off: !s.keysReady) { store.openProviderForm(replacing: p.id) }
                RButton("Remove", kind: .plain, small: true) { removing = true }
            }
            .padding(.bottom, Space.s4)
            HStack(spacing: Space.s3) {
                RTextField(placeholder: "Search \(p.label) models", text: Binding(get: { s.search }, set: { s.search = $0 })) {
                    Task { await store.loadProviderModels() }
                }
                .frame(maxWidth: 320)
                .accessibilityLabel("Search models")
                RSeg([("all", "All"), ("video", "Video"), ("image", "Image")], selection: Binding(get: { s.filter }, set: { s.filter = $0 })) { _ in
                    Task { await store.loadProviderModels() }
                }
                .frame(width: 220)
            }
            .padding(.bottom, Space.s4)
            HStack(alignment: .top, spacing: Space.s6) {
                list.frame(maxWidth: .infinity, alignment: .leading)
                // The inspector only beside a list (not next to an error or an empty search).
                if !s.catalog.isEmpty && s.catalogError == nil && SnapshotRunner.state.overlay != "providers_catalog_error" {
                    CatalogInspector(provider: p).frame(width: 300, alignment: .leading)
                }
            }
        }
        .confirmationDialog("Remove \(p.label)?", isPresented: $removing) {
            Button("Remove provider", role: .destructive) { store.removeProvider(p) }
            Button("Keep", role: .cancel) {}
        } message: {
            Text("Its key is deleted and its models leave the AI Suite.")
        }
    }

    @ViewBuilder private var list: some View {
        let s = store.providersState
        if s.loadingModels && s.catalog.isEmpty {
            SkeletonRows(count: 5, thumb: false)
        } else if let e = s.catalogError ?? (SnapshotRunner.state.overlay == "providers_catalog_error" ? "Couldn't reach \(account.label) · try again" : nil) {
            ErrorState("\(account.label) models didn't load", e, actionTitle: "Retry") { Task { await store.loadProviderModels() } }
        } else if s.catalog.isEmpty {
            let q = s.search.trimmingCharacters(in: .whitespaces)
            Text(q.isEmpty ? "\(account.label) lists no models of this kind." : "No models match “\(q)”.")
                .scaled(t.scale.caption, t.roles.ink2).padding(.vertical, Space.s3)
        } else {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(s.catalog) { m in CatalogRow(model: m, selected: s.selectedRef == m.ref) }
            }
        }
    }
}

/// One of the provider's models: name and ref, Added, a quiet availability tag, the price.
struct CatalogRow: View {
    @Environment(AppStore.self) private var store
    @Environment(\.theme) private var t
    var model: ProviderCatalogModel
    var selected: Bool
    @State private var hover = false

    var body: some View {
        let m = model
        Button { store.selectCatalogModel(m) } label: {
            HStack(spacing: Space.s3) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: Space.s2) {
                        Text(m.name).scaled(t.scale.body, t.roles.ink).lineLimit(1)
                        if m.added != nil { Text("Added").scaled(t.scale.caption, t.roles.positive) }
                        if let badge = m.availabilityBadge { KindTag(text: badge).help(badge) }
                    }
                    Text(m.ref).scaled(t.scale.caption, t.roles.ink2).lineLimit(1).truncationMode(.middle)
                }
                Spacer(minLength: Space.s3)
                Text(ProviderText.priceLine(m.price, kind: m.kind)).monospacedDigit().scaled(t.scale.caption, t.roles.ink2).fixedSize()
            }
            .padding(.horizontal, Space.s3)
            .frame(minHeight: 48)
            .background(RoundedRectangle(cornerRadius: t.radii.control, style: .continuous).fill(selected || hover ? t.roles.field : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .accessibilityLabel("\(m.name)\(m.added != nil ? ", added" : "")\(m.availabilityBadge.map { ", \($0)" } ?? ""), \(ProviderText.priceLine(m.price, kind: m.kind))")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// The browser's inspector: the selected model's description, price and availability, Use for, and Add model. A model
/// already added edits its uses here too.
struct CatalogInspector: View {
    @Environment(AppStore.self) private var store
    @Environment(\.theme) private var t
    var provider: ProviderAccount

    var body: some View {
        let s = store.providersState
        if let ref = s.selectedRef, let m = s.catalog.first(where: { $0.ref == ref }) {
            let added = store.customModel(for: m)
            VStack(alignment: .leading, spacing: Space.s4) {
                ModelHeading(name: m.name, sub: m.ref, kind: m.kind, price: m.price, note: m.availabilityNote)
                if let d = m.description, !d.isEmpty {
                    Text(d).scaled(t.scale.body, t.roles.ink2).lineLimit(3).fixedSize(horizontal: false, vertical: true).help(d)
                }
                if !m.ready && added == nil { // once added, its own controls say why it's off
                    Text("Needs a setting MUSE can't fill in yet (\(m.missing.joined(separator: ", "))). It's added switched off.")
                        .scaled(t.scale.caption, t.roles.caution).fixedSize(horizontal: false, vertical: true)
                }
                if let c = added {
                    AddedModelControls(model: c)
                } else {
                    // The primary, in view above the list of modes (run 770), saying what it adds: "Add for Swap".
                    let shown: [ProviderUse] = m.uses.map { (u: ProviderUse) -> ProviderUse in var x = u; x.on = s.pendingUses.contains(u.use) && u.capable; return x }
                    let modes = ProviderUse.summary(shown)
                    RButton(s.busy ? "Adding…" : modes.isEmpty ? "Add model" : "Add for \(modes)", kind: .action, off: s.busy || provider.status == "invalid") {
                        store.addCatalogModel(m)
                    }
                    .keyboardShortcut(.defaultAction)
                    .accessibilityLabel(modes.isEmpty ? "Add model" : "Add model for \(modes)")
                    if let e = s.inspectorError { InlineNotice(e, tone: .caution) }
                    if !m.uses.isEmpty {
                        UseForList(uses: shown, busy: s.busy) { use, on in
                            if on { s.pendingUses.insert(use) } else { s.pendingUses.remove(use) }
                        }
                    }
                }
            }
        } else {
            Text("Select a model to see what it can do and add it.")
                .scaled(t.scale.caption, t.roles.ink2).fixedSize(horizontal: false, vertical: true)
                .padding(.top, Space.s3)
        }
    }
}

/// A model's name, its ref, its Image / Video tag, its price and, when it isn't simply available, why.
struct ModelHeading: View {
    @Environment(\.theme) private var t
    var name: String
    var sub: String
    var kind: String?
    var price: ProviderPrice?
    var note: String?

    var body: some View {
        VStack(alignment: .leading, spacing: Space.s1) {
            HStack(spacing: Space.s2) {
                Text(name).scaled(t.scale.heading, t.roles.ink).lineLimit(2)
                if let k = kind { KindTag(text: k == "image" ? "Image" : "Video") }
            }
            Text(sub).scaled(t.scale.caption, t.roles.ink2).lineLimit(1).truncationMode(.middle).textSelection(.enabled)
            let p = ProviderText.priceLine(price, kind: kind)
            if !p.isEmpty { Text(p).monospacedDigit().scaled(t.scale.body, t.roles.ink) }
            if let note { Text(note).scaled(t.scale.caption, t.roles.caution).fixedSize(horizontal: false, vertical: true) }
        }
    }
}

/// Use for: one checkbox per mode with the server's label and detail; a mode the model can't serve is off and greyed,
/// with why under it.
struct UseForList: View {
    @Environment(\.theme) private var t
    var uses: [ProviderUse]
    var busy: Bool
    var set: (String, Bool) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Space.s2) {
            Text("Use for").scaled(t.scale.label, t.roles.ink)
            Text("Choose where this model shows up. Each run still asks before it spends.")
                .scaled(t.scale.caption, t.roles.ink2).fixedSize(horizontal: false, vertical: true)
            ForEach(uses) { u in
                VStack(alignment: .leading, spacing: 2) {
                    Toggle(isOn: Binding(get: { u.on }, set: { set(u.use, $0) })) {
                        VStack(alignment: .leading, spacing: 1) {
                            Text(u.label).scaled(t.scale.body, u.capable ? t.roles.ink : t.roles.ink2)
                            if !u.detail.isEmpty {
                                Text(u.detail).scaled(t.scale.caption, t.roles.ink2).lineLimit(1).truncationMode(.tail)
                            }
                        }
                    }
                    .toggleStyle(.checkbox)
                    .disabled(!u.capable || busy)
                    .help(u.detail)
                    .accessibilityLabel("Use for \(u.label)")
                    .accessibilityHint(u.detail)
                    if !u.capable, let why = u.why {
                        Text(why).scaled(t.scale.caption, t.roles.caution).fixedSize(horizontal: false, vertical: true).padding(.leading, 20)
                    }
                }
            }
        }
    }
}

// MARK: Add provider

/// Add provider, two steps: pick the provider from a list, then paste its key (a secure field, with where to get one).
/// Replacing a key opens on the key.
struct AddProviderSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.theme) private var t
    @FocusState private var focused: Bool

    var body: some View {
        let s = store.providersState
        VStack(alignment: .leading, spacing: Space.s4) {
            if s.addStep == 1 && s.replacing == nil { pick } else { key }
        }
        .padding(Space.s6)
        .frame(width: 480, alignment: .leading)
    }

    private var pick: some View {
        let s = store.providersState
        return VStack(alignment: .leading, spacing: Space.s4) {
            VStack(alignment: .leading, spacing: Space.s1) {
                Text("Add provider").scaled(t.scale.heading, t.roles.ink)
                Text("Pick the provider your key is from.").scaled(t.scale.caption, t.roles.ink2)
            }
            VStack(alignment: .leading, spacing: 0) {
                ForEach(s.kinds) { k in KindRow(kind: k) { store.pickProviderKind(k.kind) } }
            }
            HStack {
                Spacer()
                RButton("Cancel", kind: .plain) { store.closeProviderForm() }.keyboardShortcut(.cancelAction)
            }
        }
    }

    private var key: some View {
        let s = store.providersState
        let kind = s.kinds.first { $0.kind == s.addKind }
        let label = kind?.label ?? s.addKind
        return VStack(alignment: .leading, spacing: Space.s4) {
            Text(s.replacing == nil ? "Connect \(label)" : "Replace the \(label) key").scaled(t.scale.heading, t.roles.ink)
            if s.replacing == nil, kind?.serverKey == true {
                VStack(alignment: .leading, spacing: Space.s2) {
                    Text("MUSE's server already has a \(label) account. Connect it with no key to paste.")
                        .scaled(t.scale.caption, t.roles.ink2).fixedSize(horizontal: false, vertical: true)
                    RButton(s.saving ? "Connecting…" : "Use the studio's account", kind: .quiet, off: s.saving) { store.saveProviderKey(useServerKey: true) }
                }
            }
            RField("API key", hint: kind?.keyHint) {
                SecureField("Paste the key", text: Binding(get: { s.keyText }, set: { s.keyText = $0; s.formError = nil }))
                    .textContentType(.password)
                    .focused($focused)
                    .onSubmit { store.saveProviderKey() }
                    .roleField(focused: focused)
                    .accessibilityLabel("API key")
            }
            HStack(spacing: Space.s2) {
                if let u = kind?.keyUrl, let url = URL(string: u) {
                    Link(destination: url) {
                        HStack(spacing: 4) { Text("Get a key"); Ph("arrow-square-out", 12) }
                    }
                    .font(t.scale.caption.font).foregroundStyle(t.roles.link)
                    .help(u)
                }
                Text("Saved encrypted on the server. You'll only see its last 4 characters.").scaled(t.scale.caption, t.roles.ink2)
            }
            if let e = s.formError { InlineNotice(e, tone: .caution) }
            HStack(spacing: Space.s3) {
                if s.replacing == nil {
                    RButton("Back", kind: .plain) { s.addStep = 1; s.formError = nil; s.keyText = "" }
                }
                Spacer()
                RButton("Cancel", kind: .plain) { store.closeProviderForm() }.keyboardShortcut(.cancelAction)
                RButton(s.saving ? "Checking the key…" : s.replacing == nil ? "Connect" : "Save key", kind: .action, off: s.saving || !s.keysReady) {
                    store.saveProviderKey()
                }
                .keyboardShortcut(.defaultAction)
            }
        }
        .onAppear { focused = true }
        .onDisappear { s.keyText = "" }
    }
}

/// A provider in the add sheet's list: its name and where its models and prices come from.
struct KindRow: View {
    @Environment(\.theme) private var t
    var kind: ProviderKind
    var action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: Space.s3) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(kind.label).scaled(t.scale.body, t.roles.ink)
                    if !kind.sourceLine.isEmpty { Text(kind.sourceLine).scaled(t.scale.caption, t.roles.ink2) }
                }
                Spacer(minLength: Space.s3)
                Ph("caret-right", 14).foregroundStyle(t.roles.ink2)
            }
            .padding(.horizontal, Space.s3)
            .frame(minHeight: 44)
            .background(RoundedRectangle(cornerRadius: t.radii.control, style: .continuous).fill(hover ? t.roles.field : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .accessibilityLabel(kind.label)
        .accessibilityHint("Next: paste its key")
    }
}

/// An information-bearing tag (Image / Video): caption text in a hairline outline at the chip radius.
struct KindTag: View {
    @Environment(\.theme) private var t
    var text: String

    var body: some View {
        Text(text).scaled(t.scale.caption, t.roles.ink2)
            .padding(.horizontal, 6)
            .padding(.vertical, 1)
            .overlay(RoundedRectangle(cornerRadius: t.radii.chip, style: .continuous).strokeBorder(t.roles.hairline, lineWidth: 1))
    }
}

/// AI & spending → Default models (owner): one row per purpose, Auto or a model. Each screen's Model pill starts there.
struct DefaultModelsSettings: View {
    @Environment(AppStore.self) private var store
    @Environment(\.theme) private var t

    var body: some View {
        let catalog = store.engineChoice.catalog
        SectionTitle("Default models").id("settings.models")
        Text("What \u{201C}Auto\u{201D} uses for each kind of work. Anyone in the studio can still pick another model each time.")
            .scaled(t.scale.caption, t.roles.ink2).fixedSize(horizontal: false, vertical: true).padding(.bottom, Space.s2)
        if let catalog {
            ForEach(EnginePurpose.allCases) { p in
                let info = catalog.purpose(p)
                let engines = catalog.engines(for: p)
                if !engines.isEmpty {
                    SettingRow(info?.label ?? p.fallbackLabel) {
                        Menu {
                            Button("Auto: MUSE picks") { store.setEngineDefault(p, model: nil) }
                            Divider()
                            ForEach(engines, id: \.model) { e in
                                Button(e.name) { store.setEngineDefault(p, model: e.model) }
                            }
                        } label: {
                            Text(info?.studioDefault.flatMap { id in engines.first { $0.model == id }?.name } ?? "Auto: MUSE picks")
                                .scaled(t.scale.body, info?.studioDefault == nil ? t.roles.ink2 : t.roles.ink)
                        }
                        .menuStyle(.borderlessButton)
                        .fixedSize()
                        .accessibilityLabel("Default model for \((info?.label ?? p.fallbackLabel).lowercased())")
                    }
                }
            }
        } else if let e = store.engineChoice.error {
            InlineNotice(e, tone: .caution)
        } else {
            SkeletonRows(count: 4, thumb: false)
        }
    }
}

/// 4c (owner, 2026-11-11): what members see of the studio's models. "Show provider names to members" (on for now, while
/// the studio settles on a provider) and a "Hide from members" switch on every video and image model. Members see every
/// model that isn't hidden and pick it themselves; keys, costs and the switches stay the owner's.
struct MemberModelsSettings: View {
    @Environment(AppStore.self) private var store
    @Environment(\.theme) private var t
    @State private var view: EngineMembers?
    @State private var error: String?
    @State private var saving = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) { rows }
            .task { await load() }
    }

    @ViewBuilder private var rows: some View {
        SectionTitle("What members see").id("settings.members.models")
        Text("Members can pick any model below that isn't hidden. Keys, costs and these switches stay yours.")
            .scaled(t.scale.caption, t.roles.ink2).fixedSize(horizontal: false, vertical: true).padding(.bottom, Space.s2)
        if let v = view {
            SettingRow("Show provider names to members", hint: "Members see \u{201C}Kling 4.0 · Replicate\u{201D} instead of just the model") {
                RSwitch(label: "Show provider names to members", isOn: Binding(get: { v.showProviderNames }, set: { on in save(showProviderNames: on, hidden: [:]) }))
            }
            ForEach(v.models) { m in
                SettingRow(m.shownName, hint: m.kind == "image" ? "Image" : "Video") {
                    RSwitch(label: "Hide \(m.shownName) from members", isOn: Binding(get: { !m.members }, set: { hide in save(showProviderNames: nil, hidden: [m.model: hide]) }))
                }
            }
            Text("The switch hides a model from members. You always see every model.")
                .scaled(t.scale.caption, t.roles.ink2).padding(.top, Space.s1)
        } else if let error {
            Text(error).scaled(t.scale.caption, t.roles.ink2)
        } else {
            SkeletonBlock(width: 220, height: 10)
        }
    }

    private func load() async {
        guard let api = store.engineChoiceAPI else { error = "Sign in to your MUSE server first."; return }
        do { view = try await api.engineMembers(); error = nil } catch {
            self.error = (error as? ApiError)?.friendlyMessage ?? error.localizedDescription
        }
    }

    private func save(showProviderNames: Bool?, hidden: [String: Bool]) {
        guard let api = store.engineChoiceAPI, !saving else { return }
        saving = true
        Task {
            defer { saving = false }
            do { view = try await api.setEngineMembers(showProviderNames: showProviderNames, hidden: hidden) } catch {
                store.showToast("Couldn't save that. \((error as? ApiError)?.friendlyMessage ?? error.localizedDescription)")
            }
        }
    }
}
