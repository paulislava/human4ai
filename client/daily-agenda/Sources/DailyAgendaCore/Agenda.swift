import Foundation

public struct EventInput: Sendable {
    let title: String
    let start: Date
    let end: Date
    let allDay: Bool
    let location: String?

    public init(title: String, start: Date, end: Date, allDay: Bool, location: String? = nil) {
        self.title = title
        self.start = start
        self.end = end
        self.allDay = allDay
        self.location = location
    }
}

public struct ReminderInput: Sendable {
    let id: String?
    let title: String
    let due: DateComponents?
    let completed: Bool

    public init(title: String, due: DateComponents?, completed: Bool, id: String? = nil) {
        self.id = id
        self.title = title
        self.due = due
        self.completed = completed
    }
}

public struct AgendaRecords: Sendable {
    let events: [EventInput]
    let reminders: [ReminderInput]
    let calendarAvailable: Bool

    public init(events: [EventInput], reminders: [ReminderInput], calendarAvailable: Bool = true) {
        self.events = events
        self.reminders = reminders
        self.calendarAvailable = calendarAvailable
    }
}

public struct AgendaSnapshot: Encodable, Sendable {
    public struct Event: Encodable, Sendable {
        public let title: String
        public let location: String?
        public let startAt: Int64
        public let endAt: Int64
        public let allDay: Bool
    }

    public struct Reminder: Encodable, Sendable {
        public let id: String?
        public let title: String
        public let dueDate: String
        public let dueAt: Int64?
        public let overdue: Bool

        private enum CodingKeys: String, CodingKey {
            case id, title, dueDate, dueAt, overdue
        }

        public func encode(to encoder: any Encoder) throws {
            var values = encoder.container(keyedBy: CodingKeys.self)
            try values.encodeIfPresent(id, forKey: .id)
            try values.encode(title, forKey: .title)
            try values.encode(dueDate, forKey: .dueDate)
            try values.encode(dueAt, forKey: .dueAt)
            try values.encode(overdue, forKey: .overdue)
        }
    }

    public let collectedAt: Int64
    public let date: String
    public let calendarAvailable: Bool?
    public let events: [Event]
    public let reminders: [Reminder]
}

public enum AgendaReadError: Error, Equatable {
    case accessUnavailable
    case iCloudSourceUnavailable
    case readFailed
}

public struct AgendaDay: Sendable {
    private static let calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Asia/Yekaterinburg")!
        return calendar
    }()

    public let start: Date
    public let end: Date
    private let now: Date

    public init(at now: Date) {
        self.now = now
        self.start = Self.calendar.startOfDay(for: now)
        self.end = Self.calendar.date(byAdding: .day, value: 1, to: start)!
    }

    public func floatingDate(_ date: Date, in timeZone: TimeZone) -> Date? {
        var original = Self.calendar
        original.timeZone = timeZone
        let wallDate = original.dateComponents([.year, .month, .day], from: date)
        return Self.calendar.date(from: wallDate)
    }

    public func snapshot(from records: AgendaRecords) -> AgendaSnapshot {
        let label = Self.dateLabel(start)
        let events = records.events.compactMap(event).sorted {
            ($0.startAt, $0.endAt, $0.title) < ($1.startAt, $1.endAt, $1.title)
        }
        let reminders = records.reminders.compactMap(reminder).sorted {
            return ($0.output.overdue ? 0 : 1, $0.date, $0.output.title) <
                ($1.output.overdue ? 0 : 1, $1.date, $1.output.title)
        }.map(\.output)
        let today = reminders.filter { $0.dueDate == label }
        let earlier = reminders.filter { $0.dueDate != label }
        let retained = today.prefix(200) + earlier.prefix(max(0, 200 - today.count))
        return AgendaSnapshot(
            collectedAt: milliseconds(now), date: label, calendarAvailable: records.calendarAvailable ? nil : false,
            events: Array(events.prefix(200)), reminders: Array(retained)
        )
    }

    private static func dateLabel(_ date: Date) -> String {
        let parts = Self.calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year!, parts.month!, parts.day!)
    }

    private func event(_ input: EventInput) -> AgendaSnapshot.Event? {
        guard input.end >= input.start, input.start < end,
              input.end > start || input.start == start,
              let title = displayTitle(input.title) else { return nil }
        return AgendaSnapshot.Event(
            title: title, location: input.location.flatMap(displayLocation),
            startAt: milliseconds(input.start), endAt: milliseconds(input.end), allDay: input.allDay
        )
    }

    public static func matchesReminderDeadline(_ due: DateComponents?, date: String, at: Int64?) -> Bool {
        guard let deadline = reminderDeadline(due) else { return false }
        return dateLabel(deadline.date) == date
            && (deadline.hasTime ? milliseconds(deadline.date) : nil) == at
    }

    private static func reminderDeadline(_ due: DateComponents?) -> (date: Date, hasTime: Bool)? {
        guard let due, let year = due.year, let month = due.month, let day = due.day else { return nil }
        let hasTime = due.hour != nil || due.minute != nil || due.second != nil
        var dueCalendar = calendar
        if hasTime, let timeZone = due.timeZone {
            dueCalendar.timeZone = timeZone
        }
        let components = DateComponents(year: year, month: month, day: day, hour: due.hour,
                                        minute: due.minute, second: due.second)
        guard components.isValidDate(in: dueCalendar), let date = dueCalendar.date(from: components) else { return nil }
        return (date, hasTime)
    }

    private func reminder(_ input: ReminderInput) -> (date: Date, output: AgendaSnapshot.Reminder)? {
        guard !input.completed, let title = displayTitle(input.title),
              let (date, hasTime) = Self.reminderDeadline(input.due), date < end else { return nil }
        let overdue = hasTime ? date < now : date < start
        return (date, AgendaSnapshot.Reminder(
            id: input.id, title: title, dueDate: Self.dateLabel(date), dueAt: hasTime ? milliseconds(date) : nil, overdue: overdue
        ))
    }
}

public func iCloudSourceAllowed(title: String, isCalDAV: Bool, allowedNames: [String]) -> Bool {
    isCalDAV && allowedNames.contains(title)
}

@MainActor
public func collectAgenda(
    at time: Date,
    read: (AgendaDay) async throws -> AgendaRecords,
    send: (AgendaSnapshot) async throws -> Void
) async throws {
    let day = AgendaDay(at: time)
    let records = try await read(day)
    try await send(day.snapshot(from: records))
}

private func displayTitle(_ input: String) -> String? {
    let title = input.components(separatedBy: .controlCharacters).joined(separator: " ")
        .split(whereSeparator: \.isWhitespace).joined(separator: " ")
    return title.isEmpty ? nil : String(title.prefix(160))
}

private func displayLocation(_ input: String) -> String? {
    let location = input.replacingOccurrences(of: #"[\x00-\x1f\x7f]+"#, with: " ", options: .regularExpression)
        .trimmingCharacters(in: .whitespacesAndNewlines)
    return location.isEmpty || location.utf16.count > 256 ? nil : location
}

private func milliseconds(_ date: Date) -> Int64 {
    Int64((date.timeIntervalSince1970 * 1000).rounded(.towardZero))
}
