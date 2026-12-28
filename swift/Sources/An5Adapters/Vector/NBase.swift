import Foundation

/// NBase connection defaults and id mapping.
enum NBaseVectorProvider {
    static let descriptor = VectorProviderDescriptor(
        scheme: "http",
        endpoint: "localhost:1307",
        collection: ""
    )
}

/// Maps AN5's string ids onto the unsigned 64-bit ids NBase stores.
///
/// NBase rejects an id that is not a `uint64`, so non-numeric ids such as
/// `User:42` are folded onto a 63-bit FNV-1a hash of the UTF-8 bytes of the
/// logical id. The same hash is used in every language port, and the original
/// id is kept in the vector metadata (`an5Id`/`an5Model`) for hydration.
public enum NBaseIds {
    private static let offsetBasis: UInt64 = 0xcbf2_9ce4_8422_2325
    private static let prime: UInt64 = 0x0000_0100_0000_01b3
    private static let int63Max: UInt64 = 0x7fff_ffff_ffff_ffff

    /// FNV-1a 64-bit hash of the UTF-8 bytes of `value`, masked to 63 bits.
    public static func hash(_ value: String) -> String {
        var h = offsetBasis
        for byte in value.utf8 {
            h ^= UInt64(byte)
            h = h &* prime
        }
        return String(h & int63Max)
    }

    /// Maps an AN5 id onto the `uint64` id space NBase requires.
    public static func id(_ id: String) -> String {
        let isDecimal = !id.isEmpty && id.count <= 20 && id.allSatisfy { $0 >= "0" && $0 <= "9" }
        if isDecimal, let number = UInt64(id) {
            return String(number)
        }
        return hash(id)
    }

    /// Recovers the AN5 id a search hit was written with from metadata or a legacy `Model:id` id.
    public static func resolve(
        _ wireId: String,
        metadata: [String: String]?,
        idField: String = "an5Id",
        modelField: String = "an5Model"
    ) -> String {
        let raw = metadata?[idField] ?? ""
        let model = metadata?[modelField] ?? ""
        if !raw.isEmpty {
            return model.isEmpty ? raw : "\(model):\(raw)"
        }
        if !wireId.isEmpty && wireId.allSatisfy({ $0 >= "0" && $0 <= "9" }) {
            return ""
        }
        if let colon = wireId.firstIndex(of: ":") {
            return String(wireId[wireId.index(after: colon)...])
        }
        return wireId
    }
}

extension HttpVectorStoreClient {
    func nbaseHealth() throws -> Bool {
        let doc = try sendJSON(method: "GET", path: "/health")
        if let status = doc["status"] as? String, status.lowercased() != "ok" {
            throw An5Error.driver("NBase unhealthy status: \(status)")
        }
        return true
    }

