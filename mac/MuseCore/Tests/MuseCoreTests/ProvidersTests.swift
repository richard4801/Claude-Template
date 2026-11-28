import XCTest
@testable import MuseCore

/// Settings → Providers (WS6, owner-approved 2026-11-09): WS5's shapes, words and demo mode.
final class ProvidersTests: XCTestCase {
    func testDecodesTheServersShapes() throws {
        let p = try JSONDecoder().decode(ProviderAccountsList.self, from: Data(#"{"providers":[{"id":"p1","kind":"fal","label":"fal","keyLast4":"…4f2a","status":"ok","checkedAt":1,"createdAt":1793952000000,"models":{"added":48,"enabled":9}}],"keysReady":false}"#.utf8))
        XCTAssertFalse(p.keysReady)
        XCTAssertEqual(p.providers[0].models.enabled, 9)
        XCTAssertTrue(ProviderText.line(p.providers[0]).hasPrefix("Key ending 4f2a, added "))
        XCTAssertTrue(ProviderText.line(p.providers[0]).hasSuffix("9 of 48 models on."))
        let page = try JSONDecoder().decode(ProviderCatalogPage.self, from: Data(#"{"models":[{"ref":"a/b","name":"B","description":null,"kind":"video","inputs":{},"missing":[],"ready":true,"price":{"basis":"per_second","costUsd":0.07,"source":"provider"},"added":{"id":"c_1","enabled":true}}],"nextCursor":null}"#.utf8))
        XCTAssertEqual(page.models[0].added?.id, "c_1")
        XCTAssertEqual(ProviderText.price(page.models[0].price), "$0.070/s")
        XCTAssertEqual(ProviderText.price(ProviderPrice(basis: "per_run", costUsd: 0.04)), "$0.040")
        XCTAssertEqual(ProviderText.message(ApiError("provider_keys_unavailable", "x")), "Provider keys aren't set up on the server yet.")
    }

    func testDemoAddKeyBrowseSwitchOnRename() async throws {
        let api = FakeMuseAPI()
        do { _ = try await api.addProvider(kind: "fal", apiKey: "short", label: nil); XCTFail("a bad key is refused") } catch let e as ApiError { XCTAssertEqual(e.code, "invalid_key") }
        let p = try await api.addProvider(kind: "fal", apiKey: "fal_live_1234567890abcdef", label: nil)
        XCTAssertEqual(p.keyLast4, "…cdef")
        let page = try await api.providerModels(p.id, query: "", kind: "video", cursor: nil)
        XCTAssertTrue(page.models.allSatisfy { $0.kind == "video" })
        let m = try await api.addProviderModel(p.id, ref: page.models[0].ref, displayName: nil)
        XCTAssertFalse(m.enabled, "added switched off")
        let on = try await api.updateCustomModel(m.id, enabled: true, displayName: "Kling (fast)")
        XCTAssertTrue(on.enabled)
        XCTAssertEqual(on.displayName, "Kling (fast)")
        let list = try await api.providers()
        XCTAssertEqual(list.providers[0].models.enabled, 1)
        try await api.removeProvider(p.id)
        let customs = try await api.customModels()
        XCTAssertTrue(customs.isEmpty)
    }

    /// Swap models from Settings (owner 2026-11-28): availability, takesVideo and swap decode; older servers still decode.
    func testCatalogAndCustomModelsDecodeSwapAndAvailability() throws {
        let page = try JSONDecoder().decode(ProviderCatalogPage.self, from: Data(#"""
        {"models":[
          {"ref":"hf/magi-2","name":"MAGI-2","kind":"video","missing":[],"ready":true,"availability":"contact_sales","availabilityNote":"Needs Higgsfield sales access","takesVideo":true,"swap":{"capable":true}},
          {"ref":"hf/soul","name":"Soul","kind":"image","missing":[],"ready":true,"availability":"available","availabilityNote":null,"takesVideo":false,"swap":{"capable":false,"why":"It takes no source video"}},
          {"ref":"a/b","name":"B","kind":"video","missing":[],"ready":true}
        ]}
        """#.utf8))
        let magi = page.models[0], soul = page.models[1], old = page.models[2]
        XCTAssertEqual(magi.availabilityBadge, "Needs Higgsfield sales access")
        XCTAssertTrue(magi.takesVideo)
        XCTAssertEqual(magi.swap, ProviderSwapFit(capable: true))
        XCTAssertNil(soul.availabilityBadge, "available: no badge")
        XCTAssertEqual(soul.swap?.why, "It takes no source video")
        XCTAssertNil(old.availability)
        XCTAssertNil(old.swap)
        XCTAssertFalse(old.takesVideo)
        XCTAssertNil(old.availabilityBadge)
        let customs = try JSONDecoder().decode(CustomModelList.self, from: Data(#"""
        {"models":[
          {"id":"c_1","providerId":"p1","ref":"hf/magi-2","displayName":"MAGI-2","kind":"video","enabled":true,"status":"ready","missing":[],"takesVideo":true,"swap":{"on":true,"capable":true,"why":null}},
          {"id":"c_2","providerId":"p1","ref":"x/y","displayName":"Y","kind":"video","enabled":false,"status":"ready","missing":[]}
        ]}
        """#.utf8)).models
        XCTAssertTrue(customs[0].swapOn)
        XCTAssertEqual(customs[0].swap?.capable, true)
        XCTAssertFalse(customs[1].swapOn, "an older server: no swap")
        XCTAssertNil(customs[1].swap)
    }

    /// PATCH v1/providers/models/{id}: only what's given is sent; swap alone is {"swap":true}.
    func testModelPatchSendsOnlyWhatIsGiven() throws {
        func json(_ p: HTTPMuseAPI.ModelPatch) throws -> [String: Any] {
            try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(p)) as? [String: Any])
        }
        let swapOnly = try json(.init(enabled: nil, displayName: nil, swap: true))
        XCTAssertEqual(swapOnly.count, 1)
        XCTAssertEqual(swapOnly["swap"] as? Bool, true)
        let off = try json(.init(enabled: nil, displayName: nil, swap: false))
        XCTAssertEqual(off["swap"] as? Bool, false)
        let rename = try json(.init(enabled: nil, displayName: "Kling", swap: nil))
        XCTAssertEqual(Set(rename.keys), ["displayName"])
    }

    /// Use for (owner 2026-11-28): kinds, uses, labels and setup lines decode; an older server's rows still decode.
    func testKindsUsesLabelsAndSetupDecode() throws {
        let kinds = try JSONDecoder().decode(ProviderKindsList.self, from: Data(#"""
        {"kinds":[{"kind":"wavespeed","label":"WaveSpeed","keyHint":"An API key","keyUrl":"https://wavespeed.ai/accesskey","catalog":"live","price":"list"},
                  {"kind":"replicate","label":"Replicate"}],"keysReady":true}
        """#.utf8)).kinds
        XCTAssertEqual(kinds[0].catalog, "live")
        XCTAssertEqual(kinds[0].sourceLine, "Live model list · published prices")
        XCTAssertNil(kinds[1].catalog)
        XCTAssertEqual(kinds[1].sourceLine, "", "an older server: nothing to say")
        let row = try JSONDecoder().decode(ProviderCatalogModel.self, from: Data(#"""
        {"ref":"sand-ai/magi-2","name":"MAGI-2","kind":"video","missing":[],"ready":true,"takesVideo":true,"swap":{"capable":true},
         "uses":[{"use":"shot","label":"Shot","detail":"New videos","on":false,"capable":false,"why":"It needs a source video"},
                 {"use":"swap","label":"Swap","detail":"The clip goes in","on":true,"capable":true,"why":null}],"added":null}
        """#.utf8))
        XCTAssertEqual(row.uses.map(\.use), ["shot", "swap"])
        XCTAssertEqual(row.uses[0].why, "It needs a source video")
        XCTAssertFalse(row.uses[0].capable)
        XCTAssertEqual(ProviderUse.onIds(row.uses), ["swap"])
        XCTAssertEqual(ProviderUse.summary(row.uses), "Swap")
        let custom = try JSONDecoder().decode(ProviderCustomModel.self, from: Data(#"""
        {"id":"c_1","providerId":"p1","providerKind":"wavespeed","ref":"x/hunyuan","displayName":"Hunyuan","label":"Hunyuan · WaveSpeed","kind":"video",
         "enabled":false,"status":"needs_setup","missing":["kind"],"setup":["Say whether it makes pictures or videos"],"uses":[]}
        """#.utf8))
        XCTAssertEqual(custom.shownName, "Hunyuan · WaveSpeed")
        XCTAssertTrue(custom.needsSetup)
        XCTAssertEqual(custom.setup, ["Say whether it makes pictures or videos"])
        let older = try JSONDecoder().decode(ProviderCustomModel.self, from: Data(#"{"id":"c_2","displayName":"Old"}"#.utf8))
        XCTAssertEqual(older.shownName, "Old")
        XCTAssertTrue(older.uses.isEmpty)
        XCTAssertTrue(older.setup.isEmpty)
    }

    /// One call: POST {ref, uses, enabled}; PATCH {uses}. Only what's given is sent.
    func testAddAndPatchBodies() throws {
        func json<T: Encodable>(_ v: T) throws -> [String: Any] { try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(v)) as? [String: Any]) }
        let add = try json(HTTPMuseAPI.RefBody(ref: "sand-ai/magi-2", displayName: nil, uses: ["swap"], enabled: true))
        XCTAssertEqual(Set(add.keys), ["ref", "uses", "enabled"])
        XCTAssertEqual(add["uses"] as? [String], ["swap"])
        XCTAssertEqual(add["enabled"] as? Bool, true)
        XCTAssertEqual(Set(try json(HTTPMuseAPI.RefBody(ref: "a/b", displayName: nil, uses: nil, enabled: nil)).keys), ["ref"], "the old add: ref only")
        let patch = try json(HTTPMuseAPI.ModelPatch(enabled: nil, displayName: nil, swap: nil, uses: ["shot", "swap"]))
        XCTAssertEqual(Set(patch.keys), ["uses"])
        XCTAssertEqual(patch["uses"] as? [String], ["shot", "swap"])
        let none = try json(HTTPMuseAPI.ModelPatch(enabled: nil, displayName: nil, swap: nil, uses: []))
        XCTAssertEqual(none["uses"] as? [String], [], "no uses is sent as []")
    }

    /// Prices and errors in plain words.
    func testPriceLinesAndErrorCopy() {
        XCTAssertEqual(ProviderText.priceLine(ProviderPrice(basis: "per_second", costUsd: 0.08), kind: "video"), "$0.08/s")
        XCTAssertEqual(ProviderText.priceLine(ProviderPrice(basis: "per_run", costUsd: 0.04), kind: "image"), "$0.04 per image")
        XCTAssertEqual(ProviderText.priceLine(ProviderPrice(basis: "per_run", costUsd: 0.035), kind: "video"), "$0.035 per run")
        XCTAssertEqual(ProviderText.priceLine(nil, kind: "video"), "")
        let notCapable = ApiError("not_capable", "Can’t use MAGI-2 for shot: It needs a source video, so it can’t make shots on its own")
        XCTAssertEqual(ProviderText.message(notCapable), notCapable.message)
        let notAllowed = ApiError("engine_not_allowed", "MAGI-2 isn’t switched on for swap · turn it on in Settings → Providers")
        XCTAssertEqual(ProviderText.message(notAllowed), notAllowed.message, "shown as is")
        XCTAssertEqual(ProviderText.message(ApiError("needs_setup", "This model needs a source video: switch on “Use for Swap”")),
                       "Needs a source video · switch on Use for Swap")
        XCTAssertEqual(ProviderText.message(ApiError("needs_setup", "This model takes no prompt")),
                       "This model needs a setting MUSE can't fill in yet, so it can't be switched on.")
    }

    /// The demo backend shows every state: WaveSpeed's MAGI-2 added for Swap in one call, a use it can't serve refused with
    /// why, a sales-access badge, and a model that needs setting up (added, but it can't be switched on).
    func testDemoWaveSpeedMagiUseForAndStates() async throws {
        let api = FakeMuseAPI()
        XCTAssertNotNil(DemoProviders.kinds.first { $0.kind == "wavespeed" && $0.keyUrl == "https://wavespeed.ai/accesskey" })
        let p = try await api.addProvider(kind: "wavespeed", apiKey: "ws_live_1234567890abcdef", label: nil)
        let found = try await api.providerModels(p.id, query: "magi", kind: nil, cursor: nil).models
        let magi = try XCTUnwrap(found.first)
        XCTAssertEqual(magi.name, "MAGI-2")
        XCTAssertEqual(ProviderUse.onIds(magi.uses), ["swap"], "adding it switches Swap on")
        XCTAssertNotNil(magi.uses.first { $0.use == "shot" && !$0.capable && $0.why != nil })
        let c = try await api.addProviderModel(p.id, ref: magi.ref, displayName: nil, uses: ["swap"], enabled: true)
        XCTAssertTrue(c.enabled)
        XCTAssertEqual(ProviderUse.summary(c.uses), "Swap")
        XCTAssertEqual(c.shownName, "MAGI-2 · WaveSpeed")
        XCTAssertTrue(c.swapOn)
        do {
            _ = try await api.updateCustomModel(c.id, enabled: nil, displayName: nil, swap: nil, uses: ["shot", "swap"])
            XCTFail("MAGI-2 can't make shots")
        } catch let e as ApiError {
            XCTAssertEqual(e.code, "not_capable")
            XCTAssertTrue(ProviderText.message(e).contains("source video"))
        }
        let off = try await api.updateCustomModel(c.id, enabled: nil, displayName: nil, swap: nil, uses: [])
        XCTAssertFalse(off.swapOn)
        XCTAssertTrue(off.setup.contains("Pick at least one mode to use it for"))
        let all = try await api.providerModels(p.id, query: "", kind: nil, cursor: nil).models
        XCTAssertEqual(all.first { $0.ref == magi.ref }?.added?.id, c.id, "the browser marks it Added")
        XCTAssertNotNil(all.first { $0.availabilityBadge == "Needs WaveSpeed sales access" })
        let hunyuan = try XCTUnwrap(all.first { !$0.ready })
        let h = try await api.addProviderModel(p.id, ref: hunyuan.ref, displayName: nil, uses: nil, enabled: nil)
        XCTAssertTrue(h.needsSetup)
        XCTAssertFalse(h.setup.isEmpty)
        do { _ = try await api.updateCustomModel(h.id, enabled: true, displayName: nil); XCTFail("not set up") } catch let e as ApiError { XCTAssertEqual(e.code, "needs_setup") }
    }

    /// Higgsfield (2026-11-11): a provider the server already has an account for connects with no key pasted.
    func testServerKeyProvider() async throws {
        let kinds = try JSONDecoder().decode(ProviderKindsList.self, from: Data(#"{"kinds":[{"kind":"muapi","label":"Muapi"},{"kind":"higgsfield","label":"Higgsfield","keyHint":"x","keyUrl":"https://console.higgsfield.ai","serverKey":true}],"keysReady":true}"#.utf8))
        XCTAssertEqual(kinds.kinds.map(\.serverKey), [false, true])
        let acc = try JSONDecoder().decode(ProviderAccountsList.self, from: Data(#"{"providers":[{"id":"p1","kind":"higgsfield","label":"Higgsfield (studio account)","keyLast4":"server key","serverKey":true,"status":"ok","createdAt":1793952000000,"models":{"added":2,"enabled":1}}],"keysReady":true}"#.utf8))
        XCTAssertTrue(ProviderText.line(acc.providers[0]).hasPrefix("The studio's account, added "))
        let api = FakeMuseAPI()
        let p = try await api.addProvider(kind: "higgsfield", apiKey: "", label: nil)
        XCTAssertTrue(p.serverKey)
        XCTAssertEqual(p.label, "Higgsfield (studio account)")
        do { _ = try await api.addProvider(kind: "muapi", apiKey: "", label: nil); XCTFail("a key is needed for the others") } catch let e as ApiError { XCTAssertEqual(e.code, "invalid_key") }
    }
}
