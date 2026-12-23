#if DEBUG
import Foundation

/// Debug-build launch arguments for UI tests and Simulator checks against an isolated test host:
///   -LMReset YES                       forget saved connections first
///   -LMDirectURL <url> -LMDirectToken <token> [-LMName <name>]   add and open a direct connection
///   -LMRemotePage <url> -LMRemoteIDToken <jwt> [-LMName <name>]  add and open a remote connection with a test ID token
///   -LMSigninBrowser <url>             open Sign in with Claude's page through this fake code page (the test host's
///                                      signinPage) as <url>?url=<page>, so a test never loads Claude itself
/// Never present in Release builds.
enum LaunchOptions {
    static var signinBrowser: URL? { UserDefaults.standard.string(forKey: "LMSigninBrowser").flatMap(URL.init(string:)) }

    @MainActor static func apply(to app: AppModel) {
        let d = UserDefaults.standard
        if d.bool(forKey: "LMReset") {
            for c in ConnectionStore.load() { Keychain.forget(c.id) }
            ConnectionStore.save([])
            ConnectionStore.setLast(nil)
            app.connections = []
        }
        let name = d.string(forKey: "LMName")
        if let url = d.string(forKey: "LMDirectURL").flatMap(URL.init(string:)), let token = d.string(forKey: "LMDirectToken") {
            let c = Connection(id: UUID(), name: name ?? "This Mac", kind: .direct(url: url))
            app.add(c, token: token)
            ConnectionStore.setLast(c.id)
        }
        if let page = d.string(forKey: "LMRemotePage").flatMap(URL.init(string:)), let token = d.string(forKey: "LMRemoteIDToken") {
            Task { @MainActor in
                do {
                    let config = try await HostedConfig.load(page: page)
                    let c = Connection(id: UUID(), name: name ?? "Remote access", kind: .remote(config: config, iosClientID: nil),
                                       account: IDTokenClaims(token).email)
                    await app.remoteSession(for: c)?.store(GoogleOAuth.Tokens(idToken: token, refreshToken: nil))
                    app.add(c)
                    await app.open(c)
                } catch {
                    app.phase = .failed(message(error))
                }
            }
        }
    }
}
#endif
