package studio.muse.app.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import studio.muse.app.AppContainer
import studio.muse.app.data.AddProviderModel
import studio.muse.app.data.CustomModel
import studio.muse.app.data.CustomModelPatch
import studio.muse.app.data.NewProvider
import studio.muse.app.data.Provider
import studio.muse.app.data.ProviderCatalogModel
import studio.muse.app.data.ProviderKind
import studio.muse.app.data.ProviderPatch
import studio.muse.app.data.ProviderText
import studio.muse.app.data.ProviderUse
import studio.muse.app.ui.LocalContainer
import studio.muse.app.ui.LocalNav
import studio.muse.app.ui.components.Input
import studio.muse.app.ui.components.Pill
import studio.muse.app.ui.components.T
import studio.muse.app.ui.components.Toggle
import studio.muse.app.ui.components.press
import studio.muse.app.ui.theme.Ic
import studio.muse.app.ui.theme.MuseSpace
import studio.muse.app.ui.theme.muse
import studio.muse.app.ui.theme.radii
import studio.muse.app.ui.theme.roles
import studio.muse.app.ui.theme.scale

// Settings → Providers (owner), the Mac's bundle 47 flow and words (mac/Muse/Views/Settings/ProvidersSettings.swift):
// connected providers (key's last 4 or the studio's account, Key refused, model count); Add provider in two steps (pick the
// provider, then paste its key or use the studio's account); a provider's model browser (search, All / Video / Image, the
// price, an availability tag, Added) with a model's detail: the primary "Add for <uses>" under the price, then Use for, a
// checklist where a mode it can't serve is off with why; Your models grouped by provider with what each is used for, its
// switch, Rename and Remove (asked first). Members never reach this page.

private fun Provider.name() = label.ifBlank { kind }
private fun Provider.keyLine() = if (serverKey) "Studio account" else "Key ••••${keyLast4.replace("…", "").takeLast(4)}"
private fun Provider.countLine() = if (models.added == 1) "1 model" else "${models.added} models"

/** Add provider (two steps), or Replace the key of [replaceId] (step 2 only). */
data class AddFlow(val kind: String? = null, val replaceId: String? = null)

data class ProvidersState(
    val loading: Boolean = true,
    val providers: List<Provider> = emptyList(),
    val kinds: List<ProviderKind> = emptyList(),
    val models: List<CustomModel> = emptyList(),
    val keysReady: Boolean = true,
    val error: String? = null,
    val add: AddFlow? = null,
    val busy: Boolean = false,
    val formError: String? = null,
    /** The model whose details are open in Your models. */
    val open: String? = null,
    val modelError: String? = null,
)

class ProvidersViewModel(private val c: AppContainer) : ViewModel() {
    val state = MutableStateFlow(ProvidersState())
    private val api get() = c.repo.api.providers

    fun load() = viewModelScope.launch {
        try {
            val p = api.providers()
            val k = runCatching { api.kinds() }.getOrDefault(emptyList())
            val m = runCatching { api.models() }.getOrDefault(emptyList())
            state.update { it.copy(loading = false, providers = p.providers, keysReady = p.keysReady, kinds = k, models = m, error = null) }
        } catch (e: kotlinx.coroutines.CancellationException) { throw e } catch (e: Exception) {
            state.update { it.copy(loading = false, error = ProviderText.message(e)) }
        }
    }

    fun retry() { state.update { it.copy(loading = true, error = null) }; load() }
    fun startAdd() = state.update { it.copy(add = AddFlow(), formError = null) }
    fun pick(kind: String) = state.update { it.copy(add = it.add?.copy(kind = kind), formError = null) }
    fun back() = state.update { it.copy(add = it.add?.copy(kind = null), formError = null) }
    fun cancel() = state.update { it.copy(add = null, formError = null, busy = false) }
    fun replace(p: Provider) = state.update { it.copy(add = AddFlow(p.kind, p.id), formError = null) }

    /** Checked with the provider before anything is stored. [key] null: the server's own account (kinds with serverKey). */
    fun connect(key: String?) {
        val flow = state.value.add ?: return
        val kind = flow.kind ?: return
        if (key != null && key.isBlank()) { state.update { it.copy(formError = "Paste the key first.") }; return }
        viewModelScope.launch {
            state.update { it.copy(busy = true, formError = null) }
            try {
                if (flow.replaceId != null) api.patch(flow.replaceId, ProviderPatch(apiKey = key)) else api.add(NewProvider(kind, key))
                state.update { it.copy(busy = false, add = null) }
                load()
            } catch (e: kotlinx.coroutines.CancellationException) { throw e } catch (e: Exception) {
                state.update { it.copy(busy = false, formError = ProviderText.message(e)) }
            }
        }
    }

