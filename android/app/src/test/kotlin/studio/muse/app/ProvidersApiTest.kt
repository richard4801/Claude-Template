package studio.muse.app

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import studio.muse.app.data.AddProviderModel
import studio.muse.app.data.ApiException
import studio.muse.app.data.CustomModel
import studio.muse.app.data.CustomModelPatch
import studio.muse.app.data.CustomModels
import studio.muse.app.data.FakeProvidersApi
import studio.muse.app.data.Job
import studio.muse.app.data.NewProvider
import studio.muse.app.data.ProviderCatalogModel
import studio.muse.app.data.ProviderCatalogPage
import studio.muse.app.data.ProviderKinds
import studio.muse.app.data.ProviderPatch
import studio.muse.app.data.ProviderPrice
import studio.muse.app.data.ProviderSwapFit
import studio.muse.app.data.ProviderText
import studio.muse.app.data.ProviderUse
import studio.muse.app.data.Providers
import studio.muse.app.data.SuiteCatalog
import studio.muse.app.ui.screens.suite.SuitePane
import studio.muse.app.ui.screens.suite.lowerTier
import studio.muse.app.ui.screens.suite.tryLowerLabel

/** Settings → Providers on Android against the Mac's contract and words (mac/MuseCore ProvidersTests.swift). */
class ProvidersApiTest {
    private val api = FakeProvidersApi({ 1_762_700_000_000 })
    /** The app's wire settings (HttpMuseApi): nulls left out, defaults sent. */
    private val json = Json { ignoreUnknownKeys = true; explicitNulls = false; encodeDefaults = true; coerceInputValues = true }

    private inline fun expectCode(code: String, block: () -> Unit): ApiException {
        try { block(); fail("expected $code") } catch (e: ApiException) { assertEquals(code, e.code); return e }
        throw AssertionError()
    }
    private fun obj(s: String) = json.parseToJsonElement(s).jsonObject

    @Test fun decodesTheServersShapes() {
        val p = json.decodeFromString(Providers.serializer(), """{"providers":[{"id":"p1","kind":"fal","label":"fal","keyLast4":"…4f2a","status":"ok","checkedAt":1,"createdAt":1793952000000,"models":{"added":48,"enabled":9}}],"keysReady":false}""")
        assertFalse(p.keysReady)
        assertEquals(9, p.providers[0].models.enabled)
        val line = ProviderText.line(p.providers[0], java.time.ZoneOffset.UTC)
        assertTrue(line, line.startsWith("Key ending 4f2a, added "))
        assertTrue(line, line.endsWith("9 of 48 models on."))
        val bad = p.providers[0].copy(status = "invalid")
        assertTrue(ProviderText.line(bad).endsWith(" The provider refused this key: replace it."))
        val page = json.decodeFromString(ProviderCatalogPage.serializer(), """{"models":[{"ref":"a/b","name":"B","description":null,"kind":"video","inputs":{},"missing":[],"ready":true,"price":{"basis":"per_second","costUsd":0.07,"source":"provider"},"added":{"id":"c_1","enabled":true}}],"nextCursor":null}""")
        assertEquals("c_1", page.models[0].added?.id)
        assertEquals("$0.07/s", ProviderText.priceLine(page.models[0].price, "video"))
    }

