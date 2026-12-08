package studio.muse.app.data

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job as CoJob
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.launch

/** Everything the screens show, kept live from the active MuseApi. */
data class StudioState(
    val models: List<Model> = emptyList(),
    val outfits: List<Outfit> = emptyList(),
    val jobs: List<Job> = emptyList(),
    val takes: List<Take> = emptyList(),
    val balance: Balance = Balance(0.0, 0.0),
    val loras: Map<String, Lora> = emptyMap(),
    val accounts: Map<String, List<Account>> = emptyMap(),
    val posts: List<Post> = emptyList(),
    /** My token wallet (real API). Null in demo mode against an older server. */
    val wallet: Wallet? = null,
    /** The template library (scope=all: mine + the studio's public ones). Tabs, search and tags filter it on the phone. */
    val templates: List<Template> = emptyList(),
    /** Keep add-on engine ready: the owner only (members never load it). Null for members and servers without it. */
    val warm: WarmGpu? = null,
    /** Render and add-ons from GET /v1/settings/studio (features.video). Null = the contract's defaults. */
    val video: VideoFeatures? = null,
    /** Photo prices for the estimates ("about $0.46"), from features.photo. */
    val photo: studio.muse.core.PhotoPrices = studio.muse.core.PhotoPrices(),
    /** Enhance options (features.tools); the owner's copy also names the current models. */
    val tools: ToolsFeatures = ToolsFeatures(),
    /** Enhance runs this session has seen, by id (kept live by `tool` events). */
    val toolRuns: Map<String, ToolRun> = emptyMap(),
    /** The owner's studio balance card, kept live by `studio` events (null until loaded; never for members). */
    val studioBalance: StudioBalance? = null,
    val loaded: Boolean = false,
    val error: String? = null,
) {
    fun lora(modelId: String?): Lora = loras[modelId] ?: Lora(modelId ?: "")
    fun accountsOf(modelId: String?): List<Account> = accounts[modelId].orEmpty()
    fun account(modelId: String?, platform: String) = accountsOf(modelId).firstOrNull { it.platform == platform }
    fun model(id: String?) = models.firstOrNull { it.id == id }
    fun outfit(id: String?) = outfits.firstOrNull { it.id == id }
    fun outfitsOf(modelId: String?): List<Outfit> = model(modelId)?.outfitIds?.mapNotNull { outfit(it) } ?: emptyList()
    fun job(id: String?) = jobs.firstOrNull { it.id == id }
    val running: Job? get() = jobs.firstOrNull { it.running }
}

/** Back in front within this long: no stream restart, no refetch (see [MuseRepository.onForeground]). */
private const val QUICK_RETURN_MS = 30_000L

/** The launch load's lists (fetched side by side in [MuseRepository.refresh]). */
private data class Loaded(
    val models: List<Model>, val outfits: List<Outfit>, val jobs: List<Job>, val takes: List<Take>, val balance: Balance,
    val wallet: Wallet?, val posts: List<Post>, val features: StudioFeatures?,
)

/** A toast line, optionally tappable. */
/** [action]: the tap's label at the toast's end ("Open Settings"), going to [route]. */
data class Toast(val message: String, val route: String? = null, val action: String? = null, val id: Long = System.nanoTime())

/** Hooks the repository calls when jobs finish or fail (local notification, toast). */
fun interface JobListener {
    fun onJobFinished(job: Job)
}

