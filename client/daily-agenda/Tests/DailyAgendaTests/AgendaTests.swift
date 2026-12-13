import Foundation
import Testing

import DailyAgendaCore

private func instant(_ text: String) -> Date {
    ISO8601DateFormatter().date(from: text)!
}

@Test func `selects events overlapping today in Yekaterinburg`() throws {
    let now = instant("2026-12-12T20:00:00Z")
    let day = AgendaDay(at: now)
    func event(_ title: String, _ start: String, _ end: String, allDay: Bool = false) -> EventInput {
        EventInput(title: title, start: instant(start), end: instant(end), allDay: allDay)
    }
    let records = AgendaRecords(events: [
        event("Завтра", "2026-12-13T19:00:00Z", "2026-12-13T20:00:00Z"),
        event("Весь день", "2026-12-12T19:00:00Z", "2026-12-13T19:00:00Z", allDay: true),
        event("Ночью", "2026-12-12T18:00:00Z", "2026-12-12T20:15:00Z"),
        event("До полуночи", "2026-12-12T18:00:00Z", "2026-12-12T19:00:00Z"),
        event("Без длительности", "2026-12-13T11:00:00Z", "2026-12-13T11:00:00Z"),
    ], reminders: [])
    let snapshot = day.snapshot(from: records)
    #expect(snapshot.date == "2026-12-13")
    #expect(snapshot.collectedAt == 1_797_105_600_000)
    #expect(snapshot.events.map(\.title) == ["Ночью", "Весь день", "Без длительности"])
    #expect(snapshot.events.map(\.allDay) == [false, true, false])
}

@Test func `includes incomplete reminders due today and overdue and retains whether time was specified`() throws {
    let day = AgendaDay(at: instant("2026-12-13T08:00:00Z"))
    func reminder(_ title: String, _ day: Int?, _ hour: Int? = nil, complete: Bool = false) -> ReminderInput {
        let components = day.map { DateComponents(year: 2026, month: 12, day: $0, hour: hour) }
        return ReminderInput(title: title, due: components, completed: complete)
    }
    let snapshot = day.snapshot(from: AgendaRecords(events: [], reminders: [
        reminder("Завтра", 14, 10),
        reminder("Сегодня в 14", 13, 14),
        reminder("Вчера", 12),
        reminder("Сегодня, время не указано", 13),
        reminder("Сегодня, 11 прошло", 13, 11),
        reminder("Без срока", nil),
        reminder("Выполнено", 12, 10, complete: true),
    ]))
    #expect(snapshot.reminders.map(\.title) == [
        "Сегодня, 11 прошло", "Сегодня, время не указано", "Сегодня в 14", "Вчера",
    ])
    #expect(snapshot.reminders.map(\.overdue) == [true, false, false, true])
    #expect(snapshot.reminders.map(\.dueAt) == [
        1_797_141_600_000, nil, 1_797_152_400_000, nil,
    ])
    let json = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(snapshot)) as? [String: Any])
    let reminders = try #require(json["reminders"] as? [[String: Any]])
    #expect(reminders[3]["dueAt"] is NSNull)
    #expect(reminders[3]["dueDate"] as? String == "2026-12-12")
    #expect(reminders[1]["dueDate"] as? String == "2026-12-13")
    #expect(Set(reminders[0].keys) == Set(["title", "dueDate", "dueAt", "overdue"]))
}

@Test func `matches only the explicitly named iCloud type of account`() {
    let names = ["iCloud"]
    #expect(iCloudSourceAllowed(title: "iCloud", isCalDAV: true, allowedNames: names))
    #expect(!iCloudSourceAllowed(title: "Google", isCalDAV: true, allowedNames: names))
    #expect(!iCloudSourceAllowed(title: "iCloud", isCalDAV: false, allowedNames: names))
    #expect(!iCloudSourceAllowed(title: "iCloud личный", isCalDAV: true, allowedNames: names))
}

@Test @MainActor func `access failure leaves the previous server snapshot alone`() async {
    var sent = false
    do {
        try await collectAgenda(at: instant("2026-12-13T08:00:00Z"), read: { _ in
            throw AgendaReadError.accessUnavailable
        }, send: { _ in sent = true })
        Issue.record("The access failure was lost")
    } catch {
        #expect(error as? AgendaReadError == .accessUnavailable)
    }
    #expect(!sent)
}

