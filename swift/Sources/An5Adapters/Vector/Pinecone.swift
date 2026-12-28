import Foundation

/// Pinecone connection defaults and REST wire implementation.
enum PineconeVectorProvider {
    static let descriptor = VectorProviderDescriptor(
        scheme: "https",
        endpoint: "localhost",
        collection: "an5"
    )
}

extension HttpVectorStoreClient {
    func pineconeHealth() throws -> Bool {
        _ = try sendJSON(method: "POST", path: "/describe_index_stats", payload: [String: Any]())
        return true
    }

    func pineconeListVectorCollections() throws -> [String] {
        let doc = try sendJSON(method: "POST", path: "/describe_index_stats", payload: [String: Any]())
        guard let ns = doc["namespaces"] as? [String: Any] else { return [] }
        return ns.keys.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    }

    func pineconeUpsert(_ vectors: [VectorRecord]) throws -> Int {
        let items: [[String: Any]] = vectors.map { v in
            var row: [String: Any] = ["id": v.id, "values": v.vector]
            if let meta = v.metadata, !meta.isEmpty {
                row["metadata"] = meta
            }
            return row
        }
        var body: [String: Any] = ["vectors": items]
        if let ns = namespace, !ns.isEmpty { body["namespace"] = ns }
        _ = try sendJSON(method: "POST", path: "/vectors/upsert", payload: body)
        return vectors.count
    }

    func pineconeSearch(_ vector: [Double], k: Int, distanceMetric: String) throws -> [VectorSearchHit] {
        var body: [String: Any] = ["vector": vector, "topK": k, "includeMetadata": true]
        if let ns = namespace, !ns.isEmpty { body["namespace"] = ns }
        let doc = try sendJSON(method: "POST", path: "/query", payload: body)
        guard let matches = doc["matches"] as? [[String: Any]] else { return [] }
        return matches.map { el in
            let score = Self.readDouble(el["score"]) ?? 0.0
            return VectorSearchHit(
                id: Self.readId(el["id"]),
                distance: Self.similarityToDistance(score, metric: distanceMetric),
                metadata: Self.stringMap(from: el["metadata"])
            )
        }
    }

    func pineconeDelete(_ ids: [String]) throws -> Int {
        var body: [String: Any] = ["ids": ids]
        if let ns = namespace, !ns.isEmpty { body["namespace"] = ns }
        _ = try sendJSON(method: "POST", path: "/vectors/delete", payload: body)
        return ids.count
    }
}
