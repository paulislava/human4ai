// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "Human4AIDailyAgenda",
    platforms: [.macOS(.v14)],
    targets: [
        .target(name: "DailyAgendaCore"),
        .executableTarget(
            name: "Human4AIDailyAgenda",
            dependencies: ["DailyAgendaCore"],
            swiftSettings: [.defaultIsolation(MainActor.self)]
        ),
        .testTarget(name: "DailyAgendaTests", dependencies: ["DailyAgendaCore"]),
    ]
)
