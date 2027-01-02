package an5.adapters

/**
 * End-to-end exercise of the Kotlin runtime against a real in-memory SQLite database.
 *
 * Covers what a Java-only check cannot: that Kotlin's read-only maps reach the JDBC layer,
 * that the query block builds the filter the other adapters build, and that a column read
 * as `Long` from SQLite comes out of the typed accessors as `Int` without a cast at the
 * call site.
 */
object An5Smoke {

    private var failures = 0

    @JvmStatic
    fun main(args: Array<String>) {
        val liveOnly = args.contains("--live-only")
        if (!liveOnly) {
            crud()
            crudSafetyAndProjectionParity()
            autoIncrementCreate()
            filters()
            aggregates()
            sortOrderNullsAndTakeZero()
            insensitiveGroupByHavingAndValidation()
            relations()
            relationFiltersAndValidation()
            transactions()
            vectorFallback()
            sqliteVectorSearch()
            nbaseIds()
            vectorProvidersOffline()
            vectorStoreAdapterIntegration()
        }
        liveDatabases(liveOnly)

        if (failures > 0) {
            println("kotlin smoke: $failures check(s) failed")
            kotlin.system.exitProcess(1)
        }
        println("kotlin smoke: all checks passed")
    }

    private fun nbaseIds() {
        val wire = VectorProviders.nbaseId("Doc:1")
        check("nbase id is a decimal uint64") { wire.matches(Regex("\\d+")) }
        check("nbase id model+id matches") { VectorProviders.nbaseId("Doc", 1) == wire }
        check("nbase hash is deterministic") { wire == VectorProviders.nbaseHash("Doc:1") }
        check("nbase ids differ per model") { wire != VectorProviders.nbaseId("Post:1") }
        check("nbase numeric ids pass through") { VectorProviders.nbaseId("42") == "42" }
        check("nbase resolve from metadata an5Id") {
            VectorProviders.nbaseResolve("99", mapOf("an5Id" to "1")) == "1"
        }
        check("nbase resolve from metadata model+id") {
            VectorProviders.nbaseResolve("99", mapOf("an5Model" to "Doc", "an5Id" to 7)) == "Doc:7"
        }
        check("nbase resolve numeric without metadata empty") {
            VectorProviders.nbaseResolve("99") == ""
        }
    }

