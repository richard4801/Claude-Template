package studio.muse.app.data

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import studio.muse.core.Pricing

// Per-vendor money (owner 2026-12-08; plans/api.md "Per-vendor money and members' Claude"; the Mac's VendorMoney.swift).
// Every run is paid from one of the owner's vendor accounts; the owner gives members credit per vendor. Strict: a member's
// run spends only its own vendor's credit, never unassigned credit.

/** A member's credit on one vendor (Member.vendors). */
@Serializable
data class MemberVendor(
    val vendor: String,
    val name: String = "",
    val tokens: Long = 0,
    val usd: Double = 0.0,
    val heldTokens: Long = 0,
    /** USD per day on this vendor; null = no cap of its own. */
    val capPerDayUsd: Double? = null,
) {
    val shownName get() = name.ifBlank { VendorText.name(vendor) }
}

/** GET /v1/balances: the owner's vendor accounts, or a member's credit. */
sealed interface BalancesView {
    data class Owner(val b: OwnerBalances) : BalancesView
    data class Member(val b: MemberBalances) : BalancesView

    companion object {
        /** By `role` (a member's view when it's missing). */
        fun decode(json: Json, e: JsonElement): BalancesView {
            val role = runCatching { e.jsonObject["role"]?.jsonPrimitive?.content }.getOrNull()
            return if (role == "owner") Owner(json.decodeFromJsonElement(OwnerBalances.serializer(), e))
            else Member(json.decodeFromJsonElement(MemberBalances.serializer(), e))
        }
    }
}

@Serializable
data class OwnerTotal(val usd: Double = 0.0, val complete: Boolean = true, val missing: List<String> = emptyList(), val label: String = "")

/** One of the owner's vendor accounts. */
@Serializable
data class VendorBalance(
    val vendor: String,
    val name: String = "",
    /** The live balance; null when the vendor has no balance API or it couldn't be read ([reason] says which). */
    val balanceUsd: Double? = null,
    /** vendor | simulated | unavailable */
    val source: String = "",
    val reason: String? = null,
    val checkedAt: Long? = null,
    val allocatedUsd: Double = 0.0,
    val unallocatedUsd: Double? = null,
    val spentMonthUsd: Double = 0.0,
    /** The part of this month's spend that is MUSE's quote, not the vendor's metered cost. */
    val estimatedMonthUsd: Double = 0.0,
) {
    val shownName get() = name.ifBlank { VendorText.name(vendor) }
}

@Serializable
data class OwnerBalances(
    val total: OwnerTotal = OwnerTotal(),
    val vendors: List<VendorBalance> = emptyList(),
    val membersUnassignedUsd: Double = 0.0,
    val membersUnassignedNote: String? = null,
    val tokenUsd: Double = 0.01,
)

@Serializable
data class MemberTotal(val usd: Double = 0.0, val label: String = "")

@Serializable
data class MemberVendorBalance(
    val vendor: String,
    val name: String = "",
    val loadedUsd: Double = 0.0,
    val spentUsd: Double = 0.0,
    val heldUsd: Double = 0.0,
    val leftUsd: Double = 0.0,
    val leftTokens: Long = 0,
    val capPerDayUsd: Double? = null,
    val todayUsd: Double = 0.0,
) {
    val shownName get() = name.ifBlank { VendorText.name(vendor) }
}

@Serializable
data class UnassignedCredit(
    val leftUsd: Double = 0.0,
    val leftTokens: Long = 0,
    val heldUsd: Double = 0.0,
    val spentUsd: Double = 0.0,
    val spendable: Boolean = false,
    val note: String? = null,
)

@Serializable
data class MemberBalances(
    val total: MemberTotal = MemberTotal(),
    val vendors: List<MemberVendorBalance> = emptyList(),
    val unassigned: UnassignedCredit = UnassignedCredit(),
    val tokenUsd: Double = 0.01,
)

