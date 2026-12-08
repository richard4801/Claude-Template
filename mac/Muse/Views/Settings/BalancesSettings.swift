import MuseCore
import SwiftUI

/// Settings → Balances (per-vendor money, owner 2026-12-08; plans/api.md "Per-vendor money and members' Claude").
/// The owner sees each vendor account: its live balance (or why it can't be read), what members hold on it, what's left
/// and this month's spend (estimated part marked). A member sees their credit per vendor, unassigned credit and a total.
/// Both get the history (a member's own only).
struct BalancesSettings: View {
    @Environment(AppStore.self) private var store
    @Environment(\.theme) private var t
    @State private var settled = false

    /// Review only: the member's view while demo mode is signed in as the owner.
    private var view: BalancesView? {
        SnapshotRunner.state.overlay == "balances_member" ? .member(FakeMuseAPI.demoMemberBalances()) : store.balancesView
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            switch view {
            case .owner(let o)?: OwnerBalancesView(balances: o)
            case .member(let m)?: MemberBalancesView(balances: m)
            case nil:
                if let e = store.balancesError, settled {
                    ErrorState("Balances didn't load", e, actionTitle: "Try again") { Task { await store.loadBalances(fresh: true) } }
                } else {
                    FigureSkeleton(count: 3)
                    SkeletonRows(count: 4, thumb: false).padding(.top, Space.s5)
                }
            }
            if view != nil { BalanceHistoryList(items: store.balanceHistory, mine: !store.isOwner || SnapshotRunner.state.overlay == "balances_member") }
        }
        .task {
            if SnapshotRunner.state.overlay != "balances_member" { await store.loadBalances() }
            settled = true
        }
    }
}

// MARK: Owner

private struct OwnerBalancesView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.theme) private var t
    var balances: OwnerBalances
    @State private var refreshing = false

    var body: some View {
        let o = balances
        let given = o.vendors.reduce(0) { $0 + $1.allocatedUsd }
        VStack(alignment: .leading, spacing: 0) {
            FigureRow(figures: [
                ("On your vendors", Pricing.money(o.total.usd), VendorText.ownerTotalHelp(o.total) ?? "Read live from each vendor"),
                ("Given to members", Pricing.money(given), "On vendors"),
                ("Members' unassigned", Pricing.money(o.membersUnassignedUsd), "Not spendable until you assign it · Members → By vendor"),
            ])
            SectionTitle("Vendors") {
                RButton(refreshing ? "Checking…" : "Check again", kind: .plain, small: true, off: refreshing) {
                    refreshing = true
                    Task { await store.loadBalances(fresh: true); refreshing = false }
                }
                .help("Read the balances from the vendors now (they're kept for a minute)")
            }
            HStack(spacing: Space.s4) {
                Text("Vendor").frame(width: 130, alignment: .leading)
                Text("Balance").frame(maxWidth: .infinity, alignment: .leading)
                Text("Members").frame(width: 90, alignment: .trailing)
                Text("Not given").frame(width: 90, alignment: .trailing)
                Text("This month").frame(width: 110, alignment: .trailing)
            }
            .scaled(t.scale.caption, t.roles.ink2)
            .padding(.horizontal, Space.s3)
            .padding(.bottom, Space.s2)
            ForEach(o.vendors) { v in OwnerVendorRow(vendor: v) }
            Text("Members' credit on a vendor can't be more than that vendor's balance. Estimated is MUSE's quote where the vendor doesn't report what a run cost.")
                .scaled(t.scale.caption, t.roles.ink2).fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: 620, alignment: .leading)
                .padding(.top, Space.s4)
        }
    }
}

private struct OwnerVendorRow: View {
    @Environment(\.theme) private var t
    var vendor: VendorBalance