    private fun vectorProvidersOffline() {
        check("detect qdrant") {
            VectorProviders.detect("qdrant://localhost:6333/docs") == an5.adapters.vector.VectorStoreProvider.Kind.QDRANT
        }
        check("detect chroma") {
            VectorProviders.detect("chroma://localhost:8000/docs") == an5.adapters.vector.VectorStoreProvider.Kind.CHROMA
        }
        check("detect pinecone") {
            VectorProviders.detect("pinecone://idx.local/ns") == an5.adapters.vector.VectorStoreProvider.Kind.PINECONE
        }
        check("detect weaviate") {
            VectorProviders.detect("weaviate://localhost:8080/Docs") == an5.adapters.vector.VectorStoreProvider.Kind.WEAVIATE
        }
        check("detect milvus") {
            VectorProviders.detect("milvus://localhost:19530/docs") == an5.adapters.vector.VectorStoreProvider.Kind.MILVUS
        }
        check("isVectorConnectionString sql false") {
            !VectorProviders.isVectorConnectionString("postgres://user@localhost/db")
        }

        val reqs = mutableListOf<String>()
        val recorder = an5.adapters.vector.VectorStoreProvider.Transport { method, url, headers, body, _ ->
            reqs.add("$method $url auth=${headers["Authorization"]} key=${headers["api-key"]} body=${body ?: ""}")
            if ((url.indexOf("/collections/my%20docs") >= 0 || url.indexOf("/collections/docs") >= 0) && method == "GET") {
                "{\"id\":\"col-uuid\"}"
            } else {
                "{}"
            }
        }
        val meta = mapOf<String, Any>("id" to "ignored", "tag" to "alpha\n\"quoted\"", "score" to 7)

        // 1. NBase (including blank apiKey fallback, unhealthy status JSON, clustered -> auto)
        reqs.clear()
        val nbase = VectorProviders.connect("nbase://localhost:1307/docs?apiKey=&token=nb-key&method=hnsw", recorder)
        check("kotlin nbase health") { nbase.health() }
        nbase.upsert(listOf(VectorProviders.record("Doc:1", listOf(1.0, 0.0), meta)))
        nbase.searchRaw(listOf(1.0, 0.0), 3, "cosine")
        check("kotlin nbase delete") { nbase.delete(listOf("Doc:1")) == 1 }
        check("kotlin nbase bearer") { reqs[0].indexOf("auth=Bearer nb-key") >= 0 }
        check("kotlin nbase search mode") { reqs[2].indexOf("\"mode\":\"hnsw\"") >= 0 }
        check("kotlin nbase delete method") { reqs[3].indexOf("DELETE http://localhost:1307/api/vectors/") == 0 }
        val nbaseBad = VectorProviders.connect("nbase://n.local?method=clustered") { _, u, _, b, _ ->
            reqs.add("$u body=${b ?: ""}")
            if (u.indexOf("/health") >= 0) "{\"status\":\"error\"}" else "{\"results\":[]}"
        }
        check("kotlin nbase unhealthy json health false") { !nbaseBad.health() }
        nbaseBad.searchRaw(listOf(1.0, 0.0), 1, "cosine")
        check("kotlin nbase clustered maps auto") { reqs.last().indexOf("\"mode\":\"auto\"") >= 0 }

        reqs.clear()
        val nbaseScoped = VectorProviders.connect("nbase://n.local/ignored?collection=docs_v2&token=nb-tok", recorder)
        nbaseScoped.health()
        nbaseScoped.upsert(listOf(VectorProviders.record("Doc:2", listOf(1.0, 0.0), meta)))
        nbaseScoped.searchRaw(listOf(1.0, 0.0), 2, "cosine")
        nbaseScoped.delete(listOf("Doc:2"))
        check("kotlin nbase scoped health root") { reqs[0].indexOf("GET http://n.local/health ") == 0 }
        check("kotlin nbase scoped upsert route") { reqs[1].indexOf("POST http://n.local/api/collections/docs_v2/vectors ") == 0 }
        check("kotlin nbase scoped search route") { reqs[2].indexOf("POST http://n.local/api/collections/docs_v2/search ") == 0 }
        check("kotlin nbase scoped delete route") { reqs[3].indexOf("DELETE http://n.local/api/collections/docs_v2/vectors/") == 0 }

        var ktCreated = false
        val nbaseCols = VectorProviders.connect("nbase://n.local") { m, u, _, _, _ ->
            val tagged = "$u#"
            when {
                m == "GET" && tagged.indexOf("/api/collections#") >= 0 -> "{\"collections\":[{\"name\":\"docs_kt\",\"dim\":3}]}"
                m == "GET" && tagged.indexOf("/api/collections/docs_kt#") >= 0 ->
                    if (!ktCreated) throw java.io.IOException("Vector provider HTTP 404: missing") else "{\"name\":\"docs_kt\",\"dim\":3}"
                m == "POST" && tagged.indexOf("/api/collections#") >= 0 -> { ktCreated = true; "{\"name\":\"docs_kt\",\"dim\":3}" }
                m == "DELETE" && tagged.indexOf("/api/collections/docs_kt#") >= 0 -> { ktCreated = false; "{\"deleted\":true}" }
                m == "POST" && tagged.indexOf("/api/collections/docs_kt/search/text#") >= 0 ->
                    "{\"results\":[{\"id\":8,\"distance\":0.11,\"metadata\":{\"an5Id\":\"8\",\"an5Model\":\"Doc\"}}]}"
                m == "POST" && tagged.indexOf("/api/collections/docs_kt/search/hybrid#") >= 0 ->
                    "{\"results\":[{\"id\":8,\"distance\":0.02,\"metadata\":{\"an5Id\":\"8\",\"an5Model\":\"Doc\"}}]}"
                else -> throw java.io.IOException("Vector provider HTTP 404: unexpected")
            }
        }
        check("kotlin nbase collectionExists false") { !VectorProviders.collectionExists(nbaseCols, "docs_kt") }
        val ktEnsured = VectorProviders.ensureCollection(nbaseCols, "docs_kt", 3)
        check("kotlin nbase ensureCollection") { ktEnsured["name"] == "docs_kt" && VectorProviders.collectionExists(nbaseCols, "docs_kt") }
        check("kotlin nbase listCollections") { VectorProviders.listCollections(nbaseCols).containsKey("collections") }
        check("kotlin nbase searchText") { VectorProviders.searchText(nbaseCols, "bm25", collection = "docs_kt").first().id == "Doc:8" }
        check("kotlin nbase searchHybrid") { VectorProviders.searchHybrid(nbaseCols, listOf(1.0, 0.0, 0.0), "bm25", alpha = 0.6, rrfK = 60, collection = "docs_kt").first().id == "Doc:8" }
        check("kotlin nbase deleteCollection") { VectorProviders.deleteCollection(nbaseCols, "docs_kt")["deleted"] == true }

        // 2. Qdrant (percent-decoded path + blank query param filtering)
        reqs.clear()
        val qdrant = VectorProviders.connect("qdrant://q.local/my%20docs?apiKey=&token=q-key&collection=", recorder)
        check("kotlin qdrant decoded collection") { qdrant.collection() == "my docs" }
        check("kotlin qdrant health") { qdrant.health() }
        qdrant.upsert(listOf(VectorProviders.record("q1", listOf(1.0, 0.0), meta)))
        qdrant.searchRaw(listOf(1.0, 0.0), 2, "cosine")
        check("kotlin qdrant delete") { qdrant.delete(listOf("q1")) == 1 }
        check("kotlin qdrant api-key") { reqs[0].indexOf("key=q-key") >= 0 }
        check("kotlin qdrant upsert payload & path") {
            reqs[1].indexOf("PUT http://q.local/collections/my%20docs/points?wait=true ") == 0 &&
                reqs[1].indexOf("\"payload\":") >= 0 && reqs[1].indexOf("alpha\\n\\\"quoted\\\"") >= 0
        }

        // 3. Chroma (percent-decoded collection + tenant + database)
        reqs.clear()
        val chroma = VectorProviders.connect("chroma://c.local/my%20docs?tenant=t%201&database=d%201&token=c-tok", recorder)
        check("kotlin chroma health") { chroma.health() }
        chroma.upsert(listOf(VectorProviders.record("c1", listOf(1.0, 0.0), meta)))
        chroma.searchRaw(listOf(1.0, 0.0), 2, "l2")
        check("kotlin chroma delete") { chroma.delete(listOf("c1")) == 1 }
        check("kotlin chroma metadatas & uuid") {
            reqs[2].indexOf("/tenants/t%201/databases/d%201/collections/col-uuid/upsert ") >= 0 &&
                reqs[2].indexOf("\"metadatas\":[{") >= 0
        }
        check("kotlin chroma query include") { reqs[3].indexOf("\"include\":[\"distances\",\"metadatas\"]") >= 0 }

        // 4. Pinecone (including blank namespace omission)
        reqs.clear()
        val pinecone = VectorProviders.connect("pinecone://idx.pinecone.io/ns1?apiKey=p-key", recorder)
        check("kotlin pinecone health") { pinecone.health() }
        pinecone.upsert(listOf(VectorProviders.record("p1", listOf(1.0, 0.0), meta)))
        pinecone.searchRaw(listOf(1.0, 0.0), 2, "cosine")
        check("kotlin pinecone delete") { pinecone.delete(listOf("p1")) == 1 }
        check("kotlin pinecone upsert namespace") { reqs[1].indexOf("\"metadata\":{") >= 0 && reqs[1].indexOf("\"namespace\":\"ns1\"") >= 0 }
        val pineconeNoNs = VectorProviders.connect("pinecone://idx.pinecone.io?namespace=", recorder)
        pineconeNoNs.upsert(listOf(VectorProviders.record("p2", listOf(1.0, 0.0), meta)))
        check("kotlin pinecone blank namespace omitted") { reqs.last().indexOf("\"namespace\"") < 0 }

        // 5. Weaviate (percent-decoded class + GraphQL error throwing)
        reqs.clear()
        val weaviate = VectorProviders.connect("weaviate://w.local/My%20Class?token=w-tok", recorder)
        check("kotlin weaviate health") { weaviate.health() }
        weaviate.upsert(listOf(VectorProviders.record("w1", listOf(1.0, 0.0), meta)))
        weaviate.searchRaw(listOf(1.0, 0.0), 2, "cosine")
        check("kotlin weaviate delete") { weaviate.delete(listOf("w1")) == 1 }
        check("kotlin weaviate upsert properties") { reqs[1].indexOf("\"properties\":{") >= 0 }
        check("kotlin weaviate delete method") { reqs[3].indexOf("DELETE http://w.local/v1/objects/My%20Class/w1 ") == 0 }
        val weaviateErr = VectorProviders.connect("weaviate://w.local/Docs") { _, _, _, _, _ -> "{\"errors\":[{\"message\":\"bad\"}]}" }
        check("kotlin weaviate graphql errors throw") {
            runCatching { weaviateErr.searchRaw(listOf(1.0, 0.0), 1, "cosine") }.exceptionOrNull() is java.io.IOException
        }

        // 6. Milvus (dbName forwarding + non-zero code checks + nested code safety)
        reqs.clear()
        val milvus = VectorProviders.connect("milvus://m.local/docs?token=m-tok&dbName=prod", recorder)
        check("kotlin milvus health") { milvus.health() }
        milvus.upsert(listOf(VectorProviders.record("m1", listOf(1.0, 0.0), meta)))
        milvus.searchRaw(listOf(1.0, 0.0), 2, "cosine")
        check("kotlin milvus delete") { milvus.delete(listOf("m1")) == 1 }
        check("kotlin milvus upsert merge & dbName") {
            reqs[1].indexOf("\"id\":\"m1\"") >= 0 && reqs[1].indexOf("\"tag\":\"alpha\\n\\\"quoted\\\"\"") >= 0 &&
                reqs[1].indexOf("\"id\":\"ignored\"") < 0 && reqs[1].indexOf("\"dbName\":\"prod\"") >= 0
        }
        check("kotlin milvus search dbName") { reqs[2].indexOf("\"dbName\":\"prod\"") >= 0 }
        val milvusErr = VectorProviders.connect("milvus://m.local/docs?dbName=") { _, _, _, _, _ -> "{\"code\":100,\"message\":\"missing\"}" }
        check("kotlin milvus blank dbName omitted") { milvusErr.dbName() == null }
        check("kotlin milvus non-zero code health false") { !milvusErr.health() }
        val milvusNestedOk = VectorProviders.connect("milvus://m.local/docs") { _, _, _, _, _ -> "{\"code\":0,\"data\":[{\"id\":\"m1\",\"code\":500}]}" }
        check("kotlin milvus nested metadata code ignored") {
            milvusNestedOk.searchRaw(listOf(1.0, 0.0), 1, "cosine").indexOf("\"id\":\"m1\"") >= 0
        }
        val nbaseCustom = VectorProviders.connect("nbase://n.local?collection=docs_v2&idField=docKey&modelField=docType") { _, url, _, _, _ ->
            if (url.indexOf("/search") >= 0) "{\"results\":[{\"id\":1,\"distance\":0.02,\"metadata\":{\"docKey\":\"42\",\"docType\":\"Article\"}}]}"
            else "{\"added\":1}"
        }
        check("kotlin nbase custom idField search resolves logical id") {
            nbaseCustom.search(listOf(1.0, 0.0), 1, "cosine", "alt_docs", null).firstOrNull()?.id == "Article:42"
        }
    }

