import Foundation

// Per-vendor money (owner 2026-12-08; plans/api.md "Per-vendor money and members' Claude"). Every run is paid from one of
// the owner's vendor accounts; the owner gives members credit per vendor. Settings → Balances, the sidebar total and
// Members' per-vendor credit read these.

/// A member's credit on one vendor (Member.vendors).
public struct MemberVendor: Codable, Hashable, Sendable, Identifiable {
    public var vendor: String
    public var name: String
    public var tokens: Int
    public var usd: Double
    public var heldTokens: Int
    /// USD per day on this vendor; nil = no cap of its own.
    public var capPerDayUsd: Double?
    public var id: String { vendor }

    public init(vendor: String, name: String? = nil, tokens: Int = 0, usd: Double? = nil, heldTokens: Int = 0, capPerDayUsd: Double? = nil, tokenUsd: Double = 0.01) {
        self.vendor = vendor
        self.name = name ?? VendorText.name(vendor)
        self.tokens = tokens
        self.usd = usd ?? Double(tokens) * tokenUsd
        self.heldTokens = heldTokens
        self.capPerDayUsd = capPerDayUsd
    }

    enum CodingKeys: String, CodingKey { case vendor, name, tokens, usd, heldTokens, capPerDayUsd }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: CodingKeys.self)
        vendor = try c.decode(String.self, forKey: .vendor)
        name = c.v(.name, VendorText.name(vendor))
        tokens = c.v(.tokens, 0)
        usd = c.v(.usd, 0)
        heldTokens = c.v(.heldTokens, 0)
        capPerDayUsd = c.o(.capPerDayUsd)
    }
}

/// GET /v1/balances: the owner's vendor accounts, or a member's credit.
public enum BalancesView: Decodable, Sendable, Equatable {
    case owner(OwnerBalances)
    case member(MemberBalances)

    enum RoleKey: String, CodingKey { case role }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: RoleKey.self)
        let role: String = c.v(.role, "member")
        self = role == "owner" ? .owner(try OwnerBalances(from: d)) : .member(try MemberBalances(from: d))
    }

    /// The sidebar's line: the server's label for a member; for the owner the readable total plus how many can't be read.
    public var sidebarLabel: String {
        switch self {
        case .member(let m): return Pricing.money(VendorText.spendable(m)) + " left"
        case .owner(let o): return VendorText.ownerTotal(o.total)
        }
    }
}

public struct OwnerBalances: Decodable, Sendable, Equatable {
    public struct Total: Decodable, Sendable, Equatable {
        public var usd: Double
        public var complete: Bool
        public var missing: [String]
        public var label: String
        public init(usd: Double, complete: Bool = true, missing: [String] = [], label: String = "") {
            self.usd = usd; self.complete = complete; self.missing = missing; self.label = label
        }
        enum CodingKeys: String, CodingKey { case usd, complete, missing, label }
        public init(from d: Decoder) throws {
            let c = try d.container(keyedBy: CodingKeys.self)
            usd = c.v(.usd, 0); missing = c.v(.missing, []); complete = c.v(.complete, missing.isEmpty); label = c.v(.label, "")
        }
    }
    public var total: Total
    public var vendors: [VendorBalance]
    public var membersUnassignedUsd: Double
    public var tokenUsd: Double
    public init(total: Total, vendors: [VendorBalance], membersUnassignedUsd: Double = 0, tokenUsd: Double = 0.01) {
        self.total = total; self.vendors = vendors; self.membersUnassignedUsd = membersUnassignedUsd; self.tokenUsd = tokenUsd
    }
    enum CodingKeys: String, CodingKey { case total, vendors, membersUnassignedUsd, tokenUsd }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: CodingKeys.self)
        total = c.v(.total, Total(usd: 0)); vendors = c.v(.vendors, []); membersUnassignedUsd = c.v(.membersUnassignedUsd, 0); tokenUsd = c.v(.tokenUsd, 0.01)
    }
}

