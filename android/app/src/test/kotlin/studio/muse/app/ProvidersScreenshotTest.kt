package studio.muse.app

import android.os.Looper
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import com.github.takahirom.roborazzi.captureRoboImage
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.ParameterizedRobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import studio.muse.app.data.AppPrefs
import studio.muse.app.data.FakeMuseApi
import studio.muse.app.data.MemoryPrefs
import studio.muse.app.ui.MuseApp
import studio.muse.app.ui.Routes

/**
 * Settings → Providers (the Mac's bundle 47 flow on Android) at 360, 390 and 840 dp: the list with Your models, a model's
 * details, Key refused, empty, loading; Add provider's two steps and the studio-account step; a provider's browser, no
 * matches and its error; a model to add ("Add for Shot", Swap off with why), one added, and one needing setup.
 * PNGs: app/build/outputs/roborazzi/providers_<width>_<state>.png.
 */
@RunWith(ParameterizedRobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class ProvidersScreenshotTest(private val width: Int, private val state: String) {
    companion object {
        val STATES = listOf(
            "list", "model_open", "key_refused", "empty", "loading", "add_pick", "add_key", "add_studio",
            "browser", "browser_none", "browser_error", "detail_add", "detail_added", "detail_setup",
        )

        @JvmStatic
        @ParameterizedRobolectricTestRunner.Parameters(name = "{0}_{1}")
        fun params(): List<Array<Any>> = listOf(360, 390, 840).flatMap { w -> STATES.map { s -> arrayOf<Any>(w, s) } }
    }

    @get:Rule val compose = createComposeRule()

    private fun idle() = shadowOf(Looper.getMainLooper()).idle()
    /** The view models' own delays (the search's 300 ms) run on the main looper, so its clock moves too. */
    private fun settle(times: Int = 6) = repeat(times) { shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(400)); compose.mainClock.advanceTimeBy(400) }
    private fun tap(tag: String) { compose.onNodeWithTag(tag).performSemanticsAction(SemanticsActions.OnClick); settle() }
    private fun tapText(text: String) { compose.onAllNodesWithText(text).onFirst().performSemanticsAction(SemanticsActions.OnClick); settle() }

    @Test fun capture() {
        RuntimeEnvironment.setQualifiers("w${width}dp-h${if (width >= 840) 1100 else 1500}dp-xhdpi")
        val scope = MainScope()
        val fake = FakeMuseApi(scope, null, speed = 0.0, genDelayMs = 0)
        val providers = fake.providers
        when (state) {
            "key_refused" -> providers.refuseKey("p_ws")
            "empty" -> runBlocking { providers.remove("p_demo"); providers.remove("p_ws") }
            "loading" -> providers.delayMs = 600_000
            "browser_error" -> providers.catalogDown = true
        }
        val prefs = AppPrefs(theme = "a", useFake = true, token = "t", studioName = "Jenne Studio", role = "owner", email = "jenne@studio.com", showAdvanced = true)
        val c = AppContainer(scope, MemoryPrefs(prefs), fake, null)
        val route = if (state.startsWith("browser") || state.startsWith("detail")) Routes.providerModels("p_ws") else Routes.SETTINGS_PROVIDERS
        compose.mainClock.autoAdvance = false
        compose.setContent { MuseApp(c, route) }
        settle(8)
        when (state) {
            "list" -> { compose.onNodeWithTag("provider_p_ws").assertIsDisplayed(); compose.onNodeWithText("Your models").assertIsDisplayed() }
            "model_open" -> { tapText("MAGI-2 · WaveSpeed"); compose.onNodeWithTag("use_for").assertIsDisplayed() }
            "key_refused" -> compose.onNodeWithText("Key refused", useUnmergedTree = true).assertIsDisplayed()
            "empty" -> compose.onNodeWithText("No providers yet").assertIsDisplayed()
            "loading" -> assertTrue(compose.onAllNodesWithText("Your models").fetchSemanticsNodes().isEmpty())
            "add_pick" -> { tapText("Add provider"); compose.onNodeWithTag("add_provider_step1").assertIsDisplayed() }
            "add_key" -> { tapText("Add provider"); tap("kind_wavespeed"); tap("connect"); compose.onNodeWithText("Paste the key first.", useUnmergedTree = true).assertIsDisplayed() }
            "add_studio" -> { tapText("Add provider"); tap("kind_higgsfield"); compose.onNodeWithText("Use the studio's account").assertIsDisplayed() }
            "browser" -> compose.onNodeWithTag("catalog_sand-ai/magi-2/video-to-video").assertIsDisplayed()
            "browser_none" -> {
                compose.onAllNodes(hasSetTextAction()).onFirst().performTextInput("zzz"); settle()
                compose.onNodeWithText("No models match “zzz”.").assertIsDisplayed()
            }
            "browser_error" -> compose.onNodeWithText("WaveSpeed models didn't load").assertIsDisplayed()
            "detail_add" -> { tap("catalog_bytedance/seedance-v1-pro-t2v-1080p"); compose.onNodeWithText("Add for Shot", useUnmergedTree = true).assertIsDisplayed() }
            "detail_added" -> { tap("catalog_sand-ai/magi-2/video-to-video"); compose.onNodeWithText("Added. Its uses are saved as you tick them.", useUnmergedTree = true).assertIsDisplayed() }
            "detail_setup" -> { tap("catalog_wavespeed-ai/hunyuan-custom-ref2v"); compose.onNodeWithTag("catalog_detail").assertIsDisplayed() }
        }
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/providers_${width}_$state.png")
    }
}
