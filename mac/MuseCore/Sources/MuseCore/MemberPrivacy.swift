import Foundation

// Member privacy (owner 2026-11-28; server auth/access.ts, plans/api.md "Member privacy and handing over models"): a
// member sees only their own work plus the models the owner hands them; the owner sees everything, with Mine / Everyone
// (`?scope=mine|all`, default mine) on the lists that hold people's own work.

/// Mine / Everyone on one of the owner's lists. Remembered per screen.
public enum OwnerScope: String, CaseIterable, Sendable {
    case mine, all

    public var label: String { self == .mine ? "Mine" : "Everyone" }

    /// The screens that have the switch.
    public enum Screen: String, Sendable { case library, queue, suite, posts }

    static func key(_ s: Screen) -> String { "ownerScope.\(s.rawValue)" }
    /// The saved choice (Mine when never set).
    public static func saved(_ s: Screen, defaults: UserDefaults = .standard) -> OwnerScope {
        defaults.string(forKey: key(s)).flatMap(OwnerScope.init(rawValue:)) ?? .mine
    }
    public static func save(_ v: OwnerScope, for s: Screen, defaults: UserDefaults = .standard) { defaults.set(v.rawValue, forKey: key(s)) }

    /// "v1/takes?scope=all" (nil scope: the path as is).
    public static func path(_ base: String, _ scope: OwnerScope?) -> String {
        guard let scope else { return base }
        return base + (base.contains("?") ? "&" : "?") + "scope=" + scope.rawValue
    }
}

/// Owner only: who a model is handed to (both PUTs replace the list; [] = nobody).
public protocol MemberPrivacyAPI: Sendable {
    /// PUT /v1/members/{id}/models {modelIds} → the member with its assignedModels.
    func setMemberModels(_ memberId: String, modelIds: [String]) async throws -> Member
    /// GET /v1/models/{id}/members → the member ids it's handed to.
    func modelMembers(_ modelId: String) async throws -> [String]
    /// PUT /v1/models/{id}/members {userIds} → the ids now.
    func setModelMembers(_ modelId: String, userIds: [String]) async throws -> [String]
}

public enum PrivacyText {
    /// The Members row's line ("Models mia can use · they see only their own takes").
    public static func assignedTitle(_ name: String) -> String { "Models \(name) can use · they see only their own takes" }
    /// "Mia, Ava" or "None yet".
    public static func assignedSummary(_ m: Member) -> String {
        m.assignedModels.isEmpty ? "No models yet" : m.assignedModels.map(\.name).joined(separator: ", ")
    }
    public static let memberNoModels = "No models yet · the studio owner can share one with you"
    public static let takenBack = "This model was taken back by the studio owner"
    public static let notAvailable = "This isn't available to you anymore"
    /// "Made by mia" for an item someone else made (nil when it's the viewer's own or unknown).
    public static func madeBy(_ userId: String?, me: String?, members: [Member]) -> String? {
        guard let userId, !userId.isEmpty, userId != me else { return nil }
        let name = members.first { $0.id == userId }?.shortName ?? "a member"
        return "Made by \(name)"
    }
}

public struct ModelMembersBody: Codable, Equatable, Sendable {
    public var modelId: String?
    public var userIds: [String]
    public init(modelId: String? = nil, userIds: [String]) {
        self.modelId = modelId
        self.userIds = userIds
    }
    enum CodingKeys: String, CodingKey { case modelId, userIds }
    public init(from d: Decoder) throws {
        let c = try d.container(keyedBy: CodingKeys.self)
        modelId = c.o(.modelId)
        userIds = c.v(.userIds, [])
    }
}

extension HTTPMuseAPI: MemberPrivacyAPI {
    struct ModelIdsBody: Encodable, Equatable { var modelIds: [String] }
    struct UserIdsBody: Encodable, Equatable { var userIds: [String] }
    public func setMemberModels(_ memberId: String, modelIds: [String]) async throws -> Member {
        try await suiteCall("PUT", "v1/members/\(Self.pathId(memberId))/models", body: try JSONEncoder().encode(ModelIdsBody(modelIds: modelIds)))
    }
    public func modelMembers(_ modelId: String) async throws -> [String] {
        let r: ModelMembersBody = try await suiteCall("GET", "v1/models/\(Self.pathId(modelId))/members")
        return r.userIds
    }
    public func setModelMembers(_ modelId: String, userIds: [String]) async throws -> [String] {
        let r: ModelMembersBody = try await suiteCall("PUT", "v1/models/\(Self.pathId(modelId))/members",
                                                      body: try JSONEncoder().encode(UserIdsBody(userIds: userIds)))
        return r.userIds
    }
}