    /** Swap and availability decode; an older server's rows still decode with nothing to say. */
    @Test fun catalogAndCustomModelsDecodeSwapAndAvailability() {
        val page = json.decodeFromString(ProviderCatalogPage.serializer(), """
        {"models":[
          {"ref":"hf/magi-2","name":"MAGI-2","kind":"video","missing":[],"ready":true,"availability":"contact_sales","availabilityNote":"Needs Higgsfield sales access","takesVideo":true,"swap":{"capable":true}},
          {"ref":"hf/soul","name":"Soul","kind":"image","missing":[],"ready":true,"availability":"available","availabilityNote":null,"takesVideo":false,"swap":{"capable":false,"why":"It takes no source video"}},
          {"ref":"a/b","name":"B","kind":"video","missing":[],"ready":true},
          {"ref":"x/y","availability":"contact_sales"}
        ]}""")
        val (magi, soul, old, bare) = page.models
        assertEquals("Needs Higgsfield sales access", magi.availabilityBadge)
        assertTrue(magi.takesVideo)
        assertEquals(ProviderSwapFit(capable = true), magi.swap)
        assertNull("available: no badge", soul.availabilityBadge)
        assertEquals("It takes no source video", soul.swap?.why)
        assertNull(old.availability); assertNull(old.swap); assertFalse(old.takesVideo); assertNull(old.availabilityBadge)
        assertTrue(old.uses.isEmpty())
        assertEquals("Contact Sales", bare.availabilityBadge)
        assertEquals("x/y", bare.shownName)
        assertNull("no kind said: needs setting up", bare.kind)
        assertTrue("ready unless the server says otherwise", bare.ready)
        val customs = json.decodeFromString(CustomModels.serializer(), """
        {"models":[
          {"id":"c_1","providerId":"p1","ref":"hf/magi-2","displayName":"MAGI-2","kind":"video","enabled":true,"status":"ready","missing":[],"takesVideo":true,"swap":{"on":true,"capable":true,"why":null}},
          {"id":"c_2","providerId":"p1","ref":"x/y","displayName":"Y","kind":"video","enabled":false,"status":"ready","missing":[]}
        ]}""").models
        assertTrue(customs[0].swapOn)
        assertEquals(true, customs[0].swap?.capable)
        assertFalse("an older server: no swap", customs[1].swapOn)
        assertNull(customs[1].swap)
    }

    @Test fun kindsUsesLabelsAndSetupDecode() {
        val kinds = json.decodeFromString(ProviderKinds.serializer(), """
        {"kinds":[{"kind":"wavespeed","label":"WaveSpeed","keyHint":"An API key","keyUrl":"https://wavespeed.ai/accesskey","catalog":"live","price":"list"},
                  {"kind":"replicate","label":"Replicate"},
                  {"kind":"muapi","label":"Muapi","catalog":"live+docs","price":"quote+list"},
                  {"kind":"higgsfield","label":"Higgsfield","serverKey":true,"catalog":"live","price":"list"}],"keysReady":true}""").kinds
        assertEquals("live", kinds[0].catalog)
        assertEquals("Live model list · published prices", kinds[0].sourceLine)
        assertNull(kinds[1].catalog)
        assertEquals("an older server: nothing to say", "", kinds[1].sourceLine)
        assertEquals("Live model list · priced per run by the provider", kinds[2].sourceLine)
        assertEquals("Live model list · published prices · studio account available", kinds[3].sourceLine)
        val row = json.decodeFromString(ProviderCatalogModel.serializer(), """
        {"ref":"sand-ai/magi-2","name":"MAGI-2","kind":"video","missing":[],"ready":true,"takesVideo":true,"swap":{"capable":true},
         "uses":[{"use":"shot","label":"Shot","detail":"New videos","on":false,"capable":false,"why":"It needs a source video"},
                 {"use":"swap","label":"Swap","detail":"The clip goes in","on":true,"capable":true,"why":null}],"added":null}""")
        assertEquals(listOf("shot", "swap"), row.uses.map { it.use })
        assertEquals("It needs a source video", row.uses[0].why)
        assertFalse(row.uses[0].capable)
        assertEquals(listOf("swap"), ProviderUse.onIds(row.uses))
        assertEquals("Swap", ProviderUse.summary(row.uses))
        assertEquals("a use with no label: its id, capitalised", "Extend", ProviderUse("extend", on = true).shownLabel)
        val custom = json.decodeFromString(CustomModel.serializer(), """
        {"id":"c_1","providerId":"p1","providerKind":"wavespeed","ref":"x/hunyuan","displayName":"Hunyuan","label":"Hunyuan · WaveSpeed","kind":"video",
         "enabled":false,"status":"needs_setup","missing":["kind"],"setup":["Say whether it makes pictures or videos"],"uses":[]}""")
        assertEquals("Hunyuan · WaveSpeed", custom.shownName)
        assertTrue(custom.needsSetup)
        assertEquals(listOf("Say whether it makes pictures or videos"), custom.setup)
        val older = json.decodeFromString(CustomModel.serializer(), """{"id":"c_2","displayName":"Old"}""")
        assertEquals("Old", older.shownName)
        assertTrue(older.uses.isEmpty())
        assertTrue(older.setup.isEmpty())
        assertFalse(older.needsSetup)
    }

