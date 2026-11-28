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

    /// The demo backend: Use for Swap on a capable model; a model that can't is refused with the reason; the errors read plainly.
    func testDemoUseForSwapAndItsErrors() async throws {
        let api = FakeMuseAPI()
        let p = try await api.addProvider(kind: "fal", apiKey: "fal_live_1234567890abcdef", label: nil)
        let page = try await api.providerModels(p.id, query: "", kind: "video", cursor: nil)
        let kling = try await api.addProviderModel(p.id, ref: try XCTUnwrap(page.models.first { $0.swap?.capable == true }).ref, displayName: nil)
        XCTAssertFalse(kling.swapOn, "added with Use for Swap off")
        let on = try await api.updateCustomModel(kling.id, enabled: nil, displayName: nil, swap: true)
        XCTAssertTrue(on.swapOn)
        let seedance = try await api.addProviderModel(p.id, ref: try XCTUnwrap(page.models.first { $0.swap?.capable == false }).ref, displayName: nil)
        do {
            _ = try await api.updateCustomModel(seedance.id, enabled: nil, displayName: nil, swap: true)
            XCTFail("a model that takes no video can't be a Swap model")
        } catch let e as ApiError {
            XCTAssertEqual(e.code, "not_swappable")
            XCTAssertEqual(ProviderText.message(e), e.message, "the server's reason, as is")
        }
        XCTAssertEqual(ProviderText.message(ApiError("needs_setup", "This model needs a source video: switch on “Use for Swap”")),
                       "Needs a source video · switch on Use for Swap")
        XCTAssertEqual(ProviderText.message(ApiError("needs_setup", "This model takes no prompt")),
                       "This model needs a setting MUSE can't fill in yet, so it can't be switched on.")
        XCTAssertNotNil(page.models.first { $0.availabilityBadge != nil }, "the demo shows the quiet availability badge")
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
