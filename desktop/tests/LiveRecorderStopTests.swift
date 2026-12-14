import Foundation

// Exercise the local status check without touching the microphone or a meeting library.
private final class MeetingStatusStub: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let url = request.url!
        let id = url.lastPathComponent
        precondition(url.absoluteString == "http://127.0.0.1:18349/api/v1/meetings/\(id)")
        precondition(request.cachePolicy == .reloadIgnoringLocalCacheData)
        var meeting: [String: Any] = ["id": id, "status": "completed", "hasAudio": true]
        switch id {
        case "streaming", "finalizing", "interrupted":
            meeting["status"] = "recording"
            meeting["liveState"] = id
            meeting["hasAudio"] = false
        case "failed": meeting["status"] = "failed"
        case "missing": meeting["hasAudio"] = false
        case "wrong": meeting["id"] = "another"
        default: break
        }
        let response = HTTPURLResponse(url: url, statusCode: id == "unavailable" ? 503 : 200,
                                       httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        let data = try! JSONSerialization.data(withJSONObject: ["meeting": meeting])
        client?.urlProtocol(self, didLoad: id == "invalid" ? Data() : data)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

@main
enum LiveRecorderStopTests {
    @MainActor static func main() async {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MeetingStatusStub.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        let url = URL(string: "ws://127.0.0.1:18349/api/v1/live")!
        for id in ["completed", "finalizing", "streaming", "interrupted", "failed", "missing", "wrong", "unavailable", "invalid"] {
            let accepted = await LiveRecorder.stopAccepted(at: url, meetingID: id, session: session)
            precondition(accepted == (id == "completed" || id == "finalizing"), "Unexpected stop result for \(id)")
        }
        print("Live recorder stop tests passed")
    }
}