    private static func validateNBaseCollectionName(_ name: String) throws -> String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let valid = !trimmed.isEmpty && trimmed.count <= 64 && trimmed.unicodeScalars.allSatisfy { s in
            (s.value >= 65 && s.value <= 90)
                || (s.value >= 97 && s.value <= 122)
                || (s.value >= 48 && s.value <= 57)
                || s == "_" || s == "-"
        }
        guard valid else {
            throw An5Error.invalidQuery("NBase collection name must match [A-Za-z0-9_-]{1,64}.")
        }
        return trimmed
    }

    private func requireNBaseProvider(_ op: String) throws {
        guard provider == .nbase else {
            throw An5Error.configuration("\(op) requires an NBase vector store provider.")
        }
    }

    private func nbaseScopedPath(_ path: String) throws -> String {
        let trimmed = collection.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed.lowercased() == "default" {
            return path
        }
        let col = try Self.validateNBaseCollectionName(trimmed)
        if path.hasPrefix("/api/"), !path.hasPrefix("/api/collections") {
            let tail = String(path.dropFirst(4))
            return "/api/collections/\(Self.pathSegment(col))\(tail)"
        }
        return path
    }

    /// Lists collections registered on the NBase server.
    public func listCollections() throws -> [String: Any] {
        try requireNBaseProvider("listCollections")
        return try sendJSON(method: "GET", path: "/api/collections")
    }

    func nbaseListVectorCollections() throws -> [String] {
        let doc = try sendJSON(method: "GET", path: "/api/collections")
        let items = doc["collections"] as? [Any] ?? []
        return items.compactMap { el -> String? in
            if let s = el as? String {
                let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
                return t.isEmpty ? nil : t
            }
            if let dict = el as? [String: Any], let name = dict["name"] as? String {
                let t = name.trimmingCharacters(in: .whitespacesAndNewlines)
                return t.isEmpty ? nil : t
            }
            return nil
        }
    }

    /// Fetches metadata for a single NBase collection.
    public func getCollection(_ name: String) throws -> [String: Any] {
        try requireNBaseProvider("getCollection")
        let col = try Self.validateNBaseCollectionName(name)
        return try sendJSON(method: "GET", path: "/api/collections/\(Self.pathSegment(col))")
    }

    /// Creates a new NBase collection.
    public func createCollection(
        _ name: String,
        dim: Int,
        metric: String = "cosine",
        cacheSize: Int? = nil
    ) throws -> [String: Any] {
        try requireNBaseProvider("createCollection")
        let col = try Self.validateNBaseCollectionName(name)
        guard dim >= 1 && dim <= 65_536 else {
            throw An5Error.invalidQuery("dim must be an integer in 1..65536.")
        }
        let normMetric = metric.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard normMetric == "cosine" || normMetric == "euclidean" || normMetric == "dot" else {
            throw An5Error.invalidQuery("Invalid NBase metric: \(metric)")
        }
        var payload: [String: Any] = ["name": col, "dim": dim, "metric": normMetric]
        if let cacheSize {
            guard cacheSize >= 0 else {
                throw An5Error.invalidQuery("cacheSize must be non-negative.")
            }
            payload["cacheSize"] = cacheSize
        }
        return try sendJSON(method: "POST", path: "/api/collections", payload: payload)
    }

    /// Deletes an NBase collection (refusing `default`).
    @discardableResult
    public func deleteCollection(_ name: String) throws -> [String: Any] {
        try requireNBaseProvider("deleteCollection")
        let col = try Self.validateNBaseCollectionName(name)
        if col.lowercased() == "default" {
            throw An5Error.invalidQuery("Cannot delete the default collection.")
        }
        return try sendJSON(method: "DELETE", path: "/api/collections/\(Self.pathSegment(col))")
    }

    /// Returns true if an NBase collection exists, or false when the server responds with HTTP 404.
    public func collectionExists(_ name: String) throws -> Bool {
        try requireNBaseProvider("collectionExists")
        do {
            _ = try getCollection(name)
            return true
        } catch An5Error.driver(let message) where message.contains("HTTP 404:") {
            return false
        }
    }

    /// Fetches the NBase collection if it exists, or creates it when missing (HTTP 404).
    public func ensureCollection(
        _ name: String,
        dim: Int,
        metric: String = "cosine",
        cacheSize: Int? = nil
    ) throws -> [String: Any] {
        try requireNBaseProvider("ensureCollection")
        do {
            return try getCollection(name)
        } catch An5Error.driver(let message) where message.contains("HTTP 404:") {
            return try createCollection(name, dim: dim, metric: metric, cacheSize: cacheSize)
        }
    }

    func nbaseUpsert(_ vectors: [VectorRecord]) throws -> Int {
        let items: [[String: Any]] = vectors.map { v in
            var row: [String: Any] = [
                "id": NBaseIds.id(v.id),
                "vector": v.vector,
            ]
            if let meta = v.metadata, !meta.isEmpty {
                row["metadata"] = meta
            }
            if let text = v.text, !text.isEmpty {
                row["text"] = text
            }
            return row
        }
        let path = try nbaseScopedPath("/api/vectors")
        let doc = try sendJSON(method: "POST", path: path, payload: ["vectors": items])
        if let added = doc["added"] as? NSNumber { return added.intValue }
        if let count = doc["count"] as? NSNumber { return count.intValue }
        return vectors.count
    }

    private func mapNBaseHits(_ doc: [String: Any]) -> [VectorSearchHit] {
        guard let arr = doc["results"] as? [[String: Any]] else { return [] }
        return arr.map { el in
            let wireId = Self.readId(el["id"])
            let metadata = Self.stringMap(from: el["metadata"])
            let original = NBaseIds.resolve(wireId, metadata: metadata, idField: idField, modelField: modelField)
            let distance = Self.readDouble(el["distance"]) ?? 0.0
            return VectorSearchHit(
                id: original.isEmpty ? wireId : original,
                distance: distance,
                metadata: metadata
            )
        }
    }

    func nbaseSearch(_ vector: [Double], k: Int, distanceMetric: String) throws -> [VectorSearchHit] {
        var body: [String: Any] = [
            "query": vector,
            "k": k,
            "metric": distanceMetric,
            "includeMetadata": true,
        ]
        if let method, !method.isEmpty {
            body["mode"] = method == "clustered" ? "auto" : method
        }
        let path = try nbaseScopedPath("/api/search")
        return mapNBaseHits(try sendJSON(method: "POST", path: path, payload: body))
    }

    /// Runs BM25 text search on NBase.
    public func searchText(
        _ query: String,
        k: Int = 10,
        includeText: Bool? = nil,
        rerank: Bool? = nil,
        collection collectionOverride: String? = nil
    ) throws -> [VectorSearchHit] {
        try requireNBaseProvider("searchText")
        let target = withCollection(collectionOverride)
        var body: [String: Any] = [
            "query": query,
            "k": k > 0 ? k : 10,
            "includeMetadata": true,
        ]
        if let method, !method.isEmpty { body["mode"] = method == "clustered" ? "auto" : method }
        if let includeText { body["includeText"] = includeText }
        if let rerank { body["rerank"] = rerank }
        let path = try target.nbaseScopedPath("/api/search/text")
        return target.mapNBaseHits(try target.sendJSON(method: "POST", path: path, payload: body))
    }

    /// Runs dense + BM25 hybrid search on NBase.
    public func searchHybrid(
        _ vector: [Double]? = nil,
        text: String? = nil,
        k: Int = 10,
        distanceMetric: String = "cosine",
        alpha: Double? = nil,
        rrfK: Int? = nil,
        rerank: Bool? = nil,
        includeText: Bool? = nil,
        collection collectionOverride: String? = nil
    ) throws -> [VectorSearchHit] {
        try requireNBaseProvider("searchHybrid")
        let hasVec = !(vector?.isEmpty ?? true)
        let hasText = !(text?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        guard hasVec || hasText else {
            throw An5Error.invalidQuery("Provide a query vector or non-empty text.")
        }
        let target = withCollection(collectionOverride)
        var body: [String: Any] = [
            "query": vector ?? NSNull(),
            "text": text ?? NSNull(),
            "k": k > 0 ? k : 10,
            "metric": distanceMetric.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "cosine" : distanceMetric,
            "includeMetadata": true,
        ]
        if let method, !method.isEmpty { body["mode"] = method == "clustered" ? "auto" : method }
        if let alpha { body["alpha"] = alpha }
        if let rrfK { body["rrfK"] = rrfK }
        if let rerank { body["rerank"] = rerank }
        if let includeText { body["includeText"] = includeText }
        let path = try target.nbaseScopedPath("/api/search/hybrid")
        return target.mapNBaseHits(try target.sendJSON(method: "POST", path: path, payload: body))
    }

    func nbaseDelete(_ ids: [String]) throws -> Int {
        for id in ids {
            let encoded = Self.pathSegment(NBaseIds.id(id))
            let path = try nbaseScopedPath("/api/vectors/\(encoded)")
            _ = try sendJSON(method: "DELETE", path: path)
        }
        return ids.count
    }
}
