import Foundation

/// Qdrant connection defaults.
enum QdrantVectorProvider {
    static let descriptor = VectorProviderDescriptor(
        scheme: "http",
        endpoint: "localhost:6333",
        collection: "an5"
    )
}