    private fun vectorStoreAdapterIntegration() {
        val mockStore = VectorProviders.connect("nbase://mock:1307?collection=docs_v2") { _, url, _, _, _ ->
            when {
                url.indexOf("/health") >= 0 -> "{\"status\":\"ok\"}"
                url.indexOf("/search") >= 0 -> "{\"results\":[{\"id\":\"Doc:99\",\"distance\":0.03,\"metadata\":{\"an5Id\":\"99\",\"title\":\"Remote only\"}}]}"
                else -> "{\"added\":1}"
            }
        }
        val vecOnly = An5(mockStore, "nbase://mock:1307?collection=docs_v2")
        vecOnly.use {
            check("kotlin vector-only flag") { it.isVectorStoreOnly }
            check("kotlin vector-only health") { it.vectorHealth()["ok"] == true }
            val qdCols = VectorProviders.connect("qdrant://mock:6333/f") { _, url, _, _, _ ->
                if (url.indexOf("/collections") >= 0) "{\"result\":{\"collections\":[{\"name\":\"q1\"},{\"name\":\"q2\"}]}}" else "{}"
            }
            check("kotlin qdrant listVectorCollections") { VectorProviders.listVectorCollections(qdCols) == listOf("q1", "q2") }
            val mvCols = VectorProviders.connect("milvus://mock:19530/f") { _, _, _, _, _ ->
                "{\"code\":0,\"data\":[\"m1\",{\"collectionName\":\"m2\"}]}"
            }
            check("kotlin milvus listVectorCollections") { VectorProviders.listVectorCollections(mvCols) == listOf("m1", "m2") }
            check("kotlin vector-only queryRaw guard") {
                runCatching { it.queryRaw("SELECT 1") }.exceptionOrNull() is IllegalStateException
            }
            check("kotlin vector-only indexVectors guard") {
                runCatching { it.table("Document").indexVectors() }.exceptionOrNull() is IllegalStateException
            }
            val onlyHits = it.table("Document").vectorSearch(doubleArrayOf(1.0, 0.0, 0.0), take = 5)
            check("kotlin vector-only search result") { onlyHits.size == 1 && onlyHits.first().string("title") == "Remote only" }
        }

        var failSearch = false
        val urls = mutableListOf<String>()
        val bodies = mutableListOf<String>()
        val sidecarProvider = VectorProviders.connect("nbase://mock:1307?collection=default_col") { method, url, _, body, _ ->
            urls.add("$method $url")
            bodies.add(body ?: "")
            when {
                url.indexOf("/search/text") >= 0 ->
                    "{\"results\":[{\"id\":\"2\",\"distance\":0.08,\"metadata\":{\"an5Id\":\"d3\",\"an5Model\":\"Document\"}}]}"
                url.indexOf("/search/hybrid") >= 0 ->
                    "{\"results\":[{\"id\":\"1\",\"distance\":0.01,\"metadata\":{\"an5Id\":\"d2\",\"an5Model\":\"Document\"}},{\"id\":\"2\",\"distance\":0.05,\"metadata\":{\"an5Id\":\"d1\",\"an5Model\":\"Document\"}}]}"
                url.indexOf("/search") >= 0 -> {
                    if (failSearch) throw java.io.IOException("simulated outage")
                    "{\"results\":[{\"id\":\"1\",\"distance\":0.01,\"metadata\":{\"an5Id\":\"d2\",\"an5Model\":\"Document\"}},{\"id\":\"2\",\"distance\":0.04,\"metadata\":{\"an5Id\":\"d3\",\"an5Model\":\"Document\"}}]}"
                }
                else -> "{\"added\":2}"
            }
        }
        an5.adapters.base.Metadata.setAdapterMetadata(blobMetadata())
        val sidecar = An5(":memory:")
        sidecar.use {
            it.executeRaw("CREATE TABLE documents (id TEXT PRIMARY KEY, title TEXT, embedding BLOB)")
            for ((id, vec) in listOf(
                "d1" to doubleArrayOf(1.0, 0.0, 0.0),
                "d2" to doubleArrayOf(0.8, 0.2, 0.0),
                "d3" to doubleArrayOf(0.0, 1.0, 0.0),
            )) {
                it.executeRaw(
                    "INSERT INTO documents (id, title, embedding) VALUES (?, ?, ?)",
                    id, id, an5.adapters.base.SqliteVectors.encodeVector(vec),
                )
            }
            it.executeRaw(
                "INSERT INTO documents (id, title, embedding) VALUES ('d4', 'd4', ?)",
                an5.adapters.base.SqliteVectors.encodeVector(doubleArrayOf(1.0, 0.0, 0.0, 1.0)),
            )

            it.setVectorStore(sidecarProvider)
            val docs = it.table("Document")
            val indexed = docs.indexVectors(batchSize = 2, collection = "docs_v2", textField = "title")
            check("kotlin sidecar indexVectors count") { indexed == 4 }
            check("kotlin sidecar indexVectors batched to docs_v2") {
                urls.count { u -> u.indexOf("/api/collections/docs_v2/vectors") >= 0 } == 2 &&
                    bodies.firstOrNull()?.indexOf("\"text\":\"d1\"") ?: -1 >= 0
            }
            val sidecarHits = docs.vectorSearch(doubleArrayOf(1.0, 0.0, 0.0), take = 2, collection = "docs_v2")
            check("kotlin sidecar vectorSearch preserves rank order") {
                sidecarHits.joinToString(",") { r -> r.string("title").orEmpty() } == "d2,d3"
            }
            check("kotlin sidecar vectorSearch decodes BLOBs") { sidecarHits.first()["embedding"] is DoubleArray }

            val txtHits = docs.vectorSearch(text = "d3", take = 2, collection = "docs_v2", rerank = true, includeText = true)
            check("kotlin sidecar text vectorSearch") { txtHits.joinToString(",") { r -> r.string("title").orEmpty() } == "d3" }

            val hybHits = docs.vectorSearch(
                doubleArrayOf(1.0, 0.0, 0.0),
                take = 2,
                collection = "docs_v2",
                text = "d2",
                alpha = 0.7,
                rrfK = 60,
                rerank = true,
                includeText = true,
            )
            check("kotlin sidecar hybrid vectorSearch") {
                hybHits.joinToString(",") { r -> r.string("title").orEmpty() } == "d2,d1" &&
                    bodies.lastOrNull()?.indexOf("\"alpha\":0.7") ?: -1 >= 0
            }

            failSearch = true
            val fallbackHits = docs.vectorSearch(doubleArrayOf(1.0, 0.0, 0.0), take = 3)
            check("kotlin sidecar vectorSearch falls back to SQLite on outage") {
                fallbackHits.joinToString(",") { r -> r.string("title").orEmpty() } == "d1,d2,d3"
            }
        }
    }

    private fun crud() {
        val db = open()
        db.use {
            val users = it.table("User")
            val created = users.create(mapOf("name" to "Ada", "score" to 10))
            check("generated primary key") { created.string("id") != null }
            check("create returns the stored row") { created.string("name") == "Ada" }
            check("row accessors read a column") { created.int("score") == 10 }
            check("row accessors widen a number") { created.long("score") == 10L }
            check("missing column reads as the fallback") { created.int("nope", -1) == -1 }
            check("null column reads as the fallback") { created.string("nope") == null }

            users.create(mapOf("name" to "Grace", "score" to 20))
            users.create(mapOf("name" to "Alan", "score" to 30))

            check("count") { users.count() == 3L }
            check("ordered results") { users.findMany { orderBy("score", Sort.DESC) }.first().string("name") == "Alan" }
            check("paged results") {
                users.findMany { orderBy("score"); skip(1); take(1) }.single().string("name") == "Grace"
            }
            check("select projects columns") {
                users.findMany { select("name") }.all { it.keys == setOf("name") }
            }
            check("update") {
                users.update(mapOf("id" to created.string("id")), mapOf("score" to 99))?.int("score") == 99
            }
            check("updateMany") {
                users.updateMany(null, mapOf("score" to mapOf("increment" to 1))) == 3
            }
            check("upsert updates") {
                users.upsert(mapOf("id" to created.string("id")), mapOf("name" to "x"), mapOf("name" to "Ada L"))
                    .string("name") == "Ada L"
            }
            check("upsert creates") {
                users.upsert(mapOf("name" to "Katherine"), mapOf("name" to "Katherine"), mapOf("name" to "K"))
                    .string("name") == "Katherine"
            }
            check("delete") { users.delete(mapOf("id" to created.string("id"))) != null }
            check("deleteMany") { users.deleteMany(null) == 3 }
        }
    }

    private fun crudSafetyAndProjectionParity() {
        val db = open()
        db.use {
            it.executeRaw("PRAGMA foreign_keys = ON")
            it.executeRaw("DROP TABLE posts")
            it.executeRaw("DROP TABLE users")
            it.executeRaw("CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, score INTEGER CHECK (score >= 0), nickname TEXT)")
            it.executeRaw("CREATE TABLE posts (id TEXT PRIMARY KEY, title TEXT NOT NULL, userId TEXT REFERENCES users(id))")

            val users = it.table("User")
            val posts = it.table("Post")

            // delete rejects empty filter and returns null when unmatched
            check("kotlin delete({}) throws IllegalArgumentException") {
                runCatching { users.delete(emptyMap()) }.exceptionOrNull() is IllegalArgumentException
            }
            check("kotlin delete unmatched returns null") {
                users.delete(mapOf("id" to "no-such-row")) == null
            }

            // upsert preserves select & include on both create and update branches
            val created = users.upsert(
                mapOf("name" to "Ada"),
                mapOf("name" to "Ada", "score" to 10),
                mapOf("score" to 20),
            ) {
                select("id", "name")
                include(mapOf("posts" to true))
            }
            val adaId = created.string("id")!!
            check("kotlin upsert create select omits score") { !created.containsKey("score") }
            check("kotlin upsert create include posts empty") { created.related("posts").isEmpty() }

            posts.create(mapOf("title" to "Ada Post", "userId" to adaId))
            val updated = users.upsert(
                mapOf("id" to adaId),
                mapOf("name" to "Ignored", "score" to 0),
                mapOf("score" to 25),
            ) {
                select("id", "name")
                include(mapOf("posts" to true))
            }
            check("kotlin upsert update select omits score") { !updated.containsKey("score") }
            check("kotlin upsert update include loads posts") { updated.related("posts").size == 1 }

            // createMany skipDuplicates ignores UNIQUE/PRIMARY KEY only
            val inserted = users.createMany(
                listOf(
                    mapOf("id" to adaId, "name" to "DupPk", "score" to 1),
                    mapOf("id" to "u-dup-name", "name" to "Ada", "score" to 1),
                    mapOf("id" to "u-grace", "name" to "Grace", "score" to 30),
                ),
                skipDuplicates = true,
            )
            check("kotlin createMany skipDuplicates skips PK & UNIQUE") { inserted == 1 }
            check("kotlin createMany skipDuplicates rethrows NOT NULL") {
                runCatching {
                    users.createMany(listOf(mapOf("id" to "u-null", "score" to 1)), skipDuplicates = true)
                }.exceptionOrNull() is java.sql.SQLException
            }
            check("kotlin createMany skipDuplicates rethrows CHECK") {
                runCatching {
                    users.createMany(listOf(mapOf("id" to "u-neg", "name" to "Neg", "score" to -1)), skipDuplicates = true)
                }.exceptionOrNull() is java.sql.SQLException
            }
            check("kotlin createMany skipDuplicates rethrows FOREIGN KEY") {
                runCatching {
                    posts.createMany(listOf(mapOf("id" to "p-bad", "title" to "Bad", "userId" to "missing")), skipDuplicates = true)
                }.exceptionOrNull() is java.sql.SQLException
            }

            // delete(where, block) resolves select & include before deletion
            it.executeRaw("PRAGMA foreign_keys = OFF")
            val deleted = users.delete(mapOf("id" to adaId)) {
                select("name")
                include(mapOf("posts" to true))
            }
            check("kotlin delete resolves select & omits score") {
                deleted != null && deleted.string("name") == "Ada" && !deleted.containsKey("score")
            }
            check("kotlin delete resolves include before deleting") {
                deleted?.related("posts")?.size == 1 && users.count() == 1L
            }
        }
    }

