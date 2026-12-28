import Foundation

/// Chroma connection defaults and v2 REST wire implementation.
enum ChromaVectorProvider {
    static let descriptor = VectorProviderDescriptor(
        scheme: "http",
        endpoint: "localhost:8000",
        collection: "an5"
    )
}

extension HttpVectorStoreClient {
    private func chromaBasePath() -> String {
        "/api/v2/tenants/\(Self.pathSegment(tenant))/databases/\(Self.pathSegment(database))/collections"
    }

    private func resolveChromaId(_ name: String) throws -> String {
        if let cached = chromaIds[name] { return cached }
        let base = chromaBasePath()
        if let existing = try? sendJSON(method: "GET", path: "\(base)/\(Self.pathSegment(name))"),
           let id = existing["id"] as? String, !id.isEmpty {
            chromaIds[name] = id
            return id
        }
        let created = try sendJSON(method: "POST", path: base, payload: ["name": name, "get_or_create": true])
        let id = (created["id"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? name
        chromaIds[name] = id
        return id
    }

    func chromaHealth() throws -> Bool {
        _ = try sendJSON(method: "GET", path: "/api/v2/heartbeat")
        return true
    }

    func chromaListVectorCollections() throws -> [String] {
        let raw = try sendAnyJSON(method: "GET", path: chromaBasePath())
        let items: [Any]
        if let arr = raw as? [Any] {
            items = arr
        } else if let obj = raw as? [String: Any], let arr = obj["collections"] as? [Any] {
            items = arr
        } else {
            items = []
        }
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

    func chromaUpsert(_ vectors: [VectorRecord]) throws -> Int {
        let cid = try resolveChromaId(collection)
        let ids = vectors.map(\.id)
        let embeddings = vectors.map(\.vector)
        let metadatas: [[String: Any]] = vectors.map { $0.metadata ?? [:] }
        _ = try sendJSON(
            method: "POST",
            path: "\(chromaBasePath())/\(Self.pathSegment(cid))/upsert",
            payload: ["ids": ids, "embeddings": embeddings, "metadatas": metadatas]
        )
        return vectors.count
    }

    func chromaSearch(_ vector: [Double], k: Int) throws -> [VectorSearchHit] {
        let cid = try resolveChromaId(collection)
        let doc = try sendJSON(
            method: "POST",
            path: "\(chromaBasePath())/\(Self.pathSegment(cid))/query",
            payload: ["query_embeddings": [vector], "n_results": k, "include": ["distances", "metadatas"]]
        )
        guard let idsRows = doc["ids"] as? [[Any]], let ids = idsRows.first else { return [] }
        let dists = (doc["distances"] as? [[Any]])?.first ?? []
        let metas = (doc["metadatas"] as? [[Any]])?.first ?? []
        var hits: [VectorSearchHit] = []
        hits.reserveCapacity(ids.count)
        for i in 0..<ids.count {
            let id = Self.readId(ids[i])
            let dist = i < dists.count ? (Self.readDouble(dists[i]) ?? 0.0) : 0.0
            let meta = i < metas.count ? Self.stringMap(from: metas[i]) : nil
            hits.append(VectorSearchHit(id: id, distance: dist, metadata: meta))
        }
        return hits
    }

    func chromaDelete(_ ids: [String]) throws -> Int {
        let cid = try resolveChromaId(collection)
        _ = try sendJSON(
            method: "POST",
            path: "\(chromaBasePath())/\(Self.pathSegment(cid))/delete",
            payload: ["ids": ids]
        )
        return ids.count
    }
}
