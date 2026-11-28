package studio.muse.app

import android.os.Looper
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performSemanticsAction
import com.github.takahirom.roborazzi.captureRoboImage
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.ParameterizedRobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import studio.muse.app.data.ApiEvent
import studio.muse.app.data.ApiException
import studio.muse.app.data.AppPrefs
import studio.muse.app.data.AssignedModel
import studio.muse.app.data.FakeMuseApi
import studio.muse.app.data.LibraryCollection
import studio.muse.app.data.LiveEvents
import studio.muse.app.data.Member
import studio.muse.app.data.MemoryPrefs
import studio.muse.app.data.Model
import studio.muse.app.data.ModelIdsBody
import studio.muse.app.data.ModelMembers
import studio.muse.app.data.OwnerScope
import studio.muse.app.data.Post
import studio.muse.app.data.PrivacyText
import studio.muse.app.data.StudioState
import studio.muse.app.data.SuiteFeedQuery
import studio.muse.app.data.UserIdsBody
import studio.muse.app.data.Wallet
import studio.muse.app.data.takenBackModelId
import studio.muse.app.ui.MuseApp
import studio.muse.app.ui.Routes

/** Member privacy (owner 2026-11-28; the Mac's MemberPrivacyTests): decoding and older servers, paths and bodies, the
 *  realtime take-back, the words, and the demo's hand-over rules. */
class MemberPrivacyTest {
    private val json = Json { ignoreUnknownKeys = true; explicitNulls = false; encodeDefaults = true; coerceInputValues = true }

    @Test fun fieldsDecodeAndOlderServersStillDo() {
        val m = json.decodeFromString(Member.serializer(), """{"id":"u_maya","email":"maya@studio.com","role":"member","assignedModels":[{"id":"m1","name":"Mia"}]}""")
        assertEquals(listOf(AssignedModel("m1", "Mia")), m.assignedModels)
        assertEquals("maya", m.shortName)
        assertEquals("Mia", PrivacyText.assignedSummary(m))
        val old = json.decodeFromString(Member.serializer(), """{"id":"u_1","email":"a@b.c"}""")
        assertTrue(old.assignedModels.isEmpty())
        assertEquals("No models yet", PrivacyText.assignedSummary(old))
        val model = json.decodeFromString(Model.serializer(), """{"id":"m1","name":"Mia","age":24,"niche":"fashion","memberIds":["u_maya"],"createdBy":"u_theo"}""")
        assertEquals(listOf("u_maya"), model.memberIds)
        assertEquals("u_theo", model.createdBy)
        val oldModel = json.decodeFromString(Model.serializer(), """{"id":"m2","name":"Ava","age":24,"niche":"fitness"}""")
        assertTrue(oldModel.memberIds.isEmpty()); assertNull(oldModel.createdBy)
        val post = json.decodeFromString(Post.serializer(), """{"id":"p1","modelId":"m1","takeId":"t1","userId":"u_maya"}""")
        assertEquals("u_maya", post.userId)
        assertNull(json.decodeFromString(Post.serializer(), """{"id":"p2","modelId":"m1","takeId":"t1"}""").userId)
        val col = json.decodeFromString(LibraryCollection.serializer(), """{"id":"c1","name":"Picks","userId":"u_maya","mine":false}""")
        assertEquals("Picks · maya", PrivacyText.collectionLabel(col, owner = true, members = listOf(Member("u_maya", "maya@studio.com"))))
        assertEquals("a member: just the name", "Picks", PrivacyText.collectionLabel(col, owner = false, members = emptyList()))
        assertEquals("the owner's own: no tag", "Picks", PrivacyText.collectionLabel(col.copy(mine = true), owner = true, members = emptyList()))
        val mm = json.decodeFromString(ModelMembers.serializer(), """{"modelId":"m1","userIds":["u_maya"]}""")
        assertEquals(listOf("u_maya"), mm.userIds)
    }

