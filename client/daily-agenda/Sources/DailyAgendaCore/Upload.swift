import Foundation

public enum AgendaUploadError: Error {
    case invalidSettings
    case httpStatus(Int)
    case invalidResponse
}

public func agendaUploadRequest(origin: URL, token: String, snapshot: AgendaSnapshot, refresh: AgendaRefresh? = nil) throws -> URLRequest {
    var request = try agendaRequest(origin: origin, token: token, path: "/api/daily-agenda/snapshot")
    request.httpMethod = "PUT"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    if let refresh { request.setValue(refresh.id, forHTTPHeaderField: "X-Daily-Agenda-Refresh") }
    request.httpBody = try JSONEncoder().encode(snapshot)
    return request
}

func agendaRequest(origin: URL, token: String, path: String) throws -> URLRequest {
    guard var url = URLComponents(url: origin, resolvingAgainstBaseURL: false),
          let host = url.host, !host.isEmpty, url.user == nil, url.password == nil,
          url.query == nil, url.fragment == nil, ["", "/"].contains(url.path),
          url.scheme == "https" || (url.scheme == "http" && ["localhost", "127.0.0.1", "[::1]", "::1"].contains(host)),
          !token.isEmpty, token.utf8.allSatisfy({ (33...126).contains($0) }) else {
        throw AgendaUploadError.invalidSettings
    }
    url.path = path
    guard let endpoint = url.url else { throw AgendaUploadError.invalidSettings }
    var request = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
    request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
    return request
}
