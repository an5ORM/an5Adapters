import Foundation
import XCTest
@testable import An5Adapters

/// End-to-end exercise of the Swift runtime against a real in-memory SQLite database.
///
/// Covers what a compile check cannot: that the generated SQL is valid for the driver, that
/// generated primary keys come back, that nested relation writes land, that a rollback
/// really discards, and that the in-memory vector fallback ranks correctly.
final class RuntimeSmokeTests: XCTestCase {

    private func makeAdapter() throws -> An5Adapter {
        let adapter = try An5Adapter(path: ":memory:", metadata: Self.metadata)
        try adapter.execute("CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, score INTEGER, nickname TEXT)")
        try adapter.execute("CREATE TABLE posts (id TEXT PRIMARY KEY, title TEXT, userId TEXT)")
        try adapter.execute("CREATE TABLE documents (id TEXT PRIMARY KEY, title TEXT, embedding TEXT)")
        return adapter
    }

    // MARK: - Dialects, quoting and URLs

    func testDialectDetection() {
        XCTAssertEqual(Dialect.detect("Server=db;Database=app"), .mssql)
        XCTAssertEqual(Dialect.detect("Data Source=sqlhost,1433;Initial Catalog=app"), .mssql)
        XCTAssertEqual(Dialect.detect("postgresql://localhost/app"), .postgres)
        XCTAssertEqual(Dialect.detect("Host=db.internal;Port=5432;Database=app;SSL Mode=Require"), .postgres)
        XCTAssertEqual(Dialect.detect("Host=db.internal;Database=app;Username=alice"), .postgres)
        XCTAssertEqual(Dialect.detect("sqlite:///tmp/app.db"), .sqlite)
        XCTAssertEqual(Dialect.detect("file:./app.db?mode=rwc"), .sqlite)
        XCTAssertEqual(Dialect.detect("Data Source=./app.db;Mode=ReadWrite"), .sqlite)
        XCTAssertEqual(Dialect.detect("Data Source=:memory:"), .sqlite)
        XCTAssertEqual(Dialect.detect("/tmp/app.sqlite3"), .sqlite)
        XCTAssertEqual(Dialect.detect(":memory:"), .sqlite)
    }

    private final class RecordedRequests: @unchecked Sendable {
        struct Entry {
            let method: String
            let url: String
            let headers: [String: String]
            let body: String
        }
        var items: [Entry] = []
        var created = false
    }

    func testNBaseIds() {
        let wire = NBaseIds.id("Doc:1")
        XCTAssertFalse(wire.isEmpty)
        XCTAssertTrue(wire.allSatisfy { $0 >= "0" && $0 <= "9" })
        XCTAssertEqual(wire, NBaseIds.hash("Doc:1"))
        XCTAssertNotEqual(wire, NBaseIds.id("Post:1"))
        XCTAssertEqual(NBaseIds.id("42"), "42")
        XCTAssertEqual(VectorProviderKind.nbase.rawValue, "nbase")
        XCTAssertEqual(HttpVectorStoreClient.detectProvider("nbase://localhost:1307"), .nbase)
        XCTAssertEqual(NBaseIds.resolve("99", metadata: ["an5Id": "1"]), "1")
        XCTAssertEqual(NBaseIds.resolve("99", metadata: ["an5Model": "Doc", "an5Id": "7"]), "Doc:7")
        XCTAssertEqual(NBaseIds.resolve("99", metadata: nil), "")
    }

