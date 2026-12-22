// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "HermesBotMac",
    defaultLocalization: "zh-Hans",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .library(
            name: "HermesCore",
            targets: ["HermesCore"]
        ),
        .executable(
            name: "HermesBotMac",
            targets: ["HermesBotMac"]
        )
    ],
    targets: [
        .target(
            name: "HermesCore",
            path: "Sources/HermesCore"
        ),
        .executableTarget(
            name: "HermesBotMac",
            dependencies: ["HermesCore"],
            path: "Sources/HermesBotMac"
        ),
        .testTarget(
            name: "HermesCoreTests",
            dependencies: ["HermesCore"],
            path: "Tests/HermesCoreTests"
        )
    ]
)