    fun open(id: String?) = state.update { it.copy(open = if (it.open == id) null else id, modelError = null) }

    private fun put(m: CustomModel) = state.update { s -> s.copy(models = s.models.map { if (it.id == m.id) m else it }) }

    /** Optimistic; put back if the server says no. */
    fun setEnabled(m: CustomModel, on: Boolean) {
        put(m.copy(enabled = on))
        viewModelScope.launch {
            try { put(api.patchModel(m.id, CustomModelPatch(enabled = on))); refreshCounts() }
            catch (e: kotlinx.coroutines.CancellationException) { throw e } catch (e: Exception) { put(m); c.repo.toast(ProviderText.message(e)) }
        }
    }

    /** One tick of Use for: the whole list goes up as uses (optimistic; put back with the server's why). */
    fun setUse(m: CustomModel, use: String, on: Boolean) {
        val next = m.uses.map { if (it.use == use) it.copy(on = on) else it }
        put(m.copy(uses = next))
        state.update { it.copy(modelError = null) }
        viewModelScope.launch {
            try { put(api.patchModel(m.id, CustomModelPatch(uses = ProviderUse.onIds(next)))) }
            catch (e: kotlinx.coroutines.CancellationException) { throw e } catch (e: Exception) { put(m); state.update { it.copy(modelError = ProviderText.message(e)) } }
        }
    }

    fun rename(m: CustomModel, name: String) {
        val n = name.trim()
        if (n.isEmpty() || n == m.displayName) return
        viewModelScope.launch {
            try { put(api.patchModel(m.id, CustomModelPatch(displayName = n))) }
            catch (e: kotlinx.coroutines.CancellationException) { throw e } catch (e: Exception) { c.repo.toast(ProviderText.message(e)) }
        }
    }

    fun removeModel(m: CustomModel) = viewModelScope.launch {
        try { api.removeModel(m.id); state.update { s -> s.copy(models = s.models.filter { it.id != m.id }, open = null) }; refreshCounts(); c.repo.toast("${m.shownName} removed") }
        catch (e: kotlinx.coroutines.CancellationException) { throw e } catch (e: Exception) { c.repo.toast(ProviderText.message(e)) }
    }

    private suspend fun refreshCounts() { runCatching { api.providers() }.getOrNull()?.let { p -> state.update { it.copy(providers = p.providers) } } }
}

@Composable
private fun providersVm(): ProvidersViewModel {
    val c = LocalContainer.current
    return viewModel { ProvidersViewModel(c) }
}

@Composable
fun ProvidersScreen() {
    val vm = providersVm()
    val s by vm.state.collectAsState()
    LaunchedEffect(Unit) { vm.load() }
    SectionPage(SettingsSection.PROVIDERS) { ProvidersContent(s, vm) }
}

@Composable
internal fun ProvidersContent(s: ProvidersState, vm: ProvidersViewModel?) {
    val nav = LocalNav.current
    when {
        s.loading -> Column(verticalArrangement = Arrangement.spacedBy(MuseSpace.s4)) { repeat(3) { SkeletonRow() } }
        s.error != null && s.providers.isEmpty() -> ErrorState("Providers didn't load", s.error, onAction = { vm?.retry() })
        s.add != null -> AddProviderFlow(s, vm)
        else -> {
            if (!s.keysReady) Notice("Provider keys aren't set up on the server yet. Adding a key works once they are.", tone = NoticeTone.CAUTION)
            if (s.providers.isEmpty()) EmptyState(
                "No providers yet", "Connect a provider to add models from it. Each run still asks before it spends.", "Add provider", { vm?.startAdd() },
            ) else {
                SettingsGroup("Providers") {
                    s.providers.forEach { p -> ProviderRow(p, onOpen = { nav.go(studio.muse.app.ui.Routes.providerModels(p.id)) }, onReplace = { vm?.replace(p) }) }
                    SecondaryButton("Add provider", { vm?.startAdd() }, Modifier.fillMaxWidth().padding(top = MuseSpace.s2), icon = "plus")
                }
                YourModels(s, vm)
            }
        }
    }
}

@Composable
private fun SkeletonRow() = Column(verticalArrangement = Arrangement.spacedBy(MuseSpace.s2)) {
    Skeleton(Modifier.fillMaxWidth(.5f).heightIn(min = 16.dp))
    Skeleton(Modifier.fillMaxWidth(.8f).heightIn(min = 12.dp))
}

