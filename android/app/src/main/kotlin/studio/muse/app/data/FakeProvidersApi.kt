package studio.muse.app.data

import kotlinx.coroutines.delay

/**
 * The demo studio's providers, mirroring the Mac's DemoProviders (Settings → Providers, owner 2026-11-28): the five kinds
 * (WaveSpeed among them), each kind's sample catalog with its uses, prices and availability, and the server's rules for
 * uses (400 not_capable with why), switching on (409 needs_setup, 400 price_required) and Swap (400 not_swappable).
 * Two providers come connected so every state shows: Replicate with FLUX 1.1 Pro on for photos, and WaveSpeed with
 * MAGI-2 on for Swap plus Hunyuan Custom, which needs setting up. Nothing leaves the phone.
 */
class FakeProvidersApi(private val now: () -> Long, var delayMs: Long = 0, var keysReady: Boolean = true, connected: Boolean = true) : ProvidersApi {
    private val list = mutableListOf<Provider>()
    private val added = mutableListOf<CustomModel>()
    /** Catalog loads fail while set (the browser's error state). */
    var catalogDown = false

    init {
        if (connected) {
            list += Provider("p_demo", "replicate", "Replicate", "7Q2k", "ok", 1_762_600_000_000, 1_762_000_000_000)
            list += Provider("p_ws", "wavespeed", "WaveSpeed", "a91c", "ok", 1_762_600_000_000, 1_762_300_000_000)
            seed("p_demo", "black-forest-labs/flux-1.1-pro", listOf("photo", "plate"), enabled = true)
            seed("p_ws", "sand-ai/magi-2/video-to-video", listOf("swap"), enabled = true)
            seed("p_ws", "wavespeed-ai/hunyuan-custom-ref2v", null, enabled = false)
        }
    }

    /** The provider stopped accepting its key (the "Key refused" state). */
    fun refuseKey(id: String) { list.indices.forEach { i -> if (list[i].id == id) list[i] = list[i].copy(status = "invalid") } }

    private fun seed(pid: String, ref: String, uses: List<String>?, enabled: Boolean) {
        val p = list.first { it.id == pid }
        var c = newCustom(p, demoCatalog(p.kind).first { it.ref == ref }, null, "c_${added.size + 1}")
        if (uses != null) c = applyUses(uses, c)
        added += c.copy(enabled = enabled)
    }

    private suspend fun pause() { if (delayMs > 0) delay(delayMs) }
    private fun counts(pid: String) = added.filter { it.providerId == pid }.let { ProviderModelCounts(it.size, it.count { m -> m.enabled }) }
    private fun view(p: Provider) = p.copy(models = counts(p.id))
    private fun provider(id: String) = list.firstOrNull { it.id == id } ?: throw ApiException("not_found", "No such provider")
    private fun kindOf(kind: String) = KINDS.firstOrNull { it.kind == kind }

    override suspend fun kinds() = KINDS
    override suspend fun providers(): Providers { pause(); return Providers(list.map(::view), keysReady) }

    override suspend fun add(req: NewProvider): Provider {
        pause()
        val k = kindOf(req.kind) ?: throw ApiException("bad_request", "Unknown provider")
        val key = req.apiKey?.trim().orEmpty()
        if (key.isEmpty() && k.serverKey) {
            val p = Provider("p_${now()}_${list.size}", req.kind, req.label?.ifBlank { null } ?: "${k.label} (studio account)", "server key",
                checkedAt = now(), createdAt = now(), serverKey = true)
            list += p
            return view(p)
        }
        if (!keysReady) throw ApiException("provider_keys_unavailable", "Provider keys aren't set up on the server yet")
        if (key.length < 8) throw ApiException("invalid_key", "The provider didn't accept that key")
        val p = Provider("p_${now()}_${list.size}", req.kind, req.label?.ifBlank { null } ?: k.label, "…" + key.takeLast(4), checkedAt = now(), createdAt = now())
        list += p
        return view(p)
    }

