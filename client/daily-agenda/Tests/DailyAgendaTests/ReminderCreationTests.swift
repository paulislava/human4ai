import DailyAgendaCore
import Foundation
import Testing

@Test @MainActor func `creation retries a lost result without a second creation`() async throws {
    let origin = try #require(URL(string: "https://human4ai.example"))
    let poller = ReminderCreationPoller(origin: origin, token: "fixture-token", now: { Date(timeIntervalSince1970: 100) })
    let payload = Data(#"{"id":"create-123","title":"Позвонить","dueDate":"2026-12-14","dueAt":null,"expiresAt":101000}"#.utf8)
    var creates = 0
    var reports = 0
    func send(_ request: URLRequest) throws -> (Data, URLResponse) {
        let url = try #require(request.url)
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer fixture-token")
        if request.httpMethod == "GET" {
            #expect(url.path == "/api/daily-agenda/reminders/creations/next")
            return (payload, try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
        }
        #expect(url.path == "/api/daily-agenda/reminders/creations/create-123/result")
        let body = try #require(request.httpBody)
        let json = try #require(JSONSerialization.jsonObject(with: body) as? [String: Any])
        #expect(json["status"] as? String == "created")
        let reminder = try #require(json["reminder"] as? [String: Any])
        #expect(reminder["id"] as? String == "eventkit-id")
        #expect(reminder["dueAt"] is NSNull)
        reports += 1
        if reports == 1 { throw URLError(.networkConnectionLost) }
        return (Data(), try #require(HTTPURLResponse(url: url, statusCode: 204, httpVersion: nil, headerFields: nil)))
    }
    func create(_ job: ReminderCreationJob, _ canCreate: Bool) -> CreatedReminder? {
        #expect(canCreate)
        creates += 1
        #expect(job.title == "Позвонить")
        return CreatedReminder(id: "eventkit-id", title: job.title, dueDate: job.dueDate, dueAt: job.dueAt, overdue: false)
    }
    await #expect(throws: URLError.self) { try await poller.poll(send: send, create: create) }
    try await poller.poll(send: send, create: create)
    #expect(creates == 1)
    #expect(reports == 2)
}

@Test @MainActor func `creation refuses expired jobs`() async throws {
    let origin = try #require(URL(string: "https://human4ai.example"))
    let poller = ReminderCreationPoller(origin: origin, token: "fixture-token", now: { Date(timeIntervalSince1970: 100) })
    let payload = Data(#"{"id":"create-123","title":"Позвонить","dueDate":"2026-12-14","dueAt":null,"expiresAt":100000}"#.utf8)
    var reported = false
    try await poller.poll(send: { request in
        let url = try #require(request.url)
        if request.httpMethod == "GET" {
            return (payload, try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
        }
        let body = try #require(request.httpBody)
        let json = try #require(JSONSerialization.jsonObject(with: body) as? [String: Any])
        #expect(json["status"] as? String == "failed")
        reported = true
        return (Data(), try #require(HTTPURLResponse(url: url, statusCode: 204, httpVersion: nil, headerFields: nil)))
    }, create: { job, canCreate in
        #expect(!canCreate)
        #expect(job.expiresAt == 100000)
        return nil
    })
    #expect(reported)
}

@Test func `creation preserves all-day dates and validates timed dates in Yekaterinburg`() throws {
    let decoder = JSONDecoder()
    let dateOnly = try decoder.decode(ReminderCreationJob.self, from: Data(
        #"{"id":"a","title":"Дело","dueDate":"2026-12-14","dueAt":null,"expiresAt":4102444800000}"#.utf8))
    #expect(dateOnly.dueComponents?.day == 14)
    #expect(dateOnly.dueComponents?.hour == nil)
    let timed = try decoder.decode(ReminderCreationJob.self, from: Data(
        #"{"id":"b","title":"Дело","dueDate":"2026-12-13","dueAt":1797148800000,"expiresAt":4102444800000}"#.utf8))
    #expect(timed.dueComponents?.hour == 13)
    #expect(timed.dueComponents?.timeZone?.identifier == "Asia/Yekaterinburg")
    let invalid = try decoder.decode(ReminderCreationJob.self, from: Data(
        #"{"id":"c","title":"Дело","dueDate":"2026-12-14","dueAt":1797148800000,"expiresAt":4102444800000}"#.utf8))
    #expect(invalid.dueComponents == nil)
}

@Test @MainActor func `expired creation reports an already saved reminder after restart`() async throws {
    let origin = try #require(URL(string: "https://human4ai.example"))
    let poller = ReminderCreationPoller(origin: origin, token: "fixture-token", now: { Date(timeIntervalSince1970: 101) })
    let payload = Data(#"{"id":"create-123","title":"Позвонить","dueDate":"2026-12-14","dueAt":null,"expiresAt":100000}"#.utf8)
    var reported = false
    try await poller.poll(send: { request in
        let url = try #require(request.url)
        if request.httpMethod == "GET" {
            return (payload, try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
        }
        let body = try #require(request.httpBody)
        let json = try #require(JSONSerialization.jsonObject(with: body) as? [String: Any])
        #expect(json["status"] as? String == "created")
        reported = true
        return (Data(), try #require(HTTPURLResponse(url: url, statusCode: 204, httpVersion: nil, headerFields: nil)))
    }, create: { job, canCreate in
        #expect(!canCreate)
        return CreatedReminder(id: "already-saved", title: job.title, dueDate: job.dueDate, dueAt: job.dueAt, overdue: false)
    })
    #expect(reported)
}