/** A provider: its name; Studio account or Key ••••a1b2 · N models; Key refused (with Replace key) or OK; opens its models. */
@Composable
private fun ProviderRow(p: Provider, onOpen: () -> Unit, onReplace: () -> Unit) {
    val r = muse.roles
    Column(Modifier.testTag("provider_${p.id}")) {
        RowItem(p.name(), "${p.keyLine()} · ${p.countLine()}", onClick = onOpen,
            modifier = Modifier.semantics(mergeDescendants = true) { contentDescription = "${p.name()}, ${p.keyLine()}, ${if (p.invalid) "Key refused" else "OK"}, ${p.countLine()}" }) {
            if (p.invalid) T("Key refused", muse.scale.caption, r.danger, maxLines = 1) else T("OK", muse.scale.caption, r.ink2, maxLines = 1)
            Chevron()
        }
        if (p.invalid) SecondaryButton("Replace key", onReplace, Modifier.fillMaxWidth(), icon = "retry", height = 48.dp)
    }
}

// ---------------------------------------------------------------- Add provider (two steps) and Replace key

@Composable
private fun AddProviderFlow(s: ProvidersState, vm: ProvidersViewModel?) {
    val flow = s.add ?: return
    val kind = s.kinds.firstOrNull { it.kind == flow.kind } ?: flow.kind?.let { ProviderKind(it, it) }
    if (kind == null) {
        Column(Modifier.testTag("add_provider_step1"), verticalArrangement = Arrangement.spacedBy(MuseSpace.s2)) {
            T("Add provider", muse.scale.title, muse.roles.ink)
            Body("Pick the provider your key is from.")
            Column(Modifier.padding(top = MuseSpace.s2)) {
                s.kinds.forEach { k ->
                    RowItem(k.label.ifBlank { k.kind }, listOf(k.sourceLine, "Next: paste its key").filter { it.isNotBlank() }.joinToString(" · "),
                        onClick = { vm?.pick(k.kind) }, modifier = Modifier.testTag("kind_${k.kind}")) { Chevron() }
                }
            }
            SecondaryButton("Cancel", { vm?.cancel() }, Modifier.fillMaxWidth())
        }
    } else KeyStep(s, kind, flow.replaceId != null, vm)
}

@Composable
private fun KeyStep(s: ProvidersState, k: ProviderKind, replacing: Boolean, vm: ProvidersViewModel?) {
    val label = k.label.ifBlank { k.kind }
    var key by remember(k.kind, replacing) { mutableStateOf("") }
    val uri = LocalUriHandler.current
    Column(Modifier.testTag("add_provider_step2"), verticalArrangement = Arrangement.spacedBy(MuseSpace.s3)) {
        T(if (replacing) "Replace the $label key" else "Connect $label", muse.scale.title, muse.roles.ink)
        if (k.sourceLine.isNotBlank()) Caption(k.sourceLine)
        if (k.serverKey && !replacing) {
            Body("MUSE's server already has a $label account. Connect it with no key to paste.")
            PrimaryButton(if (s.busy) "Connecting…" else "Use the studio's account", { if (!s.busy) vm?.connect(null) }, Modifier.fillMaxWidth(), busy = s.busy)
        }
        if (!s.keysReady) Notice("Provider keys aren't set up on the server yet. Adding a key works once they are.", tone = NoticeTone.CAUTION)
        else Labeled("API key") {
            if (k.keyHint.isNotBlank()) Caption(k.keyHint)
            Input(key, { key = it.trim() }, password = true, calm = true, placeholder = "Paste the key")
            k.keyUrl?.takeIf { it.startsWith("https://") }?.let { url ->
                Row(Modifier.heightIn(min = 48.dp).press { runCatching { uri.openUri(url) } }.semantics(mergeDescendants = true) { role = Role.Button },
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(MuseSpace.s1)) {
                    T("Get a key", muse.scale.label, muse.roles.link)
                    Ic("open", 16.dp, muse.roles.link)
                }
            }
            s.formError?.let { Notice(it, tone = NoticeTone.DANGER) } ?: Caption("Saved encrypted on the server. You'll only see its last 4 characters.")
        }
        Row(horizontalArrangement = Arrangement.spacedBy(MuseSpace.s2)) {
            if (!replacing) SecondaryButton("Back", { vm?.back() }, Modifier.weight(1f))
            SecondaryButton("Cancel", { vm?.cancel() }, Modifier.weight(1f))
        }
        if (s.keysReady) PrimaryButton(if (s.busy) "Checking the key…" else if (replacing) "Save key" else "Connect", { if (!s.busy) vm?.connect(key) },
            Modifier.fillMaxWidth().testTag("connect"), busy = s.busy)
    }
}