    override suspend fun patch(id: String, patch: ProviderPatch): Provider {
        pause()
        var p = provider(id)
        patch.apiKey?.trim()?.let { k ->
            if (k.length < 8) throw ApiException("invalid_key", "The provider didn't accept that key")
            p = p.copy(keyLast4 = "…" + k.takeLast(4), status = "ok", checkedAt = now())
        }
        patch.label?.let { p = p.copy(label = it) }
        list[list.indexOfFirst { it.id == id }] = p
        return view(p)
    }

    override suspend fun remove(id: String) { pause(); list.removeAll { it.id == id }; added.removeAll { it.providerId == id } }

    override suspend fun catalog(providerId: String, q: String, kind: String?, cursor: String?, limit: Int): ProviderCatalogPage {
        pause()
        val p = provider(providerId)
        if (catalogDown) throw ApiException("provider_unreachable", "Couldn't reach ${kindOf(p.kind)?.label ?: p.kind}")
        val needle = q.trim().lowercase()
        val hits = demoCatalog(p.kind).filter { m -> (needle.isEmpty() || "${m.name} ${m.ref}".lowercase().contains(needle)) && (kind == null || m.kind == kind) }
            .map { m -> m.copy(added = added.firstOrNull { it.providerId == providerId && it.ref == m.ref }?.let { AddedRef(it.id, it.enabled) }) }
        return ProviderCatalogPage(hits.take(limit))
    }

    private fun newCustom(p: Provider, m: ProviderCatalogModel, displayName: String?, id: String = "c_${now()}_${added.size}"): CustomModel {
        val name = displayName?.ifBlank { null } ?: m.name
        val c = CustomModel(
            id, p.id, p.kind, m.ref, m.name, name, m.kind ?: "video", status = if (m.ready) "ready" else "needs_setup", missing = m.missing, inputs = m.inputs,
            price = m.price, memberPrice = m.price?.let { MemberPrice(it.basis, it.costUsd) }, createdAt = now(), updatedAt = now(),
            availability = m.availability, availabilityNote = m.availabilityNote, takesVideo = m.takesVideo,
            swap = m.swap?.copy(on = m.uses.any { it.use == "swap" && it.on }), label = "$name · ${kindOf(p.kind)?.label ?: p.kind}", uses = m.uses,
        )
        return c.copy(setup = setup(c.missing, c.uses))
    }

