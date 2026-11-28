import XCTest
@testable import MuseCore

/// Member privacy (owner 2026-11-28): members see their own work plus the models handed to them; the owner hands models
/// over and has Mine / Everyone. Decoding (and older servers), the paths and bodies, the words, and demo mode.
final class MemberPrivacyTests: XCTestCase {
    func testFieldsDecodeAndOlderServersStillDo() throws {
        let m = try JSONDecoder().decode(Member.self, from: Data(#"{"id":"u_maya","email":"maya@studio.com","role":"member","assignedModels":[{"id":"m1","name":"Mia"}]}"#.utf8))
        XCTAssertEqual(m.assignedModels, [AssignedModel(id: "m1", name: "Mia")])
        XCTAssertEqual(m.shortName, "maya")
        XCTAssertEqual(PrivacyText.assignedSummary(m), "Mia")
        let old = try JSONDecoder().decode(Member.self, from: Data(#"{"id":"u_1","email":"a@b.c"}"#.utf8))
        XCTAssertTrue(old.assignedModels.isEmpty)
        XCTAssertEqual(PrivacyText.assignedSummary(old), "No models yet")
        let model = try JSONDecoder().decode(MuseModel.self, from: Data(#"{"id":"m1","name":"Mia","memberIds":["u_maya"],"createdBy":"u_theo"}"#.utf8))
        XCTAssertEqual(model.memberIds, ["u_maya"])
        XCTAssertEqual(model.createdBy, "u_theo")
        let oldModel = try JSONDecoder().decode(MuseModel.self, from: Data(#"{"id":"m2","name":"Ava"}"#.utf8))
        XCTAssertTrue(oldModel.memberIds.isEmpty)
        XCTAssertNil(oldModel.createdBy)
        let post = try JSONDecoder().decode(Post.self, from: Data(#"{"id":"p1","userId":"u_maya"}"#.utf8))
        XCTAssertEqual(post.userId, "u_maya")
        let event = try JSONDecoder().decode(ApiEvent.self, from: Data(#"{"type":"model","op":"delete","id":"m1","reason":"unassigned"}"#.utf8))
        XCTAssertEqual(LiveEvents.isModelTakenBack(event), "m1")
        let plainDelete = try JSONDecoder().decode(ApiEvent.self, from: Data(#"{"type":"model","op":"delete","id":"m1"}"#.utf8))
        XCTAssertNil(LiveEvents.isModelTakenBack(plainDelete))
        XCTAssertEqual(LiveEvents.isModelDelete(plainDelete), "m1")
    }

    func testScopePathsBodiesAndWords() throws {
        XCTAssertEqual(OwnerScope.path("v1/takes", .all), "v1/takes?scope=all")
        XCTAssertEqual(OwnerScope.path("v1/posts?state=posted", .mine), "v1/posts?state=posted&scope=mine")
        XCTAssertEqual(OwnerScope.path("v1/jobs", nil), "v1/jobs")
        XCTAssertTrue(SuiteFeedQuery(tool: ["shot"], scope: "all").queryString.hasSuffix("scope=all"))
        XCTAssertFalse(SuiteFeedQuery(tool: ["shot"]).queryString.contains("scope"))
        XCTAssertFalse(SuiteFeedQuery(scope: "everyone").queryString.contains("scope"), "only mine or all is sent")
        let d = try XCTUnwrap(UserDefaults(suiteName: "privacy-tests-\(UUID().uuidString)"))
        XCTAssertEqual(OwnerScope.saved(.library, defaults: d), .mine, "Mine by default")
        OwnerScope.save(.all, for: .library, defaults: d)
        XCTAssertEqual(OwnerScope.saved(.library, defaults: d), .all)
        XCTAssertEqual(OwnerScope.saved(.queue, defaults: d), .mine, "remembered per screen")
        func json<T: Encodable>(_ v: T) throws -> [String: Any] { try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(v)) as? [String: Any]) }
        XCTAssertEqual(try json(HTTPMuseAPI.ModelIdsBody(modelIds: ["m1"]))["modelIds"] as? [String], ["m1"])
        XCTAssertEqual(try json(HTTPMuseAPI.UserIdsBody(userIds: []))["userIds"] as? [String], [], "[] = nobody")
        let members = [Member(id: "u_maya", email: "maya@studio.com")]
        XCTAssertEqual(PrivacyText.madeBy("u_maya", me: "u1", members: members), "Made by maya")
        XCTAssertNil(PrivacyText.madeBy("u1", me: "u1", members: members), "your own: no label")
        XCTAssertNil(PrivacyText.madeBy(nil, me: "u1", members: members), "no maker recorded: no label")
        XCTAssertEqual(PrivacyText.assignedTitle("maya"), "Models maya can use · they see only their own takes")
        XCTAssertEqual(PrivacyText.memberNoModels, "No models yet · the studio owner can share one with you")
    }

    func testDemoHandsModelsOverBothWays() async throws {
        let api = FakeMuseAPI()
        _ = try await api.signIn(SignInRequest(email: "owner@studio.com", password: "x"))
        let models = try await api.listModels()
        let mia = try XCTUnwrap(models.first)
        let maya = try await api.setMemberModels("u_maya", modelIds: [mia.id])
        XCTAssertEqual(maya.assignedModels.map(\.id), [mia.id])
        let shared = try await api.modelMembers(mia.id)
        XCTAssertEqual(shared, ["u_maya"], "both forms write the same list")
        let both = try await api.setModelMembers(mia.id, userIds: ["u_maya", "u_theo", "u_maya"])
        XCTAssertEqual(both, ["u_maya", "u_theo"])
        let listed = try await api.listModels()
        XCTAssertEqual(listed.first { $0.id == mia.id }?.memberIds, ["u_maya", "u_theo"], "the owner sees who it's handed to")
        let team = try await api.listMembers()
        XCTAssertEqual(team.first { $0.id == "u_theo" }?.assignedModels.map(\.id), [mia.id])
        do { _ = try await api.setModelMembers(mia.id, userIds: ["u_nobody"]); XCTFail("only studio members") } catch let e as ApiError { XCTAssertEqual(e.code, "bad_request") }
        let none = try await api.setMemberModels("u_maya", modelIds: [])
        XCTAssertTrue(none.assignedModels.isEmpty, "[] takes them all back")
    }
}

/// Member privacy (server 79688477): a member sees only the models handed to them, so the contract tests that work as a
/// member hand them the owner's models first (as server/api's own tests do).
func handOwnersModels(_ boss: HTTPMuseAPI, to userId: String) async throws {
    let ids = try await boss.listModels().map(\.id)
    _ = try await boss.setMemberModels(userId, modelIds: ids)
}
