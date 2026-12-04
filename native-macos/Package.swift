// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "TapeApp",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .executable(name: "TapeApp", targets: ["TapeApp"])
    ],
    targets: [
        .executableTarget(
            name: "TapeApp",
            path: "Sources/TapeApp",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("WebKit"),
                .linkedFramework("Carbon"),
                .linkedFramework("AVFoundation"),
                .linkedFramework("ScreenCaptureKit"),
                .linkedFramework("CoreMedia"),
                .linkedFramework("CoreAudio")
            ]
        )
    ]
)