/// One of the owner's vendor accounts.
public struct VendorBalance: Decodable, Sendable, Equatable, Identifiable {
    public var vendor: String
    public var name: String
    /// The live balance; nil when the vendor has no balance API or it couldn't be read (`reason` says which).
    public var balanceUsd: Double?
    /// vendor | simulated | unavailable
    public var source: String
    public var reason: String?
    public var checkedAt: Int64?
    public var allocatedUsd: Double
    public var unallocatedUsd: Double?
    public var spentMonthUsd: Double
    /// The part of this month's spend that is MUSE's quote, not the vendor's metered cost.
    public var estimatedMonthUsd: Double
    public var id: String { vendor }
    public var readable: Bool { balanceUsd != nil }

    public init(vendor: String, name: String? = nil, balanceUsd: Double?, source: String = "vendor", reason: String? = nil, checkedAt: Int64? = nil,
                allocatedUsd: Double = 0, unallocatedUsd: Double? = nil, spentMonthUsd: Double = 0, estimatedMonthUsd: Double = 0) {
        self.vendor = vendor; self.name = name ?? VendorText.name(vendor); self.balanceUsd = balanceUsd; self.source = source; self.reason = reason
        self.checkedAt = checkedAt; self.allocatedUsd = allocatedUsd; self.unallocatedUsd = unallocatedUsd; self.spentMonthUsd = spentMonthUsd
        self.estimatedMonthUsd = estimatedMonthUsd
    }
    enum CodingKeys: String, CodingKey { case vendor, name, balanceUsd, source, reason, checkedAt, allocatedUsd, unallocatedUsd, spentMonthUsd, estimatedMonthUsd }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: CodingKeys.self)
        vendor = try c.decode(String.self, forKey: .vendor)
        name = c.v(.name, VendorText.name(vendor)); balanceUsd = c.o(.balanceUsd); source = c.v(.source, balanceUsd == nil ? "unavailable" : "vendor")
        reason = c.o(.reason); checkedAt = c.o(.checkedAt); allocatedUsd = c.v(.allocatedUsd, 0); unallocatedUsd = c.o(.unallocatedUsd)
        spentMonthUsd = c.v(.spentMonthUsd, 0); estimatedMonthUsd = c.v(.estimatedMonthUsd, 0)
    }
}

