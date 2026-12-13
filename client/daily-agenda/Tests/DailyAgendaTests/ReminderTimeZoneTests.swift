import DailyAgendaCore
import Foundation
import Testing

@Test func `snapshot includes a zoned reminder that crosses midnight in Yekaterinburg`() throws {
    let now = try #require(ISO8601DateFormatter().date(from: "2026-12-13T08:00:00Z"))
    let expectedDue = try #require(ISO8601DateFormatter().date(from: "2026-12-12T20:00:00Z"))
    let due = DateComponents(timeZone: TimeZone(identifier: "Europe/Moscow"),
                             year: 2026, month: 12, day: 12, hour: 23)
    let snapshot = AgendaDay(at: now).snapshot(from: AgendaRecords(events: [], reminders: [
        ReminderInput(title: "Проверка срока", due: due, completed: false),
    ]))
    #expect(snapshot.reminders.map(\.dueDate) == ["2026-12-13"])
    #expect(snapshot.reminders.map(\.dueAt) == [Int64(expectedDue.timeIntervalSince1970 * 1000)])
}
