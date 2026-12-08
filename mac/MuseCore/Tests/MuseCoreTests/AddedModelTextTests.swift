import XCTest
@testable import MuseCore

/// Bundle 49: the added model's status and why it's off, inside its provider's browser.
final class AddedModelTextTests: XCTestCase {
    private func model(enabled: Bool, status: String = "ready", price: ProviderPrice? = ProviderPrice(basis: "per_second", costUsd: 0.08)) -> ProviderCustomModel {
        ProviderCustomModel(id: "c1", providerId: "p1", ref: "wavespeed/motion-control", displayName: "Motion Control", enabled: enabled, status: status, price: price)
    }

    func testStatus() {
        XCTAssertEqual(ProviderText.addedStatus(model(enabled: true)), "Added · on")
        XCTAssertEqual(ProviderText.addedStatus(model(enabled: false)), "Added · off")
    }

    func testOffReason() {
        XCTAssertNil(ProviderText.offReason(model(enabled: true)), "on: nothing to explain")
        XCTAssertNil(ProviderText.offReason(model(enabled: false)), "off by choice: the switch says it")
        XCTAssertEqual(ProviderText.offReason(model(enabled: false, price: nil)),
                       "Off · it has no price. Remove it and add it again to pick up today's price.")
        XCTAssertEqual(ProviderText.offReason(model(enabled: false, status: "needs_setup", price: nil)),
                       "Off · it needs setting up before it can run.", "setup comes first")
    }

    func testTurnOnMessageUsesTheServersWords() {
        XCTAssertEqual(ProviderText.turnOnMessage(ApiError("price_required", "Add a price for Motion Control first")), "Add a price for Motion Control first")
        XCTAssertEqual(ProviderText.turnOnMessage(ApiError("price_required", "")), "This model needs a price before it can be switched on.")
        XCTAssertEqual(ProviderText.turnOnMessage(ApiError("provider_unreachable", "socket")), "Couldn't reach the provider just now. Try again in a minute.")
    }

    /// The demo refuses a switch-on without a price, as the server does.
    func testDemoRefusesTurningOnWithoutAPrice() async throws {
        let api = FakeMuseAPI()
        let customs = try await api.customModels()
        guard let c = customs.first(where: { $0.price == nil && $0.missing.isEmpty && $0.uses.contains(where: \.on) }) else {
            throw XCTSkip("no unpriced demo model")
        }
        do { _ = try await api.updateCustomModel(c.id, enabled: true, displayName: nil); XCTFail("switched on without a price") }
        catch let e as ApiError { XCTAssertEqual(e.code, "price_required") }
    }
}
