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

    private func nbaseScopedPath(_ path: String) throws -> String {
        let trimmed = collection.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed.lowercased() == "default" {
            return path
        }
        let valid = trimmed.count <= 64 && trimmed.unicodeScalars.allSatisfy { s in
            (s.value >= 65 && s.value <= 90)
                || (s.value >= 97 && s.value <= 122)
                || (s.value >= 48 && s.value <= 57)
                || s == "_" || s == "-"
        }
        guard valid else {
            throw An5Error.invalidQuery("NBase collection name must match [A-Za-z0-9_-]{1,64}.")
        }
        if path.hasPrefix("/api/"), !path.hasPrefix("/api/collections") {
            let tail = String(path.dropFirst(4))
            return "/api/collections/\(Self.pathSegment(trimmed))\(tail)"
        }
        return path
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
            return row
        }
        let path = try nbaseScopedPath("/api/vectors")
        let doc = try sendJSON(method: "POST", path: path, payload: ["vectors": items])
        if let added = doc["added"] as? NSNumber { return added.intValue }
        if let count = doc["count"] as? NSNumber { return count.intValue }
        return vectors.count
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
        let doc = try sendJSON(method: "POST", path: path, payload: body)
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

    func nbaseDelete(_ ids: [String]) throws -> Int {
        for id in ids {
            let encoded = Self.pathSegment(NBaseIds.id(id))
            let path = try nbaseScopedPath("/api/vectors/\(encoded)")
            _ = try sendJSON(method: "DELETE", path: path)
        }
        return ids.count
    }
}