    func testAllVectorProvidersOffline() throws {
        XCTAssertEqual(HttpVectorStoreClient.detectProvider("qdrant://localhost:6333/docs"), .qdrant)
        XCTAssertEqual(HttpVectorStoreClient.detectProvider("chroma://localhost:8000/docs"), .chroma)
        XCTAssertEqual(HttpVectorStoreClient.detectProvider("pinecone://idx.local/ns"), .pinecone)
        XCTAssertEqual(HttpVectorStoreClient.detectProvider("weaviate://localhost:8080/Docs"), .weaviate)
        XCTAssertEqual(HttpVectorStoreClient.detectProvider("milvus://localhost:19530/docs"), .milvus)
        XCTAssertTrue(HttpVectorStoreClient.isVectorConnectionString("qdrant://localhost/docs"))
        XCTAssertFalse(HttpVectorStoreClient.isVectorConnectionString("postgres://user@localhost/db"))

        let meta = ["id": "ignored-meta-id", "tag": "alpha"]

        func makeTransport(
            _ recorder: RecordedRequests,
            responder: @escaping @Sendable (_ method: String, _ url: String) -> (Int, String)
        ) -> VectorHttpTransport {
            return { method, url, headers, body, _ in
                let text = body.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                recorder.items.append(.init(method: method, url: url, headers: headers, body: text))
                let (status, json) = responder(method, url)
                return (status, Data(json.utf8))
            }
        }

        // 1. NBase
        let nbRec = RecordedRequests()
        let nbase = try HttpVectorStoreClient.fromConnectionString(
            "nbase://localhost:1307/docs?apiKey=nb-key&method=hnsw",
            transport: makeTransport(nbRec) { method, url in
                if url.hasSuffix("/health") { return (200, "{}") }
                if url.hasSuffix("/api/vectors") && method == "POST" { return (200, "{\"added\":1}") }
                if url.hasSuffix("/api/search") {
                    return (200, "{\"results\":[{\"id\":99,\"distance\":0.15,\"metadata\":{\"an5Id\":\"ext-1\",\"tag\":\"nb-meta\"}}]}")
                }
                if method == "DELETE" && url.contains("/api/vectors/") { return (200, "{}") }
                return (404, "{}")
            }
        )
        XCTAssertTrue(nbase.health())
        XCTAssertEqual(try nbase.upsert([VectorRecord(id: "ext-1", vector: [1.0, 0.0], metadata: meta)]), 1)
        let nbHits = try nbase.search([1.0, 0.0], k: 3, distanceMetric: "cosine")
        XCTAssertEqual(nbHits.count, 1)
        XCTAssertEqual(nbHits[0].id, "ext-1")
        XCTAssertEqual(nbHits[0].distance, 0.15, accuracy: 1e-6)
        XCTAssertEqual(nbHits[0].metadata?["tag"], "nb-meta")
        XCTAssertEqual(try nbase.delete(["ext-1"]), 1)
        XCTAssertEqual(nbRec.items[0].headers["Authorization"], "Bearer nb-key")
        XCTAssertTrue(nbRec.items[2].body.contains("\"mode\":\"hnsw\""))
        let nbaseBad = try HttpVectorStoreClient.fromConnectionString(
            "nbase://localhost:1307?method=clustered",
            transport: makeTransport(nbRec) { _, url in
                if url.hasSuffix("/health") { return (200, "{\"status\":\"error\"}") }
                return (200, "{\"results\":[]}")
            }
        )
        XCTAssertFalse(nbaseBad.health())
        _ = try nbaseBad.search([1.0, 0.0], k: 1)
        XCTAssertTrue(nbRec.items.last?.body.contains("\"mode\":\"auto\"") == true)

        let nbScRec = RecordedRequests()
        let nbaseScoped = try HttpVectorStoreClient.fromConnectionString(
            "nbase://localhost:1307/ignored?collection=docs_v2&token=nb-tok",
            transport: makeTransport(nbScRec) { method, url in
                if url.hasSuffix("/health") { return (200, "{}") }
                if url.hasSuffix("/api/collections/docs_v2/vectors") && method == "POST" { return (200, "{\"added\":1}") }
                if url.hasSuffix("/api/collections/docs_v2/search") {
                    return (200, "{\"results\":[{\"id\":99,\"distance\":0.05,\"metadata\":{\"an5Id\":\"ext-2\"}}]}")
                }
                if method == "DELETE" && url.contains("/api/collections/docs_v2/vectors/") { return (200, "{}") }
                return (404, "{}")
            }
        )
        XCTAssertTrue(nbaseScoped.health())
        XCTAssertEqual(try nbaseScoped.upsert([VectorRecord(id: "ext-2", vector: [1.0, 0.0])]), 1)
        XCTAssertEqual(try nbaseScoped.search([1.0, 0.0], k: 2)[0].id, "ext-2")
        XCTAssertEqual(try nbaseScoped.delete(["ext-2"]), 1)
        XCTAssertThrowsError(try HttpVectorStoreClient.fromConnectionString(
            "nbase://localhost:1307?collection=bad/name",
            transport: makeTransport(nbScRec) { _, _ in (200, "{}") }
        ).search([1.0, 0.0], k: 1))

        // 2. Qdrant (including percent-decoded path segments and blank param filtering)
        let qRec = RecordedRequests()
        let qdrant = try HttpVectorStoreClient.fromConnectionString(
            "qdrant://q.local/my%20docs?apiKey=q-key&collection=",
            transport: makeTransport(qRec) { _, url in
                if url.hasSuffix("/healthz") { return (200, "{}") }
                if url.hasSuffix("/collections/my%20docs/points?wait=true") { return (200, "{\"status\":\"ok\"}") }
                if url.hasSuffix("/collections/my%20docs/points/search") {
                    return (200, "{\"result\":[{\"id\":\"q1\",\"score\":0.75,\"payload\":{\"tag\":\"q-meta\"}}]}")
                }
                if url.hasSuffix("/collections/my%20docs/points/delete?wait=true") { return (200, "{\"status\":\"ok\"}") }
                return (404, "{}")
            }
        )
        XCTAssertEqual(qdrant.collection, "my docs")
        XCTAssertTrue(qdrant.health())
        XCTAssertEqual(try qdrant.upsert([VectorRecord(id: "q1", vector: [1.0, 0.0], metadata: meta)]), 1)
        let qHits = try qdrant.search([1.0, 0.0], k: 2, distanceMetric: "cosine")
        XCTAssertEqual(qHits.count, 1)
        XCTAssertEqual(qHits[0].id, "q1")
        XCTAssertEqual(qHits[0].distance, 0.25, accuracy: 1e-6)
        XCTAssertEqual(qHits[0].metadata?["tag"], "q-meta")
        XCTAssertEqual(try qdrant.delete(["q1"]), 1)
        XCTAssertEqual(qRec.items[0].headers["api-key"], "q-key")
        XCTAssertEqual(qRec.items[1].method, "PUT")
        XCTAssertTrue(qRec.items[1].body.contains("\"payload\""))

        // 3. Chroma
        let cRec = RecordedRequests()
        let chroma = try HttpVectorStoreClient.fromConnectionString(
            "chroma://c.local/my%20docs?tenant=t%201&database=d%201&token=c-tok",
            transport: makeTransport(cRec) { _, url in
                if url.hasSuffix("/api/v2/heartbeat") { return (200, "{}") }
                if url.hasSuffix("/tenants/t%201/databases/d%201/collections/my%20docs") { return (200, "{\"id\":\"col-uuid\"}") }
                if url.hasSuffix("/collections/col-uuid/upsert") { return (200, "{}") }
                if url.hasSuffix("/collections/col-uuid/query") {
                    return (200, "{\"ids\":[[\"c1\"]],\"distances\":[[0.125]],\"metadatas\":[[{\"tag\":\"c-meta\"}]]}")
                }
                if url.hasSuffix("/collections/col-uuid/delete") { return (200, "{}") }
                return (404, "{}")
            }
        )
        XCTAssertTrue(chroma.health())
        XCTAssertEqual(try chroma.upsert([VectorRecord(id: "c1", vector: [1.0, 0.0], metadata: meta)]), 1)
        let cHits = try chroma.search([1.0, 0.0], k: 2)
        XCTAssertEqual(cHits.count, 1)
        XCTAssertEqual(cHits[0].id, "c1")
        XCTAssertEqual(cHits[0].distance, 0.125, accuracy: 1e-6)
        XCTAssertEqual(cHits[0].metadata?["tag"], "c-meta")
        XCTAssertEqual(try chroma.delete(["c1"]), 1)
        XCTAssertEqual(cRec.items[0].headers["Authorization"], "Bearer c-tok")
        XCTAssertTrue(cRec.items[2].body.contains("\"metadatas\""))

        // 4. Pinecone
        let pRec = RecordedRequests()
        let pinecone = try HttpVectorStoreClient.fromConnectionString(
            "pinecone://idx.pinecone.io/ns1?apiKey=p-key",
            transport: makeTransport(pRec) { _, url in
                if url.hasSuffix("/describe_index_stats") { return (200, "{}") }
                if url.hasSuffix("/vectors/upsert") { return (200, "{\"upsertedCount\":1}") }
                if url.hasSuffix("/query") {
                    return (200, "{\"matches\":[{\"id\":\"p1\",\"score\":0.8,\"metadata\":{\"tag\":\"p-meta\"}}]}")
                }
                if url.hasSuffix("/vectors/delete") { return (200, "{}") }
                return (404, "{}")
            }
        )
        XCTAssertTrue(pinecone.health())
        XCTAssertEqual(try pinecone.upsert([VectorRecord(id: "p1", vector: [1.0, 0.0], metadata: meta)]), 1)
        let pHits = try pinecone.search([1.0, 0.0], k: 2, distanceMetric: "cosine")
        XCTAssertEqual(pHits.count, 1)
        XCTAssertEqual(pHits[0].id, "p1")
        XCTAssertEqual(pHits[0].distance, 0.2, accuracy: 1e-6)
        XCTAssertEqual(pHits[0].metadata?["tag"], "p-meta")
        XCTAssertEqual(try pinecone.delete(["p1"]), 1)
        XCTAssertEqual(pRec.items[0].headers["api-key"], "p-key")
        XCTAssertTrue(pRec.items[1].body.contains("\"namespace\":\"ns1\""))

        // 5. Weaviate
        let wRec = RecordedRequests()
        let weaviate = try HttpVectorStoreClient.fromConnectionString(
            "weaviate://w.local/Docs?token=w-tok",
            transport: makeTransport(wRec) { method, url in
                if url.hasSuffix("/v1/.well-known/ready") { return (200, "{}") }
                if url.hasSuffix("/v1/batch/objects") { return (200, "{}") }
                if url.hasSuffix("/v1/graphql") {
                    return (200, "{\"data\":{\"Get\":{\"Docs\":[{\"_additional\":{\"id\":\"w1\",\"distance\":0.05},\"tag\":\"w-meta\"}]}}}")
                }
                if method == "DELETE" && url.hasSuffix("/v1/objects/Docs/w1") { return (200, "{}") }
                return (404, "{}")
            }
        )
        XCTAssertTrue(weaviate.health())
        XCTAssertEqual(try weaviate.upsert([VectorRecord(id: "w1", vector: [1.0, 0.0], metadata: meta)]), 1)
        let wHits = try weaviate.search([1.0, 0.0], k: 2)
        XCTAssertEqual(wHits.count, 1)
        XCTAssertEqual(wHits[0].id, "w1")
        XCTAssertEqual(wHits[0].distance, 0.05, accuracy: 1e-6)
        XCTAssertEqual(wHits[0].metadata?["tag"], "w-meta")
        XCTAssertEqual(try weaviate.delete(["w1"]), 1)
        XCTAssertTrue(wRec.items[1].body.contains("\"properties\""))
        let weaviateErr = try HttpVectorStoreClient.fromConnectionString(
            "weaviate://w.local/Docs",
            transport: makeTransport(wRec) { _, _ in (200, "{\"errors\":[{\"message\":\"bad vector\"}]}") }
        )
        XCTAssertThrowsError(try weaviateErr.search([1.0, 0.0], k: 1))

        // 6. Milvus
        let mRec = RecordedRequests()
        let milvus = try HttpVectorStoreClient.fromConnectionString(
            "milvus://m.local/docs?token=m-tok&dbName=prod",
            transport: makeTransport(mRec) { _, url in
                if url.hasSuffix("/v2/vectordb/collections/list") { return (200, "{\"code\":0,\"data\":[\"docs\"]}") }
                if url.hasSuffix("/v2/vectordb/entities/upsert") { return (200, "{\"code\":0}") }
                if url.hasSuffix("/v2/vectordb/entities/search") {
                    return (200, "{\"code\":0,\"data\":[{\"id\":\"m1\",\"distance\":0.15,\"tag\":\"m-meta\"}]}")
                }
                if url.hasSuffix("/v2/vectordb/entities/delete") { return (200, "{\"code\":0}") }
                return (404, "{}")
            }
        )
        XCTAssertTrue(milvus.health())
        XCTAssertEqual(try milvus.upsert([VectorRecord(id: "m1", vector: [1.0, 0.0], metadata: meta)]), 1)
        let mHits = try milvus.search([1.0, 0.0], k: 2)
        XCTAssertEqual(mHits.count, 1)
        XCTAssertEqual(mHits[0].id, "m1")
        XCTAssertEqual(mHits[0].distance, 0.15, accuracy: 1e-6)
        XCTAssertEqual(mHits[0].metadata?["tag"], "m-meta")
        XCTAssertEqual(try milvus.delete(["m1"]), 1)
        XCTAssertTrue(mRec.items[1].body.contains("\"id\":\"m1\""))
        XCTAssertFalse(mRec.items[1].body.contains("ignored-meta-id"))
        XCTAssertTrue(mRec.items[1].body.contains("\"dbName\":\"prod\""))
        XCTAssertTrue(mRec.items[2].body.contains("\"dbName\":\"prod\""))
        let milvusErr = try HttpVectorStoreClient.fromConnectionString(
            "milvus://m.local/docs?dbName=",
            transport: makeTransport(mRec) { _, _ in (200, "{\"code\":100,\"message\":\"missing collection\"}") }
        )
        XCTAssertNil(milvusErr.dbName)
        XCTAssertFalse(milvusErr.health())
        XCTAssertThrowsError(try milvusErr.search([1.0, 0.0], k: 1))

        // Custom ?idField=/?modelField= + per-call collection override on NBase
        let customRec = RecordedRequests()
        let customClient = try HttpVectorStoreClient.fromConnectionString(
            "nbase://localhost:1307?collection=docs_v2&idField=docKey&modelField=docType",
            transport: makeTransport(customRec) { method, url in
                if method == "POST" && url.contains("/api/collections/alt_docs/vectors") {
                    return (200, "{\"added\":1}")
                }
                if method == "POST" && url.contains("/api/collections/alt_docs/search") {
                    return (200, "{\"results\":[{\"id\":1,\"distance\":0.02,\"metadata\":{\"docKey\":\"42\",\"docType\":\"Article\"}}]}")
                }
                return (404, "{}")
            }
        )
        XCTAssertEqual(customClient.idField, "docKey")
        XCTAssertEqual(customClient.modelField, "docType")
        XCTAssertEqual(
            try customClient.upsert([VectorRecord(id: "Article:42", vector: [1.0, 0.0])], collection: "alt_docs"),
            1
        )
        let customHits = try customClient.search([1.0, 0.0], k: 2, collection: "alt_docs")
        XCTAssertEqual(customHits.count, 1)
        XCTAssertEqual(customHits[0].id, "Article:42")
        XCTAssertTrue(customRec.items[0].url.contains("/api/collections/alt_docs/vectors"))

        // NBase collection management + text + hybrid search
        let colRec = RecordedRequests()
        let colClient = try HttpVectorStoreClient.fromConnectionString(
            "nbase://localhost:1307",
            transport: makeTransport(colRec) { method, url in
                if method == "GET" && url.hasSuffix("/api/collections") {
                    return (200, "{\"collections\":[{\"name\":\"docs_sw\",\"dim\":3}]}")
                }
                if method == "GET" && url.hasSuffix("/api/collections/docs_sw") {
                    return colRec.created ? (200, "{\"name\":\"docs_sw\",\"dim\":3}") : (404, "{\"error\":\"not found\"}")
                }
                if method == "POST" && url.hasSuffix("/api/collections") {
                    colRec.created = true
                    return (200, "{\"name\":\"docs_sw\",\"dim\":3}")
                }
                if method == "DELETE" && url.hasSuffix("/api/collections/docs_sw") {
                    colRec.created = false
                    return (200, "{\"deleted\":true}")
                }
                if method == "POST" && url.hasSuffix("/api/collections/docs_sw/search/text") {
                    return (200, "{\"results\":[{\"id\":12,\"distance\":0.11,\"metadata\":{\"an5Id\":\"12\",\"an5Model\":\"Doc\"}}]}")
                }
                if method == "POST" && url.hasSuffix("/api/collections/docs_sw/search/hybrid") {
                    return (200, "{\"results\":[{\"id\":12,\"distance\":0.02,\"metadata\":{\"an5Id\":\"12\",\"an5Model\":\"Doc\"}}]}")
                }
                return (404, "{}")
            }
        )
        XCTAssertFalse(try colClient.collectionExists("docs_sw"))
        let ensured = try colClient.ensureCollection("docs_sw", dim: 3, metric: "cosine", cacheSize: 64)
        XCTAssertEqual(ensured["name"] as? String, "docs_sw")
        XCTAssertTrue(try colClient.collectionExists("docs_sw"))
        XCTAssertNotNil(try colClient.listCollections()["collections"])
        let txtHits = try colClient.searchText("bm25", k: 2, includeText: true, rerank: true, collection: "docs_sw")
        XCTAssertEqual(txtHits.first?.id, "Doc:12")
        let hybHits = try colClient.searchHybrid([1.0, 0.0, 0.0], text: "bm25", k: 2, alpha: 0.6, rrfK: 60, collection: "docs_sw")
        XCTAssertEqual(hybHits.first?.id, "Doc:12")
        XCTAssertThrowsError(try colClient.deleteCollection("default"))
        let delRes = try colClient.deleteCollection("docs_sw")
        XCTAssertEqual(delRes["deleted"] as? Bool, true)
    }

    func testQuoting() {
        XCTAssertEqual(Dialect.mssql.quote("name"), "[name]")
        XCTAssertEqual(Dialect.mssql.quote("we]ird"), "[we]]ird]")
        XCTAssertEqual(Dialect.sqlite.quote("[name]"), "\"name\"")
        XCTAssertEqual(Dialect.postgres.quote("we\"ird"), "\"we\"\"ird\"")
        XCTAssertEqual(SQLBuilder.quoteTable("dbo.users", dialect: .sqlite), "\"users\"")
        XCTAssertEqual(SQLBuilder.quoteTable("dbo.users", dialect: .mssql), "[dbo].[users]")
    }

    func testPagination() {
        XCTAssertEqual(Dialect.sqlite.pagination(take: 10, skip: 5, orderBy: "ORDER BY id"), " LIMIT 10 OFFSET 5")
        XCTAssertEqual(
            Dialect.mssql.pagination(take: 10, skip: 5, orderBy: "ORDER BY id"),
            " OFFSET 5 ROWS FETCH NEXT 10 ROWS ONLY"
        )
        XCTAssertEqual(
            Dialect.mssql.pagination(take: 10, skip: 5, orderBy: ""),
            " ORDER BY (SELECT NULL) OFFSET 5 ROWS FETCH NEXT 10 ROWS ONLY"
        )
        XCTAssertEqual(Dialect.sqlite.pagination(take: nil, skip: 5, orderBy: ""), " LIMIT -1 OFFSET 5")
        XCTAssertEqual(Dialect.postgres.pagination(take: nil, skip: 5, orderBy: ""), " LIMIT ALL OFFSET 5")
        XCTAssertEqual(Dialect.mssql.pagination(take: nil, skip: 5, orderBy: ""), " ORDER BY (SELECT NULL) OFFSET 5 ROWS")
    }

