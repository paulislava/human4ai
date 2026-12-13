import Foundation

public struct ReminderCreationJob: Decodable, Sendable {
    public let id: String
    public let title: String
    public let dueDate: String
    public let dueAt: Int64?
    public let expiresAt: Int64

    private enum CodingKeys: String, CodingKey { case id, title, dueDate, dueAt, expiresAt }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        title = try values.decode(String.self, forKey: .title)
        dueDate = try values.decode(String.self, forKey: .dueDate)
        dueAt = try values.decode(Int64?.self, forKey: .dueAt)
        expiresAt = try values.decode(Int64.self, forKey: .expiresAt)
    }

    public var dueComponents: DateComponents? {
        let parts = dueDate.split(separator: "-", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0].count == 4, parts[1].count == 2, parts[2].count == 2,
              let year = Int(parts[0]), let month = Int(parts[1]), let day = Int(parts[2]) else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Asia/Yekaterinburg")!
        let components: DateComponents
        if let dueAt {
            let date = Date(timeIntervalSince1970: Double(dueAt) / 1000)
            components = calendar.dateComponents([.year, .month, .day, .hour, .minute, .second], from: date)
        } else {
            components = DateComponents(year: year, month: month, day: day)
        }
        guard components.year == year, components.month == month, components.day == day,
              components.isValidDate(in: calendar) else { return nil }
        var result = components
        if dueAt != nil { result.timeZone = calendar.timeZone }
        return result
    }
}

public struct CreatedReminder: Encodable, Sendable {
    public let id: String
    public let title: String
    public let dueDate: String
    public let dueAt: Int64?
    public let overdue: Bool

    public init(id: String, title: String, dueDate: String, dueAt: Int64?, overdue: Bool) {
        self.id = id
        self.title = title
        self.dueDate = dueDate
        self.dueAt = dueAt
        self.overdue = overdue
    }

    private enum CodingKeys: String, CodingKey { case id, title, dueDate, dueAt, overdue }

    public func encode(to encoder: any Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(id, forKey: .id)
        try values.encode(title, forKey: .title)
        try values.encode(dueDate, forKey: .dueDate)
        try values.encode(dueAt, forKey: .dueAt)
        try values.encode(overdue, forKey: .overdue)
    }
}

@MainActor public final class ReminderCreationPoller {
    private struct Result: Encodable {
        let status: String
        let reminder: CreatedReminder?
    }
    private let origin: URL
    private let token: String
    private let now: () -> Date
    private var lastResult: (id: String, result: Result)?
    private let path = "/api/daily-agenda/reminders/creations"

    public init(origin: URL, token: String, now: @escaping () -> Date = Date.init) {
        self.origin = origin
        self.token = token
        self.now = now
    }

    public func poll(send: (URLRequest) async throws -> (Data, URLResponse),
                     create: (ReminderCreationJob, Bool) async -> CreatedReminder?) async throws {
        let next = try agendaRequest(origin: origin, token: token, path: path + "/next")
        let (data, response) = try await send(next)
        guard let status = (response as? HTTPURLResponse)?.statusCode else { throw AgendaUploadError.invalidResponse }
        if status == 204 {
            lastResult = nil
            return
        }
        guard status == 200 else { throw AgendaUploadError.httpStatus(status) }
        let job = try JSONDecoder().decode(ReminderCreationJob.self, from: data)
        guard !job.id.isEmpty, job.id.utf8.allSatisfy({
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
        }), !job.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
        job.title.count <= 160, job.dueComponents != nil else { throw AgendaUploadError.invalidResponse }
        try Task.checkCancellation()
        var report = try agendaRequest(origin: origin, token: token, path: path + "/" + job.id + "/result")
        report.httpMethod = "POST"
        report.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let result: Result
        if let previous = lastResult, previous.id == job.id {
            result = previous.result
        } else if let reminder = await create(job, now().timeIntervalSince1970 < Double(job.expiresAt) / 1000) {
            result = Result(status: "created", reminder: reminder)
        } else {
            result = Result(status: "failed", reminder: nil)
        }
        lastResult = (job.id, result)
        report.httpBody = try JSONEncoder().encode(result)
        let (_, acknowledgement) = try await send(report)
        guard let resultCode = (acknowledgement as? HTTPURLResponse)?.statusCode else {
            throw AgendaUploadError.invalidResponse
        }
        guard resultCode == 204 else { throw AgendaUploadError.httpStatus(resultCode) }
    }
}
