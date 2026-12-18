// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "DexterFlootBridgeValidation",
    platforms: [.iOS(.v16)],
    products: [.library(name: "DexterFlootBridgeValidation", targets: ["DexterFlootBridgeValidation"])],
    dependencies: [.package(name: "CapacitorRuntime", path: "node_modules/@capacitor/ios")],
    targets: [.target(name: "DexterFlootBridgeValidation", dependencies: [.product(name: "Capacitor", package: "CapacitorRuntime")], swiftSettings: [.swiftLanguageMode(.v5)])],
    swiftLanguageModes: [.v5]
)
