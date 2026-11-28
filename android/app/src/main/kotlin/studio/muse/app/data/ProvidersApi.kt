package studio.muse.app.data

// WS7 (Android) against WS5's "Bring your own provider" contract v1 (branch claude/muse-providers). Owner only: every
// endpoint answers 403 owner_only to a member. An API key goes up once (add or rotate) and never comes back: the server
// returns `keyLast4` only. The demo studio's version is FakeProvidersApi. MuseApi exposes it as `api.providers`.

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

// ---------------------------------------------------------------- types

/** GET /v1/providers/kinds: a provider the studio can connect (replicate, fal, muapi, higgsfield, wavespeed). [serverKey]: the
 *  server already has an account for it (Higgsfield), so it connects with no key pasted. [catalog] (live | live+docs) and [price]
 *  (list | quote | quote+list) say where its models and prices come from; older servers send neither. */
@Serializable
data class ProviderKind(
    val kind: String, val label: String = "", val keyHint: String = "", val keyUrl: String? = null, val serverKey: Boolean = false,
    val catalog: String? = null, val price: String? = null,
) {
    /** The add sheet's line under the provider's name ("Live model list · published prices"); "" on an older server. */
    val sourceLine: String get() = buildList {
        if (catalog != null) add("Live model list")
        when (price) { "list" -> add("published prices"); "quote", "quote+list" -> add("priced per run by the provider") }
        if (serverKey) add("studio account available")
    }.joinToString(" · ")
}

/** One mode a model can be used for (shot, swap, extend, photo, outfit, character, plate). [on]: it shows up there;
 *  [capable] false with [why]: it can't serve that mode. */
@Serializable
data class ProviderUse(val use: String, val label: String = "", val detail: String = "", val on: Boolean = false, val capable: Boolean = true, val why: String? = null) {
    val shownLabel get() = label.ifBlank { use.replaceFirstChar { it.uppercase() } }

    companion object {
        /** "Shot, Swap": the labels of the uses that are on. */
        fun summary(uses: List<ProviderUse>) = uses.filter { it.on }.joinToString(", ") { it.shownLabel }
        fun onIds(uses: List<ProviderUse>) = uses.filter { it.on }.map { it.use }
    }
}

/** Whether a model can be used for Swap (it takes a source video) and, on an added one, whether it is. */
@Serializable
data class ProviderSwapFit(val capable: Boolean = false, val why: String? = null, val on: Boolean? = null)

@Serializable
data class ProviderKinds(val kinds: List<ProviderKind> = emptyList(), val keysReady: Boolean = true)

@Serializable
data class ProviderModelCounts(val added: Int = 0, val enabled: Int = 0)

/** A connected provider. The key itself is never sent back: [keyLast4] only. */
@Serializable
data class Provider(
    val id: String,
    val kind: String,
    val label: String = "",
    val keyLast4: String = "",
    /** ok | invalid (the key stopped working at the last check). */
    val status: String = "ok",
    val checkedAt: Long? = null,
    val createdAt: Long = 0,
    val models: ProviderModelCounts = ProviderModelCounts(),
    /** Connected with the server's own account (no key stored for it). */
    val serverKey: Boolean = false,
) {
    val invalid get() = status == "invalid"
}

@Serializable
data class Providers(
    val providers: List<Provider> = emptyList(),
    /** False while the server has no PROVIDER_KEYS_SECRET: keys can't be saved ("Provider keys aren't set up on the server yet"). */
    val keysReady: Boolean = true,
)

@Serializable
/** [apiKey] null: connect with the server's own account (kinds with serverKey). */
data class NewProvider(val kind: String, val apiKey: String? = null, val label: String? = null)

@Serializable
data class ProviderPatch(val label: String? = null, val apiKey: String? = null)

@Serializable
data class DurationRange(val min: Int = 0, val max: Int = 0, val allowed: List<Int>? = null)

