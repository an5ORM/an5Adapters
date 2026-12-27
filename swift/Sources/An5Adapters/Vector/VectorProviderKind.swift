import Foundation

/// Vector databases AN5 can use for similarity search.
public enum VectorProviderKind: String, Sendable {
    case nbase
    case qdrant
    case chroma
    case pinecone
    case weaviate
    case milvus
}

/// A vector to store: the AN5 id, the embedding, its metadata, and optional BM25 text.
public struct VectorRecord: Sendable {
    public let id: String
    public let vector: [Double]
    public let metadata: [String: String]?
    public let text: String?

    public init(id: String, vector: [Double], metadata: [String: String]? = nil, text: String? = nil) {
        self.id = id
        self.vector = vector
        self.metadata = metadata
        self.text = text
    }
}

/// A similarity search result. Lower `distance` is closer.
public struct VectorSearchHit: Sendable {
    public let id: String
    public let distance: Double
    public let metadata: [String: String]?

    public init(id: String, distance: Double, metadata: [String: String]? = nil) {
        self.id = id
        self.distance = distance
        self.metadata = metadata
    }
}

/// Pluggable HTTP transport for vector store operations and offline testing.
public typealias VectorHttpTransport = @Sendable (
    _ method: String,
    _ url: String,
    _ headers: [String: String],
    _ body: Data?,
    _ timeoutMs: Int
) throws -> (status: Int, data: Data)

/// Connection defaults a provider contributes to connection-string parsing.
struct VectorProviderDescriptor {
    let scheme: String
    let endpoint: String
    let collection: String

    static func forKind(_ kind: VectorProviderKind) -> VectorProviderDescriptor {
        switch kind {
        case .nbase: return NBaseVectorProvider.descriptor
        case .qdrant: return QdrantVectorProvider.descriptor
        case .chroma: return ChromaVectorProvider.descriptor
        case .pinecone: return PineconeVectorProvider.descriptor
        case .weaviate: return WeaviateVectorProvider.descriptor
        case .milvus: return MilvusVectorProvider.descriptor
        }
    }
}
