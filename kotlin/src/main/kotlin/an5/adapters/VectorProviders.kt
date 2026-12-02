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

    /** Maps an AN5 id onto the uint64 id NBase stores (same hash as every port). */
    @JvmStatic
    fun nbaseId(id: String): String = VectorStoreProvider.toNBaseId(id)

    /** FNV-1a 64-bit hash of the UTF-8 bytes of `value`, masked to 63 bits. */
    @JvmStatic
    fun nbaseHash(value: String): String = VectorStoreProvider.hashNBaseId(value)
}
