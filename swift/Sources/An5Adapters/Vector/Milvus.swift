import Foundation

/// Milvus connection defaults.
enum MilvusVectorProvider {
    static let descriptor = VectorProviderDescriptor(
        scheme: "http",
        endpoint: "localhost:19530",
        collection: "an5"
    )
}