    private fun filters() {
        val db = open()
        db.use {
            val users = it.table("User")
            users.createMany(
                listOf(
                    mapOf("name" to "Ada", "score" to 10),
                    mapOf("name" to "Grace", "score" to 20),
                    mapOf("name" to "Alan", "score" to 30),
                )
            )
            check("gte") { users.findMany { where("score" gte 20) }.size == 2 }
            check("lt") { users.findMany { where("score" lt 20) }.size == 1 }
            check("eq") { users.findMany { where("name" eq "Ada") }.size == 1 }
            check("neq") { users.findMany { where("name" neq "Ada") }.size == 2 }
            check("contains") { users.findMany { where("name" contains "da") }.size == 1 }
            check("endsWith") { users.findMany { where("name" endsWith "ce") }.size == 1 }
            check("inList") { users.findMany { where("name" inList listOf("Ada", "Alan")) }.size == 2 }
            check("empty inList matches nothing") {
                users.findMany { where("name" inList emptyList<String>()) }.isEmpty()
            }
            check("empty notInList matches everything") {
                users.findMany { where("name" notInList emptyList<String>()) }.size == 3
            }
            check("orOf") { users.findMany { where(orOf("name" eq "Ada", "name" eq "Alan")) }.size == 2 }
            check("andOf") { users.findMany { where(andOf("score" gte 10, "score" lt 30)) }.size == 2 }
            check("notOf") { users.findMany { where(notOf("name" eq "Ada", "name" eq "Grace")) }.size == 1 }
            check("empty orOf matches nothing") { users.findMany { where(orOf()) }.isEmpty() }
            check("two where calls combine with AND") {
                users.findMany { where("score" gte 10); where("score" lte 20) }.size == 2
            }
            check("isNull") { users.findMany { where("nickname".isNull()) }.size == 3 }
            check("isNotNull") { users.findMany { where("name".isNotNull()) }.size == 3 }
            check("findFirst") { users.findFirst(mapOf("name" to "Ada"))?.int("score") == 10 }
            check("findFirst misses") { users.findFirst(mapOf("name" to "Nobody")) == null }
        }
    }

    private fun sortOrderNullsAndTakeZero() {
        openRelational().use { db ->
            db.table("User").create(mapOf("id" to "u4", "name" to "NoScore", "score" to null))
            val nullsLast = db.table("User").findMany {
                orderBy("score", Sort.DESC, Nulls.LAST)
                orderBy("id", Sort.ASC)
            }
            check("orderBy DESC NULLS LAST puts null last") {
                nullsLast.map { it.string("id") } == listOf("u1", "u2", "u3", "u4")
            }
            val nullsFirst = db.table("User").findMany {
                orderBy("score", Sort.ASC, Nulls.FIRST)
                orderBy("id", Sort.ASC)
            }
            check("orderBy ASC NULLS FIRST puts null first") {
                nullsFirst.map { it.string("id") } == listOf("u4", "u3", "u2", "u1")
            }
            val groupNullsFirst = db.table("User").groupBy("score") {
                count()
                orderBy("score", Sort.ASC, Nulls.FIRST)
            }
            check("groupBy orderBy ASC NULLS FIRST puts null first") {
                groupNullsFirst.size == 4 && groupNullsFirst[0].get("score") == null
            }
            val groupNullsLast = db.table("User").groupBy("score") {
                count()
                orderBy("score", Sort.DESC, Nulls.LAST)
            }
            check("groupBy orderBy DESC NULLS LAST puts null last") {
                groupNullsLast.size == 4 && groupNullsLast[3].get("score") == null
            }
            val takeZeroFind = db.table("User").findMany {
                skip(1)
                take(0)
            }
            check("findMany skip=1 take=0 returns empty") { takeZeroFind.isEmpty() }
            val takeZeroGroup = db.table("User").groupBy("score") {
                count()
                skip(1)
                take(0)
            }
            check("groupBy skip=1 take=0 returns empty") { takeZeroGroup.isEmpty() }
        }
    }

    private fun aggregates() {
        val db = open()
        db.use {
            val users = it.table("User")
            users.createMany(
                listOf(
                    mapOf("name" to "Ada", "score" to 10),
                    mapOf("name" to "Grace", "score" to 20),
                    mapOf("name" to "Alan", "score" to 30),
                )
            )
            val totals = users.aggregate { count(); sum("score"); avg("score"); max("score") }
            check("aggregate count") { (totals["_count"] as Number).toLong() == 3L }
            check("aggregate sum") { (totals["_sum_score"] as Number).toDouble() == 60.0 }
            check("aggregate avg") { (totals["_avg_score"] as Number).toDouble() == 20.0 }
            check("aggregate max") { (totals["_max_score"] as Number).toDouble() == 30.0 }

            val filtered = users.aggregate { count(); where("score" gte 20) }
            check("aggregate where") { (filtered["_count"] as Number).toLong() == 2L }

            val groups = users.groupBy("name") { sum("score") }
            check("groupBy rows") { groups.size == 3 }
            check("groupBy counts") { groups.all { (it["_count"] as Number).toLong() == 1L } }
        }
    }

