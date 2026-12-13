import DailyAgendaCore
import Foundation
import Testing

@Test @MainActor func `retries a lost result without applying the completion again`() async throws {
    let origin = try #require(URL(string: "https://human4ai.example"))
    var now = Date(timeIntervalSince1970: 100)
    let poller = ReminderCompletionPoller(origin: origin, token: "fixture-token", now: { now })
    let payload = Data(#"{"id":"finish_a-123","reminderId":"reminder-123","dueDate":"2026-12-13","dueAt":null,"expiresAt":101000}"#.utf8)
    var completions = 0
    var reportAttempts = 0
    func send(_ request: URLRequest) throws -> (Data, URLResponse) {
        let url = try #require(request.url)
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer fixture-token")
        if request.httpMethod == "GET" {
            #expect(url.path == "/api/daily-agenda/reminders/completions/next")
            return (payload, try response(at: url, code: 200))
        }
        #expect(request.httpMethod == "POST")
        #expect(url.path == "/api/daily-agenda/reminders/completions/finish_a-123/result")
        let body = try #require(request.httpBody)
        #expect(try JSONDecoder().decode([String: String].self, from: body) == ["status": "completed"])
        reportAttempts += 1
        if reportAttempts == 1 { throw URLError(.networkConnectionLost) }
        return (Data(), try response(at: url, code: 204))
    }

    func complete(_ job: ReminderCompletionJob) -> ReminderCompletionStatus {
        #expect(job.reminderId == "reminder-123")
        #expect(job.dueDate == "2026-12-13")
        #expect(job.dueAt == nil)
        completions += 1
        return .completed
    }

    await #expect(throws: URLError.self) {
        try await poller.poll(send: send, complete: complete)
    }
    now = Date(timeIntervalSince1970: 101)
    try await poller.poll(send: send, complete: complete)
    #expect(completions == 1)
    #expect(reportAttempts == 2)
}

@Test @MainActor func `missing due fingerprint never applies a completion`() async throws {
    let origin = try #require(URL(string: "https://human4ai.example"))
    let poller = ReminderCompletionPoller(origin: origin, token: "fixture-token")
    let payload = Data(#"{"id":"finish_123","reminderId":"reminder-123","dueDate":"2026-12-13","expiresAt":4102444800000}"#.utf8)
    await #expect(throws: DecodingError.self) {
        try await poller.poll(send: { request in
            #expect(request.httpMethod == "GET")
            return (payload, try response(at: #require(request.url), code: 200))
        }, complete: { _ in
            Issue.record("A job without a complete occurrence fingerprint must not modify Reminders")
            return .failed
        })
    }
}

private func response(at url: URL, code: Int) throws -> HTTPURLResponse {
    try #require(HTTPURLResponse(url: url, statusCode: code, httpVersion: nil, headerFields: nil))
}

@Test @MainActor func `expired completion never modifies Reminders`() async throws {
    let origin = try #require(URL(string: "https://human4ai.example"))
    let poller = ReminderCompletionPoller(origin: origin, token: "fixture-token")
    let expired = Data(#"{"id":"finish_expired","reminderId":"reminder-123","dueDate":"2026-12-13","dueAt":null,"expiresAt":1}"#.utf8)
    var reported = false
    try await poller.poll(send: { request in
        let url = try #require(request.url)
        if request.httpMethod == "GET" {
            return (expired, try response(at: url, code: 200))
        }
        let body = try #require(request.httpBody)
        #expect(try JSONDecoder().decode([String: String].self, from: body) == ["status": "failed"])
        reported = true
        return (Data(), try response(at: url, code: 204))
    }, complete: { _ in
        Issue.record("An expired job must not modify Reminders")
        return .completed
    })
    #expect(reported)
}
