package studio.muse.app.ui.screens.suite

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import studio.muse.app.AppContainer
import studio.muse.app.data.ApiException
import studio.muse.app.data.ErrorText
import studio.muse.app.data.Job
import studio.muse.app.data.SuiteCatalog
import studio.muse.app.data.SuiteEstimate
import studio.muse.app.data.SuiteModelPatch
import studio.muse.app.data.SuiteRules
import studio.muse.app.data.SuiteSettings
import studio.muse.app.data.SuiteSettingsPatch
import studio.muse.app.data.SuiteShotRequest
import studio.muse.app.ui.screens.suite.composer.ComposerDraft
import studio.muse.app.ui.screens.suite.composer.ComposerSheet
import studio.muse.app.ui.screens.suite.composer.RigDismissals
import studio.muse.app.data.SuiteRigWarning

/**
 * The AI suite's session state (one per app): the catalog (null until loaded), the composer, Recast and Storyboard drafts
 * and the renders started from each screen. Members only ever hold member-safe copies: the
 * catalog and estimates go through [SuiteRules.memberSafe] whatever the server sent.
 */
class SuiteStore(private val c: AppContainer) {
    val catalog = MutableStateFlow<SuiteCatalog?>(null)
    /** Why the catalog couldn't load (offline, an older server), shown on the hub. */
    val catalogError = MutableStateFlow<String?>(null)
    /** The video composer (every tool is a preset of it), its filled input slots and the open picker sheet. */
    val composer = MutableStateFlow(ComposerDraft())
    val composerSlots = MutableStateFlow(InputSlots())
    /** Talking's own slots (audio, location photo) and UGC ad's (product photo, reference ad): ToolSlots.TALK_* / UGC_*. */
    val talkingSlots = MutableStateFlow(InputSlots())
    val ugcSlots = MutableStateFlow(InputSlots())
    val sheet = MutableStateFlow<ComposerSheet?>(null)
    /** Rig-check warnings hidden with × until the composer's choices change. */
    val rigDismissed = MutableStateFlow(RigDismissals())
    /** Photo tool (workstream 3): its count, preset, product and references, and the run (PhotoTool.kt). */
    val photo = studio.muse.app.ui.screens.suite.composer.PhotoStore(c)
    /** The clip and people of Character swap and Recast (the composer's quality and takes are used). */
    val recast = MutableStateFlow(RecastDraft())
    /** New Swap (NewSwapState.kt): the Swap tab's second variant, owner-approved 2026-11-14. */
    val newSwap = NewSwapState(c, this)
    val board = MutableStateFlow<Storyboard?>(null)
    /** The request of each composer render (by job id), for Retake on the result. */
    val requests = MutableStateFlow<Map<String, SuiteShotRequest>>(emptyMap())
    /** Renders started from the composer this session (newest last): its pane follows them. */
    val shotJobs = MutableStateFlow<List<String>>(emptyList())
    val settings = MutableStateFlow<SuiteSettings?>(null)
    /** The studio's locations library (`@location`); empty on a server without it. */
    val locations = MutableStateFlow<List<studio.muse.app.data.SuiteLocation>>(emptyList())

    /** Loads the locations quietly: an older server simply has none. */
    suspend fun loadLocations() {
        runCatching { c.repo.api.suiteLocations() }.onSuccess { locations.value = it }
    }

    /** "+ New location": uploads the photo, then adds it to the library. The new location, or null (with a toast). */
    suspend fun createLocation(name: String, bytes: ByteArray, mime: String): studio.muse.app.data.SuiteLocation? {
        val (img, err) = c.repo.attemptInline { uploadImage("${name.take(40)}.jpg", bytes, mime) }
        if (img == null) { c.repo.toast(err ?: ErrorText.WENT_WRONG); return null }
        val (loc, err2) = c.repo.attemptInline { createSuiteLocation(studio.muse.app.data.SuiteLocationCreate(name.trim().take(60), img)) }
        if (loc == null) { c.repo.toast(err2 ?: ErrorText.WENT_WRONG); return null }
        locations.update { listOf(loc) + it.filter { l -> l.id != loc.id } }
        return loc
    }

    val owner: Boolean get() = c.repo.state.value.wallet?.owner ?: c.prefs.value.owner