    private fun insensitiveGroupByHavingAndValidation() {
        val db = open()
        db.use {
            val users = it.table("User")
            users.createMany(
                listOf(
                    mapOf("name" to "Alice", "score" to 10, "nickname" to "ally"),
                    mapOf("name" to "alice", "score" to 30, "nickname" to null),
                    mapOf("name" to "Bob", "score" to 25, "nickname" to "bobby"),
                    mapOf("name" to "charlie", "score" to 5, "nickname" to null),
                )
            )

            // Case-insensitive string matching and list filters.
            check("eqInsensitive") { users.findMany { where("name" eqInsensitive "ALICE") }.size == 2 }
            check("neqInsensitive") { users.findMany { where("name" neqInsensitive "ALICE") }.size == 2 }
            check("containsInsensitive") { users.findMany { where("name" containsInsensitive "LIC") }.size == 2 }
            check("startsWithInsensitive") { users.findMany { where("name" startsWithInsensitive "al") }.size == 2 }
            check("endsWithInsensitive") { users.findMany { where("name" endsWithInsensitive "CE") }.size == 2 }
            check("inListInsensitive") {
                users.findMany { where("name" inListInsensitive listOf("ALICE", "BOB")) }.size == 3
            }
            check("notInListInsensitive") {
                users.findMany { where("name" notInListInsensitive listOf("ALICE", "BOB")) }
                    .single().string("name") == "charlie"
            }
            check("nested not inherits mode insensitive") {
                users.findMany {
                    where(mapOf("name" to mapOf("not" to mapOf("equals" to "ALICE"), "mode" to "insensitive")))
                }.size == 2
            }
            check("invalid mode rejected") {
                runCatching {
                    users.findMany(where = mapOf("name" to mapOf("equals" to "Alice", "mode" to "bogus")))
                }.exceptionOrNull() is IllegalArgumentException
            }

            // Combined WHERE + HAVING aggregate filters, per-field _count, and offset-only pagination.
            val grouped = users.groupBy("name") {
                where("score" gte 10)
                count("_all", "nickname")
                sum("score")
                avg("score")
                min("score")
                max("score")
                having(
                    andOf(
                        mapOf("_count" to mapOf("_all" to mapOf("gte" to 1))),
                        mapOf("_sum" to mapOf("score" to mapOf("gte" to 25))),
                        orOf(
                            mapOf("_avg" to mapOf("score" to mapOf("gte" to 25))),
                            mapOf("name" to mapOf("equals" to "alice")),
                        ),
                        notOf(mapOf("_min" to mapOf("score" to mapOf("gt" to 100)))),
                        mapOf("_max" to mapOf("score" to mapOf("lte" to 30))),
                    )
                )
                orderBy(listOf("name" to Sort.ASC))
            }
            check("groupBy having matched 2 groups") { grouped.size == 2 }
            check("groupBy having ordered") {
                grouped.map { row -> row.string("name") } == listOf("Bob", "alice")
            }
            check("per-field _count counts non-null nickname") {
                grouped.first { it.string("name") == "Bob" }.long("_count_nickname") == 1L &&
                    grouped.first { it.string("name") == "alice" }.long("_count_nickname") == 0L
            }

            val builderSpec = AggregateBuilder()
                .groupedBy("name")
                .count("_all", "nickname")
                .sum("score")
            builderSpec.orderBy("name", Sort.ASC)
            builderSpec.skip(2)
            val paged = users.groupBy(builderSpec)
            check("SQLite offset-only groupBy skip(2)") {
                paged.map { row -> row.string("name") } == listOf("alice", "charlie")
            }

            // ViewClient groupBy with HAVING.
            it.executeRaw("CREATE VIEW user_view AS SELECT id, name, score, nickname FROM users")
            val viewMeta = metadata()
            @Suppress("UNCHECKED_CAST")
            (viewMeta["modelToTable"] as MutableMap<String, Any?>)["UserView"] = "user_view"
            @Suppress("UNCHECKED_CAST")
            (viewMeta["modelFields"] as MutableMap<String, Any?>)["UserView"] = listOf(
                field("id", true),
                field("name", false),
                field("score", false),
                field("nickname", false),
            )
            an5.adapters.base.Metadata.setAdapterMetadata(viewMeta)
            val viewGroups = it.view("UserView").groupBy("name") {
                having(mapOf("_sum" to mapOf("score" to mapOf("gte" to 30))))
            }
            check("ViewClient groupBy having") {
                viewGroups.single().string("name") == "alice"
            }

            // Strict validation rejections.
            check("unknown field in groupBy rejected") {
                runCatching { users.groupBy("unknownCol") { count() } }
                    .exceptionOrNull() is IllegalArgumentException
            }
            check("_all outside _count rejected") {
                runCatching { users.aggregate { sum("_all") } }
                    .exceptionOrNull() is IllegalArgumentException
            }
            check("ungrouped scalar in having rejected") {
                runCatching {
                    users.groupBy("name") {
                        having(mapOf("score" to mapOf("gte" to 10)))
                    }
                }.exceptionOrNull() is IllegalArgumentException
            }
            check("non-list OR in having rejected") {
                runCatching {
                    users.groupBy("name") {
                        having(mapOf("OR" to mapOf("name" to "Alice")))
                    }
                }.exceptionOrNull() is IllegalArgumentException
            }
            check("collection passed to scalar equals rejected") {
                runCatching { users.findMany(where = mapOf("name" to mapOf("equals" to listOf("Alice")))) }
                    .exceptionOrNull() is IllegalArgumentException
            }
            check("non-string contains operand rejected") {
                runCatching { users.findMany(where = mapOf("name" to mapOf("contains" to 123))) }
                    .exceptionOrNull() is IllegalArgumentException
            }
        }
    }

    private fun relations() {
        val db = open()
        db.use {
            val ada = it.table("User").create(mapOf("name" to "Ada", "score" to 1))
            it.table("Post").create(mapOf("title" to "first", "userId" to ada.string("id")))
            it.table("Post").create(mapOf("title" to "second", "userId" to ada.string("id")))

            val rows = it.table("User").findMany {
                include(mapOf("posts" to true, "_count" to true))
            }
            check("many relation eager-loaded") { rows.single().related("posts").size == 2 }
            check("relation count eager-loaded") { rows.single().relationCount("posts") == 2 }
            check("relation counts map eager-loaded") { rows.single().relationCounts() == mapOf("posts" to 2) }
            check("related rows are readable") {
                rows.single().related("posts").first().string("title") == "first"
            }
            check("missing relation reads as empty") { rows.single().related("comments").isEmpty() }
            check("missing relation count reads as zero") { rows.single().relationCount("comments") == 0 }

            val adaId = ada.string("id")!!
            val uniqueWithCount = it.table("User").findUnique {
                where("id" eq adaId)
                include(mapOf("posts" to true, "_count" to true))
            }
            check("findUnique query block eager-loads posts and _count") {
                uniqueWithCount?.related("posts")?.size == 2 &&
                    uniqueWithCount.relationCounts() == mapOf("posts" to 2)
            }
            val uniqueWhereWithBlock = it.table("User").findUnique(mapOf("id" to adaId)) {
                include(mapOf("_count" to true))
            }
            check("findUnique(where, block) hydrates _count") {
                uniqueWhereWithBlock?.relationCounts() == mapOf("posts" to 2)
            }
            check("relationCounts is null when _count was not requested") {
                it.table("User").findFirst(mapOf("id" to adaId))?.relationCounts() == null
            }
            val updatedWithCount = it.table("User").update(mapOf("id" to adaId), mapOf("score" to 9)) {
                include(mapOf("_count" to true))
            }
            check("update with query block returns _count") {
                updatedWithCount?.int("score") == 9 &&
                    updatedWithCount.relationCounts() == mapOf("posts" to 2)
            }
        }
    }

    private fun relationFiltersAndValidation() {
        val db = openRelational()
        db.use {
            val users = it.table("User")
            val posts = it.table("Post")

            check("kotlin some") {
                users.findMany { where("posts" some ("published" eq 1)) }
                    .mapNotNull { row -> row.string("name") }.sorted() == listOf("Alice", "Bob")
            }
            check("kotlin some()") {
                users.findMany { where("posts".some()) }
                    .mapNotNull { row -> row.string("name") }.sorted() == listOf("Alice", "Bob")
            }
            check("kotlin none") {
                users.findMany { where("posts" none ("published" eq 0)) }
                    .mapNotNull { row -> row.string("name") }.sorted() == listOf("Bob", "Charlie")
            }
            check("kotlin every") {
                users.findMany { where("posts" every ("published" eq 1)) }
                    .mapNotNull { row -> row.string("name") }.sorted() == listOf("Bob", "Charlie")
            }
            check("kotlin isRelated") {
                posts.findMany { where("author" isRelated ("name" eq "Alice")) }
                    .mapNotNull { row -> row.string("title") }.sorted() == listOf("Draft One", "Published One")
            }
            check("kotlin isRelated null") {
                posts.findMany { where("author" isRelated null) }
                    .mapNotNull { row -> row.string("title") } == listOf("Orphan Post")
            }
            check("kotlin isNotRelated") {
                posts.findMany { where("author" isNotRelated ("name" eq "Alice")) }
                    .mapNotNull { row -> row.string("title") }.sorted() == listOf("All Published", "Orphan Post")
            }
            check("kotlin inverse 1-to-1 isRelated & include") {
                val alice = users.findMany {
                    where("profile" isRelated ("bio" contains "Systems"))
                    include(mapOf("profile" to true))
                }
                alice.single().string("name") == "Alice" &&
                    alice.single().relatedOne("profile")?.string("bio") == "Systems engineer"
            }
            check("kotlin to-one include") {
                val p1 = posts.findMany {
                    where("id" eq "p1")
                    include(mapOf("author" to true))
                }
                p1.single().relatedOne("author")?.string("name") == "Alice"
            }
            check("kotlin strict unknown scalar op") {
                runCatching { users.findMany(where = mapOf("name" to mapOf("bogus" to "Alice"))) }
                    .exceptionOrNull() is IllegalArgumentException
            }
            check("kotlin strict mismatched relation op") {
                runCatching { users.findMany(where = "posts" isRelated emptyMap()) }
                    .exceptionOrNull() is IllegalArgumentException
            }
        }
    }

    private fun transactions() {
        val db = open()
        db.use {
            it.table("User").create(mapOf("name" to "outside"))
            val failed = runCatching {
                it.transaction { scoped ->
                    scoped.table("User").create(mapOf("name" to "inside"))
                    error("rollback")
                }
            }
            check("transaction rethrows") { failed.isFailure && failed.exceptionOrNull()?.message == "rollback" }
            check("rollback discarded the inner insert") { it.table("User").count() == 1L }

            it.transaction { scoped -> scoped.table("User").create(mapOf("name" to "committed")) }
            check("commit kept the insert") { it.table("User").count() == 2L }
        }
    }