    /** One call: POST {ref, uses, enabled}; PATCH {uses}. Only what's given is sent. */
    @Test fun addAndPatchBodies() {
        val add = obj(json.encodeToString(AddProviderModel.serializer(), AddProviderModel("sand-ai/magi-2", uses = listOf("swap"), enabled = true)))
        assertEquals(setOf("ref", "uses", "enabled"), add.keys)
        assertEquals(JsonArray(listOf(JsonPrimitive("swap"))), add["uses"])
        assertTrue(add["enabled"]!!.jsonPrimitive.boolean)
        assertEquals("the old add: ref only", setOf("ref"), obj(json.encodeToString(AddProviderModel.serializer(), AddProviderModel("a/b"))).keys)
        val patch = obj(json.encodeToString(CustomModelPatch.serializer(), CustomModelPatch(uses = listOf("shot", "swap"))))
        assertEquals(setOf("uses"), patch.keys)
        assertEquals(listOf("shot", "swap"), patch["uses"]!!.jsonArray.map { it.jsonPrimitive.content })
        val none = obj(json.encodeToString(CustomModelPatch.serializer(), CustomModelPatch(uses = emptyList())))
        assertEquals("no uses is sent as []", JsonArray(emptyList()), none["uses"])
        val swap = obj(json.encodeToString(CustomModelPatch.serializer(), CustomModelPatch(swap = true)))
        assertEquals(JsonObject(mapOf("swap" to JsonPrimitive(true))), swap)
        assertEquals(setOf("displayName"), obj(json.encodeToString(CustomModelPatch.serializer(), CustomModelPatch(displayName = "Kling"))).keys)
    }

    @Test fun priceLinesAndErrorCopy() {
        assertEquals("$0.08/s", ProviderText.priceLine(ProviderPrice("per_second", 0.08), "video"))
        assertEquals("$0.04 per image", ProviderText.priceLine(ProviderPrice("per_run", 0.04), "image"))
        assertEquals("$0.035 per run", ProviderText.priceLine(ProviderPrice("per_run", 0.035), "video"))
        assertEquals("", ProviderText.priceLine(null, "video"))
        val notCapable = ApiException("not_capable", "Can’t use MAGI-2 for shot: It needs a source video, so it can’t make shots on its own")
        assertEquals(notCapable.message, ProviderText.message(notCapable))
        val notAllowed = ApiException("engine_not_allowed", "MAGI-2 isn’t switched on for swap · turn it on in Settings → Providers")
        assertEquals("shown as is", notAllowed.message, ProviderText.message(notAllowed))
        assertEquals("Needs a source video · switch on Use for Swap", ProviderText.message(ApiException("needs_setup", "This model needs a source video: switch on “Use for Swap”")))
        assertEquals("This model needs a setting MUSE can't fill in yet, so it can't be switched on.", ProviderText.message(ApiException("needs_setup", "This model takes no prompt")))
        assertEquals("This model needs a price before it can be switched on.", ProviderText.message(ApiException("price_required", "x")))
        assertEquals("This model can't be used for Swap.", ProviderText.message(ApiException("not_swappable", "")))
        assertEquals("Can’t use Y for Swap: it can't edit a clip", ProviderText.message(ApiException("not_swappable", "Can’t use Y for Swap: it can't edit a clip")))
        assertEquals("Provider keys aren't set up on the server yet.", ProviderText.message(ApiException("provider_keys_unavailable", "x")))
        assertEquals("The provider didn't accept that key. Check it and paste it again.", ProviderText.message(ApiException("invalid_key", "x")))
        assertEquals("Couldn't reach the provider just now. Try again in a minute.", ProviderText.message(ApiException("provider_unreachable", "x")))
    }

