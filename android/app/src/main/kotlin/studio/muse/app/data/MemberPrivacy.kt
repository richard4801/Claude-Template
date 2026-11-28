package studio.muse.app.data

// Member privacy (owner 2026-11-28; plans/api.md "Member privacy and handing over models"; the Mac's MemberPrivacy.swift):
// a member sees only their own work plus the models the owner hands them; the owner sees everything, with Mine / Everyone
// (`?scope=mine|all`, default mine) on the lists that hold people's own work.

/** Mine / Everyone on one of the owner's lists. */
enum class OwnerScope(val id: String, val label: String) {
    MINE("mine", "Mine"), ALL("all", "Everyone");

    /** The screens that have the switch. */
    enum class Screen { LIBRARY, QUEUE, SUITE, POSTS }

    companion object {
        /** "mine" / "all" → the scope; anything else (null, a typo) → null, which sends nothing. */
        fun of(id: String?): OwnerScope? = entries.firstOrNull { it.id == id }

        /** "v1/takes?scope=all" (null scope: the path as is). */
        fun path(base: String, scope: OwnerScope?): String =
            if (scope == null) base else base + (if ('?' in base) "&" else "?") + "scope=" + scope.id
    }
}

/** The privacy words, as on the Mac. */
object PrivacyText {
    const val MEMBER_NO_MODELS = "No models yet · the studio owner can share one with you"
    const val TAKEN_BACK = "This model was taken back by the studio owner"
    const val NOT_AVAILABLE = "This isn't available to you anymore"
    const val SHARE_HINT = "They see only their own takes."

    /** The Members row's checklist title ("Models maya can use · they see only their own takes"). */
    fun assignedTitle(name: String) = "Models $name can use · they see only their own takes"

    /** "Mia, Ava" or "No models yet". */
    fun assignedSummary(m: Member) = if (m.assignedModels.isEmpty()) "No models yet" else m.assignedModels.joinToString(", ") { it.name }

    /** "Made by maya" for an item someone else made (null when it's the viewer's own or no maker was recorded). */
    fun madeBy(userId: String?, me: String?, members: List<Member>): String? {
        if (userId.isNullOrBlank() || userId == me) return null
        return "Made by " + (members.firstOrNull { it.id == userId }?.shortName ?: "a member")
    }

    /** "maya, theo" or "Nobody yet": who a model is handed to. */
    fun sharedWith(model: Model, members: List<Member>): String =
        model.memberIds.mapNotNull { id -> members.firstOrNull { it.id == id }?.shortName }.joinToString(", ").ifBlank { "Nobody yet" }

    /** A collection's name in menus; someone else's carries their name quietly ("Picks · maya"). Owner only. */
    fun collectionLabel(c: LibraryCollection, owner: Boolean, members: List<Member>): String =
        if (!owner || c.mine) c.name else c.name + " · " + (members.firstOrNull { it.id == c.userId }?.shortName ?: "a member")
}

/** The live event that takes a model back from this member: drop it (don't archive it). */
fun ApiEvent.takenBackModelId(): String? = if (type == "model" && op == "delete" && reason == "unassigned") id else null
