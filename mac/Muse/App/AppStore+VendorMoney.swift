import MuseCore
import SwiftUI

// Per-vendor money (owner 2026-12-08; MuseCore Money/VendorMoney.swift): Settings → Balances, the sidebar total, and the
// owner's per-vendor credit for members (add, take back, move unassigned ↔ vendor, a daily cap per vendor).
extension AppStore {
    var moneyAPI: (any VendorMoneyAPI)? { api as? any VendorMoneyAPI }

    /// GET /v1/balances (+ its history). `fresh` (owner): skip the server's 60 s cache.
    func loadBalances(fresh: Bool = false) async {
        guard let api = moneyAPI else { return }
        do {
            let v = try await api.balances(fresh: fresh)
            if balancesView != v { balancesView = v }
            balancesError = nil
        } catch {
            // An older server has no /v1/balances: the section says so once, and the sidebar keeps the old figure.
            balancesError = (error as? ApiError).map { ["http_404", "not_found"].contains($0.code) ? "This server doesn't report balances yet" : $0.friendlyMessage }
                ?? error.localizedDescription
        }
        if let h = try? await api.balanceHistory(vendor: nil, userId: nil, limit: 50) { balanceHistory = h }
    }

    /// The sidebar's figure and its tooltip: the server's total when it has one, else the old balance.
    var sidebarTotal: (text: String, help: String?)? {
        switch balancesView {
        case .owner(let o)?: return (VendorText.ownerTotal(o.total), VendorText.ownerTotalHelp(o.total))
        case .member(let m)?:
            let u = m.unassigned.leftUsd
            return (Pricing.money(VendorText.spendable(m)), u > 0.004 ? "\(Pricing.money(u)) unassigned · \(VendorText.unassignedNote)" : nil)
        case nil: return nil
        }
    }

    /// The owner's view of GET /v1/balances (nil for a member or before it loads).
    var ownerBalances: OwnerBalances? {
        if case .owner(let o)? = balancesView { return o }
        return nil
    }

    /// A member's spendable total (vendor credit only; unassigned isn't spendable), from GET /v1/balances.
    var memberTotalUsd: Double? {
        if case .member(let m)? = balancesView { return VendorText.spendable(m) }
        return nil
    }
    /// A member's unassigned credit, shown apart from the total.
    var memberUnassignedUsd: Double? {
        if case .member(let m)? = balancesView, m.unassigned.leftUsd > 0.004 { return m.unassigned.leftUsd }
        return nil
    }

    /// Move a member's unassigned credit onto a vendor (usd > 0) or back (usd < 0).
    func assignVendorCredit(_ m: Member, vendor: String, usd: Double) {
        guard let api = moneyAPI else { return }
        let tokens = (usd < 0 ? -1 : 1) * Pricing.tokensForDollars(abs(usd), balance.tokenUsd)
        guard tokens != 0 else { showToast("Enter an amount, like 5.00"); return }
        perform { [self] in
            let updated = try await api.assignCredit(userId: m.id, vendor: vendor, tokens: tokens)
            replaceMember(updated)
            showToast(tokens > 0 ? "Moved \(Pricing.money(abs(usd))) of \(m.shortName)'s unassigned credit onto \(VendorText.name(vendor))"
                                 : "Moved \(Pricing.money(abs(usd))) of \(m.shortName)'s \(VendorText.name(vendor)) credit back to unassigned")
            await loadBalances()
        }
    }

    /// A member's daily cap on one vendor (nil: no cap of its own).
    func setVendorCap(_ m: Member, vendor: String, usd: Double?) {
        guard let api = moneyAPI else { return }
        perform { [self] in
            let updated = try await api.setVendorCap(memberId: m.id, vendor: vendor, capPerDay: usd)
            replaceMember(updated)
            showToast(usd.map { "\(m.shortName) · \(VendorText.name(vendor)) cap \(Pricing.money($0)) a day" } ?? "\(m.shortName) · no \(VendorText.name(vendor)) cap")
        }
    }
}
