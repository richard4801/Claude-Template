import MuseCore
import SwiftUI

// Member privacy (owner 2026-11-28; MuseCore MemberPrivacy.swift): the owner hands models to members (Members, and a
// model's Shared with), and has Mine / Everyone on Library, Queue, the Suite feed and Posts. A member who loses a model
// is told and taken back.
extension AppStore {
    var privacyAPI: (any MemberPrivacyAPI)? { api as? any MemberPrivacyAPI }

    // MARK: Mine / Everyone

    /// The owner's choice for a screen (Mine when never set).
    func ownerScope(_ s: OwnerScope.Screen) -> OwnerScope { ownerScopes[s] ?? OwnerScope.saved(s) }
    /// What a list asks the server for: the owner's choice; nothing for a member (they always get their own).
    func ownerScopeQuery(_ s: OwnerScope.Screen) -> OwnerScope? { isOwner ? ownerScope(s) : nil }

    /// Mine / Everyone changed on a screen: remembered, and that screen's list read again.
    func setOwnerScope(_ v: OwnerScope, for s: OwnerScope.Screen) {
        guard ownerScope(s) != v else { return }
        ownerScopes[s] = v
        OwnerScope.save(v, for: s)
        if v == .all { loadMembers() } // the makers' names
        let api = self.api
        Task { [self] in
            switch s {
            case .library:
                if let t = try? await api.listTakes(scope: v) { setIfChanged(\.takes, t) }
            case .queue:
                if let j = try? await api.listJobs(scope: v) { setIfChanged(\.jobs, j) }
            case .suite:
                await loadQueue() // the feed reads again on its own (its refresh key carries the choice)
            case .posts:
                if let p = try? await api.listPosts(state: nil, scope: v) { posts = p }
            }
        }
    }

    /// "Made by maya" on an item someone else made, while the owner looks at Everyone (nil otherwise).
    func madeBy(_ userId: String?, on s: OwnerScope.Screen) -> String? {
        guard isOwner, ownerScope(s) == .all else { return nil }
        return PrivacyText.madeBy(userId, me: user?.id, members: members)
    }

    /// The maker of a take: its job's (takes carry no maker of their own).
    func makerOf(_ t: Take) -> String? { t.jobId.flatMap { id in jobs.first { $0.id == id }?.userId } }

    /// A collection's name in the menus; someone else's carries their name quietly ("Picks · maya").
    func collectionLabel(_ c: LibraryCollection) -> String {
        guard isOwner, !c.mine else { return c.name }
        return c.name + " · " + (members.first { $0.id == c.userId }?.shortName ?? "a member")
    }

    // MARK: Handing models over (owner)

    /// A member's models ticked or unticked (Members → Assign models). Shown at once; on failure it goes back and says why.
    func setMemberModel(_ member: Member, modelId: String, on: Bool) {
        guard let api = privacyAPI, let i = members.firstIndex(where: { $0.id == member.id }) else { return }
        let before = members[i]
        var ids = before.assignedModels.map(\.id).filter { $0 != modelId }
        if on { ids.append(modelId) }
        members[i].assignedModels = ids.compactMap { id in models.first { $0.id == id }.map { AssignedModel(id: $0.id, name: $0.name) } }
        setModelMemberLocally(modelId, userId: member.id, on: on)
        Task { [self] in
            do {
                let saved = try await api.setMemberModels(member.id, modelIds: ids)
                if let j = members.firstIndex(where: { $0.id == saved.id }) { members[j].assignedModels = saved.assignedModels }
            } catch {
                if let j = members.firstIndex(where: { $0.id == before.id }) { members[j] = before }
                setModelMemberLocally(modelId, userId: member.id, on: !on)
                showToast("Couldn't change \(member.shortName)'s models · \((error as? ApiError)?.friendlyMessage ?? error.localizedDescription)")
            }
        }
    }

    /// A model's Shared with: a member ticked or unticked. Shown at once; on failure it goes back and says why.
    func setModelShared(_ model: MuseModel, userId: String, on: Bool) {
        guard let api = privacyAPI, let i = models.firstIndex(where: { $0.id == model.id }) else { return }
        let before = models[i].memberIds
        var ids = before.filter { $0 != userId }
        if on { ids.append(userId) }
        models[i].memberIds = ids
        setMemberModelLocally(userId, model: model, on: on)
        Task { [self] in
            do {
                let saved = try await api.setModelMembers(model.id, userIds: ids)
                if let j = models.firstIndex(where: { $0.id == model.id }) { models[j].memberIds = saved }
            } catch {
                if let j = models.firstIndex(where: { $0.id == model.id }) { models[j].memberIds = before }
                setMemberModelLocally(userId, model: model, on: !on)
                showToast("Couldn't change who can use \(model.shortName) · \((error as? ApiError)?.friendlyMessage ?? error.localizedDescription)")
            }
        }
    }

    private func setModelMemberLocally(_ modelId: String, userId: String, on: Bool) {
        guard let i = models.firstIndex(where: { $0.id == modelId }) else { return }
        var ids = models[i].memberIds.filter { $0 != userId }
        if on { ids.append(userId) }
        models[i].memberIds = ids
    }

    private func setMemberModelLocally(_ userId: String, model: MuseModel, on: Bool) {
        guard let i = members.firstIndex(where: { $0.id == userId }) else { return }
        var list = members[i].assignedModels.filter { $0.id != model.id }
        if on { list.append(AssignedModel(id: model.id, name: model.name)) }
        members[i].assignedModels = list
    }

    /// The members a model is handed to, by name ("maya, theo"); "Nobody yet" when none.
    func sharedWithLine(_ m: MuseModel) -> String {
        let names = m.memberIds.compactMap { id in members.first { $0.id == id }?.shortName }
        return names.isEmpty ? "Nobody yet" : names.joined(separator: ", ")
    }

    /// "Made by maya" on a model a member made (owner only).
    func modelMadeBy(_ m: MuseModel) -> String? {
        guard isOwner, let by = m.createdBy, by != user?.id else { return nil }
        return PrivacyText.madeBy(by, me: user?.id, members: members)
    }

    // MARK: A member loses access

    /// The owner took a model back from this member: it leaves, and if it's open the member is told and taken back.
    func modelTakenBack(_ id: String) {
        let open = screen == .profile && profileModelId == id
        models.removeAll { $0.id == id }
        outfits.removeAll { $0.modelId == id }
        if modelId == id, let next = models.first(where: { !$0.isDraft }) ?? models.first { modelId = next.id }
        if profileModelId == id, let next = models.first { profileModelId = next.id }
        if open {
            go(.models)
            showToast(PrivacyText.takenBack)
        }
    }
}
