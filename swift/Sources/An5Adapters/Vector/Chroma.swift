import Foundation

/// Chroma connection defaults.
enum ChromaVectorProvider {
    static let descriptor = VectorProviderDescriptor(
        scheme: "http",
        endpoint: "localhost:8000",
        collection: "an5"
    )
}