    @Test fun takenBackEventDropsTheModel() {
        val ev = json.decodeFromString(ApiEvent.serializer(), """{"type":"model","op":"delete","id":"m1","reason":"unassigned"}""")
        assertEquals("m1", ev.takenBackModelId())
        val plain = json.decodeFromString(ApiEvent.serializer(), """{"type":"model","op":"delete","id":"m1"}""")
        assertNull("an ordinary delete isn't a take-back", plain.takenBackModelId())
        val before = StudioState(models = listOf(Model("m1", "Mia", 24, "fashion"), Model("m2", "Ava", 25, "fitness")))
        val after = LiveEvents.apply(before, ev, owner = false)
        assertEquals(listOf("m2"), after.models.map { it.id })
    }

    @Test fun scopePathsBodiesAndWords() {
        assertEquals("v1/takes?scope=all", OwnerScope.path("v1/takes", OwnerScope.ALL))
        assertEquals("v1/posts?state=posted&scope=mine", OwnerScope.path("v1/posts?state=posted", OwnerScope.MINE))
        assertEquals("v1/jobs", OwnerScope.path("v1/jobs", null))
        assertEquals(OwnerScope.ALL, OwnerScope.of("all")); assertNull(OwnerScope.of("everyone"))
        assertEquals(listOf("Mine", "Everyone"), OwnerScope.entries.map { it.label })
        assertTrue(SuiteFeedQuery(tool = listOf("shot"), scope = "all").queryString().endsWith("scope=all"))
        assertFalse(SuiteFeedQuery(tool = listOf("shot")).queryString().contains("scope"))
        assertFalse("only mine or all is sent", SuiteFeedQuery(scope = "everyone").queryString().contains("scope"))
        val ids = json.parseToJsonElement(json.encodeToString(ModelIdsBody.serializer(), ModelIdsBody(listOf("m1")))).jsonObject
        assertEquals(listOf("m1"), ids["modelIds"]!!.jsonArray.map { it.jsonPrimitive.content })
        val none = json.parseToJsonElement(json.encodeToString(UserIdsBody.serializer(), UserIdsBody(emptyList()))).jsonObject
        assertEquals("[] = nobody", 0, none["userIds"]!!.jsonArray.size)
        val members = listOf(Member("u_maya", "maya@studio.com"))
        assertEquals("Made by maya", PrivacyText.madeBy("u_maya", "u1", members))
        assertNull("your own: no label", PrivacyText.madeBy("u1", "u1", members))
        assertNull("no maker recorded: no label", PrivacyText.madeBy(null, "u1", members))
        assertEquals("Made by a member", PrivacyText.madeBy("u_gone", "u1", members))
        assertEquals("Models maya can use · they see only their own takes", PrivacyText.assignedTitle("maya"))
        assertEquals("No models yet · the studio owner can share one with you", PrivacyText.MEMBER_NO_MODELS)
        assertEquals("This model was taken back by the studio owner", PrivacyText.TAKEN_BACK)
        assertEquals("This isn't available to you anymore", PrivacyText.NOT_AVAILABLE)
        assertEquals("maya", PrivacyText.sharedWith(Model("m1", "Mia", 24, "x", memberIds = listOf("u_maya")), members))
        assertEquals("Nobody yet", PrivacyText.sharedWith(Model("m1", "Mia", 24, "x"), members))
    }

    @Test fun demoHandsModelsOverBothWays() = runBlocking<Unit> {
        val api = FakeMuseApi(MainScope(), null, speed = 0.0, genDelayMs = 0)
        val mia = api.listModels().first()
        val maya = api.setMemberModels("u_maya", listOf(mia.id))
        assertEquals(listOf(mia.id), maya.assignedModels.map { it.id })
        assertEquals("both forms write the same list", listOf("u_maya"), api.modelMembers(mia.id))
        assertEquals(listOf("u_maya", "u_leo"), api.setModelMembers(mia.id, listOf("u_maya", "u_leo", "u_maya")))
        assertEquals("the owner sees who it's handed to", listOf("u_maya", "u_leo"), api.listModels().first { it.id == mia.id }.memberIds)
        assertEquals(listOf(mia.id), api.listMembers().first { it.id == "u_leo" }.assignedModels.map { it.id })
        try { api.setModelMembers(mia.id, listOf("u_nobody")); fail("only studio members") } catch (e: ApiException) { assertEquals("bad_request", e.code) }
        assertTrue("[] takes them all back", api.setMemberModels("u_maya", emptyList()).assignedModels.isEmpty())
        api.memberView = "u_maya"
        assertTrue("a member sees only what's handed to them", api.listModels().isEmpty())
        api.memberView = "u_leo"
        assertEquals(listOf(mia.id), api.listModels().map { it.id })
        try { api.setMemberModels("u_leo", emptyList()); fail("owner only") } catch (e: ApiException) { assertEquals("owner_only", e.code) }
        api.memberView = null
        assertTrue("Everyone adds a member's render", api.listJobs("all").any { it.userId == "u_maya" })
        assertTrue(api.listJobs("mine").none { it.userId == "u_maya" })
    }
}

