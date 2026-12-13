import Foundation

public struct AgendaRefresh: Sendable {
    private struct Message: Decodable {
        let refresh: String
    }

    public let id: String

    public init?(message: URLSessionWebSocketTask.Message) {
        guard case let .string(text) = message,
              let payload = try? JSONDecoder().decode(Message.self, from: Data(text.utf8)),
              payload.refresh.utf8.count == 64,
              payload.refresh.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) })
        else { return nil }
        id = payload.refresh
    }
}

public func agendaLiveRequest(origin: URL, token: String) throws -> URLRequest {
    var request = try agendaRequest(origin: origin, token: token, path: "/api/daily-agenda/live")
    guard let endpoint = request.url, var url = URLComponents(url: endpoint, resolvingAgainstBaseURL: false)
    else { throw AgendaUploadError.invalidSettings }
    url.scheme = url.scheme == "https" ? "wss" : "ws"
    guard let liveURL = url.url else { throw AgendaUploadError.invalidSettings }
    request.url = liveURL
    return request
}