// ---------------------------------------------------------------- Your models

@Composable
private fun YourModels(s: ProvidersState, vm: ProvidersViewModel?) {
    SettingsGroup("Your models") {
        if (s.models.isEmpty()) Caption("No models added yet. Open a provider to pick one.")
        else Column(verticalArrangement = Arrangement.spacedBy(MuseSpace.s4)) {
            s.models.groupBy { it.providerId }.forEach { (pid, list) ->
                val p = s.providers.firstOrNull { it.id == pid }
                Column {
                    T(p?.name() ?: list.first().providerKind, muse.scale.caption, muse.roles.ink2, Modifier.padding(top = MuseSpace.s1))
                    list.forEach { m -> ModelRow(m, s.open == m.id, if (s.open == m.id) s.modelError else null, vm) }
                }
            }
        }
    }
}

private fun CustomModel.useLine() = when {
    needsSetup -> "Needs setting up"
    uses.none { it.on } -> "Not used anywhere yet"
    else -> ProviderUse.summary(uses)
}

@Composable
private fun ModelRow(m: CustomModel, open: Boolean, error: String?, vm: ProvidersViewModel?) {
    val r = muse.roles
    val price = ProviderText.priceLine(m.price, m.kind)
    val canSwitch = !(m.needsSetup && !m.enabled)
    Column(Modifier.testTag("model_${m.id}")) {
        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(MuseSpace.s3)) {
            Column(Modifier.weight(1f).heightIn(min = 48.dp).press { vm?.open(m.id) }.padding(vertical = MuseSpace.s2)
                .semantics(mergeDescendants = true) { role = Role.Button; stateDescription = if (open) "Details shown" else "Details hidden" },
                verticalArrangement = Arrangement.spacedBy(2.dp)) {
                T(m.shownName, muse.scale.body, r.ink, maxLines = 1)
                T(listOf(m.useLine(), price).filter { it.isNotBlank() }.joinToString(" · "), muse.scale.caption, if (m.needsSetup) r.caution else r.ink2, maxLines = 2)
            }
            Box(Modifier.graphicsLayer { alpha = if (canSwitch) 1f else .45f }.semantics {
                contentDescription = "Use ${m.shownName}"; if (!canSwitch) disabled()
            }) { Toggle(m.enabled, { if (canSwitch) vm?.setEnabled(m, !m.enabled) }) }
        }
        if (open) ModelDetail(m, error, vm)
    }
}

/** An added model's details: name, ref, kind and price; what still needs setting up; Use for; Rename and Remove. */
@Composable
private fun ModelDetail(m: CustomModel, error: String?, vm: ProvidersViewModel?) {
    var renaming by remember(m.id) { mutableStateOf(false) }
    var removing by remember(m.id) { mutableStateOf(false) }
    var name by remember(m.id) { mutableStateOf(m.displayName) }
    Column(Modifier.fillMaxWidth().padding(bottom = MuseSpace.s4), verticalArrangement = Arrangement.spacedBy(MuseSpace.s3)) {
        ModelHeading(m.shownName, m.ref, m.kind, m.price, m.availabilityNote, small = true)
        if (m.needsSetup && m.setup.isNotEmpty()) Column(verticalArrangement = Arrangement.spacedBy(MuseSpace.s1)) {
            T("Needs setting up", muse.scale.label, muse.roles.caution)
            m.setup.forEach { Caption(it) }
        }
        if (m.uses.isNotEmpty()) UseForList(m.uses, { u, on -> vm?.setUse(m, u, on) })
        error?.let { Notice(it, tone = NoticeTone.CAUTION) }
        when {
            renaming -> Labeled("Rename model") {
                Input(name, { name = it.take(60) }, calm = true, placeholder = "Name")
                Caption("The name you see in the model pickers.")
                Row(horizontalArrangement = Arrangement.spacedBy(MuseSpace.s2)) {
                    SecondaryButton("Cancel", { renaming = false; name = m.displayName }, Modifier.weight(1f))
                    PrimaryButton("Rename", { vm?.rename(m, name); renaming = false }, Modifier.weight(1f), off = name.isBlank())
                }
            }
            removing -> Column(Modifier.testTag("confirm_remove_model"), verticalArrangement = Arrangement.spacedBy(MuseSpace.s2)) {
                T("Remove ${m.shownName}?", muse.scale.heading, muse.roles.ink)
                Body("It leaves every model picker. You can add it again from its provider.")
                Row(horizontalArrangement = Arrangement.spacedBy(MuseSpace.s2)) {
                    SecondaryButton("Keep", { removing = false }, Modifier.weight(1f))
                    DangerButton("Remove model", { removing = false; vm?.removeModel(m) }, Modifier.weight(1f))
                }
            }
            else -> Row(horizontalArrangement = Arrangement.spacedBy(MuseSpace.s2)) {
                SecondaryButton("Rename", { renaming = true }, Modifier.weight(1f), height = 48.dp)
                SecondaryButton("Remove model", { removing = true }, Modifier.weight(1f), icon = "trash", height = 48.dp)
            }
        }
    }
}