    /** The uses as given, each checked against what the model can serve (400 not_capable with why). */
    private fun applyUses(uses: List<String>, c: CustomModel): CustomModel {
        for (u in uses) {
            val fit = c.uses.firstOrNull { it.use == u } ?: throw ApiException("bad_request", "uses: $u isn't a mode a model can be used for")
            if (!fit.capable) throw ApiException("not_capable", "Can’t use ${c.displayName} for ${fit.shownLabel}: ${fit.why ?: "it can't"}")
        }
        val on = uses.toSet()
        val next = c.uses.map { it.copy(on = it.use in on) }
        return c.copy(uses = next, swap = c.swap?.copy(on = "swap" in on), setup = setup(c.missing, next))
    }

    /** Switching on: set up, priced and with at least one mode. */
    private fun checkEnable(c: CustomModel) {
        if (c.missing.isNotEmpty()) throw ApiException("needs_setup", "Set up ${c.missing.joinToString(", ")} first")
        if (c.uses.none { it.on }) throw ApiException("needs_setup", "Pick at least one mode to use this model for")
        if (c.price == null) throw ApiException("price_required", "This model needs a price")
    }

    override suspend fun addModel(providerId: String, req: AddProviderModel): CustomModel {
        pause()
        val p = provider(providerId)
        val m = demoCatalog(p.kind).firstOrNull { it.ref == req.ref } ?: throw ApiException("not_found", "No such model")
        var c = added.firstOrNull { it.providerId == providerId && it.ref == req.ref } ?: newCustom(p, m, req.displayName)
        req.uses?.let { c = applyUses(it, c) }
        if (req.enabled == true) { checkEnable(c); c = c.copy(enabled = true) }
        val i = added.indexOfFirst { it.id == c.id }
        if (i >= 0) added[i] = c else added += c
        return c
    }

    override suspend fun models(): List<CustomModel> { pause(); return added.toList() }

    override suspend fun patchModel(modelId: String, patch: CustomModelPatch): CustomModel {
        pause()
        val i = added.indexOfFirst { it.id == modelId }.takeIf { it >= 0 } ?: throw ApiException("not_found", "No such model")
        var c = added[i]
        patch.uses?.let { c = applyUses(it, c) }
        patch.swap?.let { swap ->
            val fit = c.swap ?: ProviderSwapFit(false, NO_VIDEO_IN)
            if (swap && !fit.capable) throw ApiException("not_swappable", "Can’t use ${c.displayName} for Swap: ${fit.why ?: "it can't edit a clip"}")
            val on = ProviderUse.onIds(c.uses).toMutableSet().apply { if (swap) add("swap") else remove("swap") }
            c = if (c.uses.isEmpty()) c.copy(swap = fit.copy(on = swap)) else applyUses(c.uses.map { it.use }.filter { it in on }, c)
        }
        if (patch.enabled == true) checkEnable(c)
        patch.enabled?.let { c = c.copy(enabled = it) }
        patch.displayName?.trim()?.takeIf { it.isNotEmpty() }?.let { n ->
            val name = n.take(60)
            c = c.copy(displayName = name, label = "$name · ${kindOf(c.providerKind)?.label ?: c.providerKind}")
        }
        patch.members?.let { c = c.copy(members = it) }
        c = c.copy(updatedAt = now())
        added[i] = c
        return c
    }

    override suspend fun removeModel(modelId: String) { pause(); added.removeAll { it.id == modelId } }

    companion object {
        val KINDS = listOf(
            ProviderKind("replicate", "Replicate", "r8_…", "https://replicate.com/account/api-tokens", catalog = "live", price = "quote"),
            ProviderKind("fal", "fal", "Key ID:Secret", "https://fal.ai/dashboard/keys", catalog = "live", price = "list"),
            ProviderKind("muapi", "Muapi", "An API key from muapi.ai → Access keys", "https://muapi.ai/access-keys", catalog = "live+docs", price = "quote+list"),
            ProviderKind("higgsfield", "Higgsfield", "An API key from console.higgsfield.ai, as KEY_ID:KEY_SECRET", "https://console.higgsfield.ai",
                serverKey = true, catalog = "live", price = "list"),
            ProviderKind("wavespeed", "WaveSpeed", "An API key from wavespeed.ai → Access keys", "https://wavespeed.ai/accesskey", catalog = "live", price = "list"),
        )

        /** The server's words for each mode (byo/uses.ts USE_INFO). */
        private val USE_INFO = mapOf(
            "shot" to ("Shot" to "New videos from words, a start frame or reference pictures (also Storyboard, UGC and Recreate fills)"),
            "swap" to ("Swap" to "The clip goes in as its video, the person’s pictures as its images: same moves, her look"),
            "extend" to ("Extend" to "A longer take: the clip’s last frame as its start image"),
            "photo" to ("Photo" to "Photos from words (and references)"),
            "outfit" to ("Outfits" to "Outfit sets: her pictures go in so her look stays"),
            "character" to ("Character photos" to "Character sheet angles: her pictures go in so she stays herself"),
            "plate" to ("Background plates" to "Background plates from words"),
        )
        const val NO_VIDEO_IN = "It takes no video input, so it can’t follow the clip"
        const val NEEDS_VIDEO = "It needs a source video, so it can’t make shots on its own"
        const val NO_START = "It takes no start image, so it can’t continue a clip"

        private fun uses(kind: String, on: Set<String>, no: Map<String, String> = emptyMap()): List<ProviderUse> =
            (if (kind == "image") listOf("photo", "outfit", "character", "plate") else listOf("shot", "swap", "extend")).map { u ->
                val (label, detail) = USE_INFO.getValue(u)
                ProviderUse(u, label, detail, on = u in on && no[u] == null, capable = no[u] == null, why = no[u])
            }

        private fun video(ref: String, name: String, perSec: Double, on: Set<String>, no: Map<String, String>, description: String? = null,
                          availability: String? = null, note: String? = null, takesVideo: Boolean = false, missing: List<String> = emptyList()) =
            ProviderCatalogModel(ref, name, description, if ("kind" in missing) null else "video", missing = missing, ready = missing.isEmpty(),
                price = ProviderPrice("per_second", perSec), availability = availability, availabilityNote = note, takesVideo = takesVideo,
                swap = ProviderSwapFit(no["swap"] == null, no["swap"]), uses = uses("video", on, no))

        private fun image(ref: String, name: String, perRun: Double, description: String? = null, on: Set<String> = setOf("photo", "outfit", "character", "plate")) =
            ProviderCatalogModel(ref, name, description, "image", price = ProviderPrice("per_run", perRun), uses = uses("image", on))

        fun demoCatalog(kind: String): List<ProviderCatalogModel> = when (kind) {
            "wavespeed" -> listOf(
                video("sand-ai/magi-2/video-to-video", "MAGI-2", 0.08, setOf("swap"), mapOf("shot" to NEEDS_VIDEO, "extend" to "It needs a source video of its own"),
                    "Follows the clip's moves and puts her pictures in it. Up to 10 s, 720p.", takesVideo = true),
                video("bytedance/seedance-v1-pro-t2v-1080p", "Seedance 1 Pro", 0.12, setOf("shot"), mapOf("swap" to NO_VIDEO_IN), "Text and start-frame video, 1080p, up to 10 s."),
                video("google/veo3.1", "Veo 3.1", 0.4, setOf("shot"), mapOf("swap" to NO_VIDEO_IN), "Video with sound from words or a start frame.",
                    availability = "contact_sales", note = "Needs WaveSpeed sales access"),
                video("wavespeed-ai/hunyuan-custom-ref2v", "Hunyuan Custom", 0.05, emptySet(), mapOf("swap" to NO_VIDEO_IN, "extend" to NO_START),
                    "Reference-to-video.", missing = listOf("kind")),
                image("bytedance/seedream-v4", "Seedream 4", 0.03, "Photos from words and up to 10 reference pictures."),
            )
            "fal" -> listOf(
                video("fal-ai/kling-video/v2.5-turbo/pro/text-to-video", "Kling 2.5 Turbo Pro", 0.07, setOf("shot"), mapOf("swap" to NO_VIDEO_IN, "extend" to NO_START)),
                video("fal-ai/bytedance/seedance/v1/pro/text-to-video", "Seedance 1 Pro", 0.12, setOf("shot"), mapOf("swap" to NO_VIDEO_IN, "extend" to NO_START)),
                video("fal-ai/wan-25-preview/text-to-video", "Wan 2.5", 0.05, setOf("shot"), mapOf("swap" to NO_VIDEO_IN, "extend" to NO_START),
                    availability = "contact_sales", note = "Needs fal sales access"),
                image("fal-ai/flux-pro/kontext", "FLUX.1 Kontext Pro", 0.04),
                image("fal-ai/imagen4/preview", "Imagen 4", 0.05),
            )
            else -> listOf(
                image("black-forest-labs/flux-1.1-pro", "FLUX 1.1 Pro", 0.04, "Fast, sharp pictures from words.", on = setOf("photo", "plate")),
                video("google/veo-3", "Veo 3", 0.4, setOf("shot"), mapOf("swap" to NO_VIDEO_IN), "Video with sound from words."),
                video("luma/ray-2", "Ray 2", 0.05, emptySet(), mapOf("swap" to NO_VIDEO_IN), missing = listOf("loop")),
            )
        }

        /** needs_setup lines for a model's missing settings (server byo/service.ts setupWhy). */
        fun setup(missing: List<String>, uses: List<ProviderUse>): List<String> =
            missing.map { when (it) { "kind" -> "Say whether it makes pictures or videos"; "prompt" -> "It takes no prompt MUSE can fill"; else -> "Set “$it” first" } } +
                (if (uses.none { it.on }) listOf("Pick at least one mode to use it for") else emptyList())
    }
}
