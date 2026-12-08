package studio.muse.app.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import studio.muse.app.data.BalanceHistoryItem
import studio.muse.app.data.BalancesView
import studio.muse.app.data.MemberBalances
import studio.muse.app.data.OwnerBalances
import studio.muse.app.data.VendorText
import studio.muse.app.ui.LocalContainer
import studio.muse.app.ui.components.T
import studio.muse.app.ui.theme.MuseSpace
import studio.muse.app.ui.theme.muse
import studio.muse.app.ui.theme.roles
import studio.muse.app.ui.theme.scale
import studio.muse.core.Pricing

// Settings → Balances (per-vendor money, owner 2026-12-08; the Mac's BalancesSettings.swift). The owner sees each vendor
// account: its live balance (or why it can't be read), what members hold on it, what's left and this month's spend (the
// estimated part marked). A member sees their credit per provider and a total of what they can spend; unassigned credit is
// one quiet line apart. Both get the history (a member's own only).

/** The top bar's balance: a member's spendable vendor credit, or the owner's readable vendor total (null: not loaded). */
fun topBalance(v: BalancesView?): String? = when (v) {
    is BalancesView.Member -> Pricing.money(VendorText.spendable(v.b))
    is BalancesView.Owner -> VendorText.ownerTotal(v.b.total)
    null -> null
}

@Composable
fun BalancesScreen() {
    val c = LocalContainer.current
    val view by c.repo.balances.collectAsState()
    val error by c.repo.balancesError.collectAsState()
    val history by c.repo.balanceHistory.collectAsState()
    var settled by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { c.repo.loadBalances(); settled = true }
    SectionPage(SettingsSection.BALANCES) { BalancesContent(view, history, error, settled) }
}

@Composable
internal fun BalancesContent(view: BalancesView?, history: List<BalanceHistoryItem>, error: String?, settled: Boolean) {
    val c = LocalContainer.current
    val scope = rememberCoroutineScope()
    when {
        view is BalancesView.Owner -> OwnerBalancesView(view.b)
        view is BalancesView.Member -> MemberBalancesView(view.b)
        error != null && settled -> ErrorState("Balances didn't load", error, onAction = { scope.launch { c.repo.loadBalances(fresh = true) } })
        else -> Column(verticalArrangement = Arrangement.spacedBy(MuseSpace.s4)) {
            Skeleton(Modifier.fillMaxWidth(.4f).heightIn(min = 36.dp))
            SkeletonLines(4)
        }
    }
    if (view != null) HistoryList(history, mine = view is BalancesView.Member)
}

/** One big figure with its label and a quiet line under it. */
@Composable
private fun Figure(label: String, value: String, note: String?, modifier: Modifier = Modifier) {
    val r = muse.roles
    Column(modifier.semantics(mergeDescendants = true) {}, verticalArrangement = Arrangement.spacedBy(2.dp)) {
        T(label, muse.scale.caption, r.ink2)
        T(value, muse.scale.title.tabular(), r.ink, maxLines = 1)
        note?.let { Caption(it) }
    }
}

// ---------------------------------------------------------------- member

@Composable
private fun MemberBalancesView(m: MemberBalances) {
    val r = muse.roles
    Column(Modifier.testTag("balances_member"), verticalArrangement = Arrangement.spacedBy(MuseSpace.s6)) {
        // Strict per-vendor credit: only vendor credit is spendable; unassigned is one quiet line.
        Figure("Left to spend", Pricing.money(VendorText.spendable(m)), "Across your providers")
        SettingsGroup("Your credit") {
            if (m.vendors.isEmpty()) Caption("No credit on any provider yet · the studio owner adds it.")
            m.vendors.forEach { v ->
                val today = v.capPerDayUsd?.let { "Today ${Pricing.money(v.todayUsd)} of ${Pricing.money(it)}" } ?: "Today ${Pricing.money(v.todayUsd)}"
                val held = if (v.heldUsd > 0.004) " · ${Pricing.money(v.heldUsd)} held" else ""
                Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(vertical = MuseSpace.s2)
                    .semantics(mergeDescendants = true) { contentDescription = "${v.shownName}, ${Pricing.money(v.leftUsd)} left" },
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(MuseSpace.s3)) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        T(v.shownName, muse.scale.body, r.ink, maxLines = 1)
                        Caption("${Pricing.money(v.loadedUsd)} loaded · ${Pricing.money(v.spentUsd)} spent$held", maxLines = 2)
                        Caption(today, maxLines = 1)
                    }
                    Column(horizontalAlignment = Alignment.End) {
                        T(Pricing.money(v.leftUsd), muse.scale.body.tabular(), r.ink, maxLines = 1)
                        Caption("left", maxLines = 1)
                    }
                }
            }
            if (m.unassigned.leftUsd > 0.004) Caption("${Pricing.money(m.unassigned.leftUsd)} unassigned · ${VendorText.UNASSIGNED_NOTE}",
                Modifier.padding(top = MuseSpace.s2).testTag("unassigned_line"))
        }
        Caption("The studio owner adds credit for each provider. A run spends only its own provider's credit.")
    }
}

