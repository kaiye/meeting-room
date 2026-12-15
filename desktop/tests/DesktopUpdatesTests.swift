import Foundation

private final class UpdateHealth: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let url = request.url!
        precondition(url.path == "/healthz" && url.query == "update=1")
        var headers = ["X-Meeting-Room-Instance": "ours"]
        if url.host != "busy.test" { headers["X-Meeting-Room-Idle"] = "1" }
        let response = HTTPURLResponse(url: url, statusCode: url.host == "error.test" ? 503 : 200,
                                       httpVersion: nil, headerFields: headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocolDidFinishLoading(self)
    }
}

@main
struct DesktopUpdatesTests {
    static func main() async {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [UpdateHealth.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        for (host, instance, expected) in [
            ("idle", "ours", true),
            ("idle", "another", false),
            ("busy", "ours", false),
            ("error", "ours", false),
        ] {
            let url = URL(string: "http://\(host).test")!
            let result = await DesktopUpdates.serverIdle(at: url, instance: instance, session: session)
            precondition(result == expected)
        }
        print("Update readiness tests passed")
    }
}