    private fun vectorFallback() {
        val db = open()
        db.use {
            val docs = it.table("Document")
            docs.create(mapOf("title" to "far", "embedding" to "[0.0, 1.0]"))
            docs.create(mapOf("title" to "near", "embedding" to "[1.0, 0.1]"))
            docs.create(mapOf("title" to "no vector", "embedding" to null))

            val hits = docs.vectorSearch(doubleArrayOf(1.0, 0.0), take = 2)
            check("rows without a vector are skipped") { hits.size == 2 }
            check("nearest first") { hits.first().string("title") == "near" }
            check("distance reported") { hits.first().containsKey("distance") }
        }
    }

    /**
     * SQLite ranks a `VECTOR(n)` column inside the database, and a `DoubleArray` written
     * to one comes back as numbers.
     *
     * The docstring in the JVM adapter's `SqliteVectors` is the shared specification every
     * runtime implements; test/sqlite-vector.test.js (TypeScript) is the mirror.
     */
    private fun sqliteVectorSearch() {
        an5.adapters.base.Metadata.setAdapterMetadata(blobMetadata())
        val db = An5(":memory:")
        db.use {
            it.executeRaw("CREATE TABLE documents (id TEXT PRIMARY KEY, title TEXT, embedding BLOB)")
            val vectors = listOf(
                "d1" to doubleArrayOf(1.0, 0.0, 0.0),
                "d2" to doubleArrayOf(0.8, 0.2, 0.0),
                "d3" to doubleArrayOf(0.0, 1.0, 0.0),
            )
            for ((id, vector) in vectors) {
                it.executeRaw(
                    "INSERT INTO documents (id, title, embedding) VALUES (?, ?, ?)",
                    id, id, an5.adapters.base.SqliteVectors.encodeVector(vector),
                )
            }
            // A row with another dimension must never rank against a 3-dimension query.
            it.executeRaw(
                "INSERT INTO documents (id, title, embedding) VALUES ('d4', 'd4', ?)",
                an5.adapters.base.SqliteVectors.encodeVector(doubleArrayOf(1.0, 0.0, 0.0, 1.0)),
            )

            val docs = it.table("Document")
            for (metric in DistanceMetric.entries) {
                val hits = docs.vectorSearch(doubleArrayOf(1.0, 0.0, 0.0), take = 9, metric = metric)
                check("${metric.sql}: row order") { hits.joinToString(",") { row -> row.string("title").orEmpty() } == "d1,d2,d3" }
                check("${metric.sql}: the distance is a number") { hits.first()["distance"] is Double }
                check("${metric.sql}: the vector decodes to numbers") { hits.first()["embedding"] is DoubleArray }
            }

            // `memory` pins the client-side fallback, which ranks the same rows.
            it.vectorStrategy("memory")
            val pinned = docs.vectorSearch(doubleArrayOf(1.0, 0.0, 0.0), take = 9)
            check("the memory fallback ranks correctly") {
                pinned.joinToString(",") { row -> row.string("title").orEmpty() } == "d1,d2,d3"
            }

            it.vectorStrategy(null)
            val written = docs.create(
                mapOf("id" to "d9", "title" to "written", "embedding" to doubleArrayOf(0.25, 0.5, 1.0)),
            )
            check("create writes a float32 BLOB") {
                it.queryRaw("SELECT typeof(embedding) AS t FROM documents WHERE id = 'd9'")
                    .first().string("t") == "blob"
            }
            check("create returns numbers") { written["embedding"] is DoubleArray }
            check("findMany returns numbers") {
                docs.findMany(where = mapOf("id" to "d9")).first()["embedding"] is DoubleArray
            }
            docs.update(mapOf("id" to "d1"), mapOf("embedding" to doubleArrayOf(0.5, 0.5, 0.0)))
            check("update encodes") {
                docs.findMany(where = mapOf("id" to "d1")).first()["embedding"] is DoubleArray
            }
            docs.updateMany(mapOf("id" to "d2"), mapOf("embedding" to doubleArrayOf(0.0, 0.0, 1.0)))
            check("updateMany encodes") {
                docs.findMany(where = mapOf("id" to "d2")).first()["embedding"] is DoubleArray
            }
        }
    }

    private fun blobMetadata(): MutableMap<String, Any?> {
        val metadata = metadata()
        @Suppress("UNCHECKED_CAST")
        val fields = metadata["modelFields"] as MutableMap<String, Any?>
        fields["Document"] = listOf(
            field("id", true),
            field("title", false),
            mutableMapOf<String, Any?>(
                "name" to "embedding",
                "type" to "number[] | string",
                "sql" to "VECTOR(3)",
                "isOptional" to true,
                "hasDefault" to false,
                "isId" to false,
            ),
        )
        return metadata
    }

    private fun liveDatabases(liveOnly: Boolean) {
        val pgUrl = System.getenv("POSTGRES_DATABASE_URL")?.trim().orEmpty()
        val mysqlUrl = System.getenv("MYSQL_DATABASE_URL")?.trim().orEmpty()
        val mssqlUrl = System.getenv("MSSQL_DATABASE_URL")?.trim().orEmpty()
        val requireLive = System.getenv("REQUIRE_LIVE_DB") == "1"

        if (pgUrl.isEmpty() && mysqlUrl.isEmpty() && mssqlUrl.isEmpty()) {
            if (requireLive || liveOnly) {
                if (requireLive) {
                    throw IllegalStateException("REQUIRE_LIVE_DB=1 requires POSTGRES_DATABASE_URL, MYSQL_DATABASE_URL, or MSSQL_DATABASE_URL")
                }
                println("kotlin smoke: no live database URLs configured, skipping")
            }
            return
        }

        if (pgUrl.isNotEmpty()) {
            runLiveAdapterSuite("PostgreSQL", pgUrl, Dialect.POSTGRES)
        } else if (requireLive) {
            throw IllegalStateException("REQUIRE_LIVE_DB=1 requires POSTGRES_DATABASE_URL")
        }
        if (mysqlUrl.isNotEmpty()) {
            runLiveAdapterSuite("MySQL", mysqlUrl, Dialect.MYSQL)
        } else if (requireLive) {
            throw IllegalStateException("REQUIRE_LIVE_DB=1 requires MYSQL_DATABASE_URL")
        }
        if (mssqlUrl.isNotEmpty()) {
            runLiveAdapterSuite("SQL Server", mssqlUrl, Dialect.MSSQL)
        } else if (requireLive) {
            throw IllegalStateException("REQUIRE_LIVE_DB=1 requires MSSQL_DATABASE_URL")
        }
    }