class MuseRepository(
    private val scope: CoroutineScope,
    private val prefs: PrefsStore,
    private val fake: MuseApi,
    private val httpFactory: (String) -> MuseApi = { HttpMuseApi(it) },
) {
    private val _state = MutableStateFlow(StudioState())
    val state: StateFlow<StudioState> = _state.asStateFlow()
    private val _toasts = MutableSharedFlow<Toast>(extraBufferCapacity = 16)
    val toasts: SharedFlow<Toast> = _toasts
    var listener: JobListener? = null
    /** Called once when a LoRA training finishes (notification + toast). */
    var onLoraReady: ((Model?, Lora) -> Unit)? = null

    @Volatile var api: MuseApi = fake
        private set
    private var eventsJob: CoJob? = null
    private var refreshJob: CoJob? = null

    /** The session ended (unauthorized / account switched off): the app goes back to sign-in with this message. */
    private val _signedOut = MutableSharedFlow<String>(extraBufferCapacity = 4)
    val signedOut: SharedFlow<String> = _signedOut

    /** The 5-minute warning before a warm GPU turns itself off (in-app banner and notification). */
    /** Owner-screen events (members, invites, settings) for screens that hold their own lists. */
    private val _live = MutableSharedFlow<ApiEvent>(extraBufferCapacity = 32)
    /** Member privacy: a model the owner took back from this member (the open model page says so and goes back). */
    private val _takenBack = MutableSharedFlow<String>(extraBufferCapacity = 4)
    val takenBack: SharedFlow<String> = _takenBack
    /** Member privacy: the owner's Mine / Everyone per screen (Mine when never set; this session). */
    private val _scopes = MutableStateFlow<Map<OwnerScope.Screen, OwnerScope>>(emptyMap())
    val scopes: StateFlow<Map<OwnerScope.Screen, OwnerScope>> = _scopes
    /** The studio's people, for the owner's "Made by maya" and the hand-over checklists (loaded on demand). */
    private val _members = MutableStateFlow<List<Member>>(emptyList())
    val members: StateFlow<List<Member>> = _members
    val live: SharedFlow<ApiEvent> = _live

    private val _warmWarnings = MutableSharedFlow<WarmWarning>(extraBufferCapacity = 4)
    val warmWarnings: SharedFlow<WarmWarning> = _warmWarnings

    /** 0..1 while a file uploads (presigned PUT or multipart), null otherwise. */
    private val _upload = MutableStateFlow<Float?>(null)
    val uploadProgress: StateFlow<Float?> = _upload.asStateFlow()

    /** True for the in-app demo studio. */
    val demo: Boolean get() = api === fake

    init {
        scope.launch {
            prefs.prefs.map { Triple(it.useFake, it.serverUrl, it.token) }.distinctUntilChanged().collect { (useFake, url, token) ->
                val next = if (useFake) fake else (api.takeIf { it is HttpMuseApi && lastUrl == url } ?: httpFactory(url))
                lastUrl = url
                next.setToken(token)
                switchTo(next, token)
            }
        }
    }

    private var lastUrl: String? = null
    private var sessionToken: String? = null

    private fun switchTo(next: MuseApi, token: String?) {
        val changed = next !== api
        api = next
        sessionToken = token
        eventsJob?.cancel()
        refreshJob?.cancel()
        if (changed) _state.value = StudioState()
        // The real API needs a session for everything under /v1: nothing to load until signed in.
        if (next !== fake && token == null) { _state.value = StudioState(loaded = true); eventsJob = null; return }
        startEvents(next)
        refreshJob = scope.launch {
            if (next !== fake) restoreSession()
            refresh()
        }
    }

    private var eventsStartedAt = 0L
    private var connects = 0
    private var lastCatchUp = 0L

    private fun startEvents(a: MuseApi) {
        eventsJob?.cancel()
        connects = 0
        eventsStartedAt = System.currentTimeMillis()
        eventsJob = scope.launch { runCatching { a.events().collect { onEvent(it) } } }
    }

    /**
     * The app came to the foreground (Activity onStart): the stream may have died quietly while the phone slept or
     * changed networks, so it starts afresh, and the lists are refetched so nothing that happened meanwhile is missed.
     */
    fun onForeground() {
        val a = api
        if (a !== fake && sessionToken == null) return
        val now = System.currentTimeMillis()
        if (now - eventsStartedAt < 5_000) return // just started (launch, rotation)
        // Performance: back after a short trip (a share sheet, a post handoff, the notification shade) keeps the stream and
        // the lists; a stream that dropped meanwhile reconnects by itself and catches up then.
        val away = backgroundedAt?.let { now - it }
        backgroundedAt = null
        if (away != null && away < QUICK_RETURN_MS) return
        startEvents(a)
        catchUp()
    }

    private var backgroundedAt: Long? = null
    /** The app went to the background (Activity onStop). */
    fun onBackground() { backgroundedAt = System.currentTimeMillis() }

    /** Refetch after a reconnect or on foreground; at most once every 3 s. */
    private fun catchUp() {
        val now = System.currentTimeMillis()
        if (now - lastCatchUp < 3_000) return
        lastCatchUp = now
        scope.launch { refresh(); if (_state.value.templates.isNotEmpty()) loadTemplates(quiet = true) }
    }

    /** GET /v1/auth/me on launch: keeps the role current, or signs out if the session has ended. Offline keeps the session. */
    private suspend fun restoreSession() {
        try {
            val me = api.me()
            prefs.update { it.copy(role = me.role, email = me.email, studioName = me.studioName.ifBlank { it.studioName }, userId = me.id) }
        } catch (e: ApiException) {
            if (e.code in ErrorText.SIGN_OUT_CODES) endSession(ErrorText.of(e))
        }
    }

    fun toast(msg: String, route: String? = null, action: String? = null) { _toasts.tryEmit(Toast(msg, route, action)) }

    suspend fun refresh() {
        try {
            val a = api
            // Performance: the lists load side by side (one round trip of wait instead of ~15 in a row); the per-model
            // LoRA and accounts follow the models. Identical requests already in flight are shared by HttpMuseApi.
            val (models, outfits, jobs, takes, bal, wallet, posts, features) = kotlinx.coroutines.coroutineScope {
                val models = async { a.listModels() }
                val outfits = async { a.listOutfits() }
                // Member privacy: the owner's Queue and Library each list Mine or Everyone (members always get their own).
                val jobs = async { a.listJobs(scopeQuery(OwnerScope.Screen.QUEUE)) }
                val takes = async { a.listTakes(scopeQuery(OwnerScope.Screen.LIBRARY)) }
                val bal = async { a.balance() }
                val wallet = async { runCatching { a.wallet() }.getOrNull() }
                // LoRAs, accounts and posts are newer endpoints: an older server without them still loads.
                val posts = async { runCatching { a.listPosts(null, scopeQuery(OwnerScope.Screen.POSTS)) }.getOrDefault(emptyList()) }
                val features = async { runCatching { a.studioSettings().features }.getOrNull() }
                Loaded(models.await(), outfits.await(), jobs.await(), takes.await(), bal.await(), wallet.await(), posts.await(), features.await())
            }
            val (loras, accounts, warm) = kotlinx.coroutines.coroutineScope {
                val loras = models.map { m -> async { runCatching { a.lora(m.id) }.getOrNull()?.let { m.id to it } } }
                val accounts = models.map { m -> async { runCatching { a.listAccounts(m.id) }.getOrNull()?.let { m.id to it } } }
                // Keep add-on engine ready is owner-only: members never ask for it (the server answers 403 anyway).
                val owner = wallet?.owner ?: (bal.role == "owner")
                val warm = async { if (owner) runCatching { a.warmGpu() }.getOrNull() else null }
                Triple(loras.awaitAll().filterNotNull().toMap(), accounts.awaitAll().filterNotNull().toMap(), warm.await())
            }
            if (a !== api) return
            _state.update {
                StudioState(models, outfits, jobs.sortedByDescending { it.createdAt }, takes, bal, loras, accounts, posts, wallet, warm = warm, video = features?.video,
                    photo = features?.photo?.prices ?: studio.muse.core.PhotoPrices(), tools = features?.tools ?: ToolsFeatures(), toolRuns = it.toolRuns,
                    templates = it.templates, studioBalance = it.studioBalance, loaded = true)
            }
        } catch (e: ApiException) {
            _state.update { it.copy(loaded = true, error = ErrorText.of(e)) }
            if (e.code in ErrorText.SIGN_OUT_CODES) endSession(ErrorText.of(e)) else toast(ErrorText.of(e))
        }
    }

    private suspend fun endSession(message: String) {
        if (sessionToken == null && api !== fake) return
        sessionToken = null
        prefs.update { it.copy(token = null) }
        _signedOut.tryEmit(message)
    }

    private fun onEvent(ev: ApiEvent) {
        if (ev.type == ApiEvent.CONNECTED) {
            // The first connect comes with the initial load; every later one is a reconnect after a drop: catch up.
            if (connects++ > 0) catchUp()
            return
        }
        val before = _state.value
        val owner = isOwner()
        val prevJob = ev.job?.let { before.job(it.id) }
        val prevTool = ev.tool?.let { before.toolRuns[it.id] }
        val prevLora = ev.lora?.let { before.loras[it.modelId] }
        val prevWallet = before.wallet
        // gpu events only ever reach the owner who switched Keep add-on engine ready on; never shown to members.
        val apply = if (ev.type == "gpu" && !owner) ev.copy(gpu = null) else ev
        // Member privacy: the owner took a model back from this member. It leaves (as a delete); an open page says so.
        ev.takenBackModelId()?.let { _takenBack.tryEmit(it) }
        _state.update { LiveEvents.apply(it, apply, owner) }
        if (ev.type == "outfit") (ev.outfit?.id ?: ev.id)?.let { id -> if (id in _outfitMaking.value) making(id, null) }
        ev.wallet?.let { w -> onWallet(w, prevWallet) }
        // Owner notices only (an engine's own account is out of credit): Settings → Engines says which.
        ev.notice?.let { n ->
            if (n.code == "provider_out_of_credit") toast("An engine is out of credit · see Settings → Engines", "studio")
            else if (n.message.isNotBlank() && !Regex("(?i)gpu|runpod").containsMatchIn(n.message)) toast(n.message)
        }
        ev.tool?.let { r -> toolToasts(prevTool, r) }
        ev.lora?.let { l -> if (prevLora?.state == "training" && l.state == "ready") onLoraReady?.invoke(_state.value.model(l.modelId), l) }
        if (owner) {
            ev.gpu?.let { g -> putWarm(g) }
            if (ev.type == "gpu" && ev.event == "warning") ev.warning?.let { _warmWarnings.tryEmit(it) }
        }
        ev.job?.let { j -> if (ev.op != "delete" && (prevJob == null || prevJob.running) && (j.done || j.failed)) listener?.onJobFinished(j) }
        if (ev.type in setOf("member", "invite", "settings", "studio", "prompts", "promptScript", "clip")) _live.tryEmit(ev)
        if (ev.type == "camera" || ev.type == "blender" || ev.type == "claude") _live.tryEmit(ev) // Workstream 2: camera sessions, Claude chat
        if (ev.type == "edit") _live.tryEmit(ev) // Edit sessions (workstream 3): the open Edit suite applies them
        if (ev.type == "suiteAssist") _live.tryEmit(ev) // Claude in the AI Suite: the composer applies Claude's draft
    }

    /** A `wallet` event: refresh the balance, and say so when the owner sent or took back tokens. */
    private fun onWallet(w: Wallet, prev: Wallet?) {
        if (prev == null || w.owner || prev.userId != w.userId) return
        val delta = w.tokens - prev.tokens
        // A transfer moves tokens without touching holds; refunds and settlements release a hold, so they aren't gifts.
        val holdsSame = w.heldTokens >= prev.heldTokens
        if (delta > 0 && holdsSame) toast("You received ${Credit.money(Credit.usdOf(delta, w.tokenUsd))} from ${ownerName()}", "credits")
        else if (delta < 0 && w.heldTokens == prev.heldTokens) toast("${ownerName().replaceFirstChar { it.uppercase() }} took back ${Credit.money(Credit.usdOf(-delta, w.tokenUsd))}", "credits")
        scope.launch { refreshBalance() }
    }

    private var ownerLabel: String = ""
    /** Who sends tokens. The wallet event doesn't say, so it's the studio (its owner). */
    private fun ownerName() = ownerLabel.ifBlank { "the studio owner" }
    fun setStudioName(name: String) { ownerLabel = name }

    private fun putLora(l: Lora) {
        val prev = _state.value.loras[l.modelId]
        _state.update { s -> s.copy(loras = s.loras + (l.modelId to l)) }
        if (prev?.state == "training" && l.state == "ready") onLoraReady?.invoke(_state.value.model(l.modelId), l)
    }

    private fun isOwner() = _state.value.wallet?.owner ?: (_state.value.balance.role == "owner")

    /** A new Keep add-on engine ready state (owner). When it turned itself off, say why. */
    private fun putWarm(g: WarmGpu) {
        val prev = _state.value.warm
        _state.update { it.copy(warm = g) }
        val off = g.lastOff
        if (prev?.on == true && !g.on && off != null && off.reason != "user") toast("The GPU turned off · ${warmOffWhy(off.reason, g.idleMinutes)} · ${Credit.money(off.costUsd)}")
    }

    // ---- Keep add-on engine ready (owner only)
    suspend fun refreshWarm() { if (isOwner()) runCatching { api.warmGpu() }.onSuccess { putWarm(it) } }
    suspend fun setWarm(on: Boolean) = attempt { setWarmGpu(WarmRequest(on = on)) }?.also { putWarm(it); refreshBalance() }
    /** "Keep warm": restarts the idle clock, or extends the time limit once. */
    suspend fun keepWarm() = attempt { setWarmGpu(WarmRequest(extend = true)) }?.also { putWarm(it) }

    private inline fun <T> List<T>.upsert(item: T, match: (T) -> Boolean): List<T> =
        if (any(match)) map { if (match(it)) item else it } else listOf(item) + this

    /** Runs an API call; on failure shows a friendly message as a toast and returns null. An ended session goes to sign-in. */
    suspend fun <T> attempt(block: suspend MuseApi.() -> T): T? = try {
        api.block()
    } catch (e: ApiException) {
        if (e.code in ErrorText.SIGN_OUT_CODES) endSession(ErrorText.of(e)) else toast(errorText(e), routeFor(e.code))
        null
    }

    /** Like [attempt], but hands the friendly error back instead of a toast (for inline messages). */
    suspend fun <T> attemptInline(block: suspend MuseApi.() -> T): Pair<T?, String?> = try {
        api.block() to null
    } catch (e: ApiException) {
        null to errorText(e)
    }

    /** The words for a failure. Member privacy: a member's 404 means it was taken away ("This isn't available to you anymore"). */
    fun errorText(e: ApiException): String = when {
        memberGone(e.code) -> PrivacyText.NOT_AVAILABLE
        // Per-vendor money: "Not enough WaveSpeed credit · ask the studio owner to add more" (members), the room left on a
        // vendor (owner), a vendor's day limit or members' Claude switched off: the plain line.
        else -> VendorText.refusal(e.code, e.message, e.vendor, !isOwner()) ?: ErrorText.of(e)
    }

    // ---- Per-vendor money (plans/api.md "Per-vendor money and members' Claude")

    private val _balances = MutableStateFlow<BalancesView?>(null)
    /** GET /v1/balances: the owner's vendor accounts or a member's credit (null until loaded, or on an older server). */
    val balances: StateFlow<BalancesView?> = _balances
    private val _balanceHistory = MutableStateFlow<List<BalanceHistoryItem>>(emptyList())
    val balanceHistory: StateFlow<List<BalanceHistoryItem>> = _balanceHistory
    private val _balancesError = MutableStateFlow<String?>(null)
    val balancesError: StateFlow<String?> = _balancesError

    /** Balances and their history. An older server has none: the screen says so, and the top bar keeps the old figure. */
    suspend fun loadBalances(fresh: Boolean = false) {
        val a = api
        try {
            _balances.value = a.balances(fresh)
            _balancesError.value = null
        } catch (e: ApiException) {
            _balancesError.value = if (e.code in setOf("not_found", "http_404")) "This server doesn't report balances yet" else ErrorText.of(e)
        }
        runCatching { a.balanceHistory(null, null, 50) }.onSuccess { _balanceHistory.value = it }
    }

    /** Owner: credit onto a vendor (or back). `tokens` > 0 moves unassigned credit onto [vendor], < 0 back. */
    suspend fun assignCredit(m: Member, vendor: String, usd: Double): Boolean {
        val rate = _state.value.wallet?.tokenUsd ?: Credit.DEFAULT_TOKEN_USD
        val tokens = (if (usd < 0) -1 else 1) * Credit.tokensFor(kotlin.math.abs(usd), rate)
        if (tokens == 0L) { toast("Enter an amount, like 5.00"); return false }
        val (r, err) = attemptInline { assignCredit(m.id, vendor, tokens) }
        if (r == null) { toast(err ?: "Couldn't move the credit"); return false }
        putMemberMoney(r)
        toast(if (tokens > 0) "Moved ${Credit.money(kotlin.math.abs(usd))} of ${m.shortName}'s unassigned credit onto ${VendorText.name(vendor)}"
            else "Moved ${Credit.money(kotlin.math.abs(usd))} of ${m.shortName}'s ${VendorText.name(vendor)} credit back to unassigned")
        loadBalances()
        return true
    }

    /** Owner: a member's daily cap on one vendor (null: no cap of its own). */
    suspend fun setVendorCap(m: Member, vendor: String, usd: Double?): Boolean {
        val (r, err) = attemptInline { setVendorCap(m.id, vendor, usd) }
        if (r == null) { toast(err ?: "Couldn't save the cap"); return false }
        putMemberMoney(r)
        toast(usd?.let { "${m.shortName} · ${VendorText.name(vendor)} cap ${Credit.money(it)} a day" } ?: "${m.shortName} · no ${VendorText.name(vendor)} cap")
        return true
    }

    /** A member changed by a money call: the studio's people list follows. */
    fun putMemberMoney(m: Member) = _members.update { list -> if (list.any { it.id == m.id }) list.map { if (it.id == m.id) m else it } else list + m }
    private fun memberGone(code: String) = !isOwner() && code in setOf("not_found", "http_404")

    // ---- Member privacy: Mine / Everyone (owner) and the studio's people

    /** The owner's choice for a screen (Mine when never set). */
    fun ownerScope(s: OwnerScope.Screen): OwnerScope = _scopes.value[s] ?: OwnerScope.MINE
    /** What a list asks the server for: the owner's choice; nothing for a member (they always get their own). */
    fun scopeQuery(s: OwnerScope.Screen): String? = if (isOwner()) ownerScope(s).id else null

    /** Mine / Everyone changed on a screen: that screen's list is read again (and, for Everyone, the makers' names). */
    fun setOwnerScope(s: OwnerScope.Screen, v: OwnerScope) {
        if (ownerScope(s) == v) return
        _scopes.update { it + (s to v) }
        scope.launch {
            if (v == OwnerScope.ALL) loadMembers()
            val a = api
            when (s) {
                OwnerScope.Screen.LIBRARY -> runCatching { a.listTakes(v.id) }.onSuccess { t -> _state.update { it.copy(takes = t) } }
                OwnerScope.Screen.QUEUE -> runCatching { a.listJobs(v.id) }.onSuccess { j -> _state.update { it.copy(jobs = j.sortedByDescending { x -> x.createdAt }) } }
                OwnerScope.Screen.POSTS -> runCatching { a.listPosts(null, v.id) }.onSuccess { p -> _state.update { it.copy(posts = p) } }
                OwnerScope.Screen.SUITE -> Unit // the feed reads again on its own (its query carries the choice)
            }
        }
    }

    /** "Made by maya" on an item someone else made, while the owner looks at Everyone (null otherwise). */
    fun madeBy(userId: String?, on: OwnerScope.Screen): String? =
        if (!isOwner() || ownerScope(on) != OwnerScope.ALL) null else PrivacyText.madeBy(userId, _state.value.wallet?.userId ?: "u1", _members.value)

    /** The studio's people (owner); quiet on failure. */
    suspend fun loadMembers(): List<Member> {
        if (!isOwner()) return emptyList()
        return runCatching { api.listMembers() }.getOrNull()?.also { _members.value = it } ?: _members.value
    }

    /** Members → Assign models: one model ticked or unticked for a member. Shown at once; put back with why on failure. */
    suspend fun setMemberModel(member: Member, modelId: String, on: Boolean): Boolean {
        val before = _members.value
        val beforeModels = _state.value.models
        val cur = before.firstOrNull { it.id == member.id } ?: member
        val ids = cur.assignedModels.map { it.id }.filter { it != modelId } + (if (on) listOf(modelId) else emptyList())
        val names = _state.value.models.associate { it.id to it.name }
        putMember(cur.copy(assignedModels = ids.map { AssignedModel(it, names[it] ?: cur.assignedModels.firstOrNull { a -> a.id == it }?.name.orEmpty()) }))
        setModelMemberLocally(modelId, member.id, on)
        return try {
            putMember(api.setMemberModels(member.id, ids))
            true
        } catch (e: ApiException) {
            _members.value = before
            _state.update { it.copy(models = beforeModels) }
            toast("Couldn't change ${member.shortName}'s models · ${errorText(e)}")
            false
        }
    }

    /** A model's Share…: a member ticked or unticked. Shown at once; put back with why on failure. */
    suspend fun setModelShared(model: Model, userId: String, on: Boolean): Boolean {
        val beforeModels = _state.value.models
        val beforeMembers = _members.value
        val cur = _state.value.model(model.id) ?: model
        val ids = cur.memberIds.filter { it != userId } + (if (on) listOf(userId) else emptyList())
        _state.update { s -> s.copy(models = s.models.map { if (it.id == model.id) it.copy(memberIds = ids) else it }) }
        _members.update { list -> list.map { m -> if (m.id != userId) m else m.copy(assignedModels = m.assignedModels.filter { it.id != model.id } + (if (on) listOf(AssignedModel(model.id, model.name)) else emptyList())) } }
        return try {
            val saved = api.setModelMembers(model.id, ids)
            _state.update { s -> s.copy(models = s.models.map { if (it.id == model.id) it.copy(memberIds = saved) else it }) }
            true
        } catch (e: ApiException) {
            _state.update { it.copy(models = beforeModels) }
            _members.value = beforeMembers
            toast("Couldn't change who can use ${model.name} · ${errorText(e)}")
            false
        }
    }

    private fun putMember(m: Member) = _members.update { list -> if (list.any { it.id == m.id }) list.map { if (it.id == m.id) m else it } else list + m }
    private fun setModelMemberLocally(modelId: String, userId: String, on: Boolean) = _state.update { s ->
        s.copy(models = s.models.map { if (it.id != modelId) it else it.copy(memberIds = it.memberIds.filter { u -> u != userId } + (if (on) listOf(userId) else emptyList())) })
    }

    private fun routeFor(code: String) = when (code) { "insufficient_tokens", "insufficient_balance", "over_user_day_limit" -> "credits"; else -> null }

    /** Wraps an upload so the app shows its progress. */
    suspend fun <T> withUploadProgress(block: suspend ((Float) -> Unit) -> T): T {
        _upload.value = 0f
        return try { block { p -> _upload.value = p.coerceIn(0f, 1f) } } finally { _upload.value = null }
    }

    // ---- Model tools (plans/api.md "Model tools")
    fun putTool(r: ToolRun) {
        val prev = _state.value.toolRuns[r.id]
        _state.update { it.copy(toolRuns = it.toolRuns + (r.id to r)) }
        toolToasts(prev, r)
    }
    private fun toolToasts(prev: ToolRun?, r: ToolRun) {
        if (prev?.state == "running" && r.state == "review") toast("Enhance is ready to review")
        if (prev?.state == "running" && r.state == "failed") toast(r.error ?: "Something went wrong · you weren't charged")
    }
    suspend fun enhanceEstimate(modelId: String, req: EnhanceRequest) = attemptInline { enhanceEstimate(modelId, req) }
    suspend fun startEnhance(modelId: String, req: EnhanceRequest) = attempt { startEnhance(modelId, req) }?.also { putTool(it); refreshBalance() }
    suspend fun loadToolRuns(modelId: String) = attempt { toolRuns(modelId) }?.also { list -> _state.update { s -> s.copy(toolRuns = s.toolRuns + list.associateBy { it.id }) } }
    suspend fun decideTool(id: String, slot: String, keep: Boolean, pick: String? = null) = attempt { decideTool(id, slot, DecideRequest(if (keep) "keep" else "reject", pick)) }?.also(::putTool)
    suspend fun pickTool(id: String, pick: String) = attempt { pickTool(id, pick) }?.also(::putTool)
    suspend fun retryTool(id: String, slot: String, engine: String? = null) = attempt { retryTool(id, slot, engine) }?.also { putTool(it); refreshBalance() }
    suspend fun applyTool(id: String, name: String? = null) = attempt { applyTool(id, name) }?.also { r ->
        putTool(r.run)
        _state.update { s -> s.copy(models = s.models.upsert(r.model) { it.id == r.model.id }, outfits = r.outfit?.let { o -> s.outfits.upsert(o) { it.id == o.id } } ?: s.outfits) }
    }
    suspend fun discardTool(id: String) = attempt { discardTool(id) }?.also { _state.value.toolRuns[id]?.let { putTool(it.copy(state = "discarded")) } }
    suspend fun sheetVersions(modelId: String) = attempt { sheetVersions(modelId) }
    suspend fun restoreSheet(modelId: String, vid: String) = attempt { restoreSheet(modelId, vid) }?.also { m -> _state.update { s -> s.copy(models = s.models.upsert(m) { it.id == m.id }) } }
    suspend fun archiveModel(id: String, archived: Boolean) = attempt { archiveModel(id, archived) }?.also { m ->
        _state.update { s -> s.copy(models = if (m.archived) s.models.filterNot { it.id == m.id } else s.models.upsert(m) { it.id == m.id }) }
        if (!archived) refresh()
    }
    suspend fun archivedModels() = attempt { archivedModels() }
    suspend fun imageModels() = attemptInline { imageModels() }
    suspend fun imageCatalog(step: String, q: String?) = attemptInline { imageCatalog(step, q) }
    suspend fun imageModel(id: String, step: String) = attemptInline { imageModel(id, step) }
    suspend fun setImageModel(step: String, model: String) = attemptInline { setImageModel(step, SetStepModelRequest(model)) }
    suspend fun resetImageModel(step: String) = attemptInline { resetImageModel(step) }

    // ---- actions ----
    /** Returns null on success, or the friendly error to show under the form. */
    /**
     * [remember] (Sign in's Remember me): on keeps the session and the email across restarts; off keeps the token in memory
     * only, so the app is signed out once its process ends, and doesn't save the email. The password is never stored.
     */
    suspend fun signIn(email: String, password: String, remember: Boolean = true): String? = auth(remember) { signIn(SignInRequest(email.trim(), password)) }
    suspend fun signUp(req: SignUpRequest): String? = auth(true) { signUp(req) }

    private suspend fun auth(remember: Boolean, block: suspend MuseApi.() -> AuthResponse): String? = try {
        onAuth(api.block(), remember); null
    } catch (e: ApiException) {
        ErrorText.of(e)
    }

    private suspend fun onAuth(r: AuthResponse, remember: Boolean) {
        api.setToken(r.token)
        prefs.update { it.copy(token = r.token, studioName = r.user.studioName, email = r.user.email, role = r.user.role, userId = r.user.id, rememberMe = remember) }
    }

    /** POST /v1/auth/signout (best effort), then forget the session on this phone. */
    suspend fun signOut() {
        val a = api
        runCatching { kotlinx.coroutines.withTimeoutOrNull(4000) { a.signOut() } }
        prefs.update { it.copy(token = null, role = "member", userId = "") }
        _state.value = StudioState(loaded = true)
    }

    suspend fun createModel(req: CreateModelRequest) = attempt { createModel(req) }?.also { m -> _state.update { s -> s.copy(models = s.models.filterNot { it.id == m.id } + m) } }

    suspend fun setSlot(modelId: String, slot: String, image: ImageRef?, source: String = "upload") =
        attempt { setSlot(modelId, slot, SetSlotRequest(image, source)) }?.also { m -> _state.update { s -> s.copy(models = s.models.upsert(m) { it.id == m.id }) } }

    suspend fun fillAngles(modelId: String, imageModel: String? = null) = attempt { fillAngles(modelId, imageModel) }?.also { r ->
        _state.update { s -> s.copy(models = s.models.upsert(r.model) { it.id == r.model.id }) }
        refreshBalance()
    }

    suspend fun createOutfit(req: CreateOutfitRequest) = attempt { createOutfit(req) }?.also { o -> _state.update { s -> s.copy(outfits = s.outfits.upsert(o) { it.id == o.id }) } }

    /** Outfit page (plans/outfit-head-looks.md §4/§5): rename, delete (gone from every pick), make the missing angles. */
    suspend fun renameOutfit(id: String, name: String) = attempt { renameOutfit(id, name) }?.also { o -> _state.update { s -> s.copy(outfits = s.outfits.upsert(o) { it.id == o.id }) } }
    suspend fun deleteOutfit(id: String) = attempt { deleteOutfit(id) }?.also { _state.update { s -> LiveEvents.dropOutfit(s, id) } }
    suspend fun fillOutfit(id: String, imageModel: String?) = attempt { fillOutfit(id, imageModel) }?.also { refreshBalance() }

    /** The outfit pictures being made right now, by outfit id → [OutfitPictures] indexes (0–6); cleared by its next outfit event. */
    private val _outfitMaking = MutableStateFlow<Map<String, Set<Int>>>(emptyMap())
    val outfitMaking: StateFlow<Map<String, Set<Int>>> = _outfitMaking
    private fun making(id: String, pictures: Set<Int>?) = _outfitMaking.update { m -> if (pictures.isNullOrEmpty()) m - id else m + (id to ((m[id] ?: emptySet()) + pictures)) }

    /** "Add face close-ups" (plans/outfit-faces.md): the missing faces show as skeletons until the outfit event. */
    suspend fun addOutfitFaces(id: String): OutfitFill? {
        val missing = _state.value.outfit(id)?.let { o -> (0 until OutfitPictures.FACES).filter { o.faces?.getOrNull(it) == null }.map { OutfitPictures.BODY + it }.toSet() }
        making(id, missing ?: (OutfitPictures.BODY until OutfitPictures.BODY + OutfitPictures.FACES).toSet())
        return attempt { addOutfitFaces(id) }.also { r -> if (r == null || r.cost <= 0.0) making(id, null) else refreshBalance() }
    }

    /** Redo one of the 7 pictures ([index] into [OutfitPictures.KEYS]). */
    suspend fun redoOutfit(id: String, index: Int): OutfitFill? {
        val key = OutfitPictures.KEYS.getOrNull(index) ?: return null
        making(id, setOf(index))
        return attempt { redoOutfit(id, key) }.also { r -> if (r == null) making(id, null) else refreshBalance() }
    }

    /** Swap pictures between slots (free; "the picture in Side is actually the back"). The outfit event follows too. */
    suspend fun reorderOutfit(id: String, moves: List<OutfitMove>) = attempt { reorderOutfit(id, moves) }?.also { r ->
        _state.update { s -> s.copy(outfits = s.outfits.upsert(r.outfit) { it.id == r.outfit.id }) }
    }

    /**
     * Upload picture (owner 2026-11-17: "I shouldn't need to generate if I already have it"): [image] into slot [index]
     * ([OutfitPictures.KEYS]), empty or filled; free. The slot shows a skeleton until it's in.
     */
    suspend fun setOutfitPicture(id: String, index: Int, image: ImageRef): OutfitSlotSet? {
        val key = OutfitPictures.KEYS.getOrNull(index) ?: return null
        making(id, setOf(index))
        return attempt { setOutfitPicture(id, key, image) }.also { r ->
            making(id, null)
            if (r != null) _state.update { s -> s.copy(outfits = s.outfits.upsert(r.outfit) { it.id == r.outfit.id }) }
        }
    }

    suspend fun saveOutfit(id: String, name: String? = null) = attempt { saveOutfit(id, name) }?.also { o ->
        _state.update { s ->
            s.copy(
                outfits = s.outfits.upsert(o) { it.id == o.id },
                models = s.models.map { if (it.id == o.modelId && o.id !in it.outfitIds) it.copy(outfitIds = it.outfitIds + o.id) else it },
            )
        }
    }

    suspend fun uploadImage(name: String, bytes: ByteArray, mime: String) = withUploadProgress { p -> attempt { uploadImage(name, bytes, mime, p) } }
    suspend fun uploadClip(meta: ClipMeta, bytes: ByteArray?, mime: String = "video/mp4") =
        if (bytes == null) attempt { uploadClip(meta, null, mime) } else withUploadProgress { p -> attempt { uploadClip(meta, bytes, mime, p) } }

    suspend fun createJob(req: JobRequest) = attempt { createJob(req) }?.also { j ->
        _state.update { s -> s.copy(jobs = s.jobs.upsert(j) { it.id == j.id }.sortedByDescending { it.createdAt }) }
        refreshBalance()
    }

    /** AI suite (workstream 1): a shot is a render job; it goes into the list at once, then its live events move it. */
    suspend fun createSuiteShot(req: SuiteShotRequest) = createSuiteShotCoded(req).let { (j, err, _) -> j to err }

    /** As [createSuiteShot], with the server's code when it refused (engine_not_allowed gets an "Open Settings" action). */
    suspend fun createSuiteShotCoded(req: SuiteShotRequest): Triple<Job?, String?, String?> {
        val r = try { Triple(api.createSuiteShot(req), null, null) } catch (e: ApiException) { Triple(null, errorText(e), e.code) }
        r.first?.let { j -> _state.update { s -> s.copy(jobs = s.jobs.upsert(j) { it.id == j.id }.sortedByDescending { it.createdAt }) }; refreshBalance() }
        return r
    }

    /** AI suite · Photo tool (workstream 3): the stills come back as takes, straight into the library. */
    suspend fun createPhotos(req: PhotoRequest) = attemptInline { createPhotos(req) }.also { (r, _) ->
        if (r != null) { _state.update { s -> s.copy(takes = LiveEvents.putTakes(s.takes, r.takes)) }; refreshBalance() }
    }

    suspend fun removeJob(id: String) = attempt { removeJob(id) }?.also { _state.update { s -> s.copy(jobs = s.jobs.filterNot { it.id == id }) } }

    /** Recover (owner only, free): fetched again by the saved provider request id; the take arrives as usual. */
    suspend fun recoverJob(id: String) = attempt { recoverJob(id) }?.also {
        _state.update { s -> s.copy(jobs = s.jobs.map { if (it.id == id) it.copy(state = "running", error = null, errorCode = null) else it }) }
        toast("Recovering · free")
    }
    /** The signed-in person is the studio owner (owner-only actions such as Recover). */
    fun ownerNow() = isOwner()

    suspend fun clearFailedJobs() = attempt { clearFailedJobs() }?.also { ids -> _state.update { s -> s.copy(jobs = s.jobs.filterNot { it.id in ids }) } }

    suspend fun setTakeStatus(id: String, status: String) = attempt { setTakeStatus(id, status) }?.also { t -> _state.update { s -> s.copy(takes = s.takes.upsert(t) { it.id == t.id }) } }

    suspend fun deleteTake(id: String) = attempt { deleteTake(id) }?.also { _state.update { s -> s.copy(takes = s.takes.filterNot { it.id == id }) } }

    suspend fun shoot(req: ShootRequest) = attempt { shoot(req) }?.also { shots ->
        _state.update { s -> s.copy(takes = LiveEvents.putTakes(s.takes, shots)) }
        refreshBalance()
    }

    /**
     * The final prompt, images and price of a shoot, from the server (POST /v1/shoots/preview). Quiet: null when it can't be
     * reached (an older server, offline), and the Prompt tool falls back to the app's own engine. A bad_request (bad refs) is said.
     */
    suspend fun previewShoot(req: ShootRequest): ShootPreview? = try {
        api.previewShoot(req)
    } catch (e: kotlinx.coroutines.CancellationException) {
        throw e
    } catch (e: ApiException) {
        if (e.code == "bad_request") toast(ErrorText.of(e))
        null
    } catch (e: Exception) {
        null
    }

    // ---- prompt library (owner Settings → Prompts)
    suspend fun prompts(): Pair<PromptLibrary?, String?> = try {
        api.prompts() to null
    } catch (e: ApiException) {
        null to if (e.code == "not_found" || e.code == "http_404") "This server doesn't have the prompt library yet." else ErrorText.of(e)
    }
    /** Save (PUT): the entry, or the server's prompt_invalid message to show under the editor (other failures are toasts). */
    suspend fun savePrompt(key: String, text: String): Pair<PromptEntry?, String?> = try {
        api.savePrompt(key, text) to null
    } catch (e: ApiException) {
        if (e.code == "prompt_invalid") null to ErrorText.of(e) else { toast(ErrorText.of(e)); null to null }
    }
    suspend fun resetPrompt(key: String) = attemptInline { resetPrompt(key) }
    /** The editor's live preview: the preview, or the server's prompt_invalid message (null for any other failure: the old preview stays). */
    suspend fun previewPrompt(key: String, text: String?): Pair<PromptPreview?, String?> = try {
        api.previewPrompt(PromptPreviewRequest(key, text)) to null
    } catch (e: ApiException) {
        null to if (e.code == "prompt_invalid") ErrorText.of(e) else null
    }

    // ---- Prompt scripts (workstream 4): owner Settings → Prompts → Scripts
    suspend fun promptScripts(): Pair<PromptScriptsList?, String?> = try {
        api.listPromptScripts() to null
    } catch (e: ApiException) {
        null to if (e.code == "not_found" || e.code == "http_404") "This server doesn't have prompt scripts yet." else ErrorText.of(e)
    }
    suspend fun promptScript(id: String) = attemptInline { getPromptScript(id) }
    /** Save (PUT): the script, or the server's script_invalid message to show inline (other failures are toasts). */
    suspend fun savePromptScript(id: String, rules: List<Rule>): Pair<ScriptView?, String?> = try {
        api.savePromptScript(id, rules) to null
    } catch (e: ApiException) {
        if (e.code == "script_invalid") null to ErrorText.of(e) else { toast(ErrorText.of(e)); null to null }
    }
    suspend fun resetPromptScript(id: String) = attemptInline { resetPromptScript(id) }
    /** The live preview: the preview, or the script_invalid message (null for any other failure: the old preview stays). */
    suspend fun previewPromptScript(id: String, inputs: kotlinx.serialization.json.JsonObject?, rules: List<Rule>?, texts: Map<String, String>? = null): Pair<ScriptPreview?, String?> = try {
        api.previewPromptScript(id, inputs, rules, texts) to null
    } catch (e: ApiException) {
        null to if (e.code == "script_invalid") ErrorText.of(e) else null
    }

    // ---- photo templates
    private fun putTemplate(t: Template) = _state.update { s -> s.copy(templates = s.templates.upsert(t) { it.id == t.id }) }
    /** [quiet]: no toast on failure (the Photo presets, against a server without templates). */
    /** [force]: an explicit Refresh skips the short-lived list cache (the list is kept live by `template` events meanwhile). */
    suspend fun loadTemplates(quiet: Boolean = false, force: Boolean = false): List<Template>? {
        if (force) (api as? HttpMuseApi)?.invalidateReads("templates")
        return (if (quiet) attemptInline { listTemplates("all") }.first else attempt { listTemplates("all") })?.also { l -> _state.update { it.copy(templates = l) } }
    }
    suspend fun template(id: String) = attemptInline { template(id) }.also { (t, _) -> t?.let { putTemplate(it.copy(recent = null)) } }
    suspend fun templateDraft(shotId: String) = attemptInline { templateDraft(shotId) }
    suspend fun createTemplate(req: CreateTemplateRequest) = attemptInline { createTemplate(req) }.also { (t, _) -> t?.let(::putTemplate) }
    suspend fun patchTemplate(id: String, req: PatchTemplateRequest) = attempt { patchTemplate(id, req) }?.also(::putTemplate)
    suspend fun duplicateTemplate(id: String) = attempt { duplicateTemplate(id) }?.also(::putTemplate)
    suspend fun favouriteTemplate(id: String, on: Boolean) = attempt { favouriteTemplate(id, on) }?.also(::putTemplate)
    suspend fun deleteTemplate(id: String) = attempt { deleteTemplate(id) }?.also { _state.update { s -> s.copy(templates = s.templates.filterNot { it.id == id }) } }
    suspend fun templatePrompt(id: String, req: TemplatePromptRequest) = attemptInline { templatePrompt(id, req) }

    suspend fun topUp(amount: Double, method: String) = attempt { topUp(TopUpRequest(amount, method)) }?.also { b -> _state.update { it.copy(balance = b) } }

    // ---- the owner-loaded studio balance
    suspend fun studioBalance() = attemptInline { studioBalance() }.also { (b, _) -> b?.let { v -> _state.update { it.copy(studioBalance = v) } } }
    /** Records "Added $20" (owner). Returns the new studio balance, or the friendly error. */
    suspend fun addTopUp(amountUsd: Double, note: String?) =
        attemptInline { addTopUp(AddTopUpRequest(amountUsd, note?.trim()?.ifBlank { null })) }.also { (r, _) -> if (r != null) { _state.update { it.copy(studioBalance = r) }; refreshBalance() } }

    /** Upscale a finished render (POST /v1/takes/{id}/upscale): the job, followed like any render. */
    suspend fun upscale(takeId: String, size: String, engineModel: String? = null) = attempt { upscale(takeId, size, engineModel) }?.also { j ->
        _state.update { s -> s.copy(jobs = s.jobs.upsert(j) { it.id == j.id }.sortedByDescending { it.createdAt }) }
        refreshBalance()
    }

    /** Like [upscale], but hands back the error code and friendly text (`upscale_unavailable` greys the sheet) instead of a toast. */
    suspend fun upscaleInline(takeId: String, size: String, engineModel: String? = null): Triple<Job?, String?, String?> = try {
        val j = api.upscale(takeId, size, engineModel)
        _state.update { s -> s.copy(jobs = s.jobs.upsert(j) { it.id == j.id }.sortedByDescending { it.createdAt }) }
        refreshBalance()
        Triple(j, null, null)
    } catch (e: ApiException) {
        if (e.code in ErrorText.SIGN_OUT_CODES) endSession(ErrorText.of(e))
        Triple(null, e.code, ErrorText.of(e))
    }

    suspend fun setFailNext(fail: Boolean) = attempt { setFailNext(fail) }

    suspend fun runQueue() = attempt { runQueue() }?.also { started ->
        _state.update { s -> started.fold(s.jobs) { acc, j -> acc.upsert(j) { it.id == j.id } }.let { s.copy(jobs = it.sortedByDescending { j -> j.createdAt }) } }
        refreshBalance()
    }

    // ---- models
    suspend fun updateModel(id: String, req: UpdateModelRequest) = attempt { updateModel(id, req) }?.also { m -> _state.update { s -> s.copy(models = s.models.upsert(m) { it.id == m.id }) } }

    suspend fun deleteModel(id: String) = attempt { deleteModel(id) }?.also { _state.update { s -> LiveEvents.dropModel(s, id) } }

    // ---- Identity LoRA
    suspend fun buildLoraSet(modelId: String) = attempt { buildLoraSet(modelId) }?.also { putLora(it); refreshBalance() }

    /** Optimistic: the tile flips at once, then the server's copy replaces it. */
    suspend fun keepCandidate(modelId: String, cid: String, keep: Boolean): Lora? {
        val l = _state.value.lora(modelId)
        putLora(l.copy(candidates = l.candidates.map { if (it.id == cid) it.copy(keep = keep) else it }))
        return attempt { keepCandidate(modelId, cid, keep) }?.also { putLora(it) } ?: run { putLora(l); null }
    }

    suspend fun trainLora(modelId: String) = attempt { trainLora(modelId) }?.also { putLora(it); refreshBalance() }
    suspend fun setLoraUse(modelId: String, use: Boolean) = attempt { patchLora(modelId, PatchLoraRequest(use = use)) }?.also { putLora(it) }
    suspend fun retrainLora(modelId: String) = attempt { patchLora(modelId, PatchLoraRequest(state = "review")) }?.also { putLora(it) }

    // ---- accounts and posts
    suspend fun connect(modelId: String, platform: String) = attempt { connectAccount(modelId, platform) }?.also { r ->
        r.account?.let { a -> _state.update { s -> s.copy(accounts = s.accounts + (modelId to (s.accountsOf(modelId).filterNot { it.platform == a.platform } + a))) } }
    }

    suspend fun disconnect(modelId: String, platform: String) = attempt { disconnectAccount(modelId, platform) }?.also {
        _state.update { s -> s.copy(accounts = s.accounts + (modelId to s.accountsOf(modelId).filterNot { it.platform == platform })) }
    }

    suspend fun createPost(req: CreatePostRequest) = attempt { createPost(req) }?.also { p -> _state.update { s -> s.copy(posts = s.posts.upsert(p) { it.id == p.id }) } }
    suspend fun deletePost(id: String) = attempt { deletePost(id) }?.also { _state.update { s -> s.copy(posts = s.posts.filterNot { it.id == id }) } }

    // ---- tokens, members, invites and studio settings (owner screens fetch these on demand)
    suspend fun refreshWallet() { runCatching { api.wallet() }.onSuccess { w -> _state.update { it.copy(wallet = w) } } }
    suspend fun members() = attempt { listMembers() }
    suspend fun invites() = attempt { listInvites() }

    /** Owner → member. The server refuses over-allocation with a message saying what the studio balance has free. */
    suspend fun transfer(member: Member, tokens: Long, note: String?, vendor: String? = null) =
        attemptInline { transfer(TransferRequest(member.id, tokens, note?.ifBlank { null }, vendor)) }.also { (r, _) -> r?.let { res -> _state.update { it.copy(wallet = res.wallet) }; refreshBalance() } }

    suspend fun reclaim(member: Member, tokens: Long, note: String?, vendor: String? = null) =
        attemptInline { reclaim(ReclaimRequest(member.id, tokens, note?.ifBlank { null }, vendor)) }.also { (r, _) -> r?.let { res -> _state.update { it.copy(wallet = res.wallet) }; refreshBalance() } }

    suspend fun patchMember(id: String, patch: MemberPatch) = attemptInline { patchMember(id, patch) }
    suspend fun createInvite(email: String?) = attemptInline { createInvite(CreateInviteRequest(email = email?.trim()?.ifBlank { null })) }
    suspend fun studioSettings() = attempt { studioSettings() }
    suspend fun patchStudioSettings(p: StudioSettingsPatch) = attemptInline { patchStudioSettings(p) }
    suspend fun imageEngine() = attempt { imageEngine() }
    suspend fun setImageEngine(p: ImageEnginePatch) = attemptInline { setImageEngine(p) }

    private suspend fun refreshBalance() {
        runCatching { api.balance() }.onSuccess { b -> _state.update { it.copy(balance = b) } }
        refreshWallet()
    }
}

/** Why Keep add-on engine ready turned itself off, for the owner's toast. */
fun warmOffWhy(reason: String, idleMinutes: Int) = when (reason) {
    "idle" -> "$idleMinutes min without renders"
    "cap" -> "it reached its time limit"
    "credit", "owner_balance" -> "the studio balance is running low"
    "gpu_lost" -> "the engine stopped responding"
    else -> "turned off"
}

/** 12,500 */
fun fmtTokens(n: Long): String = String.format(java.util.Locale.US, "%,d", n)