    /** The demo shows every state: MAGI-2 added for Swap in one call, a use it can't serve refused with why, a
     *  sales-access badge, and a model that needs setting up (added, but it can't be switched on). */
    @Test fun demoWaveSpeedMagiUseForAndStates() = runBlocking<Unit> {
        assertNotNull(api.kinds().firstOrNull { it.kind == "wavespeed" && it.keyUrl == "https://wavespeed.ai/accesskey" })
        val p = api.add(NewProvider("wavespeed", "ws_live_1234567890abcdef"))
        assertEquals("…cdef", p.keyLast4)
        val magi = api.catalog(p.id, q = "magi").models.single()
        assertEquals("MAGI-2", magi.name)
        assertEquals("adding it switches Swap on", listOf("swap"), ProviderUse.onIds(magi.uses))
        assertNotNull(magi.uses.firstOrNull { it.use == "shot" && !it.capable && it.why != null })
        val c = api.addModel(p.id, AddProviderModel(magi.ref, uses = listOf("swap"), enabled = true))
        assertTrue(c.enabled)
        assertEquals("Swap", ProviderUse.summary(c.uses))
        assertEquals("MAGI-2 · WaveSpeed", c.shownName)
        assertTrue(c.swapOn)
        val e = expectCode("not_capable") { runBlocking { api.patchModel(c.id, CustomModelPatch(uses = listOf("shot", "swap"))) } }
        assertTrue(ProviderText.message(e).contains("source video"))
        val off = api.patchModel(c.id, CustomModelPatch(uses = emptyList()))
        assertFalse(off.swapOn)
        assertTrue(off.setup.contains("Pick at least one mode to use it for"))
        val all = api.catalog(p.id).models
        assertEquals("the browser marks it Added", c.id, all.first { it.ref == magi.ref }.added?.id)
        assertNotNull(all.firstOrNull { it.availabilityBadge == "Needs WaveSpeed sales access" })
        val hunyuan = all.first { !it.ready }
        val h = api.addModel(p.id, AddProviderModel(hunyuan.ref))
        assertTrue(h.needsSetup)
        assertFalse(h.enabled)
        assertTrue(h.setup.contains("Say whether it makes pictures or videos"))
        expectCode("needs_setup") { runBlocking { api.patchModel(h.id, CustomModelPatch(enabled = true)) } }
        expectCode("not_swappable") { runBlocking { api.patchModel(h.id, CustomModelPatch(swap = true)) } }
        val renamed = api.patchModel(c.id, CustomModelPatch(displayName = "Clip swap"))
        assertEquals("Clip swap · WaveSpeed", renamed.shownName)
    }

    @Test fun keysAreCheckedAndOnlyTheLastFourKept() = runBlocking<Unit> {
        val before = api.providers().providers.size
        expectCode("invalid_key") { runBlocking { api.add(NewProvider("fal", "short")) } }
        assertEquals("nothing stored", before, api.providers().providers.size)
        val p = api.add(NewProvider("fal", "fal_live_1234567890abcdef"))
        assertEquals("…cdef", p.keyLast4)
        assertFalse(p.toString().contains("1234567890"))
        val video = api.catalog(p.id, kind = "video").models
        assertTrue(video.isNotEmpty() && video.all { it.kind == "video" })
        assertEquals("…WXYZ", api.patch(p.id, ProviderPatch(apiKey = "fal_live_zzzzWXYZ")).keyLast4)
        api.remove(p.id)
        assertTrue(api.models().none { it.providerId == p.id })
    }

    /** Higgsfield: the server already has its account, so it connects with no key pasted. */
    @Test fun serverKeyProviderConnectsWithoutAKey() = runBlocking<Unit> {
        assertTrue(api.kinds().first { it.kind == "higgsfield" }.serverKey)
        val p = api.add(NewProvider("higgsfield"))
        assertTrue(p.serverKey)
        assertEquals("Higgsfield (studio account)", p.label)
        assertTrue(ProviderText.line(p).startsWith("The studio's account, added "))
        expectCode("invalid_key") { runBlocking { api.add(NewProvider("muapi")) } }
    }

    @Test fun keysNotReadyRefusesAdding() = runBlocking<Unit> {
        val off = FakeProvidersApi({ 1L }, keysReady = false)
        assertFalse(off.providers().keysReady)
        expectCode("provider_keys_unavailable") { runBlocking { off.add(NewProvider("replicate", "r8_abcdefghWXYZ")) } }
    }

