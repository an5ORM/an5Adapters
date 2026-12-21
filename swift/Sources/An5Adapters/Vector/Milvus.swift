import Foundation

/// Milvus connection defaults and v2 REST wire implementation.
enum MilvusVectorProvider {
    static let descriptor = VectorProviderDescriptor(
        scheme: "http",
        endpoint: "localhost:19530",
        collection: "an5"
    )
}

extension HttpVectorStoreClient {
    func milvusHealth() throws -> Bool {
        var body: [String: Any] = [:]
        if let dbName, !dbName.isEmpty { body["dbName"] = dbName }
        _ = try sendJSON(method: "POST", path: "/v2/vectordb/collections/list", payload: body)
        return true
    }

    func milvusUpsert(_ vectors: [VectorRecord]) throws -> Int {
        let rows: [[String: Any]] = vectors.map { v in
            var row: [String: Any] = [:]
            if let meta = v.metadata {
                for (k, val) in meta where k != "id" && k != "vector" {
                    row[k] = val
                }
            }
            row["id"] = v.id
            row["vector"] = v.vector
            return row
        }
        var body: [String: Any] = ["collectionName": collection, "data": rows]
        if let dbName, !dbName.isEmpty { body["dbName"] = dbName }
        _ = try sendJSON(method: "POST", path: "/v2/vectordb/entities/upsert", payload: body)
        return vectors.count
    }

    func milvusSearch(_ vector: [Double], k: Int) throws -> [VectorSearchHit] {
        let doc = try sendJSON(
            method: "POST",
            path: "/v2/vectordb/entities/search",
            payload: ["collectionName": collection, "data": [vector], "limit": k, "outputFields": ["*"]]
        )
        guard let arr = doc["data"] as? [[String: Any]] else { return [] }
        return arr.map { el in
            let id = Self.readId(el["id"])
            let distance = Self.readDouble(el["distance"]) ?? 0.0
            var meta: [String: String] = [:]
            for (k, val) in el where k != "id" && k != "distance" && k != "vector" {
                if let s = Self.scalarString(val) { meta[k] = s }
            }
            return VectorSearchHit(id: id, distance: distance, metadata: meta.isEmpty ? nil : meta)
        }
    }

    func milvusDelete(_ ids: [String]) throws -> Int {
        var body: [String: Any] = ["collectionName": collection, "ids": ids]
        if let dbName, !dbName.isEmpty { body["dbName"] = dbName }
        _ = try sendJSON(method: "POST", path: "/v2/vectordb/entities/delete", payload: body)
        return ids.count
    }
}
