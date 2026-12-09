import XCTest
@testable import MuseCore

/// Bundle 51: members' Claude in the app runs turns on the server; refusals are plain lines.
final class MemberChatTests: XCTestCase {
    let on = ClaudeMembersInApp(enabled: true, available: true)
    let off = ClaudeMembersInApp(enabled: false, available: true)
    let noKey = ClaudeMembersInApp(enabled: true, available: false)

    func testWhoUsesTheServer() {
        XCTAssertTrue(MemberChat.usesServer(isOwner: false, macReady: false, members: on))
        XCTAssertTrue(MemberChat.usesServer(isOwner: false, macReady: true, members: on), "a member always goes through the server")
        XCTAssertTrue(MemberChat.usesServer(isOwner: true, macReady: false, members: on), "an owner without Claude Code here")
        XCTAssertFalse(MemberChat.usesServer(isOwner: true, macReady: true, members: on), "the owner's Mac relay stays")
        XCTAssertFalse(MemberChat.usesServer(isOwner: false, macReady: false, members: noKey))
        XCTAssertFalse(MemberChat.usesServer(isOwner: false, macReady: false, members: nil), "older servers")
    }

    func testOffNotice() {
        XCTAssertEqual(MemberChat.offNotice(isOwner: false, members: off), "Claude in the app is off for members · ask the studio owner")
        XCTAssertNil(MemberChat.offNotice(isOwner: false, members: on))
        XCTAssertNil(MemberChat.offNotice(isOwner: true, members: off), "the owner never sees it")
        XCTAssertNil(MemberChat.offNotice(isOwner: false, members: nil))
    }

    func testRefusalWords() {
        XCTAssertEqual(MemberChat.words(ApiError("members_claude_off", "off")), MemberChat.offLine)
        XCTAssertEqual(MemberChat.words(ApiError("insufficient_tokens", "x", vendor: "anthropic")), "Not enough Anthropic credit · ask the studio owner to add more")
        XCTAssertEqual(MemberChat.words(ApiError("insufficient_tokens", "x")), "Not enough Anthropic credit · ask the studio owner to add more")
        XCTAssertEqual(MemberChat.words(ApiError("over_vendor_day_limit", "You've used today's $1.00 of Claude")), "You've used today's $1.00 of Claude")
        XCTAssertEqual(MemberChat.words(ApiError("over_vendor_day_limit", "")), MemberChat.dayLimit)
        XCTAssertTrue(MemberChat.isPlain(MemberChat.offLine))
        XCTAssertTrue(MemberChat.isPlain("Not enough Anthropic credit · ask the studio owner to add more"))
        XCTAssertFalse(MemberChat.isPlain("socket hang up"))
    }

    /// Bundle 52: no Try again under these.
    func testRefusalsHaveNoRetry() {
        XCTAssertTrue(MemberChat.isRefusal(ApiError("insufficient_tokens", "x", vendor: "wavespeed")))
        XCTAssertTrue(MemberChat.isRefusal(ApiError("members_claude_off", "x")))
        XCTAssertTrue(MemberChat.isRefusal(code: "over_vendor_day_limit"))
        XCTAssertTrue(MemberChat.isRefusal(ApiError("no_vendor", "x")))
        XCTAssertEqual(MemberChat.words(ApiError("no_vendor", "This can't be charged to a provider yet · ask the studio owner")),
                       "This can't be charged to a provider yet · ask the studio owner")
        XCTAssertTrue(MemberChat.isPlain("This can't be charged to a provider yet · ask the studio owner"))
        XCTAssertFalse(MemberChat.isRefusal(ApiError("offline", "x")), "a dropped connection can be tried again")
        XCTAssertFalse(MemberChat.isRefusal(URLError(.timedOut)))
    }

    func testEvents() {
        XCTAssertEqual(MemberChat.event(.text("Hi")), .text(delta: "Hi"))
        XCTAssertEqual(MemberChat.event(.tool(id: "t1", name: "list_models", status: "done", summary: "3 models")),
                       .tool(id: "t1", name: "list_models", status: .done, summary: "3 models", input: nil))
        XCTAssertEqual(MemberChat.event(.done(stopReason: "end_turn", usage: nil)), .done(ok: true, error: nil, model: nil))
        XCTAssertEqual(MemberChat.event(.error(code: "insufficient_tokens", message: "x")),
                       .done(ok: false, error: "Not enough Anthropic credit · ask the studio owner to add more", model: nil),
                       "\"I stopped: your Claude credit ran out\" style ends as a plain line")
        XCTAssertNil(MemberChat.event(.waiting(reason: "blender")))
    }

    func testDemoTurnRefusesWhileOff() async throws {
        let api = FakeClaudeAPI()
        do { for try await _ in api.chatTurn(chatId: "c1", text: "hi", page: nil) {}; XCTFail("off by default") }
        catch let e as ApiError { XCTAssertEqual(MemberChat.words(e), MemberChat.offLine) }
        _ = try await api.setMembersClaude(ClaudeMembersPatch(enabled: true))
        var text = ""
        for try await e in api.chatTurn(chatId: "c1", text: "hi", page: nil) { if case .text(let d) = e { text += d } }
        XCTAssertEqual(text, "Here's a start: hi")
    }
}
