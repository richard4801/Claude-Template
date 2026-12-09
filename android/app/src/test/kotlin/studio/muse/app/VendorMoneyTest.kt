package studio.muse.app

import android.os.Looper
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performSemanticsAction
import androidx.navigation.compose.rememberNavController
import com.github.takahirom.roborazzi.captureRoboImage
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.ParameterizedRobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import studio.muse.app.data.ApiException
import studio.muse.app.data.AppPrefs
import studio.muse.app.data.AssignBody
import studio.muse.app.data.BalanceHistory
import studio.muse.app.data.BalancesView
import studio.muse.app.data.ChatEvent
import studio.muse.app.data.ClaudeApi
import studio.muse.app.data.ClaudeMembersInApp
import studio.muse.app.data.ClaudeMembersPatch
import studio.muse.app.data.ClaudePlanStatus
import studio.muse.app.data.ClaudeSend
import studio.muse.app.data.FakeClaudeApi
import studio.muse.app.data.FakeMuseApi
import studio.muse.app.data.Member
import studio.muse.app.data.MemberBalances
import studio.muse.app.data.MemberChat
import studio.muse.app.data.MemberTotal
import studio.muse.app.data.MemberVendorBalance
import studio.muse.app.data.MemoryPrefs
import studio.muse.app.data.OwnerTotal
import studio.muse.app.data.TransferRequest
import studio.muse.app.data.UnassignedCredit
import studio.muse.app.data.VendorBalance
import studio.muse.app.data.VendorText
import studio.muse.app.data.Wallet
import studio.muse.app.data.vendorCapBody
import studio.muse.app.ui.LocalContainer
import studio.muse.app.ui.LocalNav
import studio.muse.app.ui.MuseApp
import studio.muse.app.ui.Nav
import studio.muse.app.ui.Routes
import studio.muse.app.ui.screens.VendorMove
import studio.muse.app.ui.screens.claude.ClaudeChatActions
import studio.muse.app.ui.screens.claude.ClaudeChatContent
import studio.muse.app.ui.screens.claude.ClaudeChatStore
import studio.muse.app.ui.screens.topBalance
import studio.muse.app.ui.screens.vendorButton
import studio.muse.app.ui.screens.vendorHint
import studio.muse.app.ui.screens.vendorRoom
import studio.muse.app.ui.screens.vendorSummary
import studio.muse.app.ui.theme.MuseTheme
import studio.muse.app.ui.theme.ThemeId

/** Per-vendor money and members' Claude (owner 2026-12-08; the Mac's VendorMoneyTests and MemberChatTests). */
class VendorMoneyTest {
    private val json = Json { ignoreUnknownKeys = true; explicitNulls = false; encodeDefaults = true; coerceInputValues = true }
    private fun obj(s: String) = json.parseToJsonElement(s).jsonObject

    @Test fun membersAndWalletsDecodeOldAndNew() {
        val m = json.decodeFromString(Member.serializer(), """{"id":"u_maya","email":"maya@studio.com","tokens":150,"usd":1.5,"unassignedTokens":30,"spendableTokens":120,
            "vendors":[{"vendor":"wavespeed","name":"WaveSpeed","tokens":80,"usd":0.8,"heldTokens":10,"capPerDayUsd":2.0},{"vendor":"anthropic","tokens":40,"usd":0.4}]}""")
        assertEquals(listOf("wavespeed", "anthropic"), m.vendors.map { it.vendor })
        assertEquals("Anthropic", m.vendors[1].shownName)
        assertEquals(2.0, m.vendors[0].capPerDayUsd!!, 1e-9)
        assertEquals(30L, m.unassigned)
        assertEquals("On 2 vendors", vendorSummary(m))
        val old = json.decodeFromString(Member.serializer(), """{"id":"u_1","email":"a@b.c","tokens":90}""")
        assertTrue(old.vendors.isEmpty())
        assertEquals("an older server: all of it unassigned", 90L, old.unassigned)
        assertEquals("All unassigned", vendorSummary(old))
        assertEquals("On WaveSpeed", vendorSummary(m.copy(vendors = m.vendors.take(1))))
        val w = json.decodeFromString(Wallet.serializer(), """{"userId":"u_maya","role":"member","tokens":120,"usd":1.2,"unassignedTokens":30}""")
        assertEquals(30L, w.unassignedTokens)
        assertEquals(0L, json.decodeFromString(Wallet.serializer(), """{"userId":"u","role":"member"}""").unassignedTokens)
    }