public struct MemberBalances: Decodable, Sendable, Equatable {
    public struct Total: Decodable, Sendable, Equatable {
        public var usd: Double
        public var label: String
        public init(usd: Double, label: String = "") { self.usd = usd; self.label = label }
        enum CodingKeys: String, CodingKey { case usd, label }
        public init(from d: Decoder) throws { let c = try d.container(keyedBy: CodingKeys.self); usd = c.v(.usd, 0); label = c.v(.label, "") }
    }
    public struct Vendor: Decodable, Sendable, Equatable, Identifiable {
        public var vendor: String
        public var name: String
        public var loadedUsd: Double
        public var spentUsd: Double
        public var heldUsd: Double
        public var leftUsd: Double
        public var leftTokens: Int
        public var capPerDayUsd: Double?
        public var todayUsd: Double
        public var id: String { vendor }
        public init(vendor: String, name: String? = nil, loadedUsd: Double, spentUsd: Double = 0, heldUsd: Double = 0, leftUsd: Double? = nil,
                    capPerDayUsd: Double? = nil, todayUsd: Double = 0) {
            self.vendor = vendor; self.name = name ?? VendorText.name(vendor); self.loadedUsd = loadedUsd; self.spentUsd = spentUsd; self.heldUsd = heldUsd
            let left = leftUsd ?? max(0, loadedUsd - spentUsd - heldUsd)
            self.leftUsd = left; self.leftTokens = Int((left * 100).rounded()); self.capPerDayUsd = capPerDayUsd; self.todayUsd = todayUsd
        }
        enum CodingKeys: String, CodingKey { case vendor, name, loadedUsd, spentUsd, heldUsd, leftUsd, leftTokens, capPerDayUsd, todayUsd }
        public init(from d: Decoder) throws {
            let c = try d.container(keyedBy: CodingKeys.self)
            vendor = try c.decode(String.self, forKey: .vendor)
            name = c.v(.name, VendorText.name(vendor)); loadedUsd = c.v(.loadedUsd, 0); spentUsd = c.v(.spentUsd, 0); heldUsd = c.v(.heldUsd, 0)
            leftUsd = c.v(.leftUsd, 0); leftTokens = c.v(.leftTokens, 0); capPerDayUsd = c.o(.capPerDayUsd); todayUsd = c.v(.todayUsd, 0)
        }
    }
    public struct Unassigned: Decodable, Sendable, Equatable {
        public var leftUsd: Double
        public var leftTokens: Int
        public var heldUsd: Double
        public var spentUsd: Double
        public init(leftUsd: Double = 0, heldUsd: Double = 0, spentUsd: Double = 0) {
            self.leftUsd = leftUsd; self.leftTokens = Int((leftUsd * 100).rounded()); self.heldUsd = heldUsd; self.spentUsd = spentUsd
        }
        enum CodingKeys: String, CodingKey { case leftUsd, leftTokens, heldUsd, spentUsd }
        public init(from d: Decoder) throws {
            let c = try d.container(keyedBy: CodingKeys.self)
            leftUsd = c.v(.leftUsd, 0); leftTokens = c.v(.leftTokens, 0); heldUsd = c.v(.heldUsd, 0); spentUsd = c.v(.spentUsd, 0)
        }
    }
    public var total: Total
    public var vendors: [Vendor]
    public var unassigned: Unassigned
    public var tokenUsd: Double
    public init(total: Total, vendors: [Vendor], unassigned: Unassigned = Unassigned(), tokenUsd: Double = 0.01) {
        self.total = total; self.vendors = vendors; self.unassigned = unassigned; self.tokenUsd = tokenUsd
    }
    enum CodingKeys: String, CodingKey { case total, vendors, unassigned, tokenUsd }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: CodingKeys.self)
        total = c.v(.total, Total(usd: 0)); vendors = c.v(.vendors, []); unassigned = c.v(.unassigned, Unassigned()); tokenUsd = c.v(.tokenUsd, 0.01)
    }
}

/// GET /v1/balances/history: one money movement or charge.
public struct BalanceHistoryItem: Decodable, Sendable, Equatable, Identifiable {
    public var id: String
    public var at: Int64
    public var kind: String
    public var vendor: String?
    public var name: String
    public var usd: Double
    /// actual (metered by the vendor) | estimated (MUSE's quote)
    public var cost: String
    public var jobId: String?
    public var note: String?
    public var estimated: Bool { cost == "estimated" }
    public init(id: String, at: Int64, kind: String, vendor: String?, name: String? = nil, usd: Double, cost: String = "actual", jobId: String? = nil, note: String? = nil) {
        self.id = id; self.at = at; self.kind = kind; self.vendor = vendor; self.name = name ?? vendor.map(VendorText.name) ?? "Unassigned"
        self.usd = usd; self.cost = cost; self.jobId = jobId; self.note = note
    }
    enum CodingKeys: String, CodingKey { case id, at, kind, vendor, name, usd, cost, jobId, note }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        // The server names unassigned credit's rows vendor "unassigned" (no vendor): read as nil.
        let raw: String? = c.o(.vendor)
        at = c.v(.at, 0); kind = c.v(.kind, ""); vendor = raw == "unassigned" ? nil : raw; name = c.v(.name, vendor.map(VendorText.name) ?? "Unassigned")
        usd = c.v(.usd, 0); cost = c.v(.cost, "actual"); jobId = c.o(.jobId); note = c.o(.note)
    }
}

