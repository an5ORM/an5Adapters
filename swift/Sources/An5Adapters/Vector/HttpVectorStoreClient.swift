import Dispatch
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

private final class ResponseBox: @unchecked Sendable {
    var result: Result<(Int, Data), Error>?
}

/// Unified vector database client and connection-string parser for Swift.
///
/// Connection parsing and shared HTTP/JSON helpers live here, while each backend
/// implements its own endpoints in a sibling extension file (`NBase.swift`,
/// `Qdrant.swift`, `Chroma.swift`, `Pinecone.swift`, `Weaviate.swift`, `Milvus.swift`).
public final class HttpVectorStoreClient {
    public let provider: VectorProviderKind
    public let endpoint: String
    public let collection: String
    public let namespace: String?
    public let tenant: String
    public let database: String
    public let dbName: String?
    public let token: String?
    /// NBase search mode: `auto`, `exact`, or `hnsw`.
    public let method: String?
    public let timeoutMs: Int

    private let transport: VectorHttpTransport
    var chromaIds: [String: String] = [:]

    public init(
        provider: VectorProviderKind,
        endpoint: String,
        collection: String = "an5",
        namespace: String? = nil,
        tenant: String = "default_tenant",
        database: String = "default_database",
        dbName: String? = nil,
        token: String? = nil,
        method: String? = nil,
        timeoutMs: Int = 30_000,
        transport: VectorHttpTransport? = nil
    ) {
        self.provider = provider
        self.endpoint = endpoint.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        self.collection = collection
        self.namespace = namespace
        self.tenant = tenant
        self.database = database
        self.dbName = dbName
        self.token = token
        self.method = method
        self.timeoutMs = max(timeoutMs, 100)
        self.transport = transport ?? Self.defaultTransport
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

    public static func fromConnectionString(
        _ connStr: String,
        transport: VectorHttpTransport? = nil
    ) throws -> HttpVectorStoreClient {
        guard let kind = detectProvider(connStr) else {
            throw An5Error.configuration("Unsupported vector connection string: \(connStr)")
        }
        let raw = connStr.trimmingCharacters(in: .whitespacesAndNewlines)
        var rest = String(raw.dropFirst(kind.rawValue.count + 1))
        if rest.hasPrefix("//") { rest = String(rest.dropFirst(2)) }
        let parts = rest.split(separator: "?", maxSplits: 1).map(String.init)
        var host = parts[0].trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        var pathParam: String? = nil
        if !host.isEmpty && !host.contains("://"), let slash = host.firstIndex(of: "/") {
            let tail = String(host[host.index(after: slash)...])
            let decodedTail = tail.removingPercentEncoding ?? tail
            if !decodedTail.isEmpty {
                pathParam = decodedTail
            }
            host = String(host[..<slash])
        }
        var params: [String: String] = [:]
        if parts.count > 1 {
            for pair in parts[1].split(separator: "&") {
                let kv = pair.split(separator: "=", maxSplits: 1).map(String.init)
                if kv.count == 2 {
                    let key = kv[0].removingPercentEncoding ?? kv[0]
                    let val = kv[1].removingPercentEncoding ?? kv[1]
                    if !val.isEmpty {
                        params[key] = val
                    }
                }
            }
        }
        let defaults = VectorProviderDescriptor.forKind(kind)
        let scheme = defaults.scheme
        let endpoint = host.isEmpty
            ? "\(scheme)://\(defaults.endpoint)"
            : (host.contains("://") ? host : "\(scheme)://\(host)")
        let col = kind == .nbase
            ? (params["collection"] ?? params["namespace"] ?? defaults.collection)
            : (params["collection"] ?? params["className"] ?? pathParam ?? defaults.collection)
        let ns = params["namespace"] ?? (kind == .pinecone ? pathParam : nil)
        let tok = params["apiKey"] ?? params["token"]
        let tenant = params["tenant"] ?? "default_tenant"
        let database = params["database"] ?? "default_database"
        let dbName = params["dbName"]
        let timeoutMs = params["timeoutMs"].flatMap(Int.init) ?? 30_000
        return HttpVectorStoreClient(
            provider: kind,
            endpoint: endpoint,
            collection: col,
            namespace: ns,
            tenant: tenant,
            database: database,
            dbName: dbName,
            token: tok,
            method: params["method"],
            timeoutMs: timeoutMs,
            transport: transport
        )
    }

    /// Checks whether the vector store endpoint responds cleanly.
    public func health() -> Bool {
        do {
            switch provider {
            case .nbase: return try nbaseHealth()
            case .qdrant: return try qdrantHealth()
            case .chroma: return try chromaHealth()
            case .pinecone: return try pineconeHealth()
            case .weaviate: return try weaviateHealth()
            case .milvus: return try milvusHealth()
            }
        } catch {
            return false
        }
    }

    /// Inserts or updates a batch of vectors and returns the processed count.
    @discardableResult
    public func upsert(_ vectors: [VectorRecord]) throws -> Int {
        guard !vectors.isEmpty else { return 0 }
        switch provider {
        case .nbase: return try nbaseUpsert(vectors)
        case .qdrant: return try qdrantUpsert(vectors)
        case .chroma: return try chromaUpsert(vectors)
        case .pinecone: return try pineconeUpsert(vectors)
        case .weaviate: return try weaviateUpsert(vectors)
        case .milvus: return try milvusUpsert(vectors)
        }
    }

    /// Runs a k-nearest-neighbor search and returns normalized hits ordered by provider score.
    public func search(
        _ vector: [Double],
        k: Int = 10,
        distanceMetric: String = "cosine"
    ) throws -> [VectorSearchHit] {
        switch provider {
        case .nbase: return try nbaseSearch(vector, k: k, distanceMetric: distanceMetric)
        case .qdrant: return try qdrantSearch(vector, k: k, distanceMetric: distanceMetric)
        case .chroma: return try chromaSearch(vector, k: k)
        case .pinecone: return try pineconeSearch(vector, k: k, distanceMetric: distanceMetric)
        case .weaviate: return try weaviateSearch(vector, k: k)
        case .milvus: return try milvusSearch(vector, k: k)
        }
    }

    /// Deletes a batch of vector ids and returns the deleted count.
    @discardableResult
    public func delete(_ ids: [String]) throws -> Int {
        guard !ids.isEmpty else { return 0 }
        switch provider {
        case .nbase: return try nbaseDelete(ids)
        case .qdrant: return try qdrantDelete(ids)
        case .chroma: return try chromaDelete(ids)
        case .pinecone: return try pineconeDelete(ids)
        case .weaviate: return try weaviateDelete(ids)
        case .milvus: return try milvusDelete(ids)
        }
    }

    // MARK: - Shared wire and JSON helpers

    func sendJSON(method: String, path: String, payload: Any? = nil) throws -> [String: Any] {
        var headers: [String: String] = ["Accept": "application/json"]
        if let token, !token.isEmpty {
            if provider == .qdrant || provider == .pinecone {
                headers["api-key"] = token
            } else {
                headers["Authorization"] = "Bearer \(token)"
            }
        }
        var bodyData: Data? = nil
        if let payload {
            headers["Content-Type"] = "application/json"
            bodyData = try JSONSerialization.data(withJSONObject: payload, options: [])
        }
        let (status, data) = try transport(method, endpoint + path, headers, bodyData, timeoutMs)
        guard (200...299).contains(status) else {
            let text = String(data: data, encoding: .utf8) ?? ""
            throw An5Error.driver("Vector provider \(provider.rawValue) HTTP \(status): \(text)")
        }
        if data.isEmpty { return [:] }
        let trimmed = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if trimmed.isEmpty { return [:] }
        let obj = try JSONSerialization.jsonObject(with: data, options: [])
        return (obj as? [String: Any]) ?? [:]
    }

    static func pathSegment(_ value: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }

    static func similarityToDistance(_ score: Double, metric: String) -> Double {
        let m = metric.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if m == "euclidean" { return score }
        if m == "dot" { return -score }
        return 1.0 - score
    }

    static func readId(_ value: Any?) -> String {
        switch value {
        case let s as String: return s
        case let n as NSNumber: return n.stringValue
        default: return ""
        }
    }

    static func readDouble(_ value: Any?) -> Double? {
        if let d = value as? Double { return d }
        if let n = value as? NSNumber { return n.doubleValue }
        return nil
    }

    static func stringMap(from value: Any?) -> [String: String]? {
        guard let raw = value as? [String: Any], !raw.isEmpty else { return nil }
        var out: [String: String] = [:]
        out.reserveCapacity(raw.count)
        for (k, v) in raw {
            if let s = scalarString(v) {
                out[k] = s
            }
        }
        return out.isEmpty ? nil : out
    }

    static func scalarString(_ value: Any?) -> String? {
        switch value {
        case nil, is NSNull:
            return nil
        case let s as String:
            return s
        case let n as NSNumber:
            let objCType = String(cString: n.objCType)
            if objCType == "c" || objCType == "B" {
                return n.boolValue ? "true" : "false"
            }
            return n.stringValue
        default:
            return String(describing: value!)
        }
    }

    private static let defaultTransport: VectorHttpTransport = { method, urlStr, headers, body, timeoutMs in
        guard let url = URL(string: urlStr) else {
            throw An5Error.configuration("Invalid vector endpoint URL: \(urlStr)")
        }
        var request = URLRequest(url: url, timeoutInterval: TimeInterval(timeoutMs) / 1000.0)
        request.httpMethod = method
        request.httpBody = body
        for (k, v) in headers {
            request.setValue(v, forHTTPHeaderField: k)
        }
        let semaphore = DispatchSemaphore(value: 0)
        let box = ResponseBox()
        let task = URLSession.shared.dataTask(with: request) { data, response, error in
            if let error {
                box.result = .failure(error)
            } else if let http = response as? HTTPURLResponse {
                box.result = .success((http.statusCode, data ?? Data()))
            } else {
                box.result = .failure(An5Error.driver("Unexpected non-HTTP response from \(urlStr)"))
            }
            semaphore.signal()
        }
        task.resume()
        if semaphore.wait(timeout: .now() + .milliseconds(timeoutMs + 1000)) == .timedOut {
            task.cancel()
            throw An5Error.driver("Vector request timed out after \(timeoutMs)ms: \(method) \(urlStr)")
        }
        switch box.result {
        case .success(let pair): return pair
        case .failure(let error): throw error
        case .none: throw An5Error.driver("Vector request produced no response: \(method) \(urlStr)")
        }
    }
}