    @Test fun balancesDecodeForBothRoles() {
        val member = BalancesView.decode(json, json.parseToJsonElement("""{"role":"member","total":{"usd":7.5,"label":"$7.50 left"},
            "vendors":[{"vendor":"wavespeed","name":"WaveSpeed","loadedUsd":5,"spentUsd":0.42,"heldUsd":0,"leftUsd":4.58,"leftTokens":458,"capPerDayUsd":null,"todayUsd":0},
                       {"vendor":"anthropic","loadedUsd":3,"spentUsd":0.08,"leftUsd":2.92,"leftTokens":292,"capPerDayUsd":1,"todayUsd":0.08}],
            "unassigned":{"leftUsd":4.9,"leftTokens":490,"heldUsd":0,"spentUsd":0,"spendable":false,"note":"Not spendable until the studio owner assigns it to a vendor"},"tokenUsd":0.01}"""))
        val m = (member as BalancesView.Member).b
        assertEquals("strict: only vendor credit is spendable, never the unassigned", 7.5, VendorText.spendable(m), 1e-9)
        assertEquals("$7.50", topBalance(member))
        assertEquals(4.9, m.unassigned.leftUsd, 1e-9)
        assertEquals("Anthropic", m.vendors[1].shownName)
        val owner = BalancesView.decode(json, json.parseToJsonElement("""{"role":"owner","total":{"usd":20.75,"complete":false,"missing":["Replicate","Anthropic"],"label":"$20.75 + 2 not readable"},
            "vendors":[{"vendor":"wavespeed","name":"WaveSpeed","balanceUsd":18.2,"source":"vendor","checkedAt":1,"allocatedUsd":5,"unallocatedUsd":13.2,"spentMonthUsd":6.4,"estimatedMonthUsd":0},
                       {"vendor":"replicate","name":"Replicate","balanceUsd":null,"source":"unavailable","reason":"Replicate has no balance API","allocatedUsd":0,"unallocatedUsd":null,"spentMonthUsd":3.12,"estimatedMonthUsd":3.12}],
            "membersUnassignedUsd":4.9,"studio":{"toppedUpUsd":50},"tokenUsd":0.01}"""))
        val o = (owner as BalancesView.Owner).b
        assertEquals("$20.75 · 2 not readable", topBalance(owner))
        assertEquals("$18.20", VendorText.balanceLine(o.vendors[0]))
        assertEquals("Replicate has no balance API", VendorText.balanceLine(o.vendors[1]))
        assertEquals("$3.12 spent this month · $3.12 estimated", VendorText.monthLine(o.vendors[1]))
        assertEquals("$6.40 spent this month", VendorText.monthLine(o.vendors[0]))
        assertEquals("Balance not available from Anthropic", VendorText.balanceLine(VendorBalance("anthropic")))
        assertEquals("$1.00 · demo", VendorText.balanceLine(VendorBalance("wavespeed", balanceUsd = 1.0, source = "simulated")))
        assertEquals("$20.75", VendorText.ownerTotal(OwnerTotal(20.75)))
        assertTrue("no role: a member's view", BalancesView.decode(json, json.parseToJsonElement("{}")) is BalancesView.Member)
        val h = json.decodeFromString(BalanceHistory.serializer(), """{"items":[{"id":"h1","at":1,"kind":"charge","vendor":"fal","usd":-0.4,"cost":"estimated","jobId":"j1"},{"id":"h2","kind":"credit","vendor":null,"usd":5}]}""")
        assertTrue(h.items[0].estimated); assertEquals("fal", h.items[0].shownName)
        assertFalse(h.items[1].estimated); assertEquals("Studio · Unassigned credit", h.items[1].shownName)
        // Unassigned-credit rows: the server sends vendor "unassigned" today (null perhaps later); both are no vendor.
        val un = json.decodeFromString(BalanceHistory.serializer(), """{"items":[{"id":"h3","kind":"credit","vendor":"unassigned","name":"Unassigned","usd":2},{"id":"h4","kind":"charge","vendor":"wavespeed","name":"","usd":-1}]}""")
        assertNull(un.items[0].vendorId)
        assertEquals("Studio · Unassigned credit", un.items[0].shownName)
        assertEquals("WaveSpeed", un.items[1].shownName)
        assertEquals("wavespeed", un.items[1].vendorId)
        assertEquals("−$0.40", VendorText.signed(-0.4)); assertEquals("+$5.00", VendorText.signed(5.0))
    }