/** GET /v1/balances/history: one money movement or charge. */
@Serializable
data class BalanceHistoryItem(
    val id: String,
    val at: Long = 0,
    val kind: String = "",
    val vendor: String? = null,
    val name: String = "",
    val usd: Double = 0.0,
    /** actual (metered by the vendor) | estimated (MUSE's quote) */
    val cost: String = "actual",
    val jobId: String? = null,
    val note: String? = null,
) {
    val estimated get() = cost == "estimated"
    /** Unassigned-credit rows: the server sends vendor "unassigned" (later perhaps null); both mean no vendor. */
    val vendorId: String? get() = vendor?.takeIf { it.isNotBlank() && it != "unassigned" }
    val shownName get() = vendorId?.let { v -> name.takeIf { it.isNotBlank() && !it.equals("unassigned", true) } ?: VendorText.name(v) } ?: UNASSIGNED_LABEL

    companion object { const val UNASSIGNED_LABEL = "Studio · Unassigned credit" }
}

@Serializable
data class BalanceHistory(val items: List<BalanceHistoryItem> = emptyList())

/** POST /v1/wallets/assign: > 0 moves unassigned credit onto the vendor, < 0 back. */
@Serializable
data class AssignBody(val userId: String, val vendor: String, val tokens: Long)

@Serializable
data class MemberReply(val member: Member)

/** PATCH /v1/members/:id/vendors/:vendor {capPerDay}: null is sent (it clears the cap). */
fun vendorCapBody(capPerDay: Double?): JsonObject = JsonObject(mapOf("capPerDay" to (capPerDay?.let { JsonPrimitive(it) } ?: JsonNull)))

/** The words for vendor money (the Mac's VendorText). */
object VendorText {
    private val NAMES = mapOf(
        "replicate" to "Replicate", "fal" to "fal", "higgsfield" to "Higgsfield", "wavespeed" to "WaveSpeed", "muapi" to "Muapi",
        "runpod" to "RunPod", "anthropic" to "Anthropic", "assemblyai" to "AssemblyAI", "gemini" to "Gemini",
    )
    val IDS = listOf("replicate", "fal", "higgsfield", "wavespeed", "muapi", "runpod", "anthropic", "assemblyai", "gemini")
    fun name(id: String) = NAMES[id] ?: id.replaceFirstChar { it.uppercase() }

    /** Strict per-vendor credit: unassigned credit pays for nothing until it's on a vendor. */
    const val UNASSIGNED_NOTE = "Not spendable until the studio owner assigns it to a provider"

    /** What a member can spend: their vendor credit only (never the unassigned part). */
    fun spendable(m: MemberBalances): Double = m.vendors.sumOf { it.leftUsd }

    /** The owner's total: "$20.75" or "$20.75 · 2 not readable". */
    fun ownerTotal(t: OwnerTotal): String {
        val money = Pricing.money(t.usd)
        return if (t.complete || t.missing.isEmpty()) money else "$money · ${t.missing.size} not readable"
    }

    /** A vendor's balance, or why there isn't one. */
    fun balanceLine(v: VendorBalance): String =
        v.balanceUsd?.let { Pricing.money(it) + if (v.source == "simulated") " · demo" else "" } ?: v.reason ?: "Balance not available from ${v.shownName}"

    /** "$12.40 spent this month · $3.10 estimated" */
    fun monthLine(v: VendorBalance): String {
        val spent = "${Pricing.money(v.spentMonthUsd)} spent this month"
        return if (v.estimatedMonthUsd > 0.004) "$spent · ${Pricing.money(v.estimatedMonthUsd)} estimated" else spent
    }

    /** 402 no_vendor's words when the server sends none. */
    const val NO_VENDOR = "This can't be charged to a provider yet · ask the studio owner"

    /** A run refused for want of one vendor's credit (members only). */
    fun notEnough(vendor: String?): String =
        if (vendor.isNullOrBlank()) "Not enough credit · ask the studio owner to add more" else "Not enough ${name(vendor)} credit · ask the studio owner to add more"

    /** The plain words for a money refusal ([member] decides whether the member-only "ask the owner" line applies); null otherwise. */
    fun refusal(code: String, message: String?, vendor: String?, member: Boolean): String? {
        val msg = message?.trim().orEmpty()
        return when (code) {
            "insufficient_tokens" -> if (member && vendor != null) notEnough(vendor) else null
            // A run that can't be charged to any provider yet: the server's words as they are (members only).
            "no_vendor" -> if (member) msg.ifEmpty { NO_VENDOR } else null
            "over_vendor_balance" -> msg.ifEmpty { "That's more than ${vendor?.let { name(it) } ?: "that vendor"}'s balance leaves for members" }
            "over_vendor_day_limit", "members_claude_off" -> msg.ifEmpty { null }
            else -> null
        }
    }

