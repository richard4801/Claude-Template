package studio.muse.app.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import studio.muse.app.data.Member
import studio.muse.app.data.Model
import studio.muse.app.data.OwnerScope
import studio.muse.app.data.PrivacyText
import studio.muse.app.ui.LocalContainer
import studio.muse.app.ui.components.RefImage
import studio.muse.app.ui.components.T
import studio.muse.app.ui.components.press
import studio.muse.app.ui.theme.Ic
import studio.muse.app.ui.theme.MuseSpace
import studio.muse.app.ui.theme.muse
import studio.muse.app.ui.theme.radii
import studio.muse.app.ui.theme.roles
import studio.muse.app.ui.theme.scale

// Member privacy (owner 2026-11-28; the Mac's PrivacyViews.swift): Mine / Everyone on the owner's lists, the maker's name
// on someone else's item, and the two checklists that hand models over (a member's models; a model's people). Members
// never see any of it.

/** Is the signed-in person the studio owner (the prefs' role; demo mode follows it too)? */
@Composable
fun isOwnerNow(): Boolean {
    val prefs by LocalContainer.current.prefs.collectAsState()
    return prefs.owner
}

/** "Mine | Everyone" on Library, Queue, the Suite feed and Posts. Owner only. */
@Composable
fun OwnerScopeSeg(screen: OwnerScope.Screen, modifier: Modifier = Modifier) {
    if (!isOwnerNow()) return
    val repo = LocalContainer.current.repo
    val scopes by repo.scopes.collectAsState()
    val now = scopes[screen] ?: OwnerScope.MINE
    Segmented(OwnerScope.entries.map { it.id to it.label }, now.id, { id -> OwnerScope.of(id)?.let { repo.setOwnerScope(screen, it) } },
        modifier.widthIn(max = 280.dp).testTag("owner_scope_${screen.name.lowercase()}"))
}

/** The owner's current choice on a screen (Mine for a member, who always gets their own). */
@Composable
fun ownerScopeOf(screen: OwnerScope.Screen): OwnerScope {
    val scopes by LocalContainer.current.repo.scopes.collectAsState()
    return if (isOwnerNow()) scopes[screen] ?: OwnerScope.MINE else OwnerScope.MINE
}

/** "Made by maya" on an item someone else made, while the owner looks at Everyone (nothing otherwise). */
@Composable
fun madeByText(userId: String?, screen: OwnerScope.Screen): String? {
    val c = LocalContainer.current
    val members by c.repo.members.collectAsState()
    val st by c.repo.state.collectAsState()
    if (!isOwnerNow() || ownerScopeOf(screen) != OwnerScope.ALL) return null
    return PrivacyText.madeBy(userId, st.wallet?.userId ?: "u1", members)
}

/** One row of a hand-over checklist: a picture or initial, a name, a tick. 48 dp at least. */
@Composable
private fun PickRow(cover: studio.muse.app.data.ImageRef?, initial: String, name: String, detail: String?, on: Boolean, onToggle: () -> Unit) {
    val r = muse.roles
    Row(
        Modifier.fillMaxWidth().heightIn(min = 52.dp).clip(RoundedCornerShape(muse.radii.control)).press(onClick = onToggle)
            .semantics(mergeDescendants = true) { role = Role.Checkbox; stateDescription = if (on) "On" else "Off" }.padding(horizontal = MuseSpace.s2, vertical = MuseSpace.s1),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(MuseSpace.s3),
    ) {
        Box(Modifier.size(32.dp).clip(CircleShape).background(r.field), contentAlignment = Alignment.Center) {
            if (cover != null) RefImage(cover, Modifier.size(32.dp), 4) else T(initial, muse.scale.caption, r.ink2)
        }
        Column(Modifier.weight(1f)) {
            T(name, muse.scale.body, r.ink, maxLines = 1)
            if (detail != null) T(detail, muse.scale.caption, r.ink2, maxLines = 1)
        }
        val shape = RoundedCornerShape(6.dp)
        Box(Modifier.size(22.dp).clip(shape).background(if (on) r.action else Color.Transparent).border(1.5.dp, if (on) r.action else r.hairline, shape),
            contentAlignment = Alignment.Center) { if (on) Ic("check", 16.dp, r.onAction) }
    }
}