/** A destructive confirm: the danger colour on the field fill. */
@Composable
internal fun DangerButton(text: String, onClick: () -> Unit, modifier: Modifier = Modifier) {
    val r = muse.roles
    Box(modifier.heightIn(min = 52.dp).clip(RoundedCornerShape(muse.radii.control)).background(r.danger).press(onClick = onClick)
        .semantics(mergeDescendants = true) { role = Role.Button }.padding(horizontal = MuseSpace.s4), contentAlignment = Alignment.Center) {
        T(text, muse.scale.label, Color.White, maxLines = 1)
    }
}

/** Name, the provider's id for it, Image / Video, the price, and its availability note. */
@Composable
private fun ModelHeading(name: String, ref: String, kind: String?, price: studio.muse.app.data.ProviderPrice?, note: String?, small: Boolean = false) {
    val r = muse.roles
    Column(verticalArrangement = Arrangement.spacedBy(MuseSpace.s1)) {
        if (!small) T(name, muse.scale.title, r.ink)
        T(ref, muse.scale.caption, r.ink2, maxLines = 2)
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(MuseSpace.s2)) {
            kind?.let { Pill(if (it == "image") "Image" else "Video") }
            ProviderText.priceLine(price, kind).takeIf { it.isNotBlank() }?.let { T(it, muse.scale.label, r.ink) }
        }
        note?.let { T(it, muse.scale.caption, r.caution) }
    }
}

/** Use for: where this model shows up. A mode it can't serve is off and greyed, with why. */
@Composable
private fun UseForList(uses: List<ProviderUse>, onTick: (String, Boolean) -> Unit, enabled: Boolean = true) {
    val m = muse
    Column(Modifier.testTag("use_for"), verticalArrangement = Arrangement.spacedBy(MuseSpace.s1)) {
        T("Use for", m.scale.heading, m.roles.ink)
        Caption("Choose where this model shows up. Each run still asks before it spends.")
        uses.forEach { u ->
            val can = u.capable && enabled
            Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp).press(enabled = can) { onTick(u.use, !u.on) }
                    .semantics(mergeDescendants = true) {
                        role = Role.Checkbox; stateDescription = if (u.on) "On" else "Off"; if (!can) disabled()
                    }.padding(vertical = MuseSpace.s2),
                horizontalArrangement = Arrangement.spacedBy(MuseSpace.s3),
            ) {
                val shape = RoundedCornerShape(6.dp)
                val on = u.on && u.capable
                Box(
                    Modifier.padding(top = 1.dp).size(22.dp).graphicsLayer { alpha = if (u.capable) 1f else .4f }.clip(shape)
                        .background(if (on) m.roles.action else Color.Transparent).border(1.5.dp, if (on) m.roles.action else m.roles.hairline, shape),
                    contentAlignment = Alignment.Center,
                ) { if (on) Ic("check", 16.dp, m.roles.onAction) }
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    T(u.shownLabel, m.scale.body, if (u.capable) m.roles.ink else m.roles.ink2)
                    if (u.detail.isNotBlank()) Caption(u.detail)
                    u.why?.takeIf { !u.capable }?.let { T(it, m.scale.caption, m.roles.caution) }
                }
            }
        }
    }
}

// ---------------------------------------------------------------- a provider's models (the browser)

data class ProviderModelsState(
    val provider: Provider? = null,
    val q: String = "",
    /** all | video | image */
    val filter: String = "all",
    val models: List<ProviderCatalogModel> = emptyList(),
    val loading: Boolean = true,
    val error: String? = null,
    /** The selected model (its ref) and the Use-for ticks Add will send. */
    val selected: String? = null,
    val pending: Set<String> = emptySet(),
    val busy: Boolean = false,
    val detailError: String? = null,
    /** Remove provider is being asked. */
    val removing: Boolean = false,
    /** Replace key is open, and its error. */
    val replacing: Boolean = false,
    val keyBusy: Boolean = false,
    val keyError: String? = null,
)