public struct BalanceHistory: Decodable, Sendable, Equatable {
    public var items: [BalanceHistoryItem]
    public init(items: [BalanceHistoryItem]) { self.items = items }
    enum CodingKeys: String, CodingKey { case items }
    public init(from d: Decoder) throws { items = (try? d.container(keyedBy: CodingKeys.self))?.v(.items, []) ?? [] }
}

/// Per-vendor money calls. Owner-only ones answer 403 owner_only for a member.
public protocol VendorMoneyAPI: Sendable {
    /// GET /v1/balances (`fresh`: owner only, skips the 60 s cache).
    func balances(fresh: Bool) async throws -> BalancesView
    /// GET /v1/balances/history (`vendor`: an id or "unassigned"; `userId`: owner only).
    func balanceHistory(vendor: String?, userId: String?, limit: Int) async throws -> [BalanceHistoryItem]
    /// POST /v1/wallets/assign: > 0 moves unassigned credit onto the vendor, < 0 back.
    func assignCredit(userId: String, vendor: String, tokens: Int) async throws -> Member
    /// PATCH /v1/members/:id/vendors/:vendor {capPerDay} (nil = no cap of its own).
    func setVendorCap(memberId: String, vendor: String, capPerDay: Double?) async throws -> Member
}

struct AssignBody: Encodable { var userId: String; var vendor: String; var tokens: Int }
struct VendorCapBody: Encodable {
    var capPerDay: Double?
    enum CodingKeys: String, CodingKey { case capPerDay }
    func encode(to e: Encoder) throws { var c = e.container(keyedBy: CodingKeys.self); try c.encode(capPerDay, forKey: .capPerDay) } // null clears
}
struct MemberReply: Decodable { var member: Member }

public enum VendorMoneyPaths {
    public static func balances(fresh: Bool) -> String { fresh ? "v1/balances?fresh=1" : "v1/balances" }
    public static func history(vendor: String?, userId: String?, limit: Int) -> String {
        var q = ["limit=\(limit)"]
        if let vendor { q.append("vendor=" + (vendor.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? vendor)) }
        if let userId { q.append("userId=" + (userId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? userId)) }
        return "v1/balances/history?" + q.joined(separator: "&")
    }
    public static func vendorCap(memberId: String, vendor: String) -> String { "v1/members/\(memberId)/vendors/\(vendor)" }
    public static func assignBody(userId: String, vendor: String, tokens: Int) throws -> Data { try JSONEncoder().encode(AssignBody(userId: userId, vendor: vendor, tokens: tokens)) }
    public static func capBody(_ cap: Double?) throws -> Data { try JSONEncoder().encode(VendorCapBody(capPerDay: cap)) }
}

extension HTTPMuseAPI: VendorMoneyAPI {
    public func balances(fresh: Bool) async throws -> BalancesView { try await suiteCall("GET", VendorMoneyPaths.balances(fresh: fresh)) }
    public func balanceHistory(vendor: String?, userId: String?, limit: Int) async throws -> [BalanceHistoryItem] {
        let h: BalanceHistory = try await suiteCall("GET", VendorMoneyPaths.history(vendor: vendor, userId: userId, limit: limit))
        return h.items
    }
    public func assignCredit(userId: String, vendor: String, tokens: Int) async throws -> Member {
        let r: MemberReply = try await suiteCall("POST", "v1/wallets/assign", body: try VendorMoneyPaths.assignBody(userId: userId, vendor: vendor, tokens: tokens))
        return r.member
    }
    public func setVendorCap(memberId: String, vendor: String, capPerDay: Double?) async throws -> Member {
        try await suiteCall("PATCH", VendorMoneyPaths.vendorCap(memberId: memberId, vendor: vendor), body: try VendorMoneyPaths.capBody(capPerDay))
    }
}