    /** The demo starts with Replicate and WaveSpeed connected: FLUX for photos, MAGI-2 for Swap, Hunyuan needing setup. */
    @Test fun demoStartsWithEveryModelState() = runBlocking<Unit> {
        val ms = api.models()
        assertEquals(listOf("Photo, Background plates", "Swap", ""), ms.map { ProviderUse.summary(it.uses) })
        assertEquals(listOf(true, true, false), ms.map { it.enabled })
        assertTrue(ms[2].needsSetup)
        val counts = api.providers().providers.associate { it.id to (it.models.added to it.models.enabled) }
        assertEquals(mapOf("p_demo" to (1 to 1), "p_ws" to (2 to 1)), counts)
    }

    @Test fun decodesTheSuiteCatalogsCustomModels() {
        val cat = json.decodeFromString(SuiteCatalog.serializer(), """{"enabled":true,"tiers":[],"custom":[{"id":"c_1","name":"Kling turbo","kind":"video","inputs":{"start":true,"end":false,"middle":0,"images":0,"videos":0,"audio":false,"framesWithRefs":false},"minSeconds":5,"maxSeconds":10,"aspectRatios":["9:16"],"price":{"basis":"per_second","usd":0.08},"members":false,"provider":"replicate"}],"engines":[{"model":"google/nano-banana","name":"nano-banana","kind":"image","custom":false,"tier":null,"tiers":[],"resolution":null,"resolutions":[],"perSec":null,"perRun":0.039,"minSeconds":null,"maxSeconds":null,"allowedSeconds":null,"aspectRatios":[],"inputs":{"images":6}}]}""")
        assertEquals("c_1", cat.custom!!.single().id)
        assertEquals(0.039, cat.engines!!.single().perRun!!, 1e-9)
    }
}

/** A failed take (owner 2026-11-28): provider_no_access has no Retry, "Pick another model" instead; "Try Draft" only one
 *  tier down where a lower tier exists, never on a New Swap take (mode remix). */
class FailedTakeRulesTest {
    private val json = Json { ignoreUnknownKeys = true; explicitNulls = false; coerceInputValues = true }
    private fun job(s: String) = json.decodeFromString(Job.serializer(), s)

    @Test fun noAccessFailureOffersNoRetryAndNoDraft() {
        val j = job("""{"id":"j7","title":"Swap","modelId":"m","modelName":"Maya","outfitId":"o","state":"failed","request":{"engine":"suite","quality":"standard","mode":"remix"},"errorCode":"provider_no_access","error":"MAGI-2 isn't open on our Higgsfield account yet · you weren't charged","cost":0.72}""")
        assertFalse(j.canRetry)
        assertFalse("New Swap: the model sets its resolutions", j.offersLowerTier)
        assertTrue(j.copy(errorCode = "provider_timeout").canRetry)
        assertFalse("the server says a retry can't work", j.copy(errorCode = "provider_timeout", retryable = false).canRetry)
        val shot = job("""{"id":"j8","title":"Shot","modelId":"m","modelName":"Maya","outfitId":"o","state":"failed","request":{"engine":"suite","quality":"standard"}}""")
        assertTrue(shot.canRetry)
        assertTrue(shot.offersLowerTier)
        assertNull(shot.retryable)
    }

    @Test fun tryDraftOnlyOneTierDownAndNeverOnNewSwap() {
        assertEquals("draft", lowerTier("standard")); assertEquals("hd", lowerTier("cinema")); assertNull(lowerTier("draft"))
        val pane = SuitePane(failure = "x")
        assertEquals("Try Draft", pane.tryLowerLabel("standard"))
        assertNull("nothing lower than Draft", pane.tryLowerLabel("draft"))
        assertNull("New Swap", pane.copy(offersLowerTier = false).tryLowerLabel("standard"))
        assertNull("no access: pick another model instead", pane.copy(canRetry = false).tryLowerLabel("hd"))
        assertEquals(Job.PICK_ANOTHER, "Pick another model")
    }
}