/** What a provider model takes, read from its schema. */
@Serializable
data class ProviderInputs(
    val prompt: Boolean = false,
    val negativePrompt: Boolean = false,
    val startImage: Boolean = false,
    val endImage: Boolean = false,
    val referenceImages: Int = 0,
    val duration: DurationRange? = null,
    val aspectRatios: List<String> = emptyList(),
    val resolutions: List<String> = emptyList(),
    val seed: Boolean = false,
)

/** per_run or per_second; [source] provider = read from the provider, owner = the owner typed it. */
@Serializable
data class ProviderPrice(val basis: String = "per_run", val costUsd: Double = 0.0, val source: String = "provider") {
    val perSecond get() = basis == "per_second"
}

@Serializable
data class AddedRef(val id: String, val enabled: Boolean = false)

/** One model in a provider's catalog (the owner's search). [added] is set when the studio already added it. */
@Serializable
data class ProviderCatalogModel(
    val ref: String,
    val name: String = "",
    val description: String? = null,
    /** image | video; null when the provider doesn't say (it needs setting up). */
    val kind: String? = null,
    val inputs: ProviderInputs = ProviderInputs(),
    val missing: List<String> = emptyList(),
    val ready: Boolean = true,
    val price: ProviderPrice? = null,
    val added: AddedRef? = null,
    /** available | contact_sales | …; null on an older server. */
    val availability: String? = null,
    val availabilityNote: String? = null,
    val takesVideo: Boolean = false,
    val swap: ProviderSwapFit? = null,
    /** Every mode it could be used for, `on` for the ones adding it switches on (the server's defaults). */
    val uses: List<ProviderUse> = emptyList(),
) {
    val shownName get() = name.ifBlank { ref }
    /** A quiet badge when it isn't simply available; the model can still be added. */
    val availabilityBadge: String? get() {
        val a = availability ?: return null
        if (a == "available") return null
        return availabilityNote ?: a.replace('_', ' ').split(' ').joinToString(" ") { w -> w.replaceFirstChar { it.uppercase() } }
    }
}

@Serializable
data class ProviderCatalogPage(val models: List<ProviderCatalogModel> = emptyList(), val nextCursor: String? = null)

/** POST /v1/providers/:id/models: add, set its uses and switch it on in one call. Only what's given is sent. */
@Serializable
data class AddProviderModel(val ref: String, val displayName: String? = null, val uses: List<String>? = null, val enabled: Boolean? = null)

@Serializable
data class MemberPrice(val basis: String = "per_run", val usd: Double = 0.0)

/** A model the studio added from one of its providers (`c_…`): usable as an engine once ready and switched on. */
@Serializable
data class CustomModel(
    val id: String,
    val providerId: String = "",
    val providerKind: String = "",
    val ref: String = "",
    val providerName: String = "",
    val displayName: String = "",
    val kind: String = "image",
    val enabled: Boolean = false,
    /** Members can pick it too (by its display name only). */
    val members: Boolean = false,
    /** ready | needs_setup (see [missing]). */
    val status: String = "ready",
    val missing: List<String> = emptyList(),
    val inputs: ProviderInputs = ProviderInputs(),
    val fixedInputs: JsonElement? = null,
    val price: ProviderPrice? = null,
    val priceScale: Double = 1.0,
    val memberPrice: MemberPrice? = null,
    val createdAt: Long = 0,
    val updatedAt: Long = 0,
    val availability: String? = null,
    val availabilityNote: String? = null,
    val takesVideo: Boolean = false,
    val swap: ProviderSwapFit? = null,
    /** The name the pickers show ("MAGI-2 · WaveSpeed"); null on an older server. */
    val label: String? = null,
    val uses: List<ProviderUse> = emptyList(),
    /** Why it can't be switched on yet, in plain words (needs_setup). */
    val setup: List<String> = emptyList(),
) {
    val name get() = displayName.ifBlank { providerName.ifBlank { ref } }
    val shownName get() = label?.ifBlank { null } ?: name
    val ready get() = status == "ready"
    val needsSetup get() = status == "needs_setup"
    val swapOn get() = swap?.on == true
}

@Serializable
data class CustomModels(val models: List<CustomModel> = emptyList())