    /** Extend's VIDEO slot (ToolSlots.EXTEND_VIDEO): one of the studio's takes, or an uploaded video with its length. */
    val extendSlots = MutableStateFlow(InputSlots())
    /** The take the Upscale sheet is open for (null = closed); [upscaleSoon]: the server just said Upscale is coming soon. */
    val upscaleFor = MutableStateFlow<String?>(null)
    val upscaleSoon = MutableStateFlow(false)
    // AI suite plan (plans/ai-suite-design.md; SuiteRigs.kt): saved rigs, the Undo of a rig just applied, the results
    // feed and the two takes being compared.
    val savedRigs = MutableStateFlow<List<studio.muse.app.data.SuiteRigView>>(emptyList())
    /** The composer before a rig was applied (saved or a model's default): "Undo" puts it back. */
    val rigUndo = MutableStateFlow<Pair<String, ComposerDraft>?>(null)
    val feed = MutableStateFlow<List<studio.muse.app.data.SuiteFeedItem>?>(null)
    val feedFilter = MutableStateFlow(SuiteFeedFilter.ALL)
    var feedCursor: String? = null
    val compareIds = MutableStateFlow<List<String>>(emptyList())
    // Build step 3: the Queued group (shots saved to run later), its Run confirmation, and Library collections.
    val queued = MutableStateFlow<List<studio.muse.app.data.QueuedShot>>(emptyList())
    val runAsk = MutableStateFlow<Pair<studio.muse.app.data.QueuedShot, studio.muse.app.data.QueuedEstimate>?>(null)
    val collections = MutableStateFlow<List<studio.muse.app.data.LibraryCollection>>(emptyList())
    /** The feed shows only this collection's takes (null: all, with the Queued group). */
    val feedCollection = MutableStateFlow<String?>(null)
    /** For the AI suite plan's extensions (SuiteRigs.kt). */
    internal val app: AppContainer get() = c
    /** Claude in the Suite (SuiteClaude.kt): the shared draft open in the Claude sheet, and the draft last synced with it. */
    val assist = MutableStateFlow<SuiteAssistUi?>(null)
    internal var assistSynced: String? = null

    /** Puts [t] in Extend's VIDEO slot. False when the take has no stored video to continue from. */
    fun pickExtendTake(t: studio.muse.app.data.Take): Boolean {
        val key = studio.muse.app.data.ExtendRules.keyOf(t, c.repo.demo) ?: return false
        extendSlots.value = InputSlots().put(studio.muse.app.ui.screens.suite.composer.ToolSlots.EXTEND_VIDEO, studio.muse.app.ui.screens.suite.composer.ExtendSlot.fromTake(t, key))
        return true
    }

    /** "Extend" on a finished take: the composer on Extend with that take in the VIDEO slot. */
    fun startExtend(t: studio.muse.app.data.Take): Boolean {
        if (!pickExtendTake(t)) { c.repo.toast("This take has no video to extend yet"); return false }
        composer.update { it.withTool(studio.muse.app.ui.screens.suite.composer.ComposerTool.EXTEND).fit(catalog.value) }
        sheet.value = null
        return true
    }

    /** Opens the Upscale sheet on [takeId] (the sizes start pickable again). */
    fun openUpscale(takeId: String) { upscaleSoon.value = false; upscaleFor.value = takeId }

    /**
     * Upscale [takeId] to [size]: the job (followed like any render), or null. `upscale_unavailable` (409) greys every size
     * with "Upscale is coming soon" and keeps the sheet open; other errors are a toast.
     */
    suspend fun upscale(takeId: String, size: String, engineModel: String? = null): Job? {
        val (j, code, msg) = c.repo.upscaleInline(takeId, size, engineModel)
        if (j != null) {
            shotJobs.update { (it - j.id) + j.id }
            upscaleFor.value = null
            return j
        }
        if (code == studio.muse.app.data.UpscaleOffer.UNAVAILABLE) upscaleSoon.value = true
        else c.repo.toast(memberSafeText(msg ?: ErrorText.WENT_WRONG))
        return null
    }

    private var startAtApplied = false

