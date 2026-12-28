package an5.adapters

import an5.adapters.vector.VectorStoreProvider

/**
 * Kotlin facade over [VectorStoreProvider] supporting NBase, Qdrant, Chroma,
 * Pinecone, Weaviate, and Milvus via connection strings.
 */
object VectorProviders {
    @JvmStatic
    fun detect(connectionString: String): VectorStoreProvider.Kind? =
        VectorStoreProvider.detectProvider(connectionString)

    @JvmStatic
    fun isVectorConnectionString(connectionString: String): Boolean =
        VectorStoreProvider.isVectorConnectionString(connectionString)

    @JvmStatic
    fun connect(connectionString: String): VectorStoreProvider =
        VectorStoreProvider.fromConnectionString(connectionString)

    @JvmStatic
    fun connect(
        connectionString: String,
        transport: VectorStoreProvider.Transport,
    ): VectorStoreProvider = VectorStoreProvider.fromConnectionString(connectionString, transport)

    /** Maps an AN5 id onto the uint64 id NBase stores (same hash as every port). */
    @JvmStatic
    fun nbaseId(id: String): String = VectorStoreProvider.toNBaseId(id)

    /** Builds the NBase uint64 wire id for a model/row-id pair (`Model:id`). */
    @JvmStatic
    fun nbaseId(model: String, id: Any): String = VectorStoreProvider.toNBaseId("$model:$id")

    /** FNV-1a 64-bit hash of the UTF-8 bytes of `value`, masked to 63 bits. */
    @JvmStatic
    fun nbaseHash(value: String): String = VectorStoreProvider.hashNBaseId(value)

    /** Recovers the AN5 id a search hit was written with from metadata or wire id. */
    @JvmStatic
    @JvmOverloads
    fun nbaseResolve(wireId: String, metadata: Map<String, Any?>? = null): String =
        VectorStoreProvider.resolveNBaseId(wireId, metadata)

    /** Creates a [VectorStoreProvider.VectorRecord] without requiring nested Java imports. */
    @JvmStatic
    @JvmOverloads
    fun record(
        id: String,
        vector: List<Double>,
        metadata: Map<String, Any?>? = null,
        text: String? = null,
    ): VectorStoreProvider.VectorRecord = VectorStoreProvider.VectorRecord(id, vector, metadata, text)

    @JvmStatic
    fun listCollections(store: VectorStoreProvider): Map<String, Any?> = store.listCollections()

    /** Discovers live collections/namespaces across NBase, Qdrant, Chroma, Pinecone, Weaviate, and Milvus. */
    @JvmStatic
    fun listVectorCollections(store: VectorStoreProvider): List<String> = store.listVectorCollections()

    @JvmStatic
    fun getCollection(store: VectorStoreProvider, name: String): Map<String, Any?> = store.getCollection(name)

    @JvmStatic
    @JvmOverloads
    fun createCollection(
        store: VectorStoreProvider,
        name: String,
        dim: Int,
        metric: String = "cosine",
        cacheSize: Int? = null,
    ): Map<String, Any?> = store.createCollection(name, dim, metric, cacheSize)

    @JvmStatic
    fun deleteCollection(store: VectorStoreProvider, name: String): Map<String, Any?> = store.deleteCollection(name)

    @JvmStatic
    fun collectionExists(store: VectorStoreProvider, name: String): Boolean = store.collectionExists(name)

    @JvmStatic
    @JvmOverloads
    fun ensureCollection(
        store: VectorStoreProvider,
        name: String,
        dim: Int,
        metric: String = "cosine",
        cacheSize: Int? = null,
    ): Map<String, Any?> = store.ensureCollection(name, dim, metric, cacheSize)

    @JvmStatic
    @JvmOverloads
    fun searchText(
        store: VectorStoreProvider,
        query: String,
        k: Int = 10,
        includeText: Boolean? = null,
        rerank: Boolean? = null,
        collection: String? = null,
    ): List<VectorStoreProvider.SearchHit> = store.searchText(query, k, includeText, rerank, collection)

    @JvmStatic
    @JvmOverloads
    fun searchHybrid(
        store: VectorStoreProvider,
        vector: List<Double>? = null,
        text: String? = null,
        k: Int = 10,
        metric: String = "cosine",
        alpha: Double? = null,
        rrfK: Int? = null,
        rerank: Boolean? = null,
        includeText: Boolean? = null,
        collection: String? = null,
    ): List<VectorStoreProvider.SearchHit> =
        store.searchHybrid(vector, text, k, metric, alpha, rrfK, rerank, includeText, collection)
}
