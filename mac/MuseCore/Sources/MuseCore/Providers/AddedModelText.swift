import Foundation

// Bundle 49 (owner 2026-12-08): an added model's controls inside its provider's browser. The words live here so they're
// tested; ProvidersSettings.swift draws them.
public extension ProviderText {
    /// The quiet status that replaces "Add for …" once a model is added.
    static func addedStatus(_ c: ProviderCustomModel) -> String { c.enabled ? "Added · on" : "Added · off" }

    /// Why an added model is switched off when it isn't simply the owner's choice (nil when on, or off by choice).
    static func offReason(_ c: ProviderCustomModel) -> String? {
        guard !c.enabled else { return nil }
        if c.needsSetup { return "Off · it needs setting up before it can run." }
        if c.price == nil {
            return "Off · it has no price. Remove it and add it again to pick up today's price."
        }
        return nil
    }

    /// The server's own words for a refused switch-on, else MUSE's plain version.
    static func turnOnMessage(_ e: Error) -> String {
        if let a = e as? ApiError, !a.message.trimmingCharacters(in: .whitespaces).isEmpty,
           ["price_required", "needs_setup", "bad_request", "not_capable"].contains(a.code) { return a.message }
        return message(e)
    }
}
