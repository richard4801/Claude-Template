package studio.muse.app.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import studio.muse.app.data.Credit
import studio.muse.app.data.Member
import studio.muse.app.data.MemberVendor
import studio.muse.app.data.VendorText
import studio.muse.app.ui.LocalContainer
import studio.muse.app.ui.components.Input
import studio.muse.app.ui.components.T
import studio.muse.app.ui.components.press
import studio.muse.app.ui.theme.MuseSpace
import studio.muse.app.ui.theme.muse
import studio.muse.app.ui.theme.radii
import studio.muse.app.ui.theme.roles
import studio.muse.app.ui.theme.scale
import studio.muse.core.Pricing

// Members → a member's "By vendor" (per-vendor money, owner 2026-12-08; the Mac's MemberVendorCredit.swift): their credit
// on each vendor and what's unassigned, and one form to change it: add from the studio, move from or back to unassigned,
// take back, and a daily cap on that vendor.

/** What the form does with the amount. */
enum class VendorMove(val label: String) { ADD("Add"), ASSIGN("From unassigned"), UNASSIGN("To unassigned"), TAKE_BACK("Take back") }

/** The Members row's one line: "On WaveSpeed", "On 2 vendors" or "All unassigned". */
fun vendorSummary(m: Member) = when (m.vendors.size) { 0 -> "All unassigned"; 1 -> "On ${m.vendors[0].shownName}"; else -> "On ${m.vendors.size} vendors" }

/** The most a move can take, in dollars (null = unknown). */
fun vendorRoom(move: VendorMove, on: MemberVendor?, unassignedUsd: Double, studioFree: Double?): Double? = when (move) {
    VendorMove.ADD -> studioFree
    VendorMove.ASSIGN -> unassignedUsd
    VendorMove.UNASSIGN, VendorMove.TAKE_BACK -> on?.usd ?: 0.0
}

/** The line under the amount: where it comes from and how much there is. */
fun vendorHint(move: VendorMove, vendor: String, room: Double?): String {
    val r = room?.let { Pricing.money(it) } ?: "—"
    val v = VendorText.name(vendor)
    return when (move) {
        VendorMove.ADD -> "From the studio's balance onto $v · $r can be sent"
        VendorMove.ASSIGN -> "Moves unassigned credit onto $v · $r unassigned"
        VendorMove.UNASSIGN -> "Moves $v credit back to unassigned · $r on it"
        VendorMove.TAKE_BACK -> "Back to the studio's balance · $r on $v"
    }
}

fun vendorButton(move: VendorMove, usd: Double): String {
    val a = if (usd > 0) " " + Pricing.money(usd) else ""
    return when (move) { VendorMove.ADD -> "Add$a"; VendorMove.ASSIGN, VendorMove.UNASSIGN -> "Move$a"; VendorMove.TAKE_BACK -> "Take back$a" }
}