/** A checklist panel: drawn in place under its row (raised tone, no shadow). */
@Composable
private fun HandOverPanel(title: String, hint: String?, onDone: () -> Unit, tag: String, content: @Composable () -> Unit) {
    val r = muse.roles
    Column(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(muse.radii.container)).background(r.raised)
            .border(1.dp, r.hairline, RoundedCornerShape(muse.radii.container)).padding(MuseSpace.s3).testTag(tag),
        verticalArrangement = Arrangement.spacedBy(MuseSpace.s2),
    ) {
        T(title, muse.scale.body, r.ink)
        hint?.let { Caption(it) }
        content()
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) { PrimaryButton("Done", onDone) }
    }
}

/** Members → Assign models: the studio's models, ticked for the ones this member can use. Each tick saves at once. */
@Composable
fun AssignModelsPanel(member: Member, onDone: () -> Unit) {
    val c = LocalContainer.current
    val st by c.repo.state.collectAsState()
    val people by c.repo.members.collectAsState()
    val scope = rememberCoroutineScope()
    val live = people.firstOrNull { it.id == member.id } ?: member
    val ids = live.assignedModels.map { it.id }.toSet()
    val list = st.models.filter { !it.archived }
    HandOverPanel(PrivacyText.assignedTitle(live.shortName), null, onDone, "assign_models") {
        if (list.isEmpty()) Caption("The studio has no models yet.")
        else Column { list.forEach { md -> PickRow(md.cover, md.initial, md.name, null, md.id in ids) { scope.launch { c.repo.setMemberModel(live, md.id, md.id !in ids) } } } }
    }
}

/** A model's page → Share…: the studio's members, ticked for the ones who can use it. */
@Composable
fun ShareModelPanel(model: Model, onDone: () -> Unit) {
    val c = LocalContainer.current
    val people by c.repo.members.collectAsState()
    val scope = rememberCoroutineScope()
    LaunchedEffect(Unit) { c.repo.loadMembers() }
    val ids = model.memberIds.toSet()
    val list = people.filter { !it.owner && !it.disabled }
    HandOverPanel("Who can use ${model.name.substringBefore(' ')}", PrivacyText.SHARE_HINT, onDone, "share_model") {
        if (list.isEmpty()) Caption("No members yet · invite someone in Settings → Members.")
        else Column { list.forEach { p -> PickRow(null, p.shortName.take(1).uppercase(), p.shortName, p.email, p.id in ids) { scope.launch { c.repo.setModelShared(model, p.id, p.id !in ids) } } } }
    }
}

/** The model page's "Shared with maya · Share…" row and "Made by maya" when a member made it. Owner only. */
@Composable
fun ModelSharingRow(model: Model, open: Boolean, onOpen: (Boolean) -> Unit) {
    if (!isOwnerNow()) return
    val c = LocalContainer.current
    val people by c.repo.members.collectAsState()
    val st by c.repo.state.collectAsState()
    LaunchedEffect(Unit) { c.repo.loadMembers() }
    val live = st.model(model.id) ?: model
    val r = muse.roles
    Column(verticalArrangement = Arrangement.spacedBy(MuseSpace.s2)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("shared_with"), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(MuseSpace.s2)) {
            Ic("users", 16.dp, r.ink2)
            Column(Modifier.weight(1f)) {
                T("Shared with ${PrivacyText.sharedWith(live, people)}", muse.scale.caption, r.ink2, maxLines = 1)
                PrivacyText.madeBy(live.createdBy, st.wallet?.userId ?: "u1", people)?.let { T(it, muse.scale.caption, r.ink2, maxLines = 1) }
            }
            // While the list is open its own Done closes it (one Done, not two).
            if (!open) TextAction("Share…", { onOpen(true) })
        }
        if (open) ShareModelPanel(live) { onOpen(false) }
    }
}