    @Test fun requestBodies() {
        val t = obj(json.encodeToString(TransferRequest.serializer(), TransferRequest("u_maya", 500, vendor = "wavespeed")))
        assertEquals(setOf("toUserId", "tokens", "vendor"), t.keys)
        assertEquals("no vendor = unassigned (as before)", setOf("toUserId", "tokens"), obj(json.encodeToString(TransferRequest.serializer(), TransferRequest("u_maya", 500))).keys)
        val a = obj(json.encodeToString(AssignBody.serializer(), AssignBody("u_maya", "anthropic", -200)))
        assertEquals(-200L, a["tokens"]!!.jsonPrimitive.content.toLong())
        assertEquals("""{"capPerDay":2.5}""", vendorCapBody(2.5).toString())
        assertEquals("null clears the cap", JsonNull, vendorCapBody(null)["capPerDay"])
        assertEquals("""{"membersEnabled":true}""", ClaudeMembersPatch(enabled = true).body().toString())
        assertEquals("null = back to Sonnet", """{"membersModel":null}""", ClaudeMembersPatch(model = ClaudeMembersPatch.Pick(null)).body().toString())
        assertEquals("""{"membersModel":"claude-opus-5-5"}""", ClaudeMembersPatch(model = ClaudeMembersPatch.Pick("claude-opus-5-5")).body().toString())
    }

    @Test fun refusalCopy() {
        assertEquals("Not enough WaveSpeed credit · ask the studio owner to add more", VendorText.refusal("insufficient_tokens", "x", "wavespeed", member = true))
        assertNull("the owner gets the server's own words", VendorText.refusal("insufficient_tokens", "x", "wavespeed", member = false))
        assertNull("no vendor: the old refusal", VendorText.refusal("insufficient_tokens", "x", null, member = true))
        assertEquals("Only $3.00 of WaveSpeed is left for members", VendorText.refusal("over_vendor_balance", "Only $3.00 of WaveSpeed is left for members", "wavespeed", false))
        assertEquals("That's more than WaveSpeed's balance leaves for members", VendorText.refusal("over_vendor_balance", "", "wavespeed", false))
        assertEquals("Not spendable until the studio owner assigns it to a provider", VendorText.UNASSIGNED_NOTE)
        assertTrue("the member filter keeps vendor names in this line", MemberChat.isPlain(VendorText.notEnough("replicate")))
        // 402 no_vendor: the server's words as they are, members only, no Try again, through the member filter.
        assertEquals("This can't be charged to a provider yet · ask the studio owner", VendorText.refusal("no_vendor", "This can't be charged to a provider yet · ask the studio owner", null, member = true))
        assertEquals(VendorText.NO_VENDOR, VendorText.refusal("no_vendor", "", null, member = true))
        assertNull(VendorText.refusal("no_vendor", "x", null, member = false))
        assertTrue(MemberChat.isPlain(VendorText.NO_VENDOR))
        assertTrue(MemberChat.isRefusal("no_vendor"))
        assertEquals(VendorText.NO_VENDOR, MemberChat.words("no_vendor", ""))
    }