    suspend fun load() {
        try {
            val cat = c.repo.api.suiteCatalog()
            catalog.value = if (owner) cat else SuiteRules.memberSafe(cat)
            catalogError.value = null
            composer.update { d -> d.copy(quality = if (d.quality in cat.tiers.map { t -> t.id } || cat.tiers.isEmpty()) d.quality else cat.defaultQuality).fit(cat) }
            // Settings → Studio → Start at: new shots start on the chosen quality (once per session, when the catalog has it).
            // Only a draft nobody has set up yet: a pinned model, a handed-off shot or a chosen quality is never overwritten.
            if (!startAtApplied) {
                startAtApplied = true
                val q = c.prefsStore.prefs.first().startAt // the stored value, not the not-yet-collected default
                val fresh = composer.value.let { d -> d.engineModel == null && d.quality == studio.muse.app.ui.screens.suite.composer.ComposerDraft().quality && d.tokens.isEmpty }
                if (fresh && cat.tiers.any { it.id == q && it.available }) composer.update { it.copy(quality = q).fit(cat) }
            }
            if (board.value == null && c.repo.demo) board.value = demoBoard()
        } catch (e: ApiException) {
            catalogError.value = ErrorText.of(e)
        }
    }

    /** The price and any cap message; a member never gets engine words, whatever the server sends. */
    suspend fun estimate(req: SuiteShotRequest): Pair<SuiteEstimate?, String?> {
        val (e, err) = c.repo.attemptInline { suiteEstimate(req) }
        return (e?.let { if (owner) it else SuiteRules.memberSafe(it) }) to err?.let { memberSafeText(it) }
    }

    /** The rig check alone, for when the estimate fails: quiet (an older server or no network = no warnings). */
    suspend fun rigCheck(req: SuiteShotRequest): List<SuiteRigWarning> =
        runCatching { c.repo.api.suiteRigCheck(req).rig }.getOrDefault(emptyList()).let { if (owner) it else SuiteRules.memberSafe(it) }

    /** Generate: the job, or the plain reason it couldn't start (as a toast too). Claude never calls this: only a tap does. */
    suspend fun generate(req: SuiteShotRequest, into: MutableStateFlow<List<String>>? = null): Job? {
        val (j, err, code) = c.repo.createSuiteShotCoded(req)
        // engine_not_allowed: the server's words as is ("… turn it on in Settings → Providers"), with the way there.
        if (err != null && code == "engine_not_allowed" && owner) c.repo.toast(err, studio.muse.app.ui.Routes.SETTINGS_PROVIDERS, "Open Settings")
        else if (err != null) c.repo.toast(memberSafeText(err))
        if (j != null) { into?.update { (it - j.id) + j.id }; requests.update { it + (j.id to req) } }
        return j
    }

    suspend fun loadSettings(): String? {
        if (!owner) return null
        val (s, err) = c.repo.attemptInline { suiteSettings() }
        if (s != null) settings.value = s
        return err
    }

    suspend fun setModel(id: String, enabled: Boolean) {
        val (s, err) = c.repo.attemptInline { patchSuiteSettings(SuiteSettingsPatch(mapOf(id to SuiteModelPatch(enabled)))) }
        if (s != null) { settings.value = s; load() } else if (err != null) c.repo.toast(err)
    }

    // Per-vendor money: the member's "Not enough <Vendor> credit · ask the studio owner…" names the vendor on purpose.
    private fun memberSafeText(s: String) = if (!owner && !studio.muse.app.data.MemberChat.isPlain(s) && SuiteRules.PROVIDER_WORDS.containsMatchIn(s)) ErrorText.WENT_WRONG else s

    /** Demo mode's sample storyboard, cast from the demo studio's own models. */
    private fun demoBoard(): Storyboard {
        val models = c.repo.state.value.models
        val lead = models.firstOrNull()
        val second = models.getOrNull(1)
        val name = lead?.name?.substringBefore(' ') ?: "She"
        return Storyboard("Café GRWM", listOfNotNull(lead?.id, second?.id), "cinematic", "hd", listOf(
            StoryShot("s1", "Street → café door", "$name walks in from the rain and pushes the café door open.", "handheld", 3),
            StoryShot("s2", "Order at the counter", "$name orders a flat white at the counter.", "dolly_in", 4),
            StoryShot("s3", "Turn to camera, smile", "$name turns from the counter to camera and smiles; steam rises.", "orbit_left", 5),
            StoryShot("s4", "${second?.name?.substringBefore(' ') ?: "A friend"} joins at the window", "A friend joins $name at the window seat.", "track_side", 4),
            StoryShot("s5", "Selfie review, close", "$name gives the café a 10/10 to her phone camera.", "selfie", 5),
        ))
    }
}
