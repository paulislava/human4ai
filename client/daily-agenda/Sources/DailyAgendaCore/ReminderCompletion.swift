import Foundation

public enum ReminderCompletionStatus: String, Encodable, Sendable {
    case completed
    case notFound = "not_found"
    case failed
}

public struct ReminderCompletionJob: Decodable, Sendable {
    public let id: String
    public let reminderId: String
    public let dueDate: String
    public let dueAt: Int64?
    public let expiresAt: Int64

    private enum CodingKeys: String, CodingKey {
        case id, reminderId, dueDate, dueAt, expiresAt
    }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        reminderId = try values.decode(String.self, forKey: .reminderId)
        dueDate = try values.decode(String.self, forKey: .dueDate)
        dueAt = try values.decode(Int64?.self, forKey: .dueAt)
        expiresAt = try values.decode(Int64.self, forKey: .expiresAt)
    }

    public func isExpired(at time: Date) -> Bool {
        time.timeIntervalSince1970 >= Double(expiresAt) / 1000
    }
}

@MainActor
public final class ReminderCompletionPoller {

    private struct Result: Encodable {
        let status: ReminderCompletionStatus
    }

    private let origin: URL
    private let token: String
    private let now: () -> Date
    private var lastResult: (id: String, result: Result)?
    private let path = "/api/daily-agenda/reminders/completions"

    public init(origin: URL, token: String, now: @escaping () -> Date = Date.init) {
        self.origin = origin
        self.token = token
        self.now = now
    }

    public func poll(
        send: (URLRequest) async throws -> (Data, URLResponse),
        complete: (ReminderCompletionJob) async -> ReminderCompletionStatus
    ) async throws {
        let next = try agendaRequest(origin: origin, token: token, path: path + "/next")
        let (data, response) = try await send(next)
        switch try status(of: response) {
        case 204:
            lastResult = nil
            return
        case 200:
            break
        case let code:
            throw AgendaUploadError.httpStatus(code)
        }

        let job = try JSONDecoder().decode(ReminderCompletionJob.self, from: data)
        guard !job.id.isEmpty, job.id.utf8.allSatisfy({
            (48...57).contains($0) || (65...90).contains($0) ||
                (97...122).contains($0) || $0 == 45 || $0 == 95
        }), !job.reminderId.isEmpty else {
            throw AgendaUploadError.invalidResponse
        }

        try Task.checkCancellation()
        var report = try agendaRequest(origin: origin, token: token, path: path + "/" + job.id + "/result")
        report.httpMethod = "POST"
        report.setValue("application/json", forHTTPHeaderField: "Content-Type")

        let result: Result
        if let previous = lastResult, previous.id == job.id {
            result = previous.result
        } else {
            let status = job.isExpired(at: now()) ? .failed : await complete(job)
            result = Result(status: status)
        }
        lastResult = (job.id, result)
        report.httpBody = try JSONEncoder().encode(result)
        let (_, acknowledgement) = try await send(report)
        let resultCode = try status(of: acknowledgement)
        guard resultCode == 204 else { throw AgendaUploadError.httpStatus(resultCode) }
    }

    private func status(of response: URLResponse) throws -> Int {
        guard let response = response as? HTTPURLResponse else { throw AgendaUploadError.invalidResponse }
        return response.statusCode
    }
}