/** PATCH /v1/providers/models/:id. Only the fields set are sent (409 needs_setup when switching on an unready one). */
@Serializable
data class CustomModelPatch(
    val enabled: Boolean? = null,
    val displayName: String? = null,
    val members: Boolean? = null,
    val price: ProviderPrice? = null,
    val priceScale: Double? = null,
    val swap: Boolean? = null,
    /** The modes it's used for; [] = none. */
    val uses: List<String>? = null,
)

/** The providers' words (the Mac's ProviderText). */
object ProviderText {
    /** "Key ending a1b2, added 8 Nov. 9 of 48 models on." */
    fun line(p: Provider, zone: java.time.ZoneId = java.time.ZoneId.systemDefault()): String {
        val sb = StringBuilder(if (p.serverKey) "The studio's account" else "Key ending ${p.keyLast4.replace("…", "")}")
        if (p.createdAt > 0) {
            val d = java.time.Instant.ofEpochMilli(p.createdAt).atZone(zone)
            sb.append(", added ${d.dayOfMonth} ${d.month.getDisplayName(java.time.format.TextStyle.SHORT, java.util.Locale.ENGLISH)}")
        }
        sb.append(". ${p.models.enabled} of ${p.models.added} models on.")
        if (p.invalid) sb.append(" The provider refused this key: replace it.")
        return sb.toString()
    }

    /** "$0.08/s", "$0.04 per image", "$0.035 per run" (cents when exact, else tenths of a cent); "" when unknown. */
    fun priceLine(p: ProviderPrice?, kind: String?): String {
        p ?: return ""
        val cents = p.costUsd * 100
        val v = if (kotlin.math.abs(cents - Math.round(cents)) < 0.0001) String.format(java.util.Locale.US, "$%.2f", p.costUsd)
            else String.format(java.util.Locale.US, "$%.3f", p.costUsd)
        if (p.perSecond) return "$v/s"
        return v + if (kind == "image") " per image" else " per run"
    }

    /** The server's errors in plain words. */
    fun message(e: Throwable): String {
        val a = e as? ApiException ?: return e.message ?: "Something went wrong"
        val msg = a.message.orEmpty()
        return when (a.code) {
            "invalid_key" -> "The provider didn't accept that key. Check it and paste it again."
            "provider_keys_unavailable" -> "Provider keys aren't set up on the server yet."
            "provider_unreachable" -> "Couldn't reach the provider just now. Try again in a minute."
            "not_swappable" -> msg.ifBlank { "This model can't be used for Swap." }
            "not_capable" -> msg.ifBlank { "This model can't be used for that." }
            "engine_not_allowed" -> msg
            "needs_setup" ->
                if (msg.contains("source video", true) || msg.contains("Use for Swap", true)) "Needs a source video · switch on Use for Swap"
                else "This model needs a setting MUSE can't fill in yet, so it can't be switched on."
            "price_required" -> "This model needs a price before it can be switched on."
            else -> msg.ifBlank { "Something went wrong" }
        }
    }
}

// ---------------------------------------------------------------- the API

interface ProvidersApi {
    suspend fun kinds(): List<ProviderKind>
    /** The connected providers, and whether the server can store keys at all. */
    suspend fun providers(): Providers
    /** 400 invalid_key (nothing stored), 503 provider_keys_unavailable, 502 provider_unreachable. */
    suspend fun add(req: NewProvider): Provider
    /** Rename and/or rotate the key. */
    suspend fun patch(id: String, patch: ProviderPatch): Provider
    suspend fun remove(id: String)
    suspend fun catalog(providerId: String, q: String = "", kind: String? = null, cursor: String? = null, limit: Int = 50): ProviderCatalogPage
    /** Added switched off. */
    suspend fun addModel(providerId: String, req: AddProviderModel): CustomModel
    suspend fun models(): List<CustomModel>
    suspend fun patchModel(modelId: String, patch: CustomModelPatch): CustomModel
    suspend fun removeModel(modelId: String)