    private fun runLiveAdapterSuite(label: String, connectionString: String, expectedDialect: Dialect) {
        val suffix = java.util.UUID.randomUUID().toString().replace("-", "").substring(0, 12)
        val usersTbl = "an5_kt_users_$suffix"
        val postsTbl = "an5_kt_posts_$suffix"
        val profilesTbl = "an5_kt_profiles_$suffix"
        val viewName = "an5_kt_view_$suffix"

        val strType = when (expectedDialect) {
            Dialect.MSSQL -> "NVARCHAR(255)"
            Dialect.MYSQL -> "VARCHAR(191)"
            else -> "TEXT"
        }
        val q = { name: String -> expectedDialect.quoteIdentifier(name) }

        val liveMeta = mutableMapOf<String, Any?>(
            "modelToTable" to mutableMapOf(
                "User" to usersTbl,
                "Post" to postsTbl,
                "Profile" to profilesTbl,
                "UserView" to viewName,
            ),
            "modelFields" to mutableMapOf(
                "User" to listOf(field("id", true), field("name", false), field("score", false), field("nickname", false)),
                "Post" to listOf(field("id", true), field("title", false), field("published", false), field("authorId", false)),
                "Profile" to listOf(field("id", true), field("bio", false), field("userId", false)),
                "UserView" to listOf(field("id", true), field("name", false), field("score", false), field("nickname", false)),
            ),
            "relationMap" to mutableMapOf(
                "User" to mutableMapOf(
                    "posts" to mapOf("modelName" to "Post", "relationType" to "many", "foreignKey" to "authorId", "localKey" to "id"),
                    "profile" to mapOf("modelName" to "Profile", "relationType" to "one", "foreignKey" to "userId", "localKey" to "id"),
                ),
                "Post" to mutableMapOf(
                    "author" to mapOf("modelName" to "User", "relationType" to "one", "foreignKey" to "authorId", "localKey" to "id"),
                ),
                "Profile" to mutableMapOf(
                    "user" to mapOf("modelName" to "User", "relationType" to "one", "foreignKey" to "userId", "localKey" to "id"),
                ),
            ),
        )
        an5.adapters.base.Metadata.setAdapterMetadata(liveMeta)

        An5(connectionString).use { db ->
            check("live $label dialect") { db.dialect == expectedDialect }
            try {
                db.executeRaw(
                    "CREATE TABLE ${q(usersTbl)} (${q("id")} $strType PRIMARY KEY, ${q("name")} $strType, ${q("score")} INT NOT NULL DEFAULT 0, ${q("nickname")} $strType)",
                )
                db.executeRaw(
                    "CREATE TABLE ${q(profilesTbl)} (${q("id")} $strType PRIMARY KEY, ${q("bio")} $strType, ${q("userId")} $strType NOT NULL UNIQUE)",
                )
                db.executeRaw(
                    "CREATE TABLE ${q(postsTbl)} (${q("id")} $strType PRIMARY KEY, ${q("title")} $strType NOT NULL, ${q("published")} INT NOT NULL DEFAULT 0, ${q("authorId")} $strType)",
                )
                db.executeRaw(
                    "CREATE VIEW ${q(viewName)} AS SELECT ${q("id")}, ${q("name")}, ${q("score")}, ${q("nickname")} FROM ${q(usersTbl)}",
                )

                val users = db.table("User")
                val posts = db.table("Post")
                val profiles = db.table("Profile")

                val created = users.create(mapOf("id" to "u1", "name" to "Alice", "score" to 100, "nickname" to "ally"))
                check("live $label create persists id") { created.string("id") == "u1" }
                users.createMany(
                    listOf(
                        mapOf("id" to "u2", "name" to "Bob", "score" to 50, "nickname" to "bobby"),
                        mapOf("id" to "u3", "name" to "charlie", "score" to 10, "nickname" to null),
                    ),
                )
                check("live $label count == 3") { users.count() == 3L }

                val updated = users.update(mapOf("id" to "u2"), mapOf("score" to mapOf("increment" to 5)))
                check("live $label update increment") { updated?.int("score") == 55 }

                val upserted = users.upsert(
                    mapOf("id" to "u4"),
                    mapOf("id" to "u4", "name" to "Diana", "score" to 40, "nickname" to "di"),
                    mapOf("name" to "ShouldNotRun"),
                )
                check("live $label upsert creates u4") { upserted.string("name") == "Diana" }
                check("live $label delete removes u4") { users.delete(mapOf("id" to "u4")) != null }

                // Case-insensitive filters + offset-only pagination
                check("live $label containsInsensitive") {
                    users.findMany { where("name" containsInsensitive "LIC") }.size == 1
                }
                check("live $label inListInsensitive") {
                    users.findMany { where("name" inListInsensitive listOf("ALICE", "BOB")) }.size == 2
                }
                check("live $label skip(1) returns remaining ordered rows") {
                    users.findMany { orderBy("id", Sort.ASC); skip(1) }.map { it.string("id") } == listOf("u2", "u3")
                }

                // Relational filters + nested include pagination + filtered _count + select preservation
                profiles.create(mapOf("id" to "pr1", "bio" to "Systems engineer", "userId" to "u1"))
                posts.createMany(
                    listOf(
                        mapOf("id" to "p1", "title" to "Draft One", "published" to 0, "authorId" to "u1"),
                        mapOf("id" to "p2", "title" to "Live One", "published" to 1, "authorId" to "u1"),
                        mapOf("id" to "p3", "title" to "Live Two", "published" to 1, "authorId" to "u1"),
                        mapOf("id" to "p4", "title" to "Bob Live", "published" to 1, "authorId" to "u2"),
                    ),
                )

                check("live $label some published posts") {
                    users.findMany { where("posts" some ("published" eq 1)); orderBy("id", Sort.ASC) }.size == 2
                }
                check("live $label none posts") {
                    users.findMany { where("posts".none()) }.single().string("id") == "u3"
                }
                check("live $label every published post") {
                    // u2 (all 1) and u3 (0 posts) satisfy every; u1 has Draft (0).
                    users.findMany { where("posts" every ("published" eq 1)); orderBy("id", Sort.ASC) }.size == 2
                }
                check("live $label to-one isRelated author") {
                    posts.findMany { where("author" isRelated ("name" eq "Alice")) }.size == 3
                }

                val incRows = users.findMany {
                    where("id" eq "u1")
                    select("name")
                    include(
                        mapOf(
                            "profile" to true,
                            "posts" to mapOf(
                                "where" to mapOf("published" to 1),
                                "orderBy" to mapOf("id" to "desc"),
                                "skip" to 1,
                                "take" to 1,
                            ),
                            "_count" to mapOf("select" to mapOf("posts" to mapOf("where" to mapOf("published" to 1)))),
                        ),
                    )
                }
                val u1Inc = incRows.single()
                check("live $label include select preserves name") { u1Inc.string("name") == "Alice" }
                check("live $label include paginated posts") { u1Inc.related("posts").single().string("id") == "p2" }
                check("live $label include filtered _count") { u1Inc.relationCount("posts") == 2 }

                // Aggregate + groupBy having + view reads
                val agg = users.aggregate { count(); sum("score"); avg("score"); max("score") }
                check("live $label aggregate _count") { (agg["_count"] as Number).toLong() == 3L }
                check("live $label aggregate _sum_score") { (agg["_sum_score"] as Number).toInt() == 165 }

                val grouped = users.groupBy("name") {
                    count("_all", "nickname")
                    sum("score")
                    having(
                        orOf(
                            mapOf("_sum" to mapOf("score" to mapOf("gte" to 55))),
                            mapOf("name" to mapOf("equals" to "charlie")),
                        ),
                    )
                    orderBy("name", Sort.ASC)
                }
                check("live $label groupBy having rows") { grouped.size == 3 }
                check("live $label per-field _count_nickname") {
                    grouped.first { it.string("name") == "charlie" }.long("_count_nickname") == 0L
                }

                check("live $label ViewClient findMany") { db.view("UserView").findMany().size == 3 }
                check("live $label ViewClient count") { db.view("UserView").count() == 3L }

                // Transaction rollback + commit + nested rejection
                var rolledBack = false
                try {
                    db.transaction<Unit> { tx ->
                        tx.table("User").create(mapOf("id" to "u-rb", "name" to "Rollback", "score" to 1))
                        throw IllegalStateException("force rollback")
                    }
                } catch (_: IllegalStateException) {
                    rolledBack = true
                }
                check("live $label transaction rollback threw") { rolledBack }
                check("live $label transaction rollback discarded row") { users.count("id" eq "u-rb") == 0L }

                db.transaction { tx ->
                    tx.table("User").create(mapOf("id" to "u-ok", "name" to "Committed", "score" to 77))
                }
                check("live $label transaction commit persisted row") { users.count("id" eq "u-ok") == 1L }

                var nestedRejected = false
                try {
                    db.transaction<Unit> { tx -> tx.transaction<Unit> { } }
                } catch (_: IllegalStateException) {
                    nestedRejected = true
                }
                check("live $label nested transaction rejected") { nestedRejected }

                // Auto-increment create(), nested create FK binding, and empty DEFAULT VALUES
                val autoSuffix = java.util.UUID.randomUUID().toString().replace("-", "").take(8)
                val autoUsersTbl = "an5_kt_autoinc_users_$autoSuffix"
                val autoOrdersTbl = "an5_kt_autoinc_orders_$autoSuffix"
                try {
                    when (expectedDialect) {
                        an5.adapters.base.Dialect.POSTGRES -> {
                            db.executeRaw("CREATE TABLE ${q(autoUsersTbl)} (${q("id")} SERIAL PRIMARY KEY, ${q("name")} TEXT NOT NULL DEFAULT 'anon')")
                            db.executeRaw("CREATE TABLE ${q(autoOrdersTbl)} (${q("id")} SERIAL PRIMARY KEY, ${q("userId")} INT NOT NULL, ${q("label")} TEXT NOT NULL)")
                        }
                        an5.adapters.base.Dialect.MSSQL -> {
                            db.executeRaw("CREATE TABLE ${q(autoUsersTbl)} (${q("id")} INT IDENTITY(1,1) PRIMARY KEY, ${q("name")} NVARCHAR(255) NOT NULL DEFAULT 'anon')")
                            db.executeRaw("CREATE TABLE ${q(autoOrdersTbl)} (${q("id")} INT IDENTITY(1,1) PRIMARY KEY, ${q("userId")} INT NOT NULL, ${q("label")} NVARCHAR(255) NOT NULL)")
                        }
                        else -> {
                            db.executeRaw("CREATE TABLE ${q(autoUsersTbl)} (${q("id")} INT AUTO_INCREMENT PRIMARY KEY, ${q("name")} VARCHAR(191) NOT NULL DEFAULT 'anon')")
                            db.executeRaw("CREATE TABLE ${q(autoOrdersTbl)} (${q("id")} INT AUTO_INCREMENT PRIMARY KEY, ${q("userId")} INT NOT NULL, ${q("label")} VARCHAR(191) NOT NULL)")
                        }
                    }

                    val intId = mapOf("name" to "id", "type" to "number", "sql" to "INT", "isId" to true)
                    val intUserId = mapOf("name" to "userId", "type" to "number", "sql" to "INT", "isId" to false)
                    an5.adapters.base.Metadata.setAdapterMetadata(
                        mutableMapOf<String, Any?>(
                            "modelToTable" to mutableMapOf("AutoUser" to autoUsersTbl, "AutoOrder" to autoOrdersTbl),
                            "modelFields" to mutableMapOf(
                                "AutoUser" to listOf(intId, field("name", false)),
                                "AutoOrder" to listOf(intId, intUserId, field("label", false)),
                            ),
                            "relationMap" to mutableMapOf(
                                "AutoUser" to mutableMapOf(
                                    "orders" to mapOf("modelName" to "AutoOrder", "relationType" to "many", "foreignKey" to "userId", "localKey" to "id"),
                                ),
                            ),
                        ),
                    )
                    val autoUsers = db.table("AutoUser")
                    val firstAuto = autoUsers.create(mapOf("name" to "Repeat"))
                    check("live $label autoinc first id") { firstAuto.long("id") == 1L }

                    val secondAuto = autoUsers.create(
                        mapOf("name" to "Repeat", "orders" to mapOf("create" to listOf(mapOf("label" to "second-order")))),
                    ) {
                        include(mapOf("orders" to true))
                    }
                    check("live $label autoinc second id") { secondAuto.long("id") == 2L }
                    check("live $label autoinc nested order fk") {
                        secondAuto.related("orders").single().long("userId") == 2L
                    }

                    val defaultAuto = autoUsers.create(emptyMap())
                    check("live $label autoinc empty default id") {
                        defaultAuto.long("id") == 3L && defaultAuto.string("name") == "anon"
                    }
                } finally {
                    for (tbl in listOf(autoOrdersTbl, autoUsersTbl)) {
                        runCatching { db.executeRaw("DROP TABLE IF EXISTS ${q(tbl)}") }
                    }
                }
            } finally {
                runCatching { db.executeRaw("DROP VIEW IF EXISTS ${q(viewName)}") }
                for (tbl in listOf(postsTbl, profilesTbl, usersTbl)) {
                    runCatching { db.executeRaw("DROP TABLE IF EXISTS ${q(tbl)}") }
                }
            }
        }
        println("kotlin live $label adapter suite passed")
    }