class ProviderModelsViewModel(private val c: AppContainer, private val providerId: String) : ViewModel() {
    val state = MutableStateFlow(ProviderModelsState())
    private val api get() = c.repo.api.providers
    private var search: Job? = null

    fun load() = viewModelScope.launch {
        val p = runCatching { api.providers().providers.firstOrNull { it.id == providerId } }.getOrNull()
        state.update { it.copy(provider = p) }
        fetch()
    }

    private suspend fun fetch() {
        val s = state.value
        try {
            val page = api.catalog(providerId, s.q, s.filter.takeIf { it == "video" || it == "image" }, null, 50)
            state.update { it.copy(models = page.models, loading = false, error = null) }
        } catch (e: kotlinx.coroutines.CancellationException) { throw e } catch (e: Exception) {
            state.update { it.copy(loading = false, error = ProviderText.message(e)) }
        }
    }

    fun retry() { state.update { it.copy(loading = true, error = null) }; viewModelScope.launch { fetch() } }

    fun query(q: String) {
        state.update { it.copy(q = q) }
        search?.cancel(); search = viewModelScope.launch { delay(300); fetch() }
    }

    fun filter(f: String) { state.update { it.copy(filter = f, loading = true) }; viewModelScope.launch { fetch() } }

    fun select(m: ProviderCatalogModel?) = state.update {
        it.copy(selected = m?.ref, pending = m?.let { x -> ProviderUse.onIds(x.uses).toSet() } ?: emptySet(), detailError = null)
    }

    fun tick(use: String, on: Boolean) = state.update { it.copy(pending = if (on) it.pending + use else it.pending - use, detailError = null) }

    /** Add (one call): with the ticked uses, switched on when it's set up. A model still needing setup is added switched off. */
    fun add(m: ProviderCatalogModel) {
        val s = state.value
        if (s.busy || s.provider?.invalid == true) return
        val uses = m.uses.map { it.use }.filter { it in s.pending }
        viewModelScope.launch {
            state.update { it.copy(busy = true, detailError = null) }
            try {
                val c2 = api.addModel(providerId, AddProviderModel(m.ref, uses = if (m.uses.isEmpty()) null else uses,
                    enabled = m.ready && (m.uses.isEmpty() || uses.isNotEmpty())))
                state.update { it.copy(busy = false) }
                fetch()
                c.repo.toast(when {
                    c2.needsSetup -> "${c2.shownName} added · it needs setting up"
                    ProviderUse.summary(c2.uses).isBlank() -> "${c2.shownName} added"
                    else -> "${c2.shownName} added · ${ProviderUse.summary(c2.uses)}"
                })
            } catch (e: kotlinx.coroutines.CancellationException) { throw e } catch (e: Exception) {
                state.update { it.copy(busy = false, detailError = ProviderText.message(e)) }
            }
        }
    }

    /** An added model's ticks are saved as they're made (put back with the server's why). */
    fun setUse(m: ProviderCatalogModel, use: String, on: Boolean) {
        val id = m.added?.id ?: return
        val before = state.value.models
        val next = m.uses.map { if (it.use == use) it.copy(on = on) else it }
        state.update { s -> s.copy(models = s.models.map { if (it.ref == m.ref) it.copy(uses = next) else it }, detailError = null) }
        viewModelScope.launch {
            try { val c2 = api.patchModel(id, CustomModelPatch(uses = ProviderUse.onIds(next))); state.update { s -> s.copy(models = s.models.map { if (it.ref == m.ref) it.copy(uses = c2.uses) else it }) } }
            catch (e: kotlinx.coroutines.CancellationException) { throw e } catch (e: Exception) { state.update { it.copy(models = before, detailError = ProviderText.message(e)) } }
        }
    }

    fun asking(v: Boolean) = state.update { it.copy(removing = v) }
    fun replacing(v: Boolean) = state.update { it.copy(replacing = v, keyError = null) }

    fun replaceKey(key: String) {
        if (key.isBlank()) { state.update { it.copy(keyError = "Paste the key first.") }; return }
        viewModelScope.launch {
            state.update { it.copy(keyBusy = true, keyError = null) }
            try {
                val p = api.patch(providerId, ProviderPatch(apiKey = key))
                state.update { it.copy(provider = p, keyBusy = false, replacing = false) }
                c.repo.toast("Key saved")
            } catch (e: kotlinx.coroutines.CancellationException) { throw e } catch (e: Exception) {
                state.update { it.copy(keyBusy = false, keyError = ProviderText.message(e)) }
            }
        }
    }