// ---------------------------------------------------------------- owner

@Composable
private fun OwnerBalancesView(o: OwnerBalances) {
    val c = LocalContainer.current
    val scope = rememberCoroutineScope()
    var checking by remember { mutableStateOf(false) }
    val r = muse.roles
    val given = o.vendors.sumOf { it.allocatedUsd }
    Column(Modifier.testTag("balances_owner"), verticalArrangement = Arrangement.spacedBy(MuseSpace.s6)) {
        Figure("On your vendors", Pricing.money(o.total.usd),
            if (o.total.complete) "Read live from each vendor" else "Not readable: " + o.total.missing.joinToString(", "))
        Row(horizontalArrangement = Arrangement.spacedBy(MuseSpace.s5)) {
            Figure("Given to members", Pricing.money(given), "On vendors", Modifier.weight(1f))
            Figure("Members' unassigned", Pricing.money(o.membersUnassignedUsd), "Not spendable until you assign it", Modifier.weight(1f))
        }
        Column(verticalArrangement = Arrangement.spacedBy(MuseSpace.s2)) {
            Heading("Vendors") {
                TextAction(if (checking) "Checking…" else "Check again", {
                    if (!checking) { checking = true; scope.launch { c.repo.loadBalances(fresh = true); checking = false } }
                })
            }
            o.vendors.forEach { v ->
                Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(vertical = MuseSpace.s2).semantics(mergeDescendants = true) {},
                    horizontalArrangement = Arrangement.spacedBy(MuseSpace.s3)) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        T(v.shownName, muse.scale.body, r.ink, maxLines = 1)
                        val members = if (v.allocatedUsd > 0) "Members ${Pricing.money(v.allocatedUsd)}" else "Members —"
                        val notGiven = v.unallocatedUsd?.let { " · not given ${Pricing.money(it)}" } ?: ""
                        Caption(members + notGiven, maxLines = 1)
                        Caption(VendorText.monthLine(v), maxLines = 2)
                    }
                    T(VendorText.balanceLine(v), if (v.balanceUsd != null) muse.scale.body.tabular() else muse.scale.caption,
                        if (v.balanceUsd != null) r.ink else r.ink2, Modifier.weight(.8f), align = androidx.compose.ui.text.style.TextAlign.End, maxLines = 3)
                }
            }
        }
        Caption("Members' credit on a vendor can't be more than that vendor's balance. Estimated is MUSE's quote where the vendor doesn't report what a run cost.")
    }
}

// ---------------------------------------------------------------- history

@Composable
private fun HistoryList(items: List<BalanceHistoryItem>, mine: Boolean) {
    val r = muse.roles
    SettingsGroup(if (mine) "Your history" else "History") {
        if (items.isEmpty()) Caption("Nothing yet.")
        items.forEach { h ->
            Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(vertical = MuseSpace.s1).semantics(mergeDescendants = true) {},
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(MuseSpace.s3)) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    T(h.note ?: h.kind.replaceFirstChar { it.uppercase() }, muse.scale.body, r.ink, maxLines = 1)
                    Caption(listOfNotNull(date(h.at), h.shownName, "Estimated".takeIf { h.estimated }).joinToString(" · "), maxLines = 1)
                }
                T(VendorText.signed(h.usd), muse.scale.body.tabular(), if (h.usd > 0) r.positive else r.ink, maxLines = 1)
            }
        }
    }
}

private fun date(ms: Long): String =
    java.text.SimpleDateFormat("MMM d, HH:mm", java.util.Locale.ENGLISH).format(java.util.Date(ms))
