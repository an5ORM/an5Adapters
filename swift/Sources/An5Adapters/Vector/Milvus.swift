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
    private func checkMilvusCode(_ doc: [String: Any], path: String) throws {
        if let codeNum = doc["code"] as? NSNumber {
            let code = codeNum.intValue
            if code != 0 && code != 200 {
                let msg = (doc["message"] as? String) ?? "unknown error"
                throw An5Error.driver("Milvus \(path) failed (code \(code)): \(msg)")
            }
        }
    }

    func milvusHealth() throws -> Bool {
        var body: [String: Any] = [:]
        if let dbName, !dbName.isEmpty { body["dbName"] = dbName }
        let doc = try sendJSON(method: "POST", path: "/v2/vectordb/collections/list", payload: body)
        try checkMilvusCode(doc, path: "/v2/vectordb/collections/list")
        return true
    }

    func milvusListVectorCollections() throws -> [String] {
        var body: [String: Any] = [:]
        if let dbName, !dbName.isEmpty { body["dbName"] = dbName }
        let doc = try sendJSON(method: "POST", path: "/v2/vectordb/collections/list", payload: body)
        try checkMilvusCode(doc, path: "/v2/vectordb/collections/list")
        let items: [Any]
        if let arr = doc["data"] as? [Any] {
            items = arr
        } else if let obj = doc["data"] as? [String: Any], let arr = obj["collections"] as? [Any] {
            items = arr
        } else {
            items = []
        }
        return items.compactMap { el -> String? in
            if let s = el as? String {
                let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
                return t.isEmpty ? nil : t
            }
            if let dict = el as? [String: Any] {
                let raw = (dict["collectionName"] as? String) ?? (dict["name"] as? String)
                let t = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                return t.isEmpty ? nil : t
            }
            return nil
        }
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
        let doc = try sendJSON(method: "POST", path: "/v2/vectordb/entities/upsert", payload: body)
        try checkMilvusCode(doc, path: "/v2/vectordb/entities/upsert")
        return vectors.count
    }

    func milvusSearch(_ vector: [Double], k: Int) throws -> [VectorSearchHit] {
        var body: [String: Any] = ["collectionName": collection, "data": [vector], "limit": k, "outputFields": ["*"]]
        if let dbName, !dbName.isEmpty { body["dbName"] = dbName }
        let doc = try sendJSON(
            method: "POST",
            path: "/v2/vectordb/entities/search",
            payload: body
        )
        try checkMilvusCode(doc, path: "/v2/vectordb/entities/search")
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
        let doc = try sendJSON(method: "POST", path: "/v2/vectordb/entities/delete", payload: body)
        try checkMilvusCode(doc, path: "/v2/vectordb/entities/delete")
        return ids.count
    }
}