    @Test fun ownerFormWords() {
        assertEquals("From the studio's balance onto WaveSpeed · $4.00 can be sent", vendorHint(VendorMove.ADD, "wavespeed", 4.0))
        assertEquals("Moves unassigned credit onto fal · $0.30 unassigned", vendorHint(VendorMove.ASSIGN, "fal", 0.3))
        assertEquals("Back to the studio's balance · $0.80 on WaveSpeed", vendorHint(VendorMove.TAKE_BACK, "wavespeed", 0.8))
        assertEquals("Move $2.00", vendorButton(VendorMove.UNASSIGN, 2.0))
        assertEquals("Add", vendorButton(VendorMove.ADD, 0.0))
        assertEquals(0.3, vendorRoom(VendorMove.ASSIGN, null, 0.3, 10.0)!!, 1e-9)
        assertEquals(0.0, vendorRoom(VendorMove.TAKE_BACK, null, 0.3, 10.0)!!, 1e-9)
    }

    @Test fun membersClaudeDecodesAndRoutes() {
        val old = json.decodeFromString(ClaudePlanStatus.serializer(), """{"connectorUrl":"https://x/mcp"}""")
        assertNull("older servers don't send it; the switch stays hidden", old.membersInApp)
        val s = json.decodeFromString(ClaudePlanStatus.serializer(), """{"connectorUrl":"u","membersInApp":{"enabled":true,"available":true,"model":"claude-opus-5-5","creditUsd":3.5}}""")
        assertEquals("claude-opus-5-5", s.membersInApp?.model); assertEquals(3.5, s.membersInApp?.creditUsd!!, 1e-9)
        val bare = json.decodeFromString(ClaudePlanStatus.serializer(), """{"membersInApp":{"enabled":false,"available":true}}""")
        assertEquals("the Sonnet tier by default", "claude-sonnet-5-5", bare.membersInApp?.model)
        val on = ClaudeMembersInApp(true, true); val off = ClaudeMembersInApp(false, true); val noKey = ClaudeMembersInApp(true, false)
        assertTrue(MemberChat.usesServer(owner = false, macReady = false, members = on))
        assertTrue("a member always goes through the server", MemberChat.usesServer(false, true, on))
        assertTrue("an owner without Claude Code on a Mac", MemberChat.usesServer(true, false, on))
        assertFalse("the owner's Mac relay stays", MemberChat.usesServer(true, true, on))
        assertFalse(MemberChat.usesServer(false, false, noKey)); assertFalse(MemberChat.usesServer(false, false, null))
        assertEquals(MemberChat.OFF_LINE, MemberChat.offNotice(false, off))
        assertEquals("no members' Claude on the server: still never the relay", MemberChat.OFF_LINE, MemberChat.offNotice(false, null))
        assertNull(MemberChat.offNotice(false, on)); assertNull("the owner never sees it", MemberChat.offNotice(true, off))
        assertEquals("Claude in the app is off for members · ask the studio owner", MemberChat.words("members_claude_off", "off"))
        assertEquals("Not enough Anthropic credit · ask the studio owner to add more", MemberChat.words("insufficient_tokens", "x"))
        assertEquals("You've used today's $1.00 of Claude", MemberChat.words("over_vendor_day_limit", "You've used today's $1.00 of Claude"))
        assertEquals(MemberChat.DAY_LIMIT, MemberChat.words("over_vendor_day_limit", ""))
    }

