import Foundation

// Bundle 51 (owner 2026-12-08): members' Claude in the app. A member (or an owner whose Mac has no Claude Code) chats
// through the server: POST /v1/claude/chats/:id/turn (SSE), on the studio's key, paid from the member's Anthropic credit.
// The Claude Code relay stays the owner's path when her Mac has it.

/// The server-side turn (HTTPClaudeAPI.chatTurn).
public protocol ClaudeChatTurnAPI: Sendable {
    func chatTurn(chatId: String, text: String, page: ClaudePage?) -> AsyncThrowingStream<ChatEvent, Error>
}

extension HTTPClaudeAPI: ClaudeChatTurnAPI {}

public enum MemberChat {
    /// The one line a member sees while the owner has members' Claude off.
    public static let offLine = "Claude in the app is off for members · ask the studio owner"
    public static let dayLimit = "You've reached today's Claude limit · ask the studio owner"

    /// Whether the panel runs turns on the server: a member, or an owner without Claude Code on this Mac, when the server
    /// can run members' Claude.
    public static func usesServer(isOwner: Bool, macReady: Bool, members: ClaudeMembersInApp?) -> Bool {
        guard let m = members, m.available else { return false }
        return !isOwner || !macReady
    }

    /// The plain line a member sees instead of a composer that can't send (nil when Claude is there for them).
    public static func offNotice(isOwner: Bool, members: ClaudeMembersInApp?) -> String? {
        guard !isOwner, let m = members, !(m.enabled && m.available) else { return nil }
        return offLine
    }

    /// A streamed event in the chat's own terms (nil for what the panel doesn't show).
    public static func event(_ e: ChatEvent) -> ClaudeEvent? {
        switch e {
        case .text(let d): return .text(delta: d)
        case .tool(let id, let name, let status, let summary):
            return .tool(id: id, name: name, status: ClaudeToolStatus(rawValue: status) ?? .running, summary: summary, input: nil)
        case .done: return .done(ok: true, error: nil, model: nil)
        case .error(let code, let message): return .done(ok: false, error: words(ApiError(code, message)), model: nil)
        case .waiting, .message: return nil
        }
    }

    /// A refusal or failure in plain words: Claude off, no Anthropic credit, the day's limit, else the server's words.
    public static func words(_ error: Error) -> String {
        guard let e = error as? ApiError else { return error.localizedDescription }
        switch e.code {
        case "members_claude_off": return offLine
        case "insufficient_tokens": return VendorText.notEnough(e.vendor ?? "anthropic")
        case "over_vendor_day_limit": return e.message.trimmingCharacters(in: .whitespaces).isEmpty ? dayLimit : e.message
        case "no_vendor": return VendorText.noVendor(e)
        default: return e.friendlyMessage
        }
    }

    /// Refusals that sending again can't fix (bundle 52): the chat shows the line and no Try again.
    public static let refusalCodes: Set<String> = ["insufficient_tokens", "members_claude_off", "over_vendor_day_limit", "no_vendor"]
    public static func isRefusal(_ error: Error) -> Bool { (error as? ApiError).map { refusalCodes.contains($0.code) } ?? false }
    public static func isRefusal(code: String) -> Bool { refusalCodes.contains(code) }

    /// These lines are shown as they are (the chat's error filter would otherwise reword them).
    public static func isPlain(_ s: String) -> Bool {
        s == offLine || s == dayLimit || s.hasPrefix("Not enough ") || s.hasSuffix("ask the studio owner")
    }
}
