import Foundation

/// Qdrant connection defaults and REST wire implementation.
enum QdrantVectorProvider {
    static let descriptor = VectorProviderDescriptor(
        scheme: "http",
        endpoint: "localhost:6333",
        collection: "an5"
    )
}

extension HttpVectorStoreClient {
    func qdrantHealth() throws -> Bool {
        _ = try sendJSON(method: "GET", path: "/healthz")
        return true
    }

    func qdrantListVectorCollections() throws -> [String] {
        let doc = try sendJSON(method: "GET", path: "/collections")
        guard let res = doc["result"] as? [String: Any],
              let cols = res["collections"] as? [[String: Any]] else {
            return []
        }
        return cols.compactMap { ($0["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    func qdrantUpsert(_ vectors: [VectorRecord]) throws -> Int {
        let col = Self.pathSegment(collection)
        let points: [[String: Any]] = vectors.map { v in
            var point: [String: Any] = ["id": v.id, "vector": v.vector]
            if let meta = v.metadata, !meta.isEmpty {
                point["payload"] = meta
            }
            return point
        }
        _ = try sendJSON(method: "PUT", path: "/collections/\(col)/points?wait=true", payload: ["points": points])
        return vectors.count
    }

    func qdrantSearch(_ vector: [Double], k: Int, distanceMetric: String) throws -> [VectorSearchHit] {
        let col = Self.pathSegment(collection)
        let doc = try sendJSON(
            method: "POST",
            path: "/collections/\(col)/points/search",
            payload: ["vector": vector, "limit": k, "with_payload": true]
        )
        guard let arr = doc["result"] as? [[String: Any]] else { return [] }
        return arr.map { el in
            let score = Self.readDouble(el["score"]) ?? 0.0
            return VectorSearchHit(
                id: Self.readId(el["id"]),
                distance: Self.similarityToDistance(score, metric: distanceMetric),
                metadata: Self.stringMap(from: el["payload"])
            )
        }
    }

    func qdrantDelete(_ ids: [String]) throws -> Int {
        let col = Self.pathSegment(collection)
        _ = try sendJSON(method: "POST", path: "/collections/\(col)/points/delete?wait=true", payload: ["points": ids])
        return ids.count
    }
}