@Composable
fun MemberVendorCreditPanel(member: Member, onDone: () -> Unit) {
    val c = LocalContainer.current
    val people by c.repo.members.collectAsState()
    val st by c.repo.state.collectAsState()
    val scope = rememberCoroutineScope()
    val m = people.firstOrNull { it.id == member.id } ?: member
    val rate = st.wallet?.tokenUsd ?: Credit.DEFAULT_TOKEN_USD
    var vendor by remember(m.id) { mutableStateOf(m.vendors.firstOrNull()?.vendor ?: "wavespeed") }
    var move by remember(m.id) { mutableStateOf(VendorMove.ADD) }
    var amount by remember(m.id) { mutableStateOf("") }
    var cap by remember(m.id, vendor) { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    val on = m.vendors.firstOrNull { it.vendor == vendor }
    val unassigned = m.unassigned * rate
    val usd = Credit.parseUsd(amount) ?: 0.0
    val room = vendorRoom(move, on, unassigned, st.wallet?.availableToSend)
    val over = room?.let { usd > it + 1e-9 } ?: false
    val ok = usd >= 0.01 && !over && !busy
    val r = muse.roles

    fun submit() {
        if (!ok) return
        busy = true
        scope.launch {
            val tokens = Credit.tokensFor(usd, rate)
            when (move) {
                VendorMove.ADD -> c.repo.transfer(m, tokens, null, vendor).let { (res, err) ->
                    if (res != null) { c.repo.putMemberMoney(res.member); c.repo.toast("Sent ${Pricing.money(usd)} on ${VendorText.name(vendor)} to ${m.email}"); c.repo.loadBalances() }
                    else c.repo.toast(err ?: "Couldn't send the credit")
                }
                VendorMove.TAKE_BACK -> c.repo.reclaim(m, tokens, null, vendor).let { (res, err) ->
                    if (res != null) { c.repo.putMemberMoney(res.member); c.repo.toast("Took back ${Pricing.money(usd)} of ${VendorText.name(vendor)} credit from ${m.email}"); c.repo.loadBalances() }
                    else c.repo.toast(err ?: "Couldn't take the credit back")
                }
                VendorMove.ASSIGN -> c.repo.assignCredit(m, vendor, usd)
                VendorMove.UNASSIGN -> c.repo.assignCredit(m, vendor, -usd)
            }
            amount = ""
            busy = false
        }
    }

    Column(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(muse.radii.container)).background(r.raised)
            .border(1.dp, r.hairline, RoundedCornerShape(muse.radii.container)).padding(MuseSpace.s3).testTag("member_vendors"),
        verticalArrangement = Arrangement.spacedBy(MuseSpace.s3),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            T("${m.shortName}'s credit", muse.scale.heading, r.ink)
            Caption("${Pricing.money(m.usd)} in all · ${Pricing.money(unassigned)} unassigned")
            if (unassigned > 0.004) Caption("Unassigned credit isn't spendable until you move it onto a vendor (From unassigned).")
        }
        Column {
            if (m.vendors.isEmpty()) Caption("No credit on a vendor yet, so they can't run anything.")
            m.vendors.forEach { v ->
                val sel = v.vendor == vendor
                Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).clip(RoundedCornerShape(muse.radii.control)).let { if (sel) it.background(r.field) else it }
                    .press { vendor = v.vendor }.semantics(mergeDescendants = true) { role = Role.RadioButton; contentDescription = "${v.shownName}, ${Pricing.money(v.usd)}" }
                    .padding(horizontal = MuseSpace.s2), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(MuseSpace.s3)) {
                    T(v.shownName, muse.scale.body, r.ink, Modifier.weight(1f), maxLines = 1)
                    if (v.heldTokens > 0) Caption("${Pricing.money(v.heldTokens * rate)} held", maxLines = 1)
                    Caption(v.capPerDayUsd?.let { "${Pricing.money(it)}/day" } ?: "No cap", maxLines = 1)
                    T(Pricing.money(v.usd), muse.scale.body.tabular(), r.ink, maxLines = 1)
                }
            }
        }
        // One vendor at a time: pick it, then what to do.
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(MuseSpace.s1)) {
            VendorText.IDS.forEach { id -> ChoiceChip(VendorText.name(id), id == vendor, { vendor = id }) }
        }
        Caption("${Pricing.money(on?.usd ?: 0.0)} on ${VendorText.name(vendor)} now")
        // What to do: four short choices that scroll on a narrow phone rather than squeeze.
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(MuseSpace.s1)) {
            VendorMove.entries.forEach { mv -> ChoiceChip(mv.label, mv == move, { move = mv }) }
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(MuseSpace.s2)) {
            Input(amount, { amount = Credit.filterInput(it) }, Modifier.weight(1f), placeholder = "5.00", keyboard = KeyboardType.Decimal, calm = true)
            if (move == VendorMove.TAKE_BACK) DangerButton(vendorButton(move, usd), { submit() })
            else PrimaryButton(vendorButton(move, usd), { submit() }, off = !ok, busy = busy)
        }
        if (over) T("That's more than the ${Pricing.money(room ?: 0.0)} ${roomWord(move, vendor)}.", muse.scale.caption, r.danger)
        else Caption(vendorHint(move, vendor, room))
        Column(verticalArrangement = Arrangement.spacedBy(MuseSpace.s1)) {
            T("Daily cap on ${VendorText.name(vendor)}", muse.scale.label, r.ink)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(MuseSpace.s2)) {
                Input(cap, { cap = it.filter { ch -> ch.isDigit() || ch == '.' } }, Modifier.weight(1f),
                    placeholder = on?.capPerDayUsd?.let { Pricing.toFixed(it, 2) } ?: "None", keyboard = KeyboardType.Decimal, calm = true)
                SecondaryButton("Save", {
                    val v = Credit.parseUsd(cap.trim())
                    if (cap.isBlank()) Unit else if (v == null) c.repo.toast("Enter a daily cap like 2.00") else scope.launch { if (c.repo.setVendorCap(m, vendor, v)) cap = "" }
                }, height = 48.dp)
                if (on?.capPerDayUsd != null) TextAction("Clear", { scope.launch { c.repo.setVendorCap(m, vendor, null) } })
            }
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) { SecondaryButton("Done", onDone, height = 48.dp) }
    }
}

private fun roomWord(move: VendorMove, vendor: String) = when (move) {
    VendorMove.ADD -> "the studio can send"
    VendorMove.ASSIGN -> "they have unassigned"
    VendorMove.UNASSIGN, VendorMove.TAKE_BACK -> "they have on ${VendorText.name(vendor)}"
}