    /** The SSE chat path with fakes: a member's turn runs on the server and never touches the owner's Mac relay. */
    @Test fun memberChatRunsOnTheServerNeverTheRelay() = runBlocking<Unit> {
        val fake = FakeClaudeApi(CoroutineScope(Dispatchers.Unconfined), stepDelayMs = 0)
        fake.membersInApp = ClaudeMembersInApp(enabled = false, available = true) // the server has an Anthropic key
        var relayed = 0
        val api = object : ClaudeApi by fake {
            override suspend fun post(threadId: String, text: String, attachments: List<String>): ClaudeSend { relayed++; return fake.post(threadId, text, attachments) }
            override fun chatTurn(chatId: String, text: String): Flow<ChatEvent> = fake.chatTurn(chatId, text)
        }
        val store = ClaudeChatStore({ api }, CoroutineScope(Dispatchers.Unconfined), "suite", "a_demo")
        store.setOwner(false)
        store.load().join()
        assertTrue(store.ui.value.thread != null)
        // Off for members: one plain line, nothing sent anywhere.
        assertEquals(MemberChat.OFF_LINE, store.ui.value.memberOff)
        assertFalse(store.send("Plan a rooftop walk"))
        assertEquals(MemberChat.OFF_LINE, store.ui.value.notice)
        // On: the turn streams from the server.
        fake.setMembersClaude(ClaudeMembersPatch(enabled = true))
        store.refreshStatus().join()
        assertNull(store.ui.value.memberOff)
        assertTrue(store.ui.value.viaServer)
        assertTrue(store.send("Plan a rooftop walk"))
        assertEquals(0, relayed)
        // The stored answer replaces the live parts once the turn ends (the panel reads the thread again).
        assertTrue(store.ui.value.messages.any { it.role == "assistant" && it.text == "Here's a start: Plan a rooftop walk" })
        // A refusal ends the turn with its plain line.
        val broke = object : ClaudeApi by fake {
            override fun chatTurn(chatId: String, text: String): Flow<ChatEvent> =
                kotlinx.coroutines.flow.flowOf(ChatEvent("error", code = "insufficient_tokens", error = "Not enough tokens"))
        }
        val s2 = ClaudeChatStore({ broke }, CoroutineScope(Dispatchers.Unconfined), "suite", "a_demo")
        s2.setOwner(false); s2.load().join()
        s2.send("Hi")
        assertEquals("Not enough Anthropic credit · ask the studio owner to add more", s2.ui.value.turn?.error)
        // A plain refusal offers no "Try again" (another try meets it the same way); a dropped connection does.
        assertFalse(s2.ui.value.turn!!.retryable)
        assertFalse(s2.retry())
        for (code in listOf("insufficient_tokens", "members_claude_off", "over_vendor_day_limit")) assertTrue(code, MemberChat.isRefusal(code))
        assertFalse(MemberChat.isRefusal("offline")); assertFalse(MemberChat.isRefusal(null))
        val dropped = object : ClaudeApi by fake {
            override fun chatTurn(chatId: String, text: String): Flow<ChatEvent> =
                kotlinx.coroutines.flow.flowOf(ChatEvent("error", code = "offline", error = "The connection to Claude dropped"))
        }
        val s4 = ClaudeChatStore({ dropped }, CoroutineScope(Dispatchers.Unconfined), "suite", "a_demo")
        s4.setOwner(false); s4.load().join(); s4.send("Hi")
        assertTrue(s4.ui.value.turn!!.retryable)
        // The owner with a ready Mac keeps the relay.
        val s3 = ClaudeChatStore({ api }, CoroutineScope(Dispatchers.Unconfined), "suite", "a_demo")
        s3.load().join()
        assertFalse(s3.ui.value.viaServer)
    }

    @Test fun demoMoneyRules() = runBlocking<Unit> {
        val api = FakeMuseApi(MainScope(), null, speed = 0.0, genDelayMs = 0)
        val maya = api.listMembers().first { it.id == "u_maya" }
        assertEquals(listOf("wavespeed", "anthropic"), maya.vendors.map { it.vendor })
        val moved = api.assignCredit("u_maya", "fal", maya.unassigned)
        assertEquals(0L, moved.unassigned)
        assertTrue(moved.vendors.any { it.vendor == "fal" })
        try { api.assignCredit("u_maya", "fal", 1); org.junit.Assert.fail("nothing unassigned left") } catch (e: ApiException) { assertEquals("bad_request", e.code) }
        assertEquals(2.5, api.setVendorCap("u_maya", "wavespeed", 2.5).vendors.first { it.vendor == "wavespeed" }.capPerDayUsd!!, 1e-9)
        assertNull(api.setVendorCap("u_maya", "wavespeed", null).vendors.first { it.vendor == "wavespeed" }.capPerDayUsd)
        val sent = api.transfer(TransferRequest("u_leo", 100, vendor = "wavespeed")).member
        assertEquals(100L, sent.vendors.first { it.vendor == "wavespeed" }.tokens)
        assertTrue(api.balances() is BalancesView.Owner)
        api.debugWallet = Wallet("u_maya", "member", 120, 1.2)
        val mine = (api.balances() as BalancesView.Member).b
        assertTrue(mine.vendors.isNotEmpty())
        assertEquals(VendorText.spendable(mine), mine.total.usd, 1e-9)
    }
}