    // ─── Harness ──────────────────────────────────────────────────────────────────

    private fun autoIncrementCreate() {
        val intId = mapOf("name" to "id", "type" to "number", "sql" to "INTEGER", "isId" to true)
        val intUserId = mapOf("name" to "userId", "type" to "number", "sql" to "INTEGER", "isId" to false)
        an5.adapters.base.Metadata.setAdapterMetadata(
            mutableMapOf<String, Any?>(
                "modelToTable" to mutableMapOf("AutoUser" to "auto_users", "AutoOrder" to "auto_orders"),
                "modelFields" to mutableMapOf(
                    "AutoUser" to listOf(intId, field("name", false)),
                    "AutoOrder" to listOf(intId, intUserId, field("label", false)),
                ),
                "relationMap" to mutableMapOf(
                    "AutoUser" to mutableMapOf(
                        "orders" to mapOf("modelName" to "AutoOrder", "relationType" to "many", "foreignKey" to "userId", "localKey" to "id"),
                    ),
                ),
            ),
        )
        An5(":memory:").use { db ->
            db.executeRaw("CREATE TABLE auto_users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL DEFAULT 'anon')")
            db.executeRaw("CREATE TABLE auto_orders (id INTEGER PRIMARY KEY AUTOINCREMENT, userId INTEGER NOT NULL, label TEXT NOT NULL)")
            val autoUsers = db.table("AutoUser")

            val defaulted = autoUsers.create(emptyMap())
            check("kotlin autoinc empty default id") { defaulted.long("id") == 1L && defaulted.string("name") == "anon" }

            val firstDup = autoUsers.create(mapOf("name" to "Repeat"))
            check("kotlin autoinc first dup id") { firstDup.long("id") == 2L }

            val secondDup = autoUsers.create(
                mapOf("name" to "Repeat", "orders" to mapOf("create" to listOf(mapOf("label" to "second-order")))),
            ) {
                include(mapOf("orders" to true))
            }
            check("kotlin autoinc second dup id") { secondDup.long("id") == 3L }
            check("kotlin autoinc nested order fk") {
                secondDup.related("orders").single().long("userId") == 3L
            }
        }
    }

    private fun open(): An5 {
        an5.adapters.base.Metadata.setAdapterMetadata(metadata())
        val db = An5(":memory:")
        db.executeRaw("CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, score INTEGER, nickname TEXT)")
        db.executeRaw("CREATE TABLE documents (id TEXT PRIMARY KEY, title TEXT, embedding TEXT)")
        db.executeRaw("CREATE TABLE posts (id TEXT PRIMARY KEY, title TEXT, userId TEXT)")
        return db
    }

    private fun openRelational(): An5 {
        val meta = mutableMapOf<String, Any?>(
            "modelToTable" to mutableMapOf("User" to "users", "Post" to "posts", "Profile" to "profiles"),
            "modelFields" to mutableMapOf(
                "User" to listOf(field("id", true), field("name", false), field("score", false)),
                "Post" to listOf(field("id", true), field("title", false), field("published", false), field("authorId", false)),
                "Profile" to listOf(field("id", true), field("bio", false), field("userId", false)),
            ),
            "relationMap" to mutableMapOf(
                "User" to mutableMapOf(
                    "posts" to mapOf("modelName" to "Post", "relationType" to "many", "foreignKey" to "authorId", "localKey" to "id"),
                    "profile" to mapOf("modelName" to "Profile", "relationType" to "one", "foreignKey" to "userId", "localKey" to "id"),
                ),
                "Post" to mutableMapOf(
                    "author" to mapOf("modelName" to "User", "relationType" to "one", "foreignKey" to "authorId", "localKey" to "id"),
                ),
                "Profile" to mutableMapOf(
                    "user" to mapOf("modelName" to "User", "relationType" to "one", "foreignKey" to "userId", "localKey" to "id"),
                ),
            ),
        )
        an5.adapters.base.Metadata.setAdapterMetadata(meta)
        val db = An5(":memory:")
        db.executeRaw("CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, score INTEGER)")
        db.executeRaw("CREATE TABLE posts (id TEXT PRIMARY KEY, title TEXT, published INTEGER, authorId TEXT)")
        db.executeRaw("CREATE TABLE profiles (id TEXT PRIMARY KEY, bio TEXT, userId TEXT)")

        db.table("User").create(mapOf("id" to "u1", "name" to "Alice", "score" to 100))
        db.table("User").create(mapOf("id" to "u2", "name" to "Bob", "score" to 50))
        db.table("User").create(mapOf("id" to "u3", "name" to "Charlie", "score" to 10))
        db.table("Profile").create(mapOf("id" to "pr1", "bio" to "Systems engineer", "userId" to "u1"))
        db.table("Profile").create(mapOf("id" to "pr2", "bio" to "Draft writer", "userId" to "u2"))
        db.table("Post").create(mapOf("id" to "p1", "title" to "Published One", "published" to 1, "authorId" to "u1"))
        db.table("Post").create(mapOf("id" to "p2", "title" to "Draft One", "published" to 0, "authorId" to "u1"))
        db.table("Post").create(mapOf("id" to "p3", "title" to "All Published", "published" to 1, "authorId" to "u2"))
        db.table("Post").create(mapOf("id" to "p4", "title" to "Orphan Post", "published" to 1))
        return db
    }

    private fun metadata(): MutableMap<String, Any?> {
        val posts = mutableMapOf<String, Any?>(
            "modelName" to "Post",
            "relationType" to "many",
            "foreignKey" to "userId",
            "localKey" to "id",
        )
        return mutableMapOf(
            "modelToTable" to mutableMapOf(
                "User" to "users",
                "Post" to "posts",
                "Document" to "documents",
            ),
            "modelFields" to mutableMapOf(
                "User" to listOf(field("id", true), field("name", false), field("score", false), field("nickname", false)),
                "Post" to listOf(field("id", true), field("title", false), field("userId", false)),
                "Document" to listOf(field("id", true), field("title", false), field("embedding", false)),
            ),
            "relationMap" to mutableMapOf("User" to mutableMapOf("posts" to posts)),
        )
    }

    private fun field(name: String, id: Boolean): MutableMap<String, Any?> = mutableMapOf(
        "name" to name,
        "type" to "string",
        "sql" to "NVARCHAR(255)",
        "isOptional" to false,
        "hasDefault" to false,
        "isId" to id,
    )

    private fun check(what: String, assertion: () -> Boolean) {
        val outcome = runCatching(assertion)
        when {
            outcome.isSuccess && outcome.getOrNull() == true -> println("ok   $what")
            else -> {
                failures++
                println("FAIL $what: ${outcome.exceptionOrNull()?.message ?: "assertion returned false"}")
            }
        }
    }
}