@Test func `uploads only the minimal snapshot to the configured origin`() throws {
    let origin = try #require(URL(string: "https://human4ai.example/"))
    let snapshot = AgendaDay(at: instant("2026-12-13T08:00:00Z")).snapshot(from: AgendaRecords(events: [
        EventInput(title: "Встреча", start: instant("2026-12-13T08:00:00Z"),
                   end: instant("2026-12-13T09:00:00Z"), allDay: false),
    ], reminders: []))
    let request = try agendaUploadRequest(origin: origin, token: "fixture-token", snapshot: snapshot)
    #expect(request.httpMethod == "PUT")
    #expect(request.url?.absoluteString == "https://human4ai.example/api/daily-agenda/snapshot")
    #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer fixture-token")
    let data = try #require(request.httpBody)
    let json = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
    #expect(Set(json.keys) == Set(["collectedAt", "date", "events", "reminders"]))
    let events = try #require(json["events"] as? [[String: Any]])
    #expect(Set(events[0].keys) == Set(["title", "startAt", "endAt", "allDay"]))
}

@Test func `reports unavailable Calendar distinctly from an empty day`() throws {
    let day = AgendaDay(at: instant("2026-12-13T08:00:00Z"))
    let snapshot = day.snapshot(from: AgendaRecords(events: [], reminders: [], calendarAvailable: false))
    let json = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(snapshot)) as? [String: Any])
    #expect(json["calendarAvailable"] as? Bool == false)
    #expect((json["events"] as? [[String: Any]])?.isEmpty == true)
}


@Test func `retains reminders for today when the snapshot is full of older reminders`() {
    let day = AgendaDay(at: instant("2026-12-13T08:00:00Z"))
    let earlier = (1...200).map { index in
        ReminderInput(title: "Earlier \(index)", due: DateComponents(year: 2026, month: 12, day: 12), completed: false)
    }
    let today = ReminderInput(title: "Today", due: DateComponents(year: 2026, month: 12, day: 13), completed: false)
    let snapshot = day.snapshot(from: AgendaRecords(events: [], reminders: earlier + [today]))
    #expect(snapshot.reminders.count == 200)
    #expect(snapshot.reminders.contains { $0.title == "Today" })
}

@Test func `retains identifiers for same-name reminders in the snapshot`() throws {
    let day = AgendaDay(at: instant("2026-12-13T08:00:00Z"))
    let due = DateComponents(year: 2026, month: 12, day: 13)
    let inputs = ["id-1", "id-2"].map {
        ReminderInput(title: "Одинаковое название", due: due, completed: false, id: $0)
    }
    let snapshot = day.snapshot(from: AgendaRecords(events: [], reminders: inputs))
    let json = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(snapshot)) as? [String: Any])
    let reminders = try #require(json["reminders"] as? [[String: Any]])
    #expect(Set(reminders.compactMap { $0["id"] as? String }) == ["id-1", "id-2"])
}

@Test func `completion deadline matches the snapshot occurrence only`() {
    let allDay = DateComponents(year: 2026, month: 12, day: 13)
    let nextOccurrence = DateComponents(year: 2026, month: 12, day: 14)
    let timed = DateComponents(timeZone: TimeZone(identifier: "Europe/Moscow"),
                               year: 2026, month: 12, day: 12, hour: 23)
    #expect(AgendaDay.matchesReminderDeadline(allDay, date: "2026-12-13", at: nil))
    #expect(!AgendaDay.matchesReminderDeadline(nextOccurrence, date: "2026-12-13", at: nil))
    let timedAt = Int64(instant("2026-12-12T20:00:00Z").timeIntervalSince1970 * 1000)
    #expect(AgendaDay.matchesReminderDeadline(timed, date: "2026-12-13", at: timedAt))
    #expect(!AgendaDay.matchesReminderDeadline(timed, date: "2026-12-13", at: nil))
    #expect(!AgendaDay.matchesReminderDeadline(timed, date: "2026-12-12", at: timedAt))
}

@Test func eventLocationsAreIncludedOnlyWhenUsable() throws {
    let time = instant("2026-12-13T08:00:00Z")
    func event(_ title: String, location: String?) -> EventInput {
        EventInput(title: title, start: time, end: time.addingTimeInterval(3600),
                   allDay: false, location: location)
    }
    let snapshot = AgendaDay(at: time).snapshot(from: AgendaRecords(events: [
        event("A", location: " Кофейня, 5\nВход со двора "),
        event("B", location: "\n "),
        event("C", location: String(repeating: "Я", count: 257)),
        event("D", location: nil)
    ], reminders: []))
    let json = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(snapshot)) as? [String: Any])
    let events = try #require(json["events"] as? [[String: Any]])
    #expect(events[0]["location"] as? String == "Кофейня, 5 Вход со двора")
    #expect(events.dropFirst().allSatisfy { $0["location"] == nil })
}
