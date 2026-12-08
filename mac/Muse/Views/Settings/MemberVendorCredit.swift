import MuseCore
import SwiftUI

/// Members → a member's "Credit by vendor" (per-vendor money, owner 2026-12-08): their credit on each vendor and what's
/// unassigned, and one form to change it: add from the studio, move from or back to unassigned, take back, and a daily cap
/// on that vendor.
struct MemberVendorCredit: View {
    @Environment(AppStore.self) private var store
    @Environment(\.theme) private var t
    var memberId: String
    var done: () -> Void
    @State private var vendor = "wavespeed"
    @State private var move: Move = .add
    @State private var amount = ""
    @State private var cap = ""

    enum Move: String, CaseIterable { case add, assign, unassign, takeBack
        var label: String {
            switch self {
            case .add: return "Add"
            case .assign: return "From unassigned"
            case .unassign: return "To unassigned"
            case .takeBack: return "Take back"
            }
        }
    }

    var body: some View {
        if let m = store.members.first(where: { $0.id == memberId }) {
            let tokenUsd = store.balance.tokenUsd
            let on = m.vendors.first { $0.vendor == vendor }
            let unassigned = Double(m.unassignedTokens) * tokenUsd
            let usd = Pricing.parseDollars(amount) ?? 0
            let room = roomLeft(on: on, unassigned: unassigned)
            let over = room.map { usd > $0 + 1e-9 } ?? false
            let ok = usd >= 0.01 && !over
            VStack(alignment: .leading, spacing: Space.s4) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(m.shortName)'s credit").scaled(t.scale.heading, t.roles.ink)
                    Text("\(Pricing.money(m.usd)) in all · \(Pricing.money(unassigned)) unassigned").monospacedDigit().scaled(t.scale.caption, t.roles.ink2)
                    if unassigned > 0.004 {
                        Text("Unassigned credit isn't spendable until you move it onto a vendor (From unassigned).")
                            .scaled(t.scale.caption, t.roles.ink2).fixedSize(horizontal: false, vertical: true)
                    }
                }
                VStack(spacing: 0) {
                    ForEach(m.vendors) { v in vendorRow(v, selected: v.vendor == vendor) }
                    if m.vendors.isEmpty {
                        Text("No credit on a vendor yet, so they can't run anything.").scaled(t.scale.caption, t.roles.ink2)
                            .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, Space.s2)
                    }
                }
                Divider()
                // One vendor at a time: pick it, then what to do.
                HStack(spacing: Space.s3) {
                    Text("Vendor").scaled(t.scale.label, t.roles.ink)
                    Picker("Vendor", selection: $vendor) {
                        ForEach(VendorText.ids, id: \.self) { Text(VendorText.name($0)).tag($0) }
                    }
                    .labelsHidden().fixedSize()
                    Spacer(minLength: 0)
                    Text(Pricing.money(on?.usd ?? 0) + " now").monospacedDigit().scaled(t.scale.caption, t.roles.ink2)
                }
                RSeg(Move.allCases.map { ($0, $0.label) }, selection: $move)
                HStack(spacing: Space.s2) {
                    DollarField(placeholder: "5.00", text: $amount, width: 120) { if ok { submit(m, usd) } }
                    RButton(buttonTitle(usd), kind: move == .takeBack ? .danger : .action, small: true, off: !ok) { if ok { submit(m, usd) } }
                    Spacer(minLength: 0)
                }
                Text(over ? "That's more than the \(Pricing.money(room ?? 0)) \(roomWord)." : hint(room))
                    .scaled(t.scale.caption, over ? t.roles.danger : t.roles.ink2).fixedSize(horizontal: false, vertical: true)
                HStack(spacing: Space.s2) {
                    Text("Daily cap on \(VendorText.name(vendor))").scaled(t.scale.label, t.roles.ink)
                    Spacer(minLength: 0)
                    DollarField(placeholder: on?.capPerDayUsd.map { String(format: "%.2f", $0) } ?? "None", text: $cap, width: 90) { saveCap(m) }
                    RButton("Save", kind: .quiet, small: true) { saveCap(m) }
                    if on?.capPerDayUsd != nil { RButton("Clear", kind: .plain, small: true) { store.setVendorCap(m, vendor: vendor, usd: nil) } }
                }
                HStack {
                    Spacer()
                    RButton("Done", kind: .quiet, small: true, action: done)
                }
            }
            .padding(Space.s4)
            .frame(maxWidth: 560, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .leading)
            .onAppear { if let first = m.vendors.first { vendor = first.vendor } }
        }
    }

    /// The most this move can take, in dollars (nil = unknown).
    private func roomLeft(on: MemberVendor?, unassigned: Double) -> Double? {
        switch move {
        case .add: return store.wallet?.availableToSend ?? store.balance.availableToSend
        case .assign: return unassigned
        case .unassign, .takeBack: return on?.usd ?? 0
        }
    }

    private var roomWord: String {
        switch move {
        case .add: return "the studio can send"
        case .assign: return "they have unassigned"
        case .unassign, .takeBack: return "they have on \(VendorText.name(vendor))"
        }
    }

    private func hint(_ room: Double?) -> String {
        let r = room.map(Pricing.money) ?? "—"
        switch move {
        case .add: return "From the studio's balance onto \(VendorText.name(vendor)) · \(r) can be sent"
        case .assign: return "Moves unassigned credit onto \(VendorText.name(vendor)) · \(r) unassigned"
        case .unassign: return "Moves \(VendorText.name(vendor)) credit back to unassigned · \(r) on it"
        case .takeBack: return "Back to the studio's balance · \(r) on \(VendorText.name(vendor))"
        }
    }

    private func buttonTitle(_ usd: Double) -> String {
        let a = usd > 0 ? " " + Pricing.money(usd) : ""
        switch move {
        case .add: return "Add\(a)"
        case .assign, .unassign: return "Move\(a)"
        case .takeBack: return "Take back\(a)"
        }
    }

    private func submit(_ m: Member, _ usd: Double) {
        switch move {
        case .add: store.sendCredit(to: m, usd: usd, note: "", vendor: vendor)
        case .assign: store.assignVendorCredit(m, vendor: vendor, usd: usd)
        case .unassign: store.assignVendorCredit(m, vendor: vendor, usd: -usd)
        case .takeBack: store.takeBackCredit(from: m, usd: usd, note: "", vendor: vendor)
        }
        amount = ""
    }

    private func saveCap(_ m: Member) {
        let trimmed = cap.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty { return }
        guard let v = Pricing.parseDollars(trimmed) else { store.showToast("Enter a daily cap like 2.00"); return }
        store.setVendorCap(m, vendor: vendor, usd: v)
        cap = ""
    }

    private func vendorRow(_ v: MemberVendor, selected: Bool) -> some View {
        let tokenUsd = store.balance.tokenUsd
        return Button { vendor = v.vendor } label: {
            HStack(spacing: Space.s3) {
                Text(v.name).scaled(t.scale.body, t.roles.ink).frame(maxWidth: .infinity, alignment: .leading)
                if v.heldTokens > 0 {
                    Text("\(Pricing.money(Double(v.heldTokens) * tokenUsd)) held").monospacedDigit().scaled(t.scale.caption, t.roles.ink2)
                }
                Text(v.capPerDayUsd.map { "\(Pricing.money($0))/day" } ?? "No cap").monospacedDigit().scaled(t.scale.caption, t.roles.ink2).frame(width: 80, alignment: .trailing)
                Text(Pricing.money(v.usd)).monospacedDigit().scaled(t.scale.body, t.roles.ink).frame(width: 70, alignment: .trailing)
            }
            .padding(.horizontal, Space.s2).frame(minHeight: 34)
            .background(RoundedRectangle(cornerRadius: t.radii.control).fill(selected ? t.roles.field : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(v.name), \(Pricing.money(v.usd))")
    }
}