    fun removeProvider(done: () -> Unit) = viewModelScope.launch {
        try { api.remove(providerId); c.repo.toast("${state.value.provider?.name() ?: "Provider"} removed"); done() }
        catch (e: kotlinx.coroutines.CancellationException) { throw e } catch (e: Exception) { c.repo.toast(ProviderText.message(e)) }
    }
}

@Composable
fun ProviderModelsScreen(providerId: String) {
    val c = LocalContainer.current
    val vm: ProviderModelsViewModel = viewModel(key = "provider-$providerId") { ProviderModelsViewModel(c, providerId) }
    val s by vm.state.collectAsState()
    val nav = LocalNav.current
    LaunchedEffect(providerId) { vm.load() }
    ScreenBox(bg = muse.roles.canvas) {
        BoxWithConstraints(Modifier.fillMaxSize()) {
            val wide = maxWidth >= 840.dp
            val selected = s.models.firstOrNull { it.ref == s.selected }
            Column(Modifier.fillMaxSize().testTag("provider_models")) {
                val label = s.provider?.name() ?: "Provider"
                if (!wide && selected != null) CalmTopBar(selected.shownName, onBack = { vm.select(null) })
                else CalmTopBar("$label models", onBack = { nav.back() })
                ProviderModelsContent(s, wide, vm, onRemoved = { nav.back() })
            }
        }
    }
}

@Composable
internal fun ProviderModelsContent(s: ProviderModelsState, wide: Boolean, vm: ProviderModelsViewModel?, onRemoved: () -> Unit = {}) {
    val selected = s.models.firstOrNull { it.ref == s.selected }
    if (wide) Row(Modifier.fillMaxSize().padding(horizontal = MuseSpace.gutter), horizontalArrangement = Arrangement.spacedBy(MuseSpace.s6)) {
        Column(Modifier.weight(1f).fillMaxHeight().verticalScroll(rememberScrollState())) { BrowserList(s, vm, onRemoved) }
        Column(Modifier.width(360.dp).fillMaxHeight().verticalScroll(rememberScrollState()).padding(bottom = 60.dp).testTag("model_panel")) {
            if (selected != null) CatalogDetail(s, selected, vm, showName = true)
            else Caption("Select a model to see what it can do and add it.", Modifier.padding(top = MuseSpace.s4))
        }
    } else Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = MuseSpace.gutter).padding(bottom = 60.dp)) {
        if (selected != null) CatalogDetail(s, selected, vm, showName = false) else BrowserList(s, vm, onRemoved)
    }
}

@Composable
private fun ColumnScope.BrowserList(s: ProviderModelsState, vm: ProviderModelsViewModel?, onRemoved: () -> Unit) {
    val label = s.provider?.name() ?: "the provider's"
    val p = s.provider
    Column(verticalArrangement = Arrangement.spacedBy(MuseSpace.s3)) {
        if (p != null) {
            Caption("${p.keyLine()} · ${p.countLine()}")
            if (p.invalid) Notice("The provider refused this key: replace it.", tone = NoticeTone.DANGER)
            if (s.removing) Column(Modifier.testTag("confirm_remove_provider"), verticalArrangement = Arrangement.spacedBy(MuseSpace.s2)) {
                T("Remove $label?", muse.scale.heading, muse.roles.ink)
                Body("Its key is deleted and its models leave the AI Suite.")
                Row(horizontalArrangement = Arrangement.spacedBy(MuseSpace.s2)) {
                    SecondaryButton("Keep", { vm?.asking(false) }, Modifier.weight(1f))
                    DangerButton("Remove provider", { vm?.removeProvider(onRemoved) }, Modifier.weight(1f))
                }
            } else if (s.replacing) ReplaceKeyForm(p, s, vm)
            else Row(horizontalArrangement = Arrangement.spacedBy(MuseSpace.s2)) {
                if (!p.serverKey) SecondaryButton("Replace key", { vm?.replacing(true) }, Modifier.weight(1f), height = 48.dp)
                SecondaryButton("Remove", { vm?.asking(true) }, Modifier.weight(1f), icon = "trash", height = 48.dp)
            }
        }
        Input(s.q, { vm?.query(it) }, placeholder = "Search $label models", calm = true, trailing = { Ic("search", 18.dp, muse.roles.ink2) })
        Segmented(listOf("all" to "All", "video" to "Video", "image" to "Image"), s.filter, { vm?.filter(it) })
        when {
            s.loading -> Column(verticalArrangement = Arrangement.spacedBy(MuseSpace.s4)) { repeat(5) { SkeletonRow() } }
            s.error != null -> ErrorState("$label models didn't load", s.error, action = "Retry", onAction = { vm?.retry() })
            s.models.isEmpty() && s.q.isBlank() -> Caption("$label lists no models of this kind.")
            s.models.isEmpty() -> Caption("No models match “${s.q.trim()}”.")
            else -> Column { s.models.forEach { m -> CatalogRow(m, m.ref == s.selected) { vm?.select(m) } } }
        }
    }
}