    /** A history row's amount: "+$5.00" or "−$0.42". */
    fun signed(usd: Double): String = if (usd > 0) "+" + Pricing.money(usd) else if (usd < 0) "−" + Pricing.money(-usd) else Pricing.money(0.0)
}

/** Members' Claude in the app (on the studio's key, paid from each member's Anthropic credit). */
@Serializable
data class ClaudeMembersInApp(
    /** The owner switched it on. */
    val enabled: Boolean = false,
    /** The server has an Anthropic key to run it on. */
    val available: Boolean = false,
    /** The members' model (the Sonnet tier when the owner hasn't picked one). */
    val model: String = DEFAULT_MODEL,
    /** A member's own Anthropic credit (member view only). */
    val creditUsd: Double? = null,
) {
    companion object {
        const val DEFAULT_MODEL = "claude-sonnet-5-5"
        /** The picker's choices: the Sonnet tier first (the default). */
        val MODELS = listOf("claude-sonnet-5-5" to "Sonnet 5.5", "claude-opus-5-5" to "Opus 5.5", "claude-haiku-5-5" to "Haiku 5.5")
    }
}

/** PATCH /v1/claude/settings for members' Claude: only what's set goes. [model]: `Some(null)` sends null (the Sonnet tier). */
data class ClaudeMembersPatch(val enabled: Boolean? = null, val model: Pick? = null) {
    data class Pick(val id: String?)

    fun body(): JsonObject = JsonObject(buildMap {
        enabled?.let { put("membersEnabled", JsonPrimitive(it)) }
        model?.let { put("membersModel", it.id?.let { id -> JsonPrimitive(id) } ?: JsonNull) }
    })
}

/** Members' Claude chat (the Mac's MemberChat): who runs turns on the server, and the plain lines. */
object MemberChat {
    const val OFF_LINE = "Claude in the app is off for members · ask the studio owner"
    const val DAY_LIMIT = "You've reached today's Claude limit · ask the studio owner"

    /** Turns run on the server: a member, or an owner without Claude Code on a Mac, when the server can run it. */
    fun usesServer(owner: Boolean, macReady: Boolean, members: ClaudeMembersInApp?): Boolean {
        val m = members ?: return false
        if (!m.available) return false
        return !owner || !macReady
    }

    /**
     * The one line a member sees instead of a composer that can't send (null when Claude is there for them). Android is
     * stricter than the Mac: a member on a server that doesn't offer members' Claude gets it too, since a member's turn
     * must never go through the owner's Mac relay.
     */
    fun offNotice(owner: Boolean, members: ClaudeMembersInApp?): String? =
        if (owner || (members != null && members.enabled && members.available)) null else OFF_LINE

    /** A refusal or failure in plain words: Claude off, no Anthropic credit, the day's limit, else the server's words. */
    fun words(code: String?, message: String?, vendor: String? = null): String = when (code) {
        "members_claude_off" -> OFF_LINE
        "no_vendor" -> message?.trim()?.ifEmpty { null } ?: VendorText.NO_VENDOR
        "insufficient_tokens" -> VendorText.notEnough(vendor ?: "anthropic")
        "over_vendor_day_limit" -> message?.trim()?.ifEmpty { null } ?: DAY_LIMIT
        else -> message?.trim()?.ifEmpty { null } ?: "Claude couldn't finish"
    }

    /** Refusals another try meets the same way: no "Try again" for them. */
    val REFUSALS = setOf("insufficient_tokens", "no_vendor", "members_claude_off", "over_vendor_day_limit")
    fun isRefusal(code: String?) = code in REFUSALS

    /** These lines are shown as they are. */
    fun isPlain(s: String) = s == OFF_LINE || s == DAY_LIMIT || s.startsWith("Not enough ") || s.endsWith("ask the studio owner")
}
