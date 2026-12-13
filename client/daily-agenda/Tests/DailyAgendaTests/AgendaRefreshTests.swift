import Foundation
import Testing
@testable import DailyAgendaCore

@Test func `the live socket uses WSS and the agenda bearer token`() throws {
    let origin = try #require(URL(string: "https://human4ai.example:444"))
    let request = try agendaLiveRequest(origin: origin, token: "fixture-token")
    #expect(request.url?.absoluteString == "wss://human4ai.example:444/api/daily-agenda/live")
    #expect(request.httpMethod == "GET")
    #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer fixture-token")
    let insecureOrigin = try #require(URL(string: "http://human4ai.example"))
    #expect(throws: AgendaUploadError.self) {
        try agendaLiveRequest(origin: insecureOrigin, token: "fixture-token")
    }
}

@Test func `a live refresh is correlated with the resulting PUT snapshot only`() throws {
    let origin = try #require(URL(string: "https://human4ai.example"))
    let id = String(repeating: "0123456789abcdef", count: 4)
    let refresh = try #require(AgendaRefresh(message: .string(#"{"refresh":"\#(id)"}"#)))
    let snapshot = AgendaDay(at: Date()).snapshot(from: AgendaRecords(events: [], reminders: []))
    let upload = try agendaUploadRequest(origin: origin, token: "fixture-token", snapshot: snapshot, refresh: refresh)
    #expect(upload.httpMethod == "PUT")
    #expect(upload.url?.path == "/api/daily-agenda/snapshot")
    #expect(upload.value(forHTTPHeaderField: "X-Daily-Agenda-Refresh") == id)

    let periodicUpload = try agendaUploadRequest(origin: origin, token: "fixture-token", snapshot: snapshot)
    #expect(periodicUpload.value(forHTTPHeaderField: "X-Daily-Agenda-Refresh") == nil)
    for invalidID in ["supported", id.uppercased(), String(id.dropLast()), String(repeating: "z", count: 64)] {
        #expect(AgendaRefresh(message: .string(#"{"refresh":"\#(invalidID)"}"#)) == nil)
    }
    #expect(AgendaRefresh(message: .string("{}")) == nil)
}
