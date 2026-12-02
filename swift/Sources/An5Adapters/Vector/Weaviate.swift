import Foundation

/// Weaviate connection defaults.
enum WeaviateVectorProvider {
    static let descriptor = VectorProviderDescriptor(
        scheme: "http",
        endpoint: "localhost:8080",
        collection: "An5Vector"
    )
}
