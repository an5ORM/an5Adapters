import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Configuration and connection-string parsing for a vector database.
///
/// The Swift runtime uses this to decide *which* vector backend an AN5 adapter
/// points at; the wire calls themselves live in the per-language clients that
/// ship with the server bindings.
public final class HttpVectorStoreClient {
    public let provider: VectorProviderKind
    public let endpoint: String
    public let collection: String
    public let namespace: String?
    public let token: String?

    public init(
        provider: VectorProviderKind,
        endpoint: String,
        collection: String = "an5",
        namespace: String? = nil,
        token: String? = nil
    ) {
        self.provider = provider
        self.endpoint = endpoint.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        self.collection = collection
        self.namespace = namespace
        self.token = token
    }

    public static func detectProvider(_ connStr: String) -> VectorProviderKind? {
        let lower = connStr.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        for kind in [VectorProviderKind.nbase, .qdrant, .chroma, .pinecone, .weaviate, .milvus] {
            if lower.hasPrefix("\(kind.rawValue):") {
                return kind
            }
        }
        return nil
    }

    public static func isVectorConnectionString(_ connStr: String) -> Bool {
        detectProvider(connStr) != nil
    }

    public static func fromConnectionString(_ connStr: String) throws -> HttpVectorStoreClient {
        guard let kind = detectProvider(connStr) else {
            throw NSError(domain: "An5Adapters", code: 1, userInfo: [NSLocalizedDescriptionKey: "Unsupported vector connection string: \(connStr)"])
        }
        let raw = connStr.trimmingCharacters(in: .whitespacesAndNewlines)
        var rest = String(raw.dropFirst(kind.rawValue.count + 1))
        if rest.hasPrefix("//") { rest = String(rest.dropFirst(2)) }
        let parts = rest.split(separator: "?", maxSplits: 1).map(String.init)
        var host = parts[0].trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        var pathParam: String? = nil
        if !host.isEmpty && !host.contains("://"), let slash = host.firstIndex(of: "/") {
            pathParam = String(host[host.index(after: slash)...])
            host = String(host[..<slash])
        }
        var params: [String: String] = [:]
        if parts.count > 1 {
            for pair in parts[1].split(separator: "&") {
                let kv = pair.split(separator: "=", maxSplits: 1).map(String.init)
                if kv.count == 2 { params[kv[0]] = kv[1] }
            }
        }
        let defaults = VectorProviderDescriptor.forKind(kind)
        let scheme = defaults.scheme
        let endpoint = host.isEmpty ? "\(scheme)://\(defaults.endpoint)" : (host.contains("://") ? host : "\(scheme)://\(host)")
        let col = params["collection"] ?? params["className"] ?? pathParam ?? defaults.collection
        let ns = params["namespace"] ?? (kind == .pinecone ? pathParam : nil)
        let tok = params["apiKey"] ?? params["token"]
        return HttpVectorStoreClient(provider: kind, endpoint: endpoint, collection: col, namespace: ns, token: tok)
    }
}
