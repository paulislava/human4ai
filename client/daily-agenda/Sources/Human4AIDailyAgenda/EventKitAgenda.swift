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
        guard Self.hasAccess(to: .reminder) else { throw AgendaReadError.accessUnavailable }
        let reminderCalendars = try iCloudCalendars(for: .reminder)
        let eventCalendars = Self.hasAccess(to: .event) ? try? iCloudCalendars(for: .event) : nil
        // Allow floating dates to be normalized to Yekaterinburg before applying the exact day boundary.
        let start = day.start.addingTimeInterval(-86_400)
        let end = day.end.addingTimeInterval(86_400)
        let eventKitTimeZone = NSTimeZone.default
        let events = eventCalendars.map {
            store.events(matching: store.predicateForEvents(withStart: start, end: end, calendars: $0))
        }?.compactMap { event -> EventInput? in
            guard event.status != .canceled, let title = event.title,
                  let start = event.startDate, let end = event.endDate else { return nil }
            if event.isAllDay {
                guard let first = day.floatingDate(start, in: eventKitTimeZone),
                      let last = day.floatingDate(end, in: eventKitTimeZone) else { return nil }
                return EventInput(title: title, start: first, end: last, allDay: true)
            }
            return EventInput(title: title, start: start, end: end, allDay: false)
        } ?? []
        let reminderPredicate = store.predicateForIncompleteReminders(
            withDueDateStarting: nil, ending: end, calendars: reminderCalendars
        )
        let reminders = try await readReminders(matching: reminderPredicate)
        guard Self.hasAccess(to: .reminder) else { throw AgendaReadError.accessUnavailable }
        let calendarAvailable = eventCalendars != nil && Self.hasAccess(to: .event)
        return AgendaRecords(events: calendarAvailable ? events : [], reminders: reminders, calendarAvailable: calendarAvailable)
    }

    func completeReminder(_ job: ReminderCompletionJob) throws -> ReminderCompletionStatus {
        guard Self.hasAccess(to: .reminder) else { throw AgendaReadError.accessUnavailable }
        let calendars = try iCloudCalendars(for: .reminder)
        guard let reminder = store.calendarItem(withIdentifier: job.reminderId) as? EKReminder,
              let calendarID = reminder.calendar?.calendarIdentifier,
              calendars.contains(where: { $0.calendarIdentifier == calendarID }),
              AgendaDay.matchesReminderDeadline(reminder.dueDateComponents, date: job.dueDate, at: job.dueAt) else {
            return .notFound
        }
        if reminder.isCompleted {
            return .completed
        }
        guard !job.isExpired(at: Date()) else { return .failed }
        reminder.isCompleted = true
        do {
            try store.save(reminder, commit: true)
        } catch {
            reminder.reset()
            throw error
        }
        return .completed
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
            store.fetchReminders(matching: predicate) { @Sendable reminders in
                guard let reminders else {
                    continuation.resume(throwing: AgendaReadError.readFailed)
                    return
                }
                let inputs = reminders.compactMap { reminder -> ReminderInput? in
                    guard let title = reminder.title else { return nil }
                    return ReminderInput(
                        title: title, due: reminder.dueDateComponents, completed: reminder.isCompleted,
                        id: reminder.calendarItemIdentifier
                    )
                }
                continuation.resume(returning: inputs)
            }
        }
    }
}