/** Replace the key: pasted, checked with the provider, then only its last 4 are shown. */
@Composable
private fun ReplaceKeyForm(p: Provider, s: ProviderModelsState, vm: ProviderModelsViewModel?) {
    var key by remember(p.id) { mutableStateOf("") }
    Column(Modifier.testTag("replace_key"), verticalArrangement = Arrangement.spacedBy(MuseSpace.s2)) {
        T("Replace the ${p.name()} key", muse.scale.heading, muse.roles.ink)
        Input(key, { key = it.trim() }, password = true, calm = true, placeholder = "Paste the key")
        s.keyError?.let { Notice(it, tone = NoticeTone.DANGER) } ?: Caption("Saved encrypted on the server. You'll only see its last 4 characters.")
        Row(horizontalArrangement = Arrangement.spacedBy(MuseSpace.s2)) {
            SecondaryButton("Cancel", { vm?.replacing(false) }, Modifier.weight(1f))
            PrimaryButton(if (s.keyBusy) "Checking the key…" else "Save key", { if (!s.keyBusy) vm?.replaceKey(key) }, Modifier.weight(1f), busy = s.keyBusy)
        }
    }
}

/** A catalog row: name, Added, its availability tag, the provider's id for it and the price. */
@Composable
private fun CatalogRow(m: ProviderCatalogModel, selected: Boolean, onClick: () -> Unit) {
    val r = muse.roles
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).clip(RoundedCornerShape(muse.radii.control))
            .let { if (selected) it.background(r.field) else it }.press(onClick = onClick).padding(vertical = MuseSpace.s2, horizontal = if (selected) MuseSpace.s2 else 0.dp)
            .semantics(mergeDescendants = true) { role = Role.Button }.testTag("catalog_${m.ref}"),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(MuseSpace.s3),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(MuseSpace.s2)) {
                T(m.shownName, muse.scale.body, r.ink, Modifier.weight(1f, fill = false), maxLines = 1)
                if (m.added != null) Pill("Added", "good")
                m.availabilityBadge?.let { Pill(it, "warn") }
            }
            T(m.ref, muse.scale.caption, r.ink2, maxLines = 1)
        }
        ProviderText.priceLine(m.price, m.kind).takeIf { it.isNotBlank() }?.let { RowValue(it) }
        Chevron()
    }
}

/** The selected model: description, price, availability; then the primary "Add for <uses>" and Use for (or, once added, Use for saved as ticked). */
@Composable
private fun CatalogDetail(s: ProviderModelsState, m: ProviderCatalogModel, vm: ProviderModelsViewModel?, showName: Boolean) {
    Column(Modifier.fillMaxWidth().padding(top = MuseSpace.s2).testTag("catalog_detail"), verticalArrangement = Arrangement.spacedBy(MuseSpace.s4)) {
        if (showName) T(m.shownName, muse.scale.title, muse.roles.ink)
        ModelHeading(m.shownName, m.ref, m.kind, m.price, m.availabilityBadge, small = true)
        m.description?.takeIf { it.isNotBlank() }?.let { Body(it) }
        if (!m.ready) Notice("Needs a setting MUSE can't fill in yet (${m.missing.joinToString(", ")}). It's added switched off.", tone = NoticeTone.CAUTION)
        if (m.added != null) {
            Notice("Added. Its uses are saved as you tick them.", tone = NoticeTone.POSITIVE)
            if (m.uses.isNotEmpty()) UseForList(m.uses, { u, on -> vm?.setUse(m, u, on) })
        } else {
            val shown = m.uses.map { it.copy(on = it.use in s.pending && it.capable) }
            val modes = ProviderUse.summary(shown)
            val invalid = s.provider?.invalid == true
            PrimaryButton(if (s.busy) "Adding…" else if (modes.isEmpty()) "Add model" else "Add for $modes", { vm?.add(m) },
                Modifier.fillMaxWidth().testTag("add_model").semantics { contentDescription = if (modes.isEmpty()) "Add model" else "Add model for $modes"; if (s.busy || invalid) disabled() },
                icon = "plus", off = s.busy || invalid, busy = s.busy)
            if (shown.isNotEmpty()) UseForList(shown, { u, on -> vm?.tick(u, on) })
        }
        s.detailError?.let { Notice(it, tone = NoticeTone.CAUTION) }
    }
}