/**
 * Member privacy screens at 360, 390 and 840 dp: the member with no models and with one handed to them, the owner's
 * Members with assignments, the Assign models checklist, a model's Share… list, and Mine / Everyone on the Queue.
 * PNGs: app/build/outputs/roborazzi/privacy_<width>_<state>.png.
 */
@RunWith(ParameterizedRobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class MemberPrivacyScreenshotTest(private val width: Int, private val state: String) {
    companion object {
        val STATES = listOf("member_no_models", "member_one_model", "owner_members", "assign_models", "share_model", "queue_mine", "queue_everyone")

        @JvmStatic
        @ParameterizedRobolectricTestRunner.Parameters(name = "{0}_{1}")
        fun params(): List<Array<Any>> = listOf(360, 390, 840).flatMap { w -> STATES.map { s -> arrayOf<Any>(w, s) } }
    }

    @get:Rule val compose = createComposeRule()

    private fun settle(times: Int = 6) = repeat(times) { shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(400)); compose.mainClock.advanceTimeBy(400) }
    private fun tapText(text: String) { compose.onAllNodesWithText(text).onFirst().performSemanticsAction(SemanticsActions.OnClick); settle() }

    @Test fun capture() {
        RuntimeEnvironment.setQualifiers("w${width}dp-h${if (width >= 840) 1100 else 1500}dp-xhdpi")
        val scope = MainScope()
        val fake = FakeMuseApi(scope, null, speed = 0.0, genDelayMs = 0)
        val member = state.startsWith("member")
        if (member) {
            fake.memberView = if (state == "member_no_models") "u_leo" else "u_maya"
            fake.debugWallet = Wallet(if (state == "member_no_models") "u_leo" else "u_maya", "member", 1_250, 12.5)
        }
        val prefs = AppPrefs(theme = "a", useFake = true, token = "t", studioName = "Jenne Studio", role = if (member) "member" else "owner",
            email = if (member) "maya@studio.com" else "jenne@studio.com")
        val c = AppContainer(scope, MemoryPrefs(prefs), fake, null)
        val route = when (state) {
            "member_no_models", "member_one_model" -> Routes.HOME
            "owner_members", "assign_models" -> Routes.MEMBERS
            "share_model" -> Routes.PROFILE
            else -> Routes.QUEUE
        }
        compose.mainClock.autoAdvance = false
        compose.setContent { MuseApp(c, route) }
        settle(8)
        when (state) {
            "member_no_models" -> {
                compose.onNodeWithTag("member_no_models").assertIsDisplayed()
                compose.onNodeWithText("The studio owner can share one with you.").assertIsDisplayed()
                assertTrue("no owner controls", compose.onAllNodesWithText("Everyone").fetchSemanticsNodes().isEmpty())
            }
            "member_one_model" -> assertTrue(compose.onAllNodesWithText("No models yet").fetchSemanticsNodes().isEmpty())
            "owner_members" -> compose.onNodeWithTag("member_models_u_maya").assertIsDisplayed()
            "assign_models" -> { tapText("Assign models"); compose.onNodeWithTag("assign_models").assertIsDisplayed() }
            "share_model" -> { tapText("Share…"); compose.onNodeWithTag("share_model").assertIsDisplayed() }
            "queue_mine" -> compose.onNodeWithTag("owner_scope_queue").assertIsDisplayed()
            "queue_everyone" -> {
                c.repo.setOwnerScope(OwnerScope.Screen.QUEUE, OwnerScope.ALL); settle()
                compose.onNodeWithText("Made by maya", useUnmergedTree = true).assertIsDisplayed()
            }
        }
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/privacy_${width}_$state.png")
    }
}