    var body: some View {
        let v = vendor
        HStack(alignment: .firstTextBaseline, spacing: Space.s4) {
            Text(v.name).scaled(t.scale.body, t.roles.ink).lineLimit(1).frame(width: 130, alignment: .leading)
            Group {
                if let b = v.balanceUsd {
                    HStack(spacing: Space.s2) {
                        Text(Pricing.money(b)).monospacedDigit().scaled(t.scale.body, t.roles.ink)
                        if v.source == "simulated" { StateTag("Demo") }
                    }
                } else {
                    Text(VendorText.balanceLine(v)).scaled(t.scale.caption, t.roles.ink2).fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Text(v.allocatedUsd > 0 ? Pricing.money(v.allocatedUsd) : "—").monospacedDigit().scaled(t.scale.body, t.roles.ink)
                .frame(width: 90, alignment: .trailing)
            Text(v.unallocatedUsd.map(Pricing.money) ?? "—").monospacedDigit().scaled(t.scale.body, t.roles.ink)
                .frame(width: 90, alignment: .trailing)
            VStack(alignment: .trailing, spacing: 1) {
                Text(Pricing.money(v.spentMonthUsd)).monospacedDigit().scaled(t.scale.body, t.roles.ink)
                if v.estimatedMonthUsd > 0.004 {
                    Text("\(Pricing.money(v.estimatedMonthUsd)) estimated").monospacedDigit().scaled(t.scale.caption, t.roles.ink2).lineLimit(1)
                }
            }
            .frame(width: 110, alignment: .trailing)
        }
        .padding(.horizontal, Space.s3)
        .padding(.vertical, Space.s3)
        .overlay(alignment: .bottom) { Rectangle().fill(t.roles.hairline).frame(height: 1) }
        .accessibilityElement(children: .combine)
    }
}

// MARK: Member

private struct MemberBalancesView: View {
    @Environment(\.theme) private var t
    var balances: MemberBalances

    var body: some View {
        let m = balances
        VStack(alignment: .leading, spacing: 0) {
            // Strict per-vendor credit (owner 2026-12-08): only vendor credit is spendable; unassigned is one quiet line.
            FigureRow(figures: [("Left to spend", Pricing.money(VendorText.spendable(m)), "Across your vendors")])
            SectionTitle("Your credit")
            HStack(spacing: Space.s4) {
                Text("Vendor").frame(maxWidth: .infinity, alignment: .leading)
                Text("Loaded").frame(width: 80, alignment: .trailing)
                Text("Spent").frame(width: 80, alignment: .trailing)
                Text("Held").frame(width: 70, alignment: .trailing)
                Text("Left").frame(width: 80, alignment: .trailing)
                Text("Today").frame(width: 120, alignment: .trailing)
            }
            .scaled(t.scale.caption, t.roles.ink2)
            .padding(.horizontal, Space.s3)
            .padding(.bottom, Space.s2)
            if m.vendors.isEmpty {
                Text("No credit on any vendor yet · the studio owner adds it.").scaled(t.scale.caption, t.roles.ink2).padding(.horizontal, Space.s3).padding(.vertical, Space.s2)
            }
            ForEach(m.vendors) { v in
                row(v.name, loaded: v.loadedUsd, spent: v.spentUsd, held: v.heldUsd, left: v.leftUsd,
                    today: v.capPerDayUsd.map { "\(Pricing.money(v.todayUsd)) of \(Pricing.money($0))" } ?? Pricing.money(v.todayUsd))
            }
            if m.unassigned.leftUsd > 0.004 {
                Text("\(Pricing.money(m.unassigned.leftUsd)) unassigned · \(VendorText.unassignedNote)")
                    .monospacedDigit().scaled(t.scale.caption, t.roles.ink2).fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, Space.s3).padding(.top, Space.s3)
            }
            Text("The studio owner adds credit for each vendor. A run spends only its own vendor's credit.")
                .scaled(t.scale.caption, t.roles.ink2).fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: 620, alignment: .leading)
                .padding(.top, Space.s4)
        }
    }

    private func row(_ name: String, loaded: Double?, spent: Double, held: Double, left: Double, today: String?) -> some View {
        HStack(spacing: Space.s4) {
            Text(name).scaled(t.scale.body, t.roles.ink).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
            Group {
                Text(loaded.map(Pricing.money) ?? "—").frame(width: 80, alignment: .trailing)
                Text(Pricing.money(spent)).frame(width: 80, alignment: .trailing)
                Text(held > 0.004 ? Pricing.money(held) : "—").frame(width: 70, alignment: .trailing)
            }
            .monospacedDigit().scaled(t.scale.body, t.roles.ink2)
            Text(Pricing.money(left)).monospacedDigit().scaled(t.scale.body, t.roles.ink).frame(width: 80, alignment: .trailing)
            Text(today ?? "—").monospacedDigit().scaled(t.scale.caption, t.roles.ink2).lineLimit(1).frame(width: 120, alignment: .trailing)
        }
        .padding(.horizontal, Space.s3)
        .padding(.vertical, Space.s3)
        .overlay(alignment: .bottom) { Rectangle().fill(t.roles.hairline).frame(height: 1) }
        .accessibilityElement(children: .combine)
    }
}

// MARK: History

private struct BalanceHistoryList: View {
    @Environment(\.theme) private var t
    var items: [BalanceHistoryItem]
    var mine: Bool

    var body: some View {
        SectionTitle(mine ? "Your history" : "History")
        if items.isEmpty {
            Text("Nothing yet.").scaled(t.scale.caption, t.roles.ink2).padding(.horizontal, Space.s3)
        } else {
            VStack(spacing: 0) {
                ForEach(items) { h in
                    HStack(spacing: Space.s4) {
                        Text(Self.date(h.at)).monospacedDigit().scaled(t.scale.caption, t.roles.ink2).frame(width: 90, alignment: .leading)
                        // Unassigned credit came from the studio (coordinator review, bundle 50).
                        Text(h.vendor == nil ? "Studio" : h.name).scaled(t.scale.body, t.roles.ink).lineLimit(1).frame(width: 110, alignment: .leading)
                        Text(h.vendor == nil ? "Unassigned credit" : (h.note ?? h.kind.capitalized)).scaled(t.scale.body, t.roles.ink2).lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if h.estimated { Text("Estimated").scaled(t.scale.caption, t.roles.ink2) }
                        Text((h.usd > 0 ? "+" : "") + Pricing.money(h.usd).replacingOccurrences(of: "$-", with: "−$"))
                            .monospacedDigit().scaled(t.scale.body, h.usd > 0 ? t.roles.positive : t.roles.ink)
                            .frame(width: 80, alignment: .trailing)
                    }
                    .padding(.horizontal, Space.s3)
                    .padding(.vertical, Space.s2)
                    .help(h.estimated ? "MUSE's quote: the vendor doesn't report this run's cost" : "")
                }
            }
        }
    }

    private static func date(_ ms: Int64) -> String {
        let f = DateFormatter()
        f.dateFormat = "MMM d, HH:mm"
        return f.string(from: Date(timeIntervalSince1970: Double(ms) / 1000))
    }
}
