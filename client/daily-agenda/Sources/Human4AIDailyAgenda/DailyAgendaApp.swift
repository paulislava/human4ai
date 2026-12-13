import AppKit
import DailyAgendaCore
import EventKit
import Foundation
import OSLog

private let logger = Logger(subsystem: "space.paulislava.human4ai.daily-agenda", category: "collector")

private struct Settings: Decodable {
    let origin: URL
    let token: String
    let sourceNames: [String]?
}

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}

@main
struct DailyAgendaApp {
    static func main() async {
        switch Array(CommandLine.arguments.dropFirst()) {
        case ["--help"]:
            print("Human4AI Daily Agenda  --authorize | --status | --collect /path/to/settings.json | --watch /path/to/settings.json")
        case ["--authorize"]:
            await authorize()
        case ["--status"]:
            print("Calendar: \(EventKitAgenda.hasAccess(to: .event) ? "allowed" : "unavailable")")
            print("Reminders: \(EventKitAgenda.hasAccess(to: .reminder) ? "allowed" : "unavailable")")
        case let arguments where arguments.count == 2 && arguments[0] == "--collect":
            let settings = readSettings(at: arguments[1])
            let session = makeSession()
            if let code = await collect(with: settings, session: session) { exit(code) }
        case let arguments where arguments.count == 2 && arguments[0] == "--watch":
            await watch(with: readSettings(at: arguments[1]))
        default:
            logger.error("Invalid Daily Agenda command")
            exit(64)
        }
    }

    private static func authorize() async {
        NSApplication.shared.activate()
        do {
            try await EventKitAgenda(sourceNames: ["iCloud"]).requestAccess()
            logger.notice("Calendar and Reminders access granted")
        } catch {
            logger.error("Calendar or Reminders access unavailable. See Privacy & Security settings.")
            exit(77)
        }
    }

    private static func readSettings(at path: String) -> Settings {
        do {
            return try JSONDecoder().decode(Settings.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
        } catch {
            logger.error("Cannot read Daily Agenda settings")
            exit(75)
        }
    }

    private static func makeSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForResource = 20
        config.urlCache = nil
        return URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
    }

    private static func watch(with settings: Settings) async {
        let session = makeSession()
        defer { session.invalidateAndCancel() }

        let poller = ReminderCompletionPoller(origin: settings.origin, token: settings.token)
        var nextCollection = Date.distantPast
        var pollingFailed = false
        while !Task.isCancelled {
            do {
                try await poller.poll(send: { try await session.data(for: $0) }, complete: { job in
                    do {
                        let source = EventKitAgenda(sourceNames: settings.sourceNames ?? ["iCloud"])
                        return try source.completeReminder(job)
                    } catch {
                        logger.error("Could not complete a reminder in EventKit")
                        return .failed
                    }
                })
                pollingFailed = false
            } catch {
                if !pollingFailed {
                    logger.error("Could not poll or report a reminder completion")
                    pollingFailed = true
                }
            }

            if Date() >= nextCollection {
                nextCollection = Date().addingTimeInterval(300)
                _ = await collect(with: settings, session: session)
            }
            try? await Task.sleep(for: .seconds(3))
        }
    }

    private static func collect(with settings: Settings, session: URLSession) async -> Int32? {
        let watchdog = Task {
            try? await Task.sleep(for: .seconds(45))
            guard !Task.isCancelled else { return }
            logger.error("Daily Agenda collection timed out")
            exit(75)
        }
        defer { watchdog.cancel() }
        do {
            let source = EventKitAgenda(sourceNames: settings.sourceNames ?? ["iCloud"])
            try await collectAgenda(at: Date(), read: source.read) { snapshot in
                try await upload(snapshot, with: settings, session: session)
            }
            return nil
        } catch AgendaReadError.accessUnavailable {
            logger.notice("Calendar or Reminders access unavailable")
            return 77
        } catch AgendaReadError.iCloudSourceUnavailable {
            logger.error("No matching iCloud Calendar or Reminders source")
            return 75
        } catch AgendaUploadError.httpStatus(let status) {
            logger.error("Daily Agenda upload returned HTTP \(status, privacy: .public)")
            return 75
        } catch {
            logger.error("Daily Agenda collection or upload failed")
            return 75
        }
    }

    private static func upload(_ snapshot: AgendaSnapshot, with settings: Settings, session: URLSession) async throws {
        let request = try agendaUploadRequest(origin: settings.origin, token: settings.token, snapshot: snapshot)
        let (_, response) = try await session.data(for: request)
        guard let status = (response as? HTTPURLResponse)?.statusCode else { throw AgendaUploadError.invalidResponse }
        guard (200..<300).contains(status) else { throw AgendaUploadError.httpStatus(status) }
        logger.notice("Daily Agenda snapshot uploaded")
    }
}
