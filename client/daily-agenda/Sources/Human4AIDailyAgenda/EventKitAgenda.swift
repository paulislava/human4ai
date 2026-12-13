import DailyAgendaCore
import EventKit
import Foundation

struct EventKitAgenda {
    private let store = EKEventStore()
    let sourceNames: [String]

    static func hasAccess(to type: EKEntityType) -> Bool {
        EKEventStore.authorizationStatus(for: type) == .fullAccess
    }

    func requestAccess() async throws {
        if EKEventStore.authorizationStatus(for: .event) == .notDetermined {
            _ = try await store.requestFullAccessToEvents()
        }
        if EKEventStore.authorizationStatus(for: .reminder) == .notDetermined {
            _ = try await store.requestFullAccessToReminders()
        }
        try checkAccess()
    }

    func read(_ day: AgendaDay) async throws -> AgendaRecords {
        try checkAccess()
        let eventCalendars = try iCloudCalendars(for: .event)
        let reminderCalendars = try iCloudCalendars(for: .reminder)
        // Allow floating dates to be normalized to Yekaterinburg before applying the exact day boundary.
        let start = day.start.addingTimeInterval(-86_400)
        let end = day.end.addingTimeInterval(86_400)
        let eventKitTimeZone = NSTimeZone.default
        let eventPredicate = store.predicateForEvents(withStart: start, end: end, calendars: eventCalendars)
        let events = store.events(matching: eventPredicate).compactMap { event -> EventInput? in
            guard event.status != .canceled, let title = event.title,
                  let start = event.startDate, let end = event.endDate else { return nil }
            if event.isAllDay {
                guard let first = day.floatingDate(start, in: eventKitTimeZone),
                      let last = day.floatingDate(end, in: eventKitTimeZone) else { return nil }
                return EventInput(title: title, start: first, end: last, allDay: true)
            }
            return EventInput(title: title, start: start, end: end, allDay: false)
        }
        let reminderPredicate = store.predicateForIncompleteReminders(
            withDueDateStarting: nil, ending: end, calendars: reminderCalendars
        )
        let reminders = try await readReminders(matching: reminderPredicate)
        try checkAccess()
        return AgendaRecords(events: events, reminders: reminders)
    }

    private func checkAccess() throws {
        guard Self.hasAccess(to: .event), Self.hasAccess(to: .reminder) else {
            throw AgendaReadError.accessUnavailable
        }
    }

    private func iCloudCalendars(for type: EKEntityType) throws -> [EKCalendar] {
        let calendars = store.calendars(for: type).filter { calendar in
            guard let source = calendar.source else { return false }
            return iCloudSourceAllowed(
                title: source.title, isCalDAV: source.sourceType == .calDAV, allowedNames: sourceNames
            )
        }
        guard Set(calendars.compactMap { $0.source?.sourceIdentifier }).count == 1 else {
            throw AgendaReadError.iCloudSourceUnavailable
        }
        return calendars
    }

    private func readReminders(matching predicate: NSPredicate) async throws -> [ReminderInput] {
        try await withCheckedThrowingContinuation { continuation in
            store.fetchReminders(matching: predicate) { reminders in
                guard let reminders else {
                    continuation.resume(throwing: AgendaReadError.readFailed)
                    return
                }
                let inputs = reminders.compactMap { reminder -> ReminderInput? in
                    guard let title = reminder.title else { return nil }
                    return ReminderInput(title: title, due: reminder.dueDateComponents, completed: reminder.isCompleted)
                }
                continuation.resume(returning: inputs)
            }
        }
    }
}