    /** Servers and builds without providers. */
    object Unsupported : ProvidersApi {
        private fun no(): Nothing = throw ApiException("unsupported", "This server doesn't support your own providers yet")
        override suspend fun kinds() = no()
        override suspend fun providers() = no()
        override suspend fun add(req: NewProvider) = no()
        override suspend fun patch(id: String, patch: ProviderPatch) = no()
        override suspend fun remove(id: String) = no()
        override suspend fun catalog(providerId: String, q: String, kind: String?, cursor: String?, limit: Int) = no()
        override suspend fun addModel(providerId: String, req: AddProviderModel) = no()
        override suspend fun models() = no()
        override suspend fun patchModel(modelId: String, patch: CustomModelPatch) = no()
        override suspend fun removeModel(modelId: String) = no()
    }
}

/** The HTTP version (the client already carries the session token). */
class HttpProvidersApi(baseUrl: String, private val client: OkHttpClient, private val json: Json) : ProvidersApi {
    private val base = if (baseUrl.endsWith("/")) baseUrl else "$baseUrl/"
    private val jsonType = "application/json".toMediaType()

    private suspend fun <T> send(method: String, url: String, body: String?, out: KSerializer<T>?): T? = withContext(Dispatchers.IO) {
        val rb = body?.toRequestBody(jsonType) ?: if (method == "POST" || method == "PATCH") "{}".toRequestBody(jsonType) else null
        val req = Request.Builder().url(url).method(method, rb).build()
        val res = try { client.newCall(req).execute() } catch (e: java.io.IOException) { throw ApiException("offline", "Can't reach the server at $base") }
        res.use { r ->
            val text = r.body.string()
            if (!r.isSuccessful) {
                val err = runCatching { json.decodeFromString(ErrorBody.serializer(), text) }.getOrNull()
                throw ApiException(err?.code ?: when (r.code) { 401 -> "unauthorized"; 404 -> "unsupported"; else -> "http_${r.code}" }, err?.error ?: "Server error ${r.code}")
            }
            if (out == null || r.code == 204) null
            else try { json.decodeFromString(out, text) } catch (e: kotlinx.serialization.SerializationException) {
                throw ApiException("bad_response", "The server sent something this app version can't read")
            }
        }
    }

    private fun u(path: String) = base + path
    private fun <B> enc(b: B, s: KSerializer<B>) = json.encodeToString(s, b)

    override suspend fun kinds() = send("GET", u("v1/providers/kinds"), null, ProviderKinds.serializer())!!.kinds
    override suspend fun providers() = send("GET", u("v1/providers"), null, Providers.serializer())!!
    override suspend fun add(req: NewProvider) = send("POST", u("v1/providers"), enc(req, NewProvider.serializer()), Provider.serializer())!!
    override suspend fun patch(id: String, patch: ProviderPatch) = send("PATCH", u("v1/providers/$id"), enc(patch, ProviderPatch.serializer()), Provider.serializer())!!
    override suspend fun remove(id: String) { send("DELETE", u("v1/providers/$id"), null, Unit.serializer()) }
    override suspend fun catalog(providerId: String, q: String, kind: String?, cursor: String?, limit: Int): ProviderCatalogPage {
        val url = u("v1/providers/$providerId/models").toHttpUrl().newBuilder().apply {
            if (q.isNotBlank()) addQueryParameter("q", q)
            kind?.let { addQueryParameter("kind", it) }
            cursor?.let { addQueryParameter("cursor", it) }
            addQueryParameter("limit", limit.coerceIn(1, 50).toString())
        }.build().toString()
        return send("GET", url, null, ProviderCatalogPage.serializer())!!
    }
    override suspend fun addModel(providerId: String, req: AddProviderModel) =
        send("POST", u("v1/providers/$providerId/models"), enc(req, AddProviderModel.serializer()), CustomModel.serializer())!!
    override suspend fun models() = send("GET", u("v1/providers/models"), null, CustomModels.serializer())!!.models
    override suspend fun patchModel(modelId: String, patch: CustomModelPatch) =
        send("PATCH", u("v1/providers/models/$modelId"), enc(patch, CustomModelPatch.serializer()), CustomModel.serializer())!!
    override suspend fun removeModel(modelId: String) { send("DELETE", u("v1/providers/models/$modelId"), null, Unit.serializer()) }
}
