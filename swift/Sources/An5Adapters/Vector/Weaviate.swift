import Foundation

/// Weaviate connection defaults and REST/GraphQL wire implementation.
enum WeaviateVectorProvider {
    static let descriptor = VectorProviderDescriptor(
        scheme: "http",
        endpoint: "localhost:8080",
        collection: "An5Vector"
    )
}

extension HttpVectorStoreClient {
    func weaviateHealth() throws -> Bool {
        _ = try sendJSON(method: "GET", path: "/v1/.well-known/ready")
        return true
    }

    func weaviateListVectorCollections() throws -> [String] {
        let doc = try sendJSON(method: "GET", path: "/v1/schema")
        guard let classes = doc["classes"] as? [[String: Any]] else { return [] }
        return classes.compactMap { cls -> String? in
            let raw = (cls["class"] as? String) ?? (cls["name"] as? String)
            let t = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return t.isEmpty ? nil : t
        }
    }

    func weaviateUpsert(_ vectors: [VectorRecord]) throws -> Int {
        let objects: [[String: Any]] = vectors.map { v in
            var obj: [String: Any] = ["class": collection, "id": v.id, "vector": v.vector]
            if let meta = v.metadata, !meta.isEmpty {
                obj["properties"] = meta
            }
            return obj
        }
        _ = try sendJSON(method: "POST", path: "/v1/batch/objects", payload: ["objects": objects])
        return vectors.count
    }

    func weaviateSearch(_ vector: [Double], k: Int) throws -> [VectorSearchHit] {
        let vecJson = vector.map { String($0) }.joined(separator: ",")
        let query = "{ Get { \(collection)(nearVector: { vector: [\(vecJson)] }, limit: \(k)) { _additional { id distance } } } }"
        let doc = try sendJSON(method: "POST", path: "/v1/graphql", payload: ["query": query])
        if let errors = doc["errors"] as? [[String: Any]], !errors.isEmpty {
            let messages = errors.compactMap { $0["message"] as? String }.joined(separator: "; ")
            throw An5Error.driver("Weaviate graphql error: \(messages)")
        }
        guard let data = doc["data"] as? [String: Any],
              let get = data["Get"] as? [String: Any],
              let list = get[collection] as? [[String: Any]] else {
            return []
        }
        return list.map { el in
            let add = el["_additional"] as? [String: Any]
            let id = Self.readId(add?["id"])
            let distance = Self.readDouble(add?["distance"]) ?? 0.0
            var props: [String: String] = [:]
            for (key, value) in el where key != "_additional" {
                if let s = Self.scalarString(value) { props[key] = s }
            }
            return VectorSearchHit(
                id: id,
                distance: distance,
                metadata: props.isEmpty ? nil : props
            )
        }
    }

    func weaviateDelete(_ ids: [String]) throws -> Int {
        let col = Self.pathSegment(collection)
        for id in ids {
            _ = try sendJSON(method: "DELETE", path: "/v1/objects/\(col)/\(Self.pathSegment(id))")
        }
        return ids.count
    }
}