/// The words for vendor money.
public enum VendorText {
    static let names: [String: String] = [
        "replicate": "Replicate", "fal": "fal", "higgsfield": "Higgsfield", "wavespeed": "WaveSpeed", "muapi": "Muapi",
        "runpod": "RunPod", "anthropic": "Anthropic", "assemblyai": "AssemblyAI", "gemini": "Gemini",
    ]
    public static let ids = ["replicate", "fal", "higgsfield", "wavespeed", "muapi", "runpod", "anthropic", "assemblyai", "gemini"]
    public static func name(_ id: String) -> String { names[id] ?? id.prefix(1).uppercased() + id.dropFirst() }

    /// Strict per-vendor credit (owner 2026-12-08): unassigned credit pays for nothing until it's on a vendor.
    public static let unassignedNote = "Not spendable until the studio owner assigns it to a provider"
    /// What a member can spend: their vendor credit only (never the unassigned part).
    public static func spendable(_ m: MemberBalances) -> Double { m.vendors.reduce(0) { $0 + $1.leftUsd } }

    /// The owner's sidebar total: "$20.75" or "$20.75 · 2 not readable".
    public static func ownerTotal(_ t: OwnerBalances.Total) -> String {
        let money = Pricing.money(t.usd)
        return t.complete || t.missing.isEmpty ? money : "\(money) · \(t.missing.count) not readable"
    }
    /// The tooltip naming them ("Not readable: Replicate, Anthropic").
    public static func ownerTotalHelp(_ t: OwnerBalances.Total) -> String? {
        t.missing.isEmpty ? nil : "Not readable: " + t.missing.joined(separator: ", ")
    }
    /// A vendor row's balance, or why there isn't one.
    public static func balanceLine(_ v: VendorBalance) -> String {
        if let b = v.balanceUsd { return Pricing.money(b) + (v.source == "simulated" ? " · demo" : "") }
        return v.reason ?? "Balance not available from \(v.name)"
    }
    /// "$12.40 spent this month · $3.10 estimated"
    public static func monthLine(_ v: VendorBalance) -> String {
        let spent = "\(Pricing.money(v.spentMonthUsd)) spent this month"
        return v.estimatedMonthUsd > 0.004 ? "\(spent) · \(Pricing.money(v.estimatedMonthUsd)) estimated" : spent
    }
    /// The plain words for a run refused for want of one vendor's credit (members only).
    public static func notEnough(_ vendor: String?) -> String {
        guard let vendor, !vendor.isEmpty else { return "Not enough credit · ask the studio owner to add more" }
        return "Not enough \(name(vendor)) credit · ask the studio owner to add more"
    }
    /// 402 over_vendor_balance: the room left on that vendor (the server's message carries it).
    public static func overVendorBalance(_ e: ApiError, vendor: String) -> String {
        let msg = e.message.trimmingCharacters(in: .whitespaces)
        return msg.isEmpty ? "That's more than \(name(vendor))'s balance leaves for members" : msg
    }
    /// 402 no_vendor (bundle 52): a run that can't be charged to any provider yet. The server's words, as they are.
    public static func noVendor(_ e: ApiError) -> String {
        let msg = e.message.trimmingCharacters(in: .whitespaces)
        return msg.isEmpty ? "This can't be charged to a provider yet · ask the studio owner" : msg
    }
    /// The plain words for a money refusal. `isMember` decides whether the member-only "ask the owner" copy applies.
    public static func refusal(_ e: ApiError, vendor: String?, isMember: Bool) -> String? {
        switch e.code {
        case "insufficient_tokens" where isMember && vendor != nil: return notEnough(vendor)
        case "no_vendor" where isMember: return noVendor(e)
        case "over_vendor_balance": return overVendorBalance(e, vendor: vendor ?? "")
        case "over_vendor_day_limit", "members_claude_off": return e.message.isEmpty ? nil : e.message
        default: return nil
        }
    }
}