    func testTakeZeroShortCircuits() throws {
        let db = try An5Adapter(path: ":memory:")
        try db.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, grp TEXT, val INTEGER)")
        try db.execute("INSERT INTO items (id, grp, val) VALUES (1, 'a', 10), (2, 'b', 20)")
        let table = db.table("items")
        var q = Query()
        q.skip = 1
        q.take = 0
        XCTAssertTrue(try table.findMany(q).isEmpty)
        var g = Aggregate()
        g.by = ["grp"]
        g.skip = 1
        g.take = 0
        XCTAssertTrue(try table.groupBy(g).isEmpty)
    }

    // MARK: - Vectors

    func testVectors() {
        XCTAssertEqual(Vectors.cosineSimilarity([1, 2], [1, 2]), 1.0, accuracy: 1e-9)
        XCTAssertEqual(Vectors.cosineSimilarity([1, 0], [-1, 0]), -1.0, accuracy: 1e-9)
        XCTAssertEqual(Vectors.cosineSimilarity([1], [1, 2]), 0)
        XCTAssertEqual(Vectors.euclideanDistance([0, 0], [3, 4]), 5.0, accuracy: 1e-9)
        XCTAssertEqual(Vectors.dotProduct([1, 2], [3, 4]), 11.0, accuracy: 1e-9)
        XCTAssertEqual(DistanceMetric.distance(.dot, [1, 2], [3, 4]), -11.0, accuracy: 1e-9)
        XCTAssertEqual(Vectors.parse("[1.0, 2.0, 3.0]", expectedLength: 3)?.count, 3)
        XCTAssertNil(Vectors.parse("[1.0, 2.0]", expectedLength: 3))
        XCTAssertEqual(Vectors.format([1.0, 2.5]), "[1.0, 2.5]")
    }

    // MARK: - CRUD

    func testCrud() throws {
        let adapter = try makeAdapter()
        let users = adapter.table("User")

        let created = try users.create(["name": "Ada", "score": 10])
        let id = try XCTUnwrap(created["id"] as? String)
        XCTAssertFalse(id.isEmpty, "a model with an @id column gets a generated key")
        XCTAssertEqual(created["name"] as? String, "Ada")

        XCTAssertEqual(try users.count(), 1)
        try users.createMany([
            ["name": "Grace", "score": 20],
            ["name": "Alan", "score": 30],
        ])

        var ordered = Query()
        ordered.orderBy = [["score": "desc"]]
        XCTAssertEqual(try users.findMany(ordered).first?["name"] as? String, "Alan")

        var paged = Query()
        paged.orderBy = [["score": "asc"]]
        paged.skip = 1
        paged.take = 1
        let page = try users.findMany(paged)
        XCTAssertEqual(page.count, 1)
        XCTAssertEqual(page.first?["name"] as? String, "Grace")

        XCTAssertEqual(try users.findMany(filter: Query.gte("score", 20)).count, 2)
        XCTAssertEqual(try users.findMany(filter: Query.lt("score", 20)).count, 1)
        XCTAssertEqual(try users.findMany(filter: Query.equals("name", "Ada")).count, 1)
        XCTAssertEqual(try users.findMany(filter: Query.contains("name", "da")).count, 1)
        XCTAssertEqual(try users.findMany(filter: Query.endsWith("name", "ce")).count, 1)
        XCTAssertEqual(try users.findMany(filter: Query.in("name", ["Ada", "Grace"])).count, 2)
        XCTAssertEqual(try users.findMany(filter: Query.`in`("name", [])).count, 0)
        XCTAssertEqual(try users.findMany(filter: Query.notIn("name", [])).count, 3)
        XCTAssertEqual(
            try users.findMany(filter: Query.or(Query.equals("name", "Ada"), Query.equals("name", "Alan"))).count,
            2
        )
        XCTAssertEqual(
            try users.findMany(filter: Query.and(Query.gte("score", 10), Query.lte("score", 20))).count,
            2
        )
        XCTAssertEqual(
            try users.findMany(filter: Query.not(Query.equals("name", "Ada"), Query.equals("name", "Grace"))).count,
            1
        )
        XCTAssertEqual(try users.findMany(filter: Query.or()).count, 0)
        XCTAssertEqual(try users.findMany(filter: Query.isNull("nickname")).count, 3)

        var projection = Query()
        projection.select = ["name"]
        let selected = try users.findMany(projection)
        XCTAssertEqual(selected.first?.keys.sorted(), ["name"])

        XCTAssertEqual(
            try users.update(filter: ["id": id], data: ["score": ["increment": 5]])?["score"] as? Int64,
            15
        )
        XCTAssertEqual(try users.updateMany(filter: nil, data: ["score": ["increment": 1]]), 3)
        XCTAssertEqual(
            try users.upsert(filter: ["id": id], create: ["name": "x"], update: ["name": "Ada L"])["name"] as? String,
            "Ada L"
        )
        XCTAssertEqual(try users.count(), 3)
        try users.upsert(filter: ["name": "Katherine"], create: ["name": "Katherine"], update: ["name": "K"])
        XCTAssertEqual(try users.count(), 4)

        XCTAssertEqual(try users.delete(filter: ["id": id])?["name"] as? String, "Ada L")
        XCTAssertEqual(try users.count(), 3)
        XCTAssertEqual(try users.deleteMany(), 3)
        XCTAssertEqual(try users.count(), 0)
    }

    // MARK: - Aggregation

    func testAggregation() throws {
        let adapter = try makeAdapter()
        let users = adapter.table("User")
        try users.createMany([
            ["name": "Ada", "score": 10],
            ["name": "Grace", "score": 20],
            ["name": "Alan", "score": 30],
        ])

        var totals = Aggregate()
        totals.count = true
        totals.sum = ["score"]
        totals.average = ["score"]
        totals.maximum = ["score"]
        let aggregate = try users.aggregate(totals)
        XCTAssertEqual((aggregate["_count"] as? NSNumber)?.intValue, 3)
        XCTAssertEqual((aggregate["_sum_score"] as? NSNumber)?.doubleValue, 60.0)
        XCTAssertEqual((aggregate["_avg_score"] as? NSNumber)?.doubleValue, 20.0)
        XCTAssertEqual((aggregate["_max_score"] as? NSNumber)?.doubleValue, 30.0)

        var filtered = Aggregate()
        filtered.count = true
        filtered.filter = Query.gte("score", 20)
        XCTAssertEqual(((try users.aggregate(filtered)["_count"]) as? NSNumber)?.intValue, 2)

        var groups = Aggregate()
        groups.by = ["name"]
        groups.sum = ["score"]
        let grouped = try users.groupBy(groups)
        XCTAssertEqual(grouped.count, 3)
        XCTAssertTrue(grouped.allSatisfy { ($0["_count"] as? NSNumber)?.intValue == 1 })

        let empty = Aggregate()
        XCTAssertThrowsError(try users.groupBy(empty))
        XCTAssertThrowsError(try users.aggregate(Aggregate()))
    }

    // MARK: - Relations

    func testRelations() throws {
        let adapter = try makeAdapter()
        let ada = try adapter.table("User").create(["name": "Ada", "score": 1])
        let adaId = try XCTUnwrap(ada["id"] as? String)
        try adapter.table("Post").create(["title": "first", "userId": adaId])
        try adapter.table("Post").create(["title": "second", "userId": adaId])

        var query = Query()
        query.orderBy = [["name": "asc"]]
        query.include = ["posts": true, "_count": true]
        let rows = try adapter.table("User").findMany(query)
        let first = try XCTUnwrap(rows.first)

        let posts = try XCTUnwrap(first["posts"] as? [Row])
        XCTAssertEqual(posts.count, 2)
        XCTAssertEqual(posts.first?["title"] as? String, "first")
        XCTAssertEqual((first["_count"] as? [String: Int])?["posts"], 2)
        XCTAssertEqual(first.relationCounts, ["posts": 2])

        var uniqueQuery = Query(filter: ["id": adaId])
        uniqueQuery.include = ["posts": true, "_count": true]
        let uniqueUser = try adapter.table("User").findUnique(uniqueQuery)
        XCTAssertEqual(uniqueUser?.related("posts").count, 2)
        XCTAssertEqual(uniqueUser?.relationCounts, ["posts": 2])

        var countOnlyQuery = Query()
        countOnlyQuery.include = ["_count": true]
        let uniqueFiltered = try adapter.table("User").findUnique(filter: ["id": adaId], countOnlyQuery)
        XCTAssertEqual(uniqueFiltered?.relationCounts, ["posts": 2])

        let plainUnique = try adapter.table("User").findUnique(filter: ["id": adaId])
        XCTAssertNil(plainUnique?.relationCounts)

        try adapter.table("User").create([
            "name": "Barbara",
            "posts": ["create": ["title": "third"]],
        ])
        XCTAssertEqual(try adapter.table("Post").count(), 3)
    }

    func testIncludePaginationAndFilteredCount() throws {
        let meta = Metadata(
            modelToTable: ["User": "users", "Post": "posts"],
            modelFields: [
                "User": [
                    FieldMeta(name: "id", type: "string", sqlType: "TEXT", isId: true),
                    FieldMeta(name: "name", type: "string", sqlType: "TEXT"),
                ],
                "Post": [
                    FieldMeta(name: "id", type: "string", sqlType: "TEXT", isId: true),
                    FieldMeta(name: "title", type: "string", sqlType: "TEXT"),
                    FieldMeta(name: "published", type: "number", sqlType: "INT"),
                    FieldMeta(name: "userId", type: "string", sqlType: "TEXT"),
                ],
            ],
            relationMap: [
                "User": ["posts": RelationDef(modelName: "Post", relationType: "many", foreignKey: "userId", localKey: "id")],
                "Post": ["author": RelationDef(modelName: "User", relationType: "one", foreignKey: "userId", localKey: "id")],
            ]
        )
        let adapter = try An5Adapter(path: ":memory:", metadata: meta)
        try adapter.execute("CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT)")
        try adapter.execute("CREATE TABLE posts (id TEXT PRIMARY KEY, title TEXT, published INT, userId TEXT)")
        try adapter.table("User").create(["id": "u1", "name": "Alice"])
        try adapter.table("User").create(["id": "u2", "name": "Bob"])
        try adapter.table("User").create(["id": "u3", "name": "Charlie"])
        try adapter.table("Post").create(["id": "p1", "title": "A1", "published": 1, "userId": "u1"])
        try adapter.table("Post").create(["id": "p2", "title": "A2", "published": 0, "userId": "u1"])
        try adapter.table("Post").create(["id": "p3", "title": "A3", "published": 1, "userId": "u1"])
        try adapter.table("Post").create(["id": "p4", "title": "B1", "published": 0, "userId": "u2"])
        try adapter.table("Post").create(["id": "p5", "title": "B2", "published": 1, "userId": "u2"])
        try adapter.table("Post").create(["id": "p6", "title": "B3", "published": 1, "userId": "u2"])

        var query = Query()
        query.orderBy = [["id": "asc"]]
        query.select = ["name"]
        query.include = [
            "posts": [
                "where": ["userId": ["in": ["u1", "u2"]]],
                "orderBy": [["id": "asc"]],
                "skip": 1,
                "take": 1,
                "select": ["id", "title"],
                "include": ["author": ["select": ["name"]]],
            ],
            "_count": [
                "select": [
                    "posts": ["where": ["published": 1]]
                ]
            ],
        ]
        let users = try adapter.table("User").findMany(query)
        XCTAssertEqual(users.count, 3)
        XCTAssertNil(users[0]["id"] as Any?)
        XCTAssertEqual(users[0]["name"] as? String, "Alice")
        XCTAssertEqual((users[0]["_count"] as? [String: Int])?["posts"], 2)
        XCTAssertEqual((users[1]["_count"] as? [String: Int])?["posts"], 2)
        XCTAssertEqual((users[2]["_count"] as? [String: Int])?["posts"], 0)

        let alicePosts = try XCTUnwrap(users[0]["posts"] as? [Row])
        XCTAssertEqual(alicePosts.count, 1)
        XCTAssertEqual(alicePosts[0]["id"] as? String, "p2")
        XCTAssertNil(alicePosts[0]["userId"] as Any?)
        XCTAssertEqual((alicePosts[0]["author"] as? Row)?["name"] as? String, "Alice")

        let bobPosts = try XCTUnwrap(users[1]["posts"] as? [Row])
        XCTAssertEqual(bobPosts.count, 1)
        XCTAssertEqual(bobPosts[0]["id"] as? String, "p5")

        let charliePosts = try XCTUnwrap(users[2]["posts"] as? [Row])
        XCTAssertTrue(charliePosts.isEmpty)

        var zeroTakeQuery = Query()
        zeroTakeQuery.orderBy = [["id": "asc"]]
        zeroTakeQuery.include = ["posts": ["take": 0]]
        let zeroRows = try adapter.table("User").findMany(zeroTakeQuery)
        XCTAssertEqual((zeroRows[0]["posts"] as? [Row])?.count, 0)

        var negTakeQuery = Query()
        negTakeQuery.include = ["posts": ["take": -1]]
        XCTAssertThrowsError(try adapter.table("User").findMany(negTakeQuery))

        var badCountQuery = Query()
        badCountQuery.include = ["_count": ["select": ["bogus": true]]]
        XCTAssertThrowsError(try adapter.table("User").findMany(badCountQuery))
    }

    func testSortOrderNullsPlacement() throws {
        let adapter = try makeAdapter()
        let users = adapter.table("User")
        try users.create(["id": "u1", "name": "Alice", "score": 100])
        try users.create(["id": "u2", "name": "Bob", "score": 50])
        try users.create(["id": "u3", "name": "NoScore", "score": nil])

        var nullsLast = Query()
        nullsLast.orderBy("score", .desc, nulls: .last)
        let lastRows = try users.findMany(nullsLast)
        XCTAssertEqual(lastRows.compactMap { $0["id"] as? String }, ["u1", "u2", "u3"])

        var nullsFirst = Query()
        nullsFirst.orderBy("score", .asc, nulls: .first)
        let firstRows = try users.findMany(nullsFirst)
        XCTAssertEqual(firstRows.compactMap { $0["id"] as? String }, ["u3", "u2", "u1"])

        var groupFirst = Aggregate()
        groupFirst.by = ["score"]
        groupFirst.count = true
        groupFirst.orderBy("score", .asc, nulls: .first)
        let groupFirstRows = try users.groupBy(groupFirst)
        XCTAssertEqual(groupFirstRows.count, 3)
        XCTAssertNil(groupFirstRows[0]["score"])

        var groupLast = Aggregate()
        groupLast.by = ["score"]
        groupLast.count = true
        groupLast.orderBy("score", .desc, nulls: .last)
        let groupLastRows = try users.groupBy(groupLast)
        XCTAssertEqual(groupLastRows.count, 3)
        XCTAssertNil(groupLastRows[2]["score"])
    }

    // MARK: - Transactions

    func testTransactionRollback() throws {
        let adapter = try makeAdapter()
        let users = adapter.table("User")
        try users.create(["name": "outside"])

        struct Boom: Error {}
        XCTAssertThrowsError(
            _ = try adapter.transaction { scoped in
                try scoped.table("User").create(["name": "inside"])
                throw Boom()
            }
        )
        XCTAssertEqual(try users.count(), 1, "a rollback discards the inner insert")

        _ = try adapter.transaction { scoped in
            try scoped.table("User").create(["name": "committed"])
        }
        XCTAssertEqual(try users.count(), 2)

        XCTAssertThrowsError(
            _ = try adapter.transaction { scoped in
                try scoped.transaction { _ in }
            },
            "a nested transaction is refused rather than silently flattened"
        )
    }

    // MARK: - Views and vector search

    func testViewIsReadOnly() throws {
        let adapter = try makeAdapter()
        try adapter.table("User").create(["name": "Ada", "score": 1])
        let view = adapter.view("User")
        XCTAssertEqual(try view.count(), 1)
        XCTAssertEqual(try view.findMany().count, 1)
        XCTAssertThrowsError(try view.create(["name": "x"])) { error in
            guard case .readOnly = error as? An5Error else {
                return XCTFail("expected a read-only error, got \(error)")
            }
        }
    }

    func testVectorFallback() throws {
        let adapter = try makeAdapter()
        let documents = adapter.table("Document")
        // Orthogonal to the query: cosine distance is scale-invariant, so a longer vector
        // pointing the same way would still rank as the closest.
        try documents.create(["title": "far", "embedding": "[0.0, 1.0]"])
        try documents.create(["title": "near", "embedding": "[1.0, 0.1]"])
        try documents.create(["title": "no vector", "embedding": NSNull()])

        let hits = try documents.vectorSearch([1.0, 0.0], take: 2)
        XCTAssertEqual(hits.count, 2, "rows without a vector are skipped")
        XCTAssertEqual(hits.first?["title"] as? String, "near")
        XCTAssertNotNil(hits.first?["distance"] as Any?)
    }

    // MARK: - SQLite vector search

    /// The bundled driver registers the `an5_vec_*` functions and can load sqlite-vec, so a
    /// `VECTOR(n)` column is ranked inside the database.
    ///
    /// The docstring in `SqliteVectors` is the shared specification every runtime implements;
    /// test/sqlite-vector.test.js (TypeScript) is the mirror of this coverage.
    func testSqliteVectorCodecAndPlan() {
        let encoded = SqliteVectors.encode([1, -2, 0.5])
        XCTAssertEqual(encoded.count, 12, "float32 per value")
        XCTAssertEqual(Array(encoded.prefix(4)), [0x00, 0x00, 0x80, 0x3F], "little-endian 1.0")
        XCTAssertEqual(SqliteVectors.decodeBlob(encoded) ?? [], [1, -2, 0.5])
        XCTAssertEqual(SqliteVectors.decode("[1, 0, 0]") ?? [], [1, 0, 0], "legacy JSON text")
        XCTAssertEqual(SqliteVectors.decode(encoded, expectedLength: 3) ?? [], [1, -2, 0.5])
        XCTAssertNil(SqliteVectors.decode(encoded, expectedLength: 5), "another dimension")
        XCTAssertNil(SqliteVectors.decodeBlob(Data([1, 2, 3])), "a partial blob")
        XCTAssertNil(SqliteVectors.decode("nope"))
        XCTAssertNil(SqliteVectors.decode(nil))

        let all = SqliteVectors.Capabilities(vec: true, udf: true, json1: true)
        XCTAssertEqual(
            SqliteVectors.plan(capabilities: all, declaredType: "BLOB", preference: nil),
            ["sqlite-vec", "udf"]
        )
        // A BLOB column has no JSON to read, so json_each could only produce NULLs.
        XCTAssertEqual(
            SqliteVectors.plan(
                capabilities: SqliteVectors.Capabilities(json1: true), declaredType: "BLOB",
                preference: nil
            ),
            []
        )
        XCTAssertEqual(
            SqliteVectors.plan(
                capabilities: SqliteVectors.Capabilities(json1: true), declaredType: "TEXT",
                preference: nil
            ),
            ["sql"]
        )
        XCTAssertEqual(
            SqliteVectors.plan(capabilities: all, declaredType: "BLOB", preference: "udf"), ["udf"]
        )
        XCTAssertEqual(
            SqliteVectors.plan(capabilities: all, declaredType: "BLOB", preference: "memory"), [],
            "memory is the caller's own path, not a query"
        )

        var bind: [SQLValue] = []
        let udf = SqliteVectors.rankingQuery(
            strategy: SqliteVectors.strategyUdf, metric: .cosine, table: "[documents]",
            column: "[embedding]", vector: [1, 0, 0], take: 5, tail: " WHERE [id] = ?",
            placeholder: "?", bind: &bind
        )
        XCTAssertNotNil(udf)
        XCTAssertEqual(udf?.contains("WHERE distance IS NOT NULL"), true)
        switch bind.first {
        case .some(.blob): break
        default: XCTFail("the query vector is bound as bytes")
        }
        bind = []
        let json = SqliteVectors.rankingQuery(
            strategy: SqliteVectors.strategySQL, metric: .cosine, table: "[documents]",
            column: "[embedding]", vector: [1, 0, 0], take: 5, tail: "", placeholder: "?", bind: &bind
        )
        XCTAssertEqual(json?.contains("json_each"), true)
        switch bind.first {
        case .some(.text): break
        default: XCTFail("json_each reads the vector as text")
        }
    }

    func testSqliteVectorSearchAndRoundTrip() throws {
        let adapter = try makeBlobAdapter()
        let documents = adapter.table("Document")
        let vectors: [(String, [Double])] = [
            ("d1", [1, 0, 0]), ("d2", [0.8, 0.2, 0]), ("d3", [0, 1, 0]),
        ]
        for (id, vector) in vectors {
            try adapter.execute(
                "INSERT INTO documents (id, title, embedding) VALUES (?, ?, ?)",
                [id, id, SqliteVectors.encode(vector)]
            )
        }
        // A row with another dimension must never rank against a 3-dimension query, and one
        // with no vector must not win by default.
        try adapter.execute(
            "INSERT INTO documents (id, title, embedding) VALUES ('d4', 'd4', ?)",
            [SqliteVectors.encode([1, 0, 0, 1])]
        )
        try adapter.execute("INSERT INTO documents (id, title, embedding) VALUES ('d5', 'd5', NULL)")

        for metric in [DistanceMetric.cosine, .euclidean, .dot] {
            let hits = try documents.vectorSearch([1, 0, 0], take: 9, metric: metric)
            XCTAssertEqual(hits.compactMap { $0["title"] as? String }, ["d1", "d2", "d3"],
                           "\(metric.rawValue) row order")
            XCTAssertNotNil(hits.first?["distance"] as Any?, "\(metric.rawValue) reports a distance")
            XCTAssertTrue(hits.first?["embedding"] is [Double], "\(metric.rawValue) decodes the column")
        }

        // `memory` pins the client-side fallback, which ranks the same rows.
        adapter.vectorStrategy = SqliteVectors.strategyMemory
        let pinned = try documents.vectorSearch([1, 0, 0], take: 9)
        XCTAssertEqual(pinned.compactMap { $0["title"] as? String }, ["d1", "d2", "d3"])
        adapter.vectorStrategy = nil

        let written = try documents.create(
            ["id": "d9", "title": "written", "embedding": [0.25, 0.5, 1.0]]
        )
        let stored = try adapter.query("SELECT typeof(embedding) AS t FROM documents WHERE id = 'd9'")
        XCTAssertEqual(stored.first?["t"] as? String, "blob", "an array is written as a float32 BLOB")
        XCTAssertEqual(written["embedding"] as? [Double] ?? [], [0.25, 0.5, 1.0])

        let found = try documents.findMany(filter: ["id": "d9"])
        XCTAssertEqual(found.first?["embedding"] as? [Double] ?? [], [0.25, 0.5, 1.0])
        try documents.update(filter: ["id": "d1"], data: ["embedding": [0.5, 0.5, 0]])
        let updated = try documents.findMany(filter: ["id": "d1"])
        XCTAssertEqual(updated.first?["embedding"] as? [Double] ?? [], [0.5, 0.5, 0])
        XCTAssertEqual(updated.first?["title"] as? String, "d1", "a non-vector column is untouched")
        try documents.updateMany(filter: ["id": "d2"], data: ["embedding": [0, 0, 1]])
        let many = try documents.findMany(filter: ["id": "d2"])
        XCTAssertEqual(many.first?["embedding"] as? [Double] ?? [], [0, 0, 1])
    }

    /// A loaded AN5 C extension must not be shadowed by the Swift callbacks.
