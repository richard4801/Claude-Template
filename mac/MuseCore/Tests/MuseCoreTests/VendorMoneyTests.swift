import XCTest
@testable import MuseCore

/// Per-vendor money (plans/api.md "Per-vendor money and members' Claude"): decoding old and new servers, bodies, words.
final class VendorMoneyTests: XCTestCase {
    private func decode<T: Decodable>(_ t: T.Type, _ json: String) throws -> T { try JSONDecoder().decode(T.self, from: Data(json.utf8)) }

    func testOwnerBalances() throws {
        let v = try decode(BalancesView.self, """
        {"role":"owner","total":{"usd":20.75,"complete":false,"missing":["Replicate","Anthropic"],"label":"$20.75 + 2 not readable"},
         "vendors":[{"vendor":"wavespeed","name":"WaveSpeed","balanceUsd":18.4,"source":"vendor","checkedAt":1,"allocatedUsd":1.5,"unallocatedUsd":16.9,"spentMonthUsd":6.12,"estimatedMonthUsd":0.84},
                    {"vendor":"anthropic","name":"Anthropic","balanceUsd":null,"source":"unavailable","reason":"Balance not available from Anthropic · MUSE tracked $1.05 this month","allocatedUsd":0,"unallocatedUsd":null,"spentMonthUsd":1.05,"estimatedMonthUsd":0}],
         "membersUnassignedUsd":0.9,"studio":{"toppedUpUsd":50},"tokenUsd":0.01}
        """)
        guard case .owner(let o) = v else { return XCTFail("owner view") }
        XCTAssertEqual(o.vendors.count, 2)
        XCTAssertEqual(o.vendors[0].balanceUsd, 18.4)
        XCTAssertNil(o.vendors[1].balanceUsd)
        XCTAssertFalse(o.vendors[1].readable)
        XCTAssertEqual(VendorText.balanceLine(o.vendors[1]), "Balance not available from Anthropic · MUSE tracked $1.05 this month")
        XCTAssertEqual(VendorText.monthLine(o.vendors[0]), "$6.12 spent this month · $0.84 estimated")
        XCTAssertEqual(VendorText.monthLine(o.vendors[1]), "$1.05 spent this month")
        XCTAssertEqual(v.sidebarLabel, "$20.75 · 2 not readable")
        XCTAssertEqual(VendorText.ownerTotalHelp(o.total), "Not readable: Replicate, Anthropic")
        XCTAssertEqual(o.membersUnassignedUsd, 0.9)
    }

    func testOwnerTotalComplete() {
        XCTAssertEqual(VendorText.ownerTotal(.init(usd: 20.75, complete: true)), "$20.75")
        XCTAssertNil(VendorText.ownerTotalHelp(.init(usd: 20.75)))
    }

    func testMemberBalances() throws {
        let v = try decode(BalancesView.self, """
        {"role":"member","total":{"usd":12.4,"label":"$12.40 left"},
         "vendors":[{"vendor":"wavespeed","name":"WaveSpeed","loadedUsd":10,"spentUsd":2,"heldUsd":0.5,"leftUsd":7.5,"leftTokens":750,"capPerDayUsd":2,"todayUsd":0.3}],
         "unassigned":{"leftUsd":4.9,"leftTokens":490,"heldUsd":0,"spentUsd":0},"tokenUsd":0.01}
        """)
        guard case .member(let m) = v else { return XCTFail("member view") }
        XCTAssertEqual(m.vendors.first?.leftUsd, 7.5)
        XCTAssertEqual(m.vendors.first?.capPerDayUsd, 2)
        XCTAssertEqual(m.unassigned.leftTokens, 490)
        XCTAssertEqual(v.sidebarLabel, "$7.50 left", "strict: only vendor credit is spendable, never the $4.90 unassigned")
        XCTAssertEqual(VendorText.spendable(m), 7.5)
    }

