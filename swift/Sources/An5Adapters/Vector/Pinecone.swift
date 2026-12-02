import Foundation

/// Pinecone connection defaults.
enum PineconeVectorProvider {
    static let descriptor = VectorProviderDescriptor(
        scheme: "https",
        endpoint: "localhost",
        collection: "an5"
    )
}