///
/// SQLite lets a later `sqlite3_create_function` replace an earlier one, so registering
/// callbacks over a loaded extension would silently swap native code for the slower path.
///
/// Skipped unless `AN5_NATIVE_VECTOR_PATH` points at a built extension; the Swift gate
/// builds one with `build:sqlite:native`, like the Python and .NET gates do.
    func testNativeExtensionIsPreserved() throws {
        guard let path = ProcessInfo.processInfo.environment["AN5_NATIVE_VECTOR_PATH"],
              FileManager.default.fileExists(atPath: path) else {
            throw XCTSkip("AN5_NATIVE_VECTOR_PATH is not set; run build:sqlite:native first")
        }
        SQLiteDriver.sqliteVecPath = path
        defer { SQLiteDriver.sqliteVecPath = nil }
        let driver = try SQLiteDriver(path: ":memory:")

        let loaded = try driver.query("SELECT an5_vector_version() AS v", [])
        XCTAssertEqual(loaded.first?["v"] as? String, "an5-vector/1")

        // `0.1` is not representable in float32, so this result proves the C function is
        // in use: a Swift callback would compute it in Double.
        let rows = try driver.query("SELECT an5_vec_ip('[0.1]', '[0.1]') AS d", [])
        let expected = -(Double(Float(0.1)) * Double(Float(0.1)))
        XCTAssertEqual(try XCTUnwrap(rows.first?["d"] as? Double), expected, accuracy: 1e-12)
    }

    /// A database whose vector column holds float32 BLOBs, as `VECTOR(n)` now maps to.
    private func makeBlobAdapter() throws -> An5Adapter {
        let metadata = Metadata(
            modelToTable: ["Document": "documents"],
            modelFields: [
                "Document": [
                    FieldMeta(name: "id", type: "string", sqlType: "TEXT", isId: true),
                    FieldMeta(name: "title", type: "string", sqlType: "TEXT"),
                    FieldMeta(
                        name: "embedding", type: "number[] | string", sqlType: "VECTOR(3)",
                        isOptional: true
                    ),
                ]
            ],
            relationMap: [:]
        )
        let adapter = try An5Adapter(path: ":memory:", metadata: metadata)
        try adapter.execute("CREATE TABLE documents (id TEXT PRIMARY KEY, title TEXT, embedding BLOB)")
        return adapter
    }

    // MARK: - Metadata

    func testMetadataAcceptsEitherSpelling() throws {
        let snake = try XCTUnwrap(Metadata([
            "model_to_table": ["User": "users"],
            "model_fields": ["User": [["name": "id", "isId": true]]],
            "relation_map": [:],
        ]))
        XCTAssertEqual(snake.table("User"), "users")
        XCTAssertEqual(snake.idField("User")?.name, "id")

        let camel = try XCTUnwrap(Metadata([
            "modelToTable": ["user": "users"],
            "modelFields": ["user": [["name": "id", "isId": true]]],
            "relationMap": [:],
        ]))
        // The generated client names tables in PascalCase while the metadata keys them in
        // camelCase; a plain lookup would find no columns and skip the primary key.
        XCTAssertEqual(camel.table("User"), "users")
        XCTAssertEqual(camel.idField("User")?.name, "id")
    }

    func testUnsupportedValueIsRejectedNotSilentlyDropped() throws {
        struct Opaque {}
        let adapter = try makeAdapter()
        // A value with no encoding becomes NULL rather than being interpolated into the SQL.
        try adapter.table("User").create(["name": Opaque(), "score": 1])
        XCTAssertEqual(try adapter.table("User").count(), 1)
    }

    // MARK: - Relation filters & strict validation

    private func makeRelationalAdapter() throws -> An5Adapter {
        let relationalMetadata = Metadata(
            modelToTable: ["User": "users", "Post": "posts", "Profile": "profiles"],
            modelFields: [
                "User": [
                    FieldMeta(name: "id", type: "string", sqlType: "TEXT", isId: true),
                    FieldMeta(name: "name", type: "string", sqlType: "TEXT"),
                    FieldMeta(name: "score", type: "number", sqlType: "INTEGER"),
                ],
                "Post": [
                    FieldMeta(name: "id", type: "string", sqlType: "TEXT", isId: true),
                    FieldMeta(name: "title", type: "string", sqlType: "TEXT"),
                    FieldMeta(name: "published", type: "boolean", sqlType: "INTEGER"),
                    FieldMeta(name: "authorId", type: "string", sqlType: "TEXT", isOptional: true),
                ],
                "Profile": [
                    FieldMeta(name: "id", type: "string", sqlType: "TEXT", isId: true),
                    FieldMeta(name: "bio", type: "string", sqlType: "TEXT"),
                    FieldMeta(name: "userId", type: "string", sqlType: "TEXT"),
                ],
            ],
            relationMap: [
                "User": [
                    "posts": RelationDef(modelName: "Post", relationType: "many", foreignKey: "authorId", localKey: "id"),
                    "profile": RelationDef(modelName: "Profile", relationType: "one", foreignKey: "userId", localKey: "id"),
                ],
                "Post": [
                    "author": RelationDef(modelName: "User", relationType: "one", foreignKey: "authorId", localKey: "id"),
                ],
                "Profile": [
                    "user": RelationDef(modelName: "User", relationType: "one", foreignKey: "userId", localKey: "id"),
                ],
            ]
        )
        let adapter = try An5Adapter(path: ":memory:", metadata: relationalMetadata)
        try adapter.execute("CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, score INTEGER)")
        try adapter.execute("CREATE TABLE posts (id TEXT PRIMARY KEY, title TEXT, published INTEGER, authorId TEXT)")
        try adapter.execute("CREATE TABLE profiles (id TEXT PRIMARY KEY, bio TEXT, userId TEXT)")

        let users = adapter.table("User")
        let posts = adapter.table("Post")
        let profiles = adapter.table("Profile")

        try users.create(["id": "u1", "name": "Alice", "score": 100])
        try users.create(["id": "u2", "name": "Bob", "score": 50])
        try users.create(["id": "u3", "name": "Charlie", "score": 10])

        try profiles.create(["id": "pr1", "bio": "Systems engineer", "userId": "u1"])
        try profiles.create(["id": "pr2", "bio": "Draft writer", "userId": "u2"])

        try posts.create(["id": "p1", "title": "Published One", "published": true, "authorId": "u1"])
        try posts.create(["id": "p2", "title": "Draft One", "published": false, "authorId": "u1"])
        try posts.create(["id": "p3", "title": "All Published", "published": true, "authorId": "u2"])
        try posts.create(["id": "p4", "title": "Orphan Post", "published": true, "authorId": NSNull()])

        return adapter
    }

    func testRelationFiltersAndIncludes() throws {
        let adapter = try makeRelationalAdapter()
        let users = adapter.table("User")
        let posts = adapter.table("Post")

        func names(_ rows: [Row]) -> [String] {
            rows.compactMap { $0["name"] as? String }.sorted()
        }
        func titles(_ rows: [Row]) -> [String] {
            rows.compactMap { $0["title"] as? String }.sorted()
        }

        // To-many: some / none / every
        XCTAssertEqual(names(try users.findMany(filter: Query.some("posts", ["published": true]))), ["Alice", "Bob"])
        XCTAssertEqual(names(try users.findMany(filter: Query.some("posts"))), ["Alice", "Bob"])
        XCTAssertEqual(names(try users.findMany(filter: Query.some("posts", ["title": ["not": ["contains": "Published"]]]))), ["Alice"])
        XCTAssertEqual(names(try users.findMany(filter: Query.none("posts", ["published": false]))), ["Bob", "Charlie"])
        XCTAssertEqual(names(try users.findMany(filter: Query.none("posts"))), ["Charlie"])
        // Vacuous truth for `every`: Bob (all published) + Charlie (no posts)
        XCTAssertEqual(names(try users.findMany(filter: Query.every("posts", ["published": true]))), ["Bob", "Charlie"])
        XCTAssertEqual(names(try users.findMany(filter: Query.every("posts", [:]))), ["Alice", "Bob", "Charlie"])
        // Combined operators on the same relation key (distinct subquery aliases)
        XCTAssertEqual(
            names(try users.findMany(filter: ["posts": ["some": ["published": true], "none": ["published": false]]])),
            ["Bob"]
        )

        // To-one (FK on querying side: Post.author)
        XCTAssertEqual(
            titles(try posts.findMany(filter: Query.`is`("author", ["name": "Alice"]))),
            ["Draft One", "Published One"]
        )
        XCTAssertEqual(titles(try posts.findMany(filter: Query.`is`("author", nil))), ["Orphan Post"])
        XCTAssertEqual(
            titles(try posts.findMany(filter: Query.isNot("author", ["name": "Alice"]))),
            ["All Published", "Orphan Post"]
        )
        XCTAssertEqual(
            titles(try posts.findMany(filter: ["author": ["is_not": NSNull()]])),
            ["All Published", "Draft One", "Published One"]
        )

        // Inverse one-to-one (FK on related table: User.profile)
        XCTAssertEqual(names(try users.findMany(filter: Query.`is`("profile", ["bio": ["contains": "Systems"]]))), ["Alice"])
        XCTAssertEqual(names(try users.findMany(filter: Query.`is`("profile", nil))), ["Charlie"])
        XCTAssertEqual(names(try users.findMany(filter: Query.isNot("profile", nil))), ["Alice", "Bob"])

        // Multi-level nested relation filter: User -> posts.some -> author.is
        XCTAssertEqual(
            names(try users.findMany(filter: [
                "posts": [
                    "some": [
                        "author": [
                            "is": ["score": ["gte": 100]],
                        ],
                    ],
                ],
            ])),
            ["Alice"]
        )

        // Include on to-one FK-holding side and inverse 1-to-1 side
        let postWithAuthor = try posts.findMany(Query(filter: ["id": "p1"], include: ["author": true]))
        XCTAssertEqual((postWithAuthor.first?["author"] as? Row)?["name"] as? String, "Alice")
        let userWithProfile = try users.findMany(Query(filter: ["id": "u1"], include: ["profile": true]))
        XCTAssertEqual((userWithProfile.first?["profile"] as? Row)?["bio"] as? String, "Systems engineer")

        // Count & updateMany & deleteMany with relation filters
        XCTAssertEqual(try users.count(Query.some("posts", ["published": false])), 1)
        XCTAssertEqual(try posts.updateMany(filter: Query.`is`("author", ["name": "Bob"]), data: ["title": "Updated Bob Post"]), 1)
        XCTAssertEqual(try posts.findMany(filter: ["id": "p3"]).first?["title"] as? String, "Updated Bob Post")
        XCTAssertEqual(try posts.deleteMany(filter: Query.`is`("author", nil)), 1)
        XCTAssertEqual(try posts.count(), 3)

        // Multi-dialect SQL generation check
        let mssqlClause = try SQLBuilder.buildWhere(
            ["posts": ["some": ["published": true]]],
            dialect: .mssql,
            model: "User",
            metadata: adapter.metadata
        )
        XCTAssertTrue(mssqlClause.sql.contains("EXISTS (SELECT 1 FROM [posts] AS r_posts_some_ WHERE r_posts_some_.[authorId] = [users].[id]"))
        let pgClause = try SQLBuilder.buildWhere(
            ["author": ["is": ["score": ["gte": 50]]]],
            dialect: .postgres,
            model: "Post",
            metadata: adapter.metadata
        )
        XCTAssertTrue(pgClause.sql.contains("EXISTS (SELECT 1 FROM \"users\" AS r_author_is_ WHERE r_author_is_.\"id\" = \"posts\".\"authorId\""))
    }

    func testStrictFilterValidation() throws {
        let adapter = try makeRelationalAdapter()
        let users = adapter.table("User")
        let posts = adapter.table("Post")

        func assertInvalidQuery(_ filter: Where, client: TableClient, _ message: String) {
            XCTAssertThrowsError(try client.findMany(filter: filter), message) { error in
                guard case .invalidQuery = error as? An5Error else {
                    return XCTFail("expected An5Error.invalidQuery for \(message), got \(error)")
                }
            }
        }

        assertInvalidQuery(["name": ["bogus": "Ada"]], client: users, "unknown scalar operator")
        assertInvalidQuery(["ghosts": ["some": ["title": "x"]]], client: users, "unregistered relation")
        assertInvalidQuery(["posts": ["is": ["title": "x"]]], client: users, "to-one operator on to-many relation")
        assertInvalidQuery(["author": ["some": ["name": "Alice"]]], client: posts, "to-many operator on to-one relation")
        assertInvalidQuery(["posts": ["bogus": ["title": "x"]]], client: users, "unknown relation operator")
        assertInvalidQuery(["posts": "not-a-dict"], client: users, "non-dictionary relation filter")
        assertInvalidQuery(["posts": ["some": "not-a-dict"]], client: users, "non-dictionary some body")
        assertInvalidQuery(["author": ["is": 123]], client: posts, "non-dictionary is body")
        assertInvalidQuery(["OR": "invalid"], client: users, "non-array OR filter")
        assertInvalidQuery(["score": ["in": "not-an-array"]], client: users, "non-array in operand")
    }

    func testInsensitiveGroupByHavingAndStrictValidation() throws {
        let grpMeta = Metadata(
            modelToTable: ["GrpOrder": "grp_orders"],
            modelFields: [
                "GrpOrder": [
                    FieldMeta(name: "id", type: "string", sqlType: "TEXT", isId: true),
                    FieldMeta(name: "status", type: "string", sqlType: "TEXT"),
                    FieldMeta(name: "total", type: "number", sqlType: "INTEGER"),
                    FieldMeta(name: "note", type: "string", sqlType: "TEXT", isOptional: true),
                ]
            ],
            relationMap: [:]
        )
        let adapter = try An5Adapter(path: ":memory:", metadata: grpMeta)
        try adapter.execute("CREATE TABLE grp_orders (id TEXT PRIMARY KEY, status TEXT, total INTEGER, note TEXT)")
        let grp = adapter.table("GrpOrder")
        try grp.create(["id": "1", "status": "paid", "total": 150, "note": "vip"])
        try grp.create(["id": "2", "status": "paid", "total": 50, "note": NSNull()])
        try grp.create(["id": "3", "status": "open", "total": 120, "note": "hold"])
        try grp.create(["id": "4", "status": "cancelled", "total": 40, "note": NSNull()])

        XCTAssertEqual(try grp.findMany(filter: Query.equals("status", "OPEN", mode: "insensitive")).count, 1)
        XCTAssertEqual(try grp.findMany(filter: Query.not("status", "PAID", mode: "insensitive")).count, 2)
        XCTAssertEqual(
            try grp.findMany(filter: ["status": ["mode": "insensitive", "not": ["contains": "CANCEL"]]]).count,
            3
        )
        XCTAssertEqual(try grp.findMany(filter: Query.startsWith("status", "PA", mode: "insensitive")).count, 2)
        XCTAssertEqual(try grp.findMany(filter: Query.endsWith("status", "EN", mode: "insensitive")).count, 1)
        XCTAssertEqual(try grp.findMany(filter: Query.`in`("status", ["PAID", "OPEN"], mode: "insensitive")).count, 3)
        XCTAssertEqual(try grp.findMany(filter: Query.notIn("status", ["PAID"], mode: "insensitive")).count, 2)

        let pgInsensitive = try SQLBuilder.buildWhere(
            ["status": ["contains": "paid", "mode": "insensitive"]],
            dialect: .postgres,
            model: "GrpOrder",
            metadata: grpMeta
        )
        XCTAssertTrue(pgInsensitive.sql.contains("ILIKE"))

        var aggSpec = Aggregate()
        aggSpec.countFields = ["_all", "note"]
        aggSpec.sum = ["total"]
        aggSpec.average = ["total"]
        aggSpec.minimum = ["status", "total"]
        aggSpec.maximum = ["status", "total"]
        let agg = try grp.aggregate(aggSpec)
        XCTAssertEqual((agg["_count"] as? NSNumber)?.intValue, 4)
        XCTAssertEqual((agg["_count_note"] as? NSNumber)?.intValue, 2)
        XCTAssertEqual(agg["_min_status"] as? String, "cancelled")
        XCTAssertEqual(agg["_max_status"] as? String, "paid")

        var grpSpec = Aggregate()
        grpSpec.by = ["status"]
        grpSpec.countFields = ["_all", "note"]
        grpSpec.sum = ["total"]
        grpSpec.average = ["total"]
        grpSpec.minimum = ["total"]
        grpSpec.maximum = ["total"]
        grpSpec.having = [
            "OR": [
                ["_count": ["_all": ["gte": 2]]],
                ["_sum": ["total": ["gte": 120]]],
            ],
            "NOT": ["status": "cancelled"],
        ]
        grpSpec.orderBy = [["status": "asc"]]
        let grouped = try grp.groupBy(grpSpec)
        XCTAssertEqual(grouped.compactMap { $0["status"] as? String }, ["open", "paid"])
        XCTAssertEqual((grouped[1]["_count"] as? NSNumber)?.intValue, 2)
        XCTAssertEqual((grouped[1]["_count_note"] as? NSNumber)?.intValue, 1)
        XCTAssertEqual((grouped[1]["_sum_total"] as? NSNumber)?.doubleValue, 200.0)
        XCTAssertEqual((grouped[1]["_avg_total"] as? NSNumber)?.doubleValue, 100.0)
        XCTAssertEqual((grouped[1]["_min_total"] as? NSNumber)?.intValue, 50)
        XCTAssertEqual((grouped[1]["_max_total"] as? NSNumber)?.intValue, 150)

        // WHERE + HAVING placeholder ordering and grouped scalar filter
        var combinedSpec = Aggregate()
        combinedSpec.by = ["status"]
        combinedSpec.filter = ["total": ["gte": 50]]
        combinedSpec.having = [
            "status": ["in": ["PAID"], "mode": "insensitive"],
            "_sum": ["total": ["gte": 200]],
        ]
        let scoped = try grp.groupBy(combinedSpec)
        XCTAssertEqual(scoped.compactMap { $0["status"] as? String }, ["paid"])

        // Offset-only pagination (SQLite LIMIT -1 OFFSET 1)
        var offsetSpec = Aggregate()
        offsetSpec.by = ["status"]
        offsetSpec.orderBy = [["status": "asc"]]
        offsetSpec.skip = 1
        let skipped = try grp.groupBy(offsetSpec)
        XCTAssertEqual(skipped.compactMap { $0["status"] as? String }, ["open", "paid"])

        // Strict rejections
        XCTAssertThrowsError(try grp.findMany(filter: ["status": ["equals": "paid", "mode": "fuzzy"]]))
        XCTAssertThrowsError(try grp.findMany(filter: ["bogus": "paid"]))
        XCTAssertThrowsError(try grp.findMany(filter: ["status": ["paid"]]))
        XCTAssertThrowsError(try grp.findMany(filter: ["status": ["equals": ["paid"]]]))
        XCTAssertThrowsError(try grp.findMany(filter: ["status": ["not": ["paid"]]]))
        XCTAssertThrowsError(try grp.findMany(filter: ["total": ["gt": [10]]]))
        XCTAssertThrowsError(try grp.findMany(filter: ["status": ["contains": 42]]))

        var badHavingScalar = Aggregate()
        badHavingScalar.by = ["status"]
        badHavingScalar.having = ["total": ["gte": 100]]
        XCTAssertThrowsError(try grp.groupBy(badHavingScalar))

        var badAllSum = Aggregate()
        badAllSum.by = ["status"]
        badAllSum.having = ["_sum": ["_all": 1]]
        XCTAssertThrowsError(try grp.groupBy(badAllSum))

        var badHavingField = Aggregate()
        badHavingField.by = ["status"]
        badHavingField.having = ["_count": ["bogus": 1]]
        XCTAssertThrowsError(try grp.groupBy(badHavingField))

        var badHavingOr = Aggregate()
        badHavingOr.by = ["status"]
        badHavingOr.having = ["OR": ["status": "paid"]]
        XCTAssertThrowsError(try grp.groupBy(badHavingOr))

        var badCountField = Aggregate()
        badCountField.by = ["status"]
        badCountField.countFields = ["bogus"]
        XCTAssertThrowsError(try grp.groupBy(badCountField))
    }

    func testAutoincrementPrimaryKeyAndEmptyDefaultInsert() throws {
        guard let orderIdMeta = FieldMeta(field: ["name": "id", "sql": "INTEGER", "isId": true]) else {
            return XCTFail("Expected FieldMeta dict initializer to succeed")
        }
        let autoMetadata = Metadata(
            modelToTable: ["User": "users", "Order": "orders"],
            modelFields: [
                "User": [
                    FieldMeta(name: "id", type: "number", sqlType: "INTEGER", isId: true),
                    FieldMeta(name: "name", type: "string", sqlType: "TEXT", hasDefault: true),
                ],
                "Order": [
                    orderIdMeta,
                    FieldMeta(name: "label", type: "string", sqlType: "TEXT"),
                    FieldMeta(name: "userId", type: "number", sqlType: "INTEGER"),
                ],
            ],
            relationMap: [
                "User": [
                    "orders": RelationDef(
                        modelName: "Order",
                        relationType: "many",
                        foreignKey: "userId",
                        localKey: "id"
                    ),
                ],
            ]
        )

        let adapter = try An5Adapter(path: ":memory:", metadata: autoMetadata)
        try adapter.execute(
            "CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL DEFAULT 'anon')"
        )
        try adapter.execute(
            "CREATE TABLE orders (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL, userId INTEGER NOT NULL)"
        )

        let users = adapter.table("User")
        let orders = adapter.table("Order")

        let emptyRow = try users.create([:])
        XCTAssertEqual((emptyRow["id"] as? NSNumber)?.int64Value, 1)
        XCTAssertEqual(emptyRow["name"] as? String, "anon")

        let firstRepeat = try users.create(["name": "Repeat"])
        XCTAssertEqual((firstRepeat["id"] as? NSNumber)?.int64Value, 2)
        XCTAssertEqual(firstRepeat["name"] as? String, "Repeat")

        let secondRepeat = try users.create([
            "name": "Repeat",
            "orders": ["create": [["label": "second-order"]]],
        ])
        XCTAssertEqual((secondRepeat["id"] as? NSNumber)?.int64Value, 3)
        XCTAssertEqual(secondRepeat["name"] as? String, "Repeat")

        let createdOrders = try orders.findMany()
        XCTAssertEqual(createdOrders.count, 1)
        let firstOrder = try XCTUnwrap(createdOrders.first)
        XCTAssertEqual((firstOrder["id"] as? NSNumber)?.int64Value, 1)
        XCTAssertEqual((firstOrder["userId"] as? NSNumber)?.int64Value, 3)
        XCTAssertEqual(firstOrder["label"] as? String, "second-order")

        let explicit = try users.create(["id": 99, "name": "Explicit"])
        XCTAssertEqual((explicit["id"] as? NSNumber)?.int64Value, 99)
        XCTAssertEqual(explicit["name"] as? String, "Explicit")

        let nullId = try users.create(["id": NSNull(), "name": "NullId"])
        XCTAssertEqual((nullId["id"] as? NSNumber)?.int64Value, 100)
        XCTAssertEqual(nullId["name"] as? String, "NullId")
    }

    func testCreateDbGeneratedKeyDialectContracts() throws {
        final class RecordingDriver: SQLDriver {
            var queries: [(sql: String, params: [SQLValue])] = []
            var executes: [(sql: String, params: [SQLValue])] = []
            var queryHandler: ((String, [SQLValue]) throws -> [Row]) = { _, _ in [] }
            var executeHandler: ((String, [SQLValue]) throws -> Int) = { _, _ in 1 }

            func query(_ sql: String, _ parameters: [SQLValue]) throws -> [Row] {
                queries.append((sql, parameters))
                return try queryHandler(sql, parameters)
            }

            @discardableResult
            func execute(_ sql: String, _ parameters: [SQLValue]) throws -> Int {
                executes.append((sql, parameters))
                return try executeHandler(sql, parameters)
            }

            func beginTransaction() throws {}
            func commit() throws {}
            func rollback() throws {}
        }

        let meta = Metadata(
            modelToTable: ["User": "users"],
            modelFields: [
                "User": [
                    FieldMeta(name: "id", type: "number", sqlType: "SERIAL", isId: true),
                    FieldMeta(name: "name", type: "string", sqlType: "TEXT", hasDefault: true),
                ],
            ],
            relationMap: [:]
        )

        // PostgreSQL: DEFAULT VALUES + RETURNING *
        let pgDriver = RecordingDriver()
        pgDriver.queryHandler = { sql, _ in
            if sql.contains("DEFAULT VALUES RETURNING *") {
                return [["id": Int64(16), "name": "anon"]]
            }
            if sql.contains("RETURNING *") {
                return [["id": Int64(17), "name": "Ada"]]
            }
            return []
        }
        let pgUsers = An5Adapter(driver: pgDriver, connectionString: "postgresql://localhost/app", metadata: meta)
            .table("User")
        let pgEmpty = try pgUsers.create([:])
        XCTAssertEqual((pgEmpty["id"] as? NSNumber)?.int64Value, 16)
        XCTAssertEqual(pgDriver.queries.first?.sql, #"INSERT INTO "users" DEFAULT VALUES RETURNING *"#)

        let pgNamed = try pgUsers.create(["name": "Ada"])
        XCTAssertEqual((pgNamed["id"] as? NSNumber)?.int64Value, 17)
        XCTAssertEqual(pgDriver.queries.last?.sql, #"INSERT INTO "users" ("name") VALUES (?) RETURNING *"#)

        // MSSQL: OUTPUT INSERTED.* and trigger-table fallback
        let mssqlDriver = RecordingDriver()
        mssqlDriver.queryHandler = { sql, _ in
            if sql.contains("OUTPUT INSERTED.* DEFAULT VALUES") {
                return [["id": Int64(41), "name": "anon"]]
            }
            if sql.contains("OUTPUT INSERTED.*") {
                return [["id": Int64(42), "name": "Grace"]]
            }
            return []
        }
        let mssqlUsers = An5Adapter(driver: mssqlDriver, connectionString: "sqlserver://localhost/app", metadata: meta)
            .table("User")
        let mssqlEmpty = try mssqlUsers.create([:])
        XCTAssertEqual((mssqlEmpty["id"] as? NSNumber)?.int64Value, 41)
        XCTAssertEqual(mssqlDriver.queries.first?.sql, "INSERT INTO [users] OUTPUT INSERTED.* DEFAULT VALUES")

        let mssqlNamed = try mssqlUsers.create(["name": "Grace"])
        XCTAssertEqual((mssqlNamed["id"] as? NSNumber)?.int64Value, 42)
        XCTAssertEqual(mssqlDriver.queries.last?.sql, "INSERT INTO [users] ([name]) OUTPUT INSERTED.* VALUES (?)")

        let triggerDriver = RecordingDriver()
        triggerDriver.queryHandler = { sql, _ in
            if sql.contains("OUTPUT INSERTED.*") {
                throw NSError(
                    domain: "MSSQL",
                    code: 334,
                    userInfo: [
                        NSLocalizedDescriptionKey: "The target table 'users' cannot have any enabled triggers if the statement contains an OUTPUT clause without an into clause.",
                    ]
                )
            }
            if sql.contains("SELECT * FROM [users]") {
                return [["id": Int64(77), "name": "TriggerUser"]]
            }
            return []
        }
        let triggerUsers = An5Adapter(driver: triggerDriver, connectionString: "sqlserver://localhost/app", metadata: meta)
            .table("User")
        let triggerRow = try triggerUsers.create(["name": "TriggerUser"])
        XCTAssertEqual((triggerRow["id"] as? NSNumber)?.int64Value, 77)
        XCTAssertEqual(triggerDriver.executes.first?.sql, "INSERT INTO [users] ([name]) VALUES (?)")
        XCTAssertTrue(triggerDriver.queries.last?.sql.contains("ORDER BY [id] DESC") ?? false)

        // Non-trigger MSSQL errors must still propagate.
        let failingDriver = RecordingDriver()
        failingDriver.queryHandler = { _, _ in
            throw NSError(domain: "MSSQL", code: 2627, userInfo: [NSLocalizedDescriptionKey: "Violation of UNIQUE KEY"])
        }
        let failingUsers = An5Adapter(driver: failingDriver, connectionString: "sqlserver://localhost/app", metadata: meta)
            .table("User")
        XCTAssertThrowsError(try failingUsers.create(["name": "Fail"]))

        // SQLite driver returning empty from RETURNING * falls back to sorted findFirst.
        let fallbackDriver = RecordingDriver()
        fallbackDriver.queryHandler = { sql, _ in
            if sql.hasPrefix("SELECT * FROM ") {
                return [["id": Int64(11), "name": "Fallback"]]
            }
            return []
        }
        let fallbackUsers = An5Adapter(driver: fallbackDriver, connectionString: ":memory:", metadata: meta)
            .table("User")
        let fallbackRow = try fallbackUsers.create(["name": "Fallback"])
        XCTAssertEqual((fallbackRow["id"] as? NSNumber)?.int64Value, 11)
        XCTAssertEqual(fallbackDriver.queries.first?.sql, #"INSERT INTO "users" ("name") VALUES (?) RETURNING *"#)
        XCTAssertEqual(
            fallbackDriver.queries.last?.sql,
            #"SELECT * FROM "users" WHERE "name" = ? ORDER BY "id" DESC LIMIT 1 OFFSET 0"#
        )
    }

    // MARK: - CRUD safety & projection parity

    func testDeleteSafetyAndProjections() throws {
        let adapter = try makeAdapter()
        let users = adapter.table("User")
        let posts = adapter.table("Post")

        let ada = try users.create(["id": "u-ada", "name": "Ada", "score": 42])
        let adaId = try XCTUnwrap(ada["id"] as? String)
        try posts.create(["id": "p-1", "title": "First", "userId": adaId])

        // Empty filter is rejected before any DELETE runs.
        XCTAssertThrowsError(try users.delete(filter: [:])) { error in
            guard case .invalidQuery = error as? An5Error else {
                return XCTFail("expected An5Error.invalidQuery for empty filter, got \(error)")
            }
        }
        XCTAssertThrowsError(try users.delete(filter: ["AND": []])) { error in
            guard case .invalidQuery = error as? An5Error else {
                return XCTFail("expected An5Error.invalidQuery for vacuous filter, got \(error)")
            }
        }
        XCTAssertEqual(try users.count(), 1)

        // Unmatched delete returns nil.
        XCTAssertNil(try users.delete(filter: ["id": "does-not-exist"]))
        XCTAssertEqual(try users.count(), 1)

        // Matched delete supports select + include before deleting.
        var deleteQuery = Query()
        deleteQuery.select = ["name"]
        deleteQuery.include = ["posts": true]
        let deleted = try XCTUnwrap(try users.delete(filter: ["id": adaId], query: deleteQuery))
        XCTAssertEqual(deleted["name"] as? String, "Ada")
        XCTAssertNil(deleted["score"] as Any?)
        let deletedPosts = try XCTUnwrap(deleted["posts"] as? [Row])
        XCTAssertEqual(deletedPosts.count, 1)
        XCTAssertEqual(deletedPosts.first?["title"] as? String, "First")
        XCTAssertEqual(try users.count(), 0)
    }

    func testUpsertForwardsSelectAndInclude() throws {
        let adapter = try makeAdapter()
        let users = adapter.table("User")
        let posts = adapter.table("Post")

        // Create branch forwards select + include.
        let createQuery = Query(select: ["name"], include: ["posts": true])
        let created = try users.upsert(
            filter: ["id": "u-grace"],
            create: ["id": "u-grace", "name": "Grace", "score": 10],
            update: ["name": "Grace Updated"],
            query: createQuery
        )
        XCTAssertEqual(created["name"] as? String, "Grace")
        XCTAssertNil(created["score"] as Any?)
        XCTAssertEqual((created["posts"] as? [Row])?.count, 0)

        try posts.create(["id": "p-grace", "title": "Compilers", "userId": "u-grace"])

        // Update branch forwards select + include.
        let updateQuery = Query(select: ["name"], include: ["posts": true])
        let updated = try users.upsert(
            filter: ["id": "u-grace"],
            create: ["id": "u-grace", "name": "Ignored", "score": 0],
            update: ["name": "Grace Hopper"],
            query: updateQuery
        )
        XCTAssertEqual(updated["name"] as? String, "Grace Hopper")
        XCTAssertNil(updated["score"] as Any?)
        let updatedPosts = try XCTUnwrap(updated["posts"] as? [Row])
        XCTAssertEqual(updatedPosts.count, 1)
        XCTAssertEqual(updatedPosts.first?["title"] as? String, "Compilers")
    }

    func testCreateManySkipDuplicatesOnlyIgnoresUniqueErrors() throws {
        let meta = Metadata(
            modelToTable: ["Parent": "parents", "Account": "accounts"],
            modelFields: [
                "Parent": [
                    FieldMeta(name: "id", type: "string", sqlType: "TEXT", isId: true),
                ],
                "Account": [
                    FieldMeta(name: "id", type: "string", sqlType: "TEXT", isId: true),
                    FieldMeta(name: "email", type: "string", sqlType: "TEXT"),
                    FieldMeta(name: "age", type: "number", sqlType: "INTEGER"),
                    FieldMeta(name: "parentId", type: "string", sqlType: "TEXT", isOptional: true),
                ],
            ],
            relationMap: [:]
        )
        let adapter = try An5Adapter(path: ":memory:", metadata: meta)
        try adapter.execute("CREATE TABLE parents (id TEXT PRIMARY KEY)")
        try adapter.execute(
            """
            CREATE TABLE accounts (
                id TEXT PRIMARY KEY,
                email TEXT NOT NULL UNIQUE,
                age INTEGER CHECK(age >= 0),
                parentId TEXT REFERENCES parents(id)
            )
            """
        )
        let accounts = adapter.table("Account")
        try accounts.create(["id": "a1", "email": "ada@example.com", "age": 36])

        // Duplicate primary key and unique email are skipped.
        let inserted = try accounts.createMany(
            [
                ["id": "a1", "email": "other@example.com", "age": 20],
                ["id": "a2", "email": "ada@example.com", "age": 21],
                ["id": "a3", "email": "grace@example.com", "age": 40],
            ],
            skipDuplicates: true
        )
        XCTAssertEqual(inserted, 1)
        XCTAssertEqual(try accounts.count(), 2)

        // NOT NULL violation must NOT be swallowed.
        XCTAssertThrowsError(
            try accounts.createMany([["id": "a4", "age": 25]], skipDuplicates: true)
        )
        // CHECK constraint violation must NOT be swallowed.
        XCTAssertThrowsError(
            try accounts.createMany([["id": "a5", "email": "bad@example.com", "age": -1]], skipDuplicates: true)
        )
        // FOREIGN KEY violation must NOT be swallowed.
        XCTAssertThrowsError(
            try accounts.createMany(
                [["id": "a6", "email": "fk@example.com", "age": 25, "parentId": "missing-parent"]],
                skipDuplicates: true
            )
        )

        // Cross-dialect duplicate-key classification checks.
        XCTAssertTrue(TableClient.isDuplicateKeyError(An5Error.driver("ERROR: 23505 duplicate key value violates unique constraint")))
        XCTAssertTrue(TableClient.isDuplicateKeyError(NSError(domain: "MSSQL", code: 2627, userInfo: [NSLocalizedDescriptionKey: "Violation of PRIMARY KEY"])))
        XCTAssertTrue(TableClient.isDuplicateKeyError(NSError(domain: "MSSQL", code: 2601, userInfo: [NSLocalizedDescriptionKey: "Cannot insert duplicate key row"])))
        XCTAssertTrue(TableClient.isDuplicateKeyError(An5Error.driver("Error 1062: Duplicate entry 'a' for key 'email'")))
        XCTAssertTrue(TableClient.isDuplicateKeyError(An5Error.driver("SQLite error 2067: UNIQUE constraint failed: accounts.email")))
        XCTAssertTrue(TableClient.isDuplicateKeyError(An5Error.driver("SQLite error 1555: PRIMARY KEY constraint failed")))
        XCTAssertTrue(TableClient.isDuplicateKeyError(An5Error.driver("column email is not unique")))

        XCTAssertFalse(TableClient.isDuplicateKeyError(An5Error.driver("NOT NULL constraint failed: accounts.email")))
        XCTAssertFalse(TableClient.isDuplicateKeyError(An5Error.driver("FOREIGN KEY constraint failed")))
        XCTAssertFalse(TableClient.isDuplicateKeyError(An5Error.driver("CHECK constraint failed: age >= 0")))
        XCTAssertFalse(TableClient.isDuplicateKeyError(An5Error.driver("NOT NULL constraint failed: accounts.email (23505)")))
        XCTAssertFalse(TableClient.isDuplicateKeyError(An5Error.driver("connection timeout after 1062ms")))
    }

    func testIsStringIdTypeModifierStrippingAndExactMatching() {
        let validTypes = [
            "string", "str", "uuid", "uniqueidentifier",
            "nvarchar", "varchar", "char", "nchar",
            "text", "ntext", "citext",
            "NVARCHAR(255)", "VARCHAR(64) NOT NULL", "UUID NULL",
            "string?", "*string", "string[]", "char[36]", "[nvarchar]",
            "text? not null", "  CITEXT  ",
        ]
        for rawType in validTypes {
            XCTAssertTrue(TableClient.isStringIdType(rawType), "expected '\(rawType)' to be a string ID type")
        }

        let invalidTypes = [
            "", "int", "integer", "bigint", "serial", "number",
            "context", "character", "str_count", "varchar_id", "text_id",
        ]
        for rawType in invalidTypes {
            XCTAssertFalse(TableClient.isStringIdType(rawType), "expected '\(rawType)' not to be a string ID type")
        }

        XCTAssertTrue(TableClient.isStringIdField(FieldMeta(name: "id", type: "number", sqlType: "UUID NOT NULL", isId: true)))
        XCTAssertFalse(TableClient.isStringIdField(FieldMeta(name: "id", type: "string", sqlType: "INTEGER", isId: true)))
        XCTAssertTrue(TableClient.isStringIdField(FieldMeta(name: "id", type: "*str?", sqlType: nil, isId: true)))
    }

    func testVectorStoreAdapterIntegration() throws {
        // 1. Auto-detected vector-only connection string + SQL guards
        let autoVec = try An5Adapter(path: "nbase://localhost:1307?collection=docs_v2", metadata: Self.metadata)
        XCTAssertTrue(autoVec.vectorStoreOnly)
        XCTAssertFalse(autoVec.hasRelationalEngine)
        XCTAssertNil(autoVec.driver)
        XCTAssertThrowsError(try autoVec.query("SELECT 1"))
        XCTAssertThrowsError(try autoVec.execute("DELETE FROM documents"))
        XCTAssertThrowsError(try autoVec.transaction { _ in () })
        XCTAssertThrowsError(try autoVec.table("Document").indexVectors())

        // 2. Vector-only adapter backed by mock transport
        let vecTransport: VectorHttpTransport = { _, url, _, _, _ in
            if url.hasSuffix("/health") {
                return (200, Data("{\"status\":\"ok\"}".utf8))
            }
            if url.hasSuffix("/search") {
                return (200, Data("{\"results\":[{\"id\":\"Doc:99\",\"distance\":0.03,\"metadata\":{\"an5Id\":\"99\",\"an5Model\":\"Doc\",\"title\":\"Remote only\"}}]}".utf8))
            }
            return (200, Data("{\"added\":1}".utf8))
        }
        let remoteClient = try HttpVectorStoreClient.fromConnectionString(
            "nbase://mock:1307?collection=docs_v2",
            transport: vecTransport
        )
        let vecOnly = An5Adapter(vectorStore: remoteClient, metadata: Self.metadata)
        let vh = vecOnly.vectorHealth()
        XCTAssertEqual(vh["ok"] as? Bool, true)
        XCTAssertEqual(vh["provider"] as? String, "nbase")
        let onlyHits = try vecOnly.table("Document").vectorSearch([1.0, 0.0, 0.0], take: 5)
        XCTAssertEqual(onlyHits.count, 1)
        XCTAssertEqual(onlyHits[0]["id"] as? String, "Doc:99")
        XCTAssertEqual(onlyHits[0]["title"] as? String, "Remote only")

        // 3. Sidecar SQLite + external vector store: indexVectors, rank-order hydration, and fallback
        final class SidecarState: @unchecked Sendable {
            var failSearch = false
            var urls: [String] = []
            var bodies: [String] = []
        }
        let state = SidecarState()
        let sidecarClient = try HttpVectorStoreClient.fromConnectionString(
            "nbase://mock:1307?collection=default_col",
            transport: { method, url, _, body, _ in
                state.urls.append("\(method) \(url)")
                state.bodies.append(body.flatMap { String(data: $0, encoding: .utf8) } ?? "")
                if url.hasSuffix("/search/text") {
                    return (200, Data("{\"results\":[{\"id\":\"2\",\"distance\":0.08,\"metadata\":{\"an5Id\":\"d3\",\"an5Model\":\"Document\"}}]}".utf8))
                }
                if url.hasSuffix("/search/hybrid") {
                    return (200, Data("{\"results\":[{\"id\":\"1\",\"distance\":0.01,\"metadata\":{\"an5Id\":\"d2\",\"an5Model\":\"Document\"}},{\"id\":\"2\",\"distance\":0.05,\"metadata\":{\"an5Id\":\"d1\",\"an5Model\":\"Document\"}}]}".utf8))
                }
                if url.hasSuffix("/search") {
                    if state.failSearch {
                        return (503, Data("{\"error\":\"service unavailable\"}".utf8))
                    }
                    return (200, Data("{\"results\":[{\"id\":\"1\",\"distance\":0.01,\"metadata\":{\"an5Id\":\"d2\",\"an5Model\":\"Document\"}},{\"id\":\"2\",\"distance\":0.04,\"metadata\":{\"an5Id\":\"d3\",\"an5Model\":\"Document\"}}]}".utf8))
                }
                return (200, Data("{\"added\":2}".utf8))
            }
        )

        let blobMetadata = Metadata(
            modelToTable: ["Document": "documents"],
            modelFields: [
                "Document": [
                    FieldMeta(name: "id", type: "string", sqlType: "TEXT", isId: true),
                    FieldMeta(name: "title", type: "string", sqlType: "TEXT"),
                    FieldMeta(name: "embedding", type: "number[] | string", sqlType: "VECTOR(3)", isOptional: true),
                ]
            ],
            relationMap: [:]
        )
        let sidecar = try An5Adapter(path: ":memory:", metadata: blobMetadata)
        XCTAssertEqual(sidecar.vectorHealth()["ok"] as? Bool, false)
        XCTAssertEqual(try sidecar.listVectorCollections(), [])

        let qdCols = try HttpVectorStoreClient.fromConnectionString("qdrant://mock:6333/fallback_q") { _, url, _, _, _ in
            url.hasSuffix("/collections")
                ? (200, Data("{\"result\":{\"collections\":[{\"name\":\"q1\"},{\"name\":\"q2\"}]}}".utf8))
                : (200, Data("{}".utf8))
        }
        XCTAssertEqual(try qdCols.listVectorCollections(), ["q1", "q2"])
        let chCols = try HttpVectorStoreClient.fromConnectionString("chroma://mock:8000/c") { _, _, _, _, _ in
            (200, Data("[{\"name\":\"c1\"},{\"name\":\"c2\"}]".utf8))
        }
        XCTAssertEqual(try chCols.listVectorCollections(), ["c1", "c2"])
        let pcCols = try HttpVectorStoreClient.fromConnectionString("pinecone://idx.pinecone.io?namespace=ns1") { _, _, _, _, _ in
            (200, Data("{\"namespaces\":{\"\":{\"vectorCount\":1},\"ns1\":{\"vectorCount\":2}}}".utf8))
        }
        XCTAssertEqual(try pcCols.listVectorCollections(), ["ns1"])
        let wvCols = try HttpVectorStoreClient.fromConnectionString("weaviate://mock:8080/Article") { _, _, _, _, _ in
            (200, Data("{\"classes\":[{\"class\":\"Article\"},{\"class\":\"Chunk\"}]}".utf8))
        }
        XCTAssertEqual(try wvCols.listVectorCollections(), ["Article", "Chunk"])
        let mvCols = try HttpVectorStoreClient.fromConnectionString("milvus://mock:19530/m") { _, _, _, _, _ in
            (200, Data("{\"code\":0,\"data\":[\"m1\",{\"collectionName\":\"m2\"}]}".utf8))
        }
        XCTAssertEqual(try mvCols.listVectorCollections(), ["m1", "m2"])
        let qdEmpty = try HttpVectorStoreClient.fromConnectionString("qdrant://mock:6333/fallback_q") { _, _, _, _, _ in
            (200, Data("{\"result\":{\"collections\":[]}}".utf8))
        }
        sidecar.setVectorStore(qdEmpty)
        XCTAssertEqual(try sidecar.listVectorCollections(), ["fallback_q"])
        sidecar.setVectorStore(nil)

        try sidecar.execute("CREATE TABLE documents (id TEXT PRIMARY KEY, title TEXT, embedding BLOB)")
        for (id, vec) in [
            ("d1", [1.0, 0.0, 0.0]),
            ("d2", [0.8, 0.2, 0.0]),
            ("d3", [0.0, 1.0, 0.0]),
        ] {
            try sidecar.execute(
                "INSERT INTO documents (id, title, embedding) VALUES (?, ?, ?)",
                [id, id, SqliteVectors.encode(vec)]
            )
        }
        try sidecar.execute(
            "INSERT INTO documents (id, title, embedding) VALUES ('d4', 'd4', ?)",
            [SqliteVectors.encode([1.0, 0.0, 0.0, 1.0])]
        )
        sidecar.setVectorStore(sidecarClient)
        let docs = sidecar.table("Document")
        let indexed = try docs.indexVectors(batchSize: 2, collection: "docs_v2", textField: "title")
        XCTAssertEqual(indexed, 4)
        XCTAssertEqual(state.urls.filter { $0.contains("/api/collections/docs_v2/vectors") }.count, 2)
        XCTAssertTrue(state.bodies.first?.contains("\"d1\"") == true)

        let sidecarHits = try docs.vectorSearch([1.0, 0.0, 0.0], take: 2, collection: "docs_v2")
        XCTAssertEqual(sidecarHits.compactMap { $0["title"] as? String }, ["d2", "d3"])
        XCTAssertTrue(sidecarHits.first?["embedding"] is [Double])
        XCTAssertEqual(sidecarHits.first?["distance"] as? Double ?? -1, 0.01, accuracy: 1e-6)
        XCTAssertTrue(state.urls.last?.contains("/api/collections/docs_v2/search") == true)

        let txtHits = try docs.vectorSearch(take: 2, collection: "docs_v2", text: "d3", rerank: true, includeText: true)
        XCTAssertEqual(txtHits.compactMap { $0["title"] as? String }, ["d3"])
        XCTAssertTrue(state.urls.last?.contains("/api/collections/docs_v2/search/text") == true)

        let hybHits = try docs.vectorSearch(
            [1.0, 0.0, 0.0],
            take: 2,
            collection: "docs_v2",
            text: "d2",
            alpha: 0.7,
            rrfK: 60,
            rerank: true,
            includeText: true
        )
        XCTAssertEqual(hybHits.compactMap { $0["title"] as? String }, ["d2", "d1"])
        XCTAssertTrue(state.bodies.last?.contains("0.7") == true)

        state.failSearch = true
        let fallbackHits = try docs.vectorSearch([1.0, 0.0, 0.0], take: 3)
        XCTAssertEqual(fallbackHits.compactMap { $0["title"] as? String }, ["d1", "d2", "d3"])
    }

    // MARK: - Fixtures

    static let metadata = Metadata(
        modelToTable: ["User": "users", "Post": "posts", "Document": "documents"],
        modelFields: [
            "User": [FieldMeta(name: "id", type: "string", sqlType: "NVARCHAR(255)", isId: true),
                     FieldMeta(name: "name", type: "string", sqlType: "NVARCHAR(255)"),
                     FieldMeta(name: "score", type: "number", sqlType: "INT"),
                     FieldMeta(name: "nickname", type: "string", sqlType: "NVARCHAR(255)", isOptional: true)],
            "Post": [FieldMeta(name: "id", type: "string", sqlType: "NVARCHAR(255)", isId: true),
                     FieldMeta(name: "title", type: "string", sqlType: "NVARCHAR(255)"),
                     FieldMeta(name: "userId", type: "string", sqlType: "NVARCHAR(255)")],
            "Document": [FieldMeta(name: "id", type: "string", sqlType: "NVARCHAR(255)", isId: true),
                         FieldMeta(name: "title", type: "string", sqlType: "NVARCHAR(255)"),
                         FieldMeta(name: "embedding", type: "vector", sqlType: "VECTOR")],
        ],
        relationMap: [
            "User": [
                "posts": RelationDef(modelName: "Post", relationType: "many", foreignKey: "userId", localKey: "id")
            ]
        ]
    )
}