/**
 * Per-vendor money at 360, 390 and 840 dp: the member's Balances, the member's refusal, members' Claude on and off in the
 * chat panel, and the owner's By vendor sheet. PNGs: app/build/outputs/roborazzi/money_<width>_<state>.png.
 */
@RunWith(ParameterizedRobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class VendorMoneyScreenshotTest(private val width: Int, private val state: String) {
    companion object {
        val STATES = listOf("member_balances", "member_refusal", "member_chat_on", "member_chat_off", "owner_by_vendor", "owner_balances")

        @JvmStatic
        @ParameterizedRobolectricTestRunner.Parameters(name = "{0}_{1}")
        fun params(): List<Array<Any>> = listOf(360, 390, 840).flatMap { w -> STATES.map { s -> arrayOf<Any>(w, s) } }
    }

    @get:Rule val compose = createComposeRule()

    private fun settle(times: Int = 6) = repeat(times) { shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(400)); compose.mainClock.advanceTimeBy(400) }

    @Test fun capture() {
        RuntimeEnvironment.setQualifiers("w${width}dp-h${if (width >= 840) 1100 else 1400}dp-xhdpi")
        val scope = MainScope()
        val fake = FakeMuseApi(scope, null, speed = 0.0, genDelayMs = 0)
        val member = state.startsWith("member")
        if (member) { fake.debugWallet = Wallet("u_maya", "member", 120, 1.2); fake.memberView = "u_maya" }
        val prefs = AppPrefs(theme = "a", useFake = true, token = "t", studioName = "Jenne Studio", role = if (member) "member" else "owner",
            email = if (member) "maya@studio.com" else "jenne@studio.com")
        val c = AppContainer(scope, MemoryPrefs(prefs), fake, null)
        compose.mainClock.autoAdvance = false
        if (state.startsWith("member_chat")) {
            val claude = fake.claude
            claude.membersInApp = ClaudeMembersInApp(enabled = false, available = true)
            if (state == "member_chat_on") runBlocking { claude.setMembersClaude(ClaudeMembersPatch(enabled = true)) }
            val store = ClaudeChatStore({ claude }, CoroutineScope(Dispatchers.Unconfined), "suite", "a_demo")
            store.setOwner(false)
            runBlocking { store.load().join() }
            if (state == "member_chat_on") store.send("Plan a rooftop walk for Mia at golden hour")
            compose.setContent {
                MuseTheme(ThemeId.fromKey("a")) {
                    val nav = Nav(rememberNavController())
                    CompositionLocalProvider(LocalContainer provides c, LocalNav provides nav) {
                        ClaudeChatContent(store.ui.value, "Claude", ClaudeChatActions(), Modifier.fillMaxSize())
                    }
                }
            }
            settle(4)
            if (state == "member_chat_off") compose.onNodeWithTag("member_claude_off").assertIsDisplayed()
            else compose.onNodeWithText("Here's a start:", substring = true).assertIsDisplayed()
        } else {
            val route = when (state) {
                "member_balances", "owner_balances" -> Routes.SETTINGS_BALANCES
                "member_refusal" -> Routes.HOME
                else -> Routes.MEMBERS
            }
            compose.setContent { MuseApp(c, route) }
            settle(8)
            when (state) {
                "member_balances" -> { compose.onNodeWithTag("balances_member").assertIsDisplayed(); compose.onNodeWithTag("unassigned_line").assertIsDisplayed() }
                "owner_balances" -> compose.onNodeWithTag("balances_owner").assertIsDisplayed()
                "member_refusal" -> {
                    val line = c.repo.errorText(ApiException("insufficient_tokens", "Not enough tokens", "wavespeed"))
                    org.junit.Assert.assertEquals("Not enough WaveSpeed credit · ask the studio owner to add more", line)
                    c.repo.toast(line); settle(1)
                    compose.onNodeWithText(line).assertIsDisplayed()
                }
                "owner_by_vendor" -> {
                    compose.onAllNodesWithText("By vendor").onFirst().performSemanticsAction(SemanticsActions.OnClick); settle()
                    compose.onNodeWithTag("member_vendors").assertIsDisplayed()
                }
            }
        }
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/money_${width}_$state.png")
    }
}
