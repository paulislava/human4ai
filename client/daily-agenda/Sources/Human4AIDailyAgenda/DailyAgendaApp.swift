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
            let session = makeSession(resourceTimeout: 20)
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

    private static func makeSession(resourceTimeout: TimeInterval) -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForResource = resourceTimeout
        config.urlCache = nil
        return URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
    }

    private enum WatchEvent {
        case periodic
        case refresh
        case complete(ReminderCompletionJob, CheckedContinuation<ReminderCompletionStatus, Never>)
        case create(ReminderCreationJob, Bool, CheckedContinuation<CreatedReminder?, Never>)
    }

    private static func watch(with settings: Settings) async {
        let session = makeSession(resourceTimeout: 20)
        defer { session.invalidateAndCancel() }

        let (events, enqueue) = AsyncStream<WatchEvent>.makeStream()
        var pendingRefresh: AgendaRefresh?
        let live = Task {
            await listenForRefreshes(with: settings) { refresh in
                let shouldWake = pendingRefresh == nil
                pendingRefresh = refresh
                if shouldWake { enqueue.yield(.refresh) }
            }
        }
        let periodic = Task {
            while !Task.isCancelled {
                enqueue.yield(.periodic)
                try? await Task.sleep(for: .seconds(300))
            }
        }
        let completions = Task {
            await pollCompletions(with: settings, session: session) { job in
                await withCheckedContinuation { continuation in
                    if case .terminated = enqueue.yield(.complete(job, continuation)) {
                        continuation.resume(returning: .failed)
                    }
                }
            }
        }
        let creations = Task {
            await pollCreations(with: settings, session: session) { job, allowCreate in
                await withCheckedContinuation { continuation in
                    if case .terminated = enqueue.yield(.create(job, allowCreate, continuation)) {
                        continuation.resume(returning: nil)
                    }
                }
            }
        }
        defer {
            creations.cancel()
            live.cancel()
            periodic.cancel()
            completions.cancel()
            enqueue.finish()
        }

        // Reads, uploads and reminder mutations share one consumer, including across EventKit awaits.
        for await event in events {
            switch event {
            case .periodic:
                _ = await collect(with: settings, session: session)
            case .refresh:
                guard let refresh = pendingRefresh else { continue }
                pendingRefresh = nil
                _ = await collect(with: settings, session: session, refresh: refresh)
            case let .complete(job, continuation):
                continuation.resume(returning: completeReminder(job, with: settings))
            case let .create(job, allowCreate, continuation):
                continuation.resume(returning: await createReminder(job, allowCreate: allowCreate, with: settings))
            }
        }
    }

    private static func listenForRefreshes(with settings: Settings, onRefresh: (AgendaRefresh) -> Void) async {
        guard let request = try? agendaLiveRequest(origin: settings.origin, token: settings.token) else {
            logger.error("Invalid Daily Agenda live settings")
            return
        }
        // A dedicated session allows the socket to stay open while the collector is idle.
        let session = makeSession(resourceTimeout: 7 * 24 * 60 * 60)
        defer { session.invalidateAndCancel() }
        var reconnectDelay = Duration.seconds(1)
        while !Task.isCancelled {
            let socket = session.webSocketTask(with: request)
            socket.maximumMessageSize = 1024
            socket.resume()
            let heartbeat = Task { await LiveHeartbeat().run(for: socket) }
            do {
                while !Task.isCancelled {
                    let message = try await socket.receive()
                    reconnectDelay = .seconds(1)
                    if let refresh = AgendaRefresh(message: message) { onRefresh(refresh) }
                }
            } catch {
                // Connection loss or a rejected handshake will be retried.
            }
            heartbeat.cancel()
            socket.cancel(with: .goingAway, reason: nil)
            try? await Task.sleep(for: reconnectDelay)
            reconnectDelay = min(reconnectDelay * 2, .seconds(8))
        }
    }

    private final class LiveHeartbeat {
        private var awaitingPong = false

        func run(for socket: URLSessionWebSocketTask) async {
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: .seconds(10))
                } catch {
                    return
                }
                // A half-open socket may keep receive() waiting after the Mac rejoins the network.
                if awaitingPong {
                    socket.cancel(with: .goingAway, reason: nil)
                    return
                }
                awaitingPong = true
                socket.sendPing { error in
                    if error == nil {
                        Task { @MainActor in self.awaitingPong = false }
                    }
                }
            }
        }
    }

    private static func pollCompletions(
        with settings: Settings, session: URLSession,
        complete: (ReminderCompletionJob) async -> ReminderCompletionStatus
    ) async {
        let poller = ReminderCompletionPoller(origin: settings.origin, token: settings.token)
        var pollingFailed = false
        while !Task.isCancelled {
            do {
                try await poller.poll(send: { try await session.data(for: $0) }, complete: complete)
                pollingFailed = false
            } catch {
                if !pollingFailed {
                    logger.error("Could not poll or report a reminder completion")
                    pollingFailed = true
                }
            }
            try? await Task.sleep(for: .seconds(3))
        }
    }

    private static func pollCreations(
        with settings: Settings, session: URLSession,
        create: (ReminderCreationJob, Bool) async -> CreatedReminder?
    ) async {
        let poller = ReminderCreationPoller(origin: settings.origin, token: settings.token)
        var pollingFailed = false
        while !Task.isCancelled {
            do {
                try await poller.poll(send: { try await session.data(for: $0) }, create: create)
                pollingFailed = false
            } catch {
                if !pollingFailed {
                    logger.error("Could not poll or report a reminder creation")
                    pollingFailed = true
                }
            }
            try? await Task.sleep(for: .seconds(3))
        }
    }

    private static func createReminder(_ job: ReminderCreationJob, allowCreate: Bool, with settings: Settings) async -> CreatedReminder? {
        do {
            let source = EventKitAgenda(sourceNames: settings.sourceNames ?? ["iCloud"])
            return try await source.createReminder(job, allowCreate: allowCreate)
        } catch {
            logger.error("Could not create a reminder in EventKit")
            return nil
        }
    }

    private static func completeReminder(_ job: ReminderCompletionJob, with settings: Settings) -> ReminderCompletionStatus {
        do {
            let source = EventKitAgenda(sourceNames: settings.sourceNames ?? ["iCloud"])
            return try source.completeReminder(job)
        } catch {
            logger.error("Could not complete a reminder in EventKit")
            return .failed
        }
    }

    private static func collect(with settings: Settings, session: URLSession, refresh: AgendaRefresh? = nil) async -> Int32? {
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
                try await upload(snapshot, with: settings, session: session, refresh: refresh)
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

    private static func upload(_ snapshot: AgendaSnapshot, with settings: Settings, session: URLSession, refresh: AgendaRefresh?) async throws {
        let request = try agendaUploadRequest(origin: settings.origin, token: settings.token, snapshot: snapshot, refresh: refresh)
        let (_, response) = try await session.data(for: request)
        guard let status = (response as? HTTPURLResponse)?.statusCode else { throw AgendaUploadError.invalidResponse }
        guard (200..<300).contains(status) else { throw AgendaUploadError.httpStatus(status) }
        logger.notice("Daily Agenda snapshot uploaded")
    }
}