    func testMemberOldAndNewServers() throws {
        let old = try decode(Member.self, #"{"id":"u2","email":"maya@studio.com","tokens":250,"usd":2.5}"#)
        XCTAssertEqual(old.vendors, [])
        XCTAssertEqual(old.unassignedTokens, 250, "an older server's tokens are all unassigned")
        let new = try decode(Member.self, """
        {"id":"u2","email":"maya@studio.com","tokens":250,"usd":2.5,"unassignedTokens":50,
         "vendors":[{"vendor":"wavespeed","name":"WaveSpeed","tokens":150,"usd":1.5,"heldTokens":8,"capPerDayUsd":2},{"vendor":"fal","tokens":50,"usd":0.5,"heldTokens":0,"capPerDayUsd":null}]}
        """)
        XCTAssertEqual(new.unassignedTokens, 50)
        XCTAssertEqual(new.vendors.map(\.vendor), ["wavespeed", "fal"])
        XCTAssertEqual(new.vendors[1].name, "fal", "a missing name falls back to the known one")
        XCTAssertNil(new.vendors[1].capPerDayUsd)
    }

    func testHistory() throws {
        let h = try decode(BalanceHistory.self, """
        {"items":[{"id":"s1","at":5,"kind":"run","vendor":"replicate","name":"Replicate","usd":-0.18,"cost":"estimated","jobId":"j1","note":"Mirror selfie"},
                  {"id":"s2","at":4,"kind":"transfer","vendor":null,"usd":0.5,"cost":"actual"},
                  {"id":"s3","at":3,"kind":"transfer","vendor":"unassigned","name":"Unassigned","usd":0.5,"cost":"actual"}]}
        """)
        XCTAssertTrue(h.items[0].estimated)
        XCTAssertEqual(h.items[1].name, "Unassigned")
        XCTAssertNil(h.items[2].vendor, "the server's \"unassigned\" is no vendor (the history says Studio)")
        XCTAssertEqual(try decode(BalanceHistory.self, "{}").items, [])
    }

    func testBodiesAndPaths() throws {
        XCTAssertEqual(VendorMoneyPaths.balances(fresh: true), "v1/balances?fresh=1")
        XCTAssertEqual(VendorMoneyPaths.history(vendor: "unassigned", userId: "u2", limit: 50), "v1/balances/history?limit=50&vendor=unassigned&userId=u2")
        XCTAssertEqual(VendorMoneyPaths.vendorCap(memberId: "u2", vendor: "fal"), "v1/members/u2/vendors/fal")
        let assign = try JSONSerialization.jsonObject(with: VendorMoneyPaths.assignBody(userId: "u2", vendor: "wavespeed", tokens: -50)) as? [String: Any]
        XCTAssertEqual(assign?["tokens"] as? Int, -50)
        XCTAssertEqual(assign?["vendor"] as? String, "wavespeed")
        XCTAssertEqual(String(data: try VendorMoneyPaths.capBody(nil), encoding: .utf8), #"{"capPerDay":null}"#, "null clears the cap")
        XCTAssertEqual(String(data: try VendorMoneyPaths.capBody(2.5), encoding: .utf8), #"{"capPerDay":2.5}"#)
        let t = try JSONSerialization.jsonObject(with: JSONEncoder().encode(TransferBody(toUserId: "u2", tokens: 100, note: nil, vendor: "fal"))) as? [String: Any]
        XCTAssertEqual(t?["vendor"] as? String, "fal")
        let plain = try JSONSerialization.jsonObject(with: JSONEncoder().encode(TransferBody(toUserId: "u2", tokens: 100, note: nil, vendor: nil))) as? [String: Any]
        XCTAssertNil(plain?["vendor"], "no vendor = unassigned, as before")
    }

    func testRefusalWords() {
        XCTAssertEqual(VendorText.notEnough("wavespeed"), "Not enough WaveSpeed credit · ask the studio owner to add more")
        let e = ApiError("insufficient_tokens", "Not enough tokens", vendor: "wavespeed")
        XCTAssertEqual(VendorText.refusal(e, vendor: e.vendor, isMember: true), "Not enough WaveSpeed credit · ask the studio owner to add more")
        XCTAssertNil(VendorText.refusal(e, vendor: e.vendor, isMember: false), "owners never see the ask-the-owner line")
        let over = ApiError("over_vendor_balance", "Only $3.20 of WaveSpeed's balance is left for members", vendor: "wavespeed")
        XCTAssertEqual(VendorText.refusal(over, vendor: over.vendor, isMember: false), "Only $3.20 of WaveSpeed's balance is left for members")
        let nv = ApiError("no_vendor", "This can't be charged to a provider yet · ask the studio owner")
        XCTAssertEqual(VendorText.refusal(nv, vendor: nil, isMember: true), "This can't be charged to a provider yet · ask the studio owner")
        XCTAssertNil(VendorText.refusal(nv, vendor: nil, isMember: false), "members only")
        XCTAssertEqual(VendorText.noVendor(ApiError("no_vendor", "")), "This can't be charged to a provider yet · ask the studio owner")
        let off = ApiError("members_claude_off", "The studio owner hasn't switched on Claude for members")
        XCTAssertEqual(VendorText.refusal(off, vendor: nil, isMember: true), "The studio owner hasn't switched on Claude for members")
    }

    func testDemoAssignAndCap() async throws {
        let api = FakeMuseAPI()
        let maya = try await api.assignCredit(userId: "u_maya", vendor: "wavespeed", tokens: 50)
        XCTAssertEqual(maya.vendors.first { $0.vendor == "wavespeed" }?.tokens, 200)
        XCTAssertEqual(maya.unassignedTokens, 0)
        do { _ = try await api.assignCredit(userId: "u_maya", vendor: "fal", tokens: 1); XCTFail("nothing unassigned left") }
        catch let e as ApiError { XCTAssertEqual(e.code, "bad_request") }
        let back = try await api.assignCredit(userId: "u_maya", vendor: "fal", tokens: -50)
        XCTAssertNil(back.vendors.first { $0.vendor == "fal" })
        XCTAssertEqual(back.unassignedTokens, 50)
        let capped = try await api.setVendorCap(memberId: "u_maya", vendor: "fal", capPerDay: 1)
        XCTAssertNil(capped.vendors.first { $0.vendor == "fal" }, "a cap alone doesn't add credit")
        let sent = try await api.sendTokens(TokenMove(userId: "u_theo", tokens: 20, vendor: "fal"))
        XCTAssertEqual(sent.member.vendors.first?.tokens, 20)
        XCTAssertEqual(sent.member.unassignedTokens, 40)
        if case .owner(let o) = try await api.balances(fresh: false) {
            XCTAssertEqual(o.total.missing, ["Replicate", "Anthropic"])
        } else { XCTFail("demo signs in as the owner") }
    }

    // MARK: Members' Claude

    func testMembersInAppDecoding() throws {
        let old = try decode(ClaudeStatus.self, #"{"connectorUrl":"https://x/mcp"}"#)
        XCTAssertNil(old.membersInApp, "older servers don't send it; the switch stays hidden")
        let s = try decode(ClaudeStatus.self, #"{"connectorUrl":"u","membersInApp":{"enabled":true,"available":true,"model":"claude-opus-5-5","creditUsd":3.5}}"#)
        XCTAssertEqual(s.membersInApp?.model, "claude-opus-5-5")
        XCTAssertEqual(s.membersInApp?.creditUsd, 3.5)
        let bare = try decode(ClaudeStatus.self, #"{"connectorUrl":"u","membersInApp":{"enabled":false,"available":true}}"#)
        XCTAssertEqual(bare.membersInApp?.model, "claude-sonnet-5-5", "the Sonnet tier by default")
    }

    func testMembersPatchBody() throws {
        func json(_ p: ClaudeMembersPatch) throws -> String { String(data: try JSONEncoder().encode(p), encoding: .utf8) ?? "" }
        XCTAssertEqual(try json(ClaudeMembersPatch(enabled: true)), #"{"membersEnabled":true}"#)
        XCTAssertEqual(try json(ClaudeMembersPatch(model: .some(nil))), #"{"membersModel":null}"#, "null = back to Sonnet")
        XCTAssertEqual(try json(ClaudeMembersPatch(model: .some("claude-opus-5-5"))), #"{"membersModel":"claude-opus-5-5"}"#)
    }

    func testDemoMembersClaude() async throws {
        let api = FakeClaudeAPI()
        let on = try await api.setMembersClaude(ClaudeMembersPatch(enabled: true, model: .some("claude-haiku-5-5")))
        XCTAssertEqual(on.membersInApp?.enabled, true)
        XCTAssertEqual(on.membersInApp?.model, "claude-haiku-5-5")
        let back = try await api.setMembersClaude(ClaudeMembersPatch(model: .some(nil)))
        XCTAssertEqual(back.membersInApp?.model, "claude-sonnet-5-5")
        do { _ = try await api.setMembersClaude(ClaudeMembersPatch(model: .some("gpt-4"))); XCTFail("not a Claude model") }
        catch let e as ApiError { XCTAssertEqual(e.code, "bad_request") }
    }
}
