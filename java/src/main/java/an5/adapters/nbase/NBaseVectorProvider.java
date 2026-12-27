package an5.adapters.nbase;

import an5.adapters.vector.VectorStoreProvider;
import an5.adapters.vector.WireProvider;

import java.io.IOException;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;

/**
 * NBase wire contract.
 *
 * <p>NBase stores {@code uint64} ids, so every non-numeric AN5 id is folded
 * onto a 63-bit FNV-1a hash of the UTF-8 bytes of the logical id. The hash is
 * identical in every language port and the original id travels in the vector
 * metadata. Upsert always sends a {@code vectors} array and search uses
 * {@code query}/{@code metric}/{@code mode} with {@code distance} results.</p>
 */
public final class NBaseVectorProvider implements WireProvider {

    private static final long FNV_OFFSET = 0xcbf29ce484222325L;
    private static final long FNV_PRIME = 0x100000001b3L;
    private static final long INT63_MAX = 0x7fffffffffffffffL;
    private static final BigInteger UINT64_MAX = new BigInteger("18446744073709551615");

    /** FNV-1a 64-bit hash of the UTF-8 bytes of {@code value}, masked to 63 bits. */
    public static String hashNBaseId(String value) {
        long h = FNV_OFFSET;
        for (byte b : value.getBytes(StandardCharsets.UTF_8)) {
            h ^= (b & 0xffL);
            h *= FNV_PRIME;
        }
        return Long.toString(h & INT63_MAX);
    }

    /** Maps an AN5 id onto the uint64 id space NBase requires. */
    public static String toNBaseId(String id) {
        if (id != null && id.matches("\\d{1,20}")) {
            BigInteger n = new BigInteger(id);
            if (n.compareTo(UINT64_MAX) <= 0) return n.toString();
        }
        return hashNBaseId(String.valueOf(id));
    }

    /** Recovers the AN5 id a search hit was written with from metadata first or legacy {@code Model:id} id. */
    public static String resolveNBaseId(String wireId, Map<String, Object> metadata) {
        return resolveNBaseId(wireId, metadata, "an5Id", "an5Model");
    }

    /** Recovers the AN5 id a search hit was written with using custom id/model metadata keys. */
    public static String resolveNBaseId(
            String wireId, Map<String, Object> metadata, String idField, String modelField) {
        String idKey = (idField != null && !idField.trim().isEmpty()) ? idField.trim() : "an5Id";
        String modelKey = (modelField != null && !modelField.trim().isEmpty()) ? modelField.trim() : "an5Model";
        String raw = "";
        String model = "";
        if (metadata != null) {
            Object idVal = metadata.get(idKey);
            if (idVal != null) raw = String.valueOf(idVal);
            Object modelVal = metadata.get(modelKey);
            if (modelVal != null) model = String.valueOf(modelVal);
        }
        if (!raw.isEmpty()) {
            return !model.isEmpty() ? model + ":" + raw : raw;
        }
        if (wireId == null || wireId.matches("\\d+")) return "";
        int colon = wireId.indexOf(':');
        return colon >= 0 ? wireId.substring(colon + 1) : wireId;
    }

    @Override
    public boolean health(VectorStoreProvider client) throws IOException, InterruptedException {
        String res = client.call("GET", "/health", null);
        VectorStoreProvider.checkNBaseHealth(res);
        return true;
    }

    public static String validateCollectionName(String name) {
        String col = name == null ? "" : name.trim();
        if (!col.matches("[A-Za-z0-9_-]{1,64}")) {
            throw new IllegalArgumentException("NBase collection name must match [A-Za-z0-9_-]{1,64}.");
        }
        return col;
    }

    public static String scopedPath(VectorStoreProvider client, String path) {
        String raw = client.collection();
        String col = raw == null ? "" : raw.trim();
        if (col.isEmpty() || "default".equalsIgnoreCase(col)) {
            return path;
        }
        validateCollectionName(col);
        if (path.startsWith("/api/") && !path.startsWith("/api/collections")) {
            return "/api/collections/" + VectorStoreProvider.enc(col) + path.substring(4);
        }
        return path;
    }

    @Override
    public int upsert(VectorStoreProvider client, List<VectorStoreProvider.VectorRecord> vectors)
            throws IOException, InterruptedException {
        // nbase requires a `vectors` array of uint64 ids, even for a single
        // vector, and keeps the AN5 id in the vector metadata.
        StringBuilder sb = new StringBuilder("{\"vectors\":[");
        for (int i = 0; i < vectors.size(); i++) {
            if (i > 0) sb.append(',');
            VectorStoreProvider.VectorRecord r = vectors.get(i);
            sb.append("{\"id\":").append(VectorStoreProvider.quote(toNBaseId(r.id)))
              .append(",\"vector\":").append(VectorStoreProvider.vecJson(r.vector));
            String meta = VectorStoreProvider.metadataJson(r.metadata);
            if (meta != null) sb.append(",\"metadata\":").append(meta);
            if (r.text != null && !r.text.isEmpty()) {
                sb.append(",\"text\":").append(VectorStoreProvider.quote(r.text));
            }
            sb.append('}');
        }
        sb.append("]}");
        client.call("POST", scopedPath(client, "/api/vectors"), sb.toString());
        return vectors.size();
    }

    @Override
    public String search(VectorStoreProvider client, List<Double> vector, int k, String metric)
            throws IOException, InterruptedException {
        StringBuilder sb = new StringBuilder("{\"query\":").append(VectorStoreProvider.vecJson(vector))
                .append(",\"k\":").append(k)
                .append(",\"metric\":").append(VectorStoreProvider.quote(metric == null ? "cosine" : metric))
                .append(",\"includeMetadata\":true");
        String mode = client.method();
        if (mode != null && !mode.isEmpty()) {
            sb.append(",\"mode\":").append(VectorStoreProvider.quote("clustered".equals(mode) ? "auto" : mode));
        }
        return client.call("POST", scopedPath(client, "/api/search"), sb.append('}').toString());
    }

    public String searchText(
            VectorStoreProvider client, String query, int k, Boolean includeText, Boolean rerank)
            throws IOException, InterruptedException {
        if (query == null) throw new IllegalArgumentException("query must not be null.");
        StringBuilder sb = new StringBuilder("{\"query\":").append(VectorStoreProvider.quote(query))
                .append(",\"k\":").append(k)
                .append(",\"includeMetadata\":true");
        appendOptionalSearchFields(sb, client, null, null, rerank, includeText);
        return client.call("POST", scopedPath(client, "/api/search/text"), sb.append('}').toString());
    }

    public String searchHybrid(
            VectorStoreProvider client,
            List<Double> vector,
            String text,
            int k,
            String metric,
            Double alpha,
            Integer rrfK,
            Boolean rerank,
            Boolean includeText)
            throws IOException, InterruptedException {
        boolean hasVec = vector != null && !vector.isEmpty();
        boolean hasText = text != null && !text.trim().isEmpty();
        if (!hasVec && !hasText) {
            throw new IllegalArgumentException("Provide a query vector or non-empty text.");
        }
        StringBuilder sb = new StringBuilder("{\"query\":")
                .append(hasVec ? VectorStoreProvider.vecJson(vector) : "null")
                .append(",\"text\":").append(text != null ? VectorStoreProvider.quote(text) : "null")
                .append(",\"k\":").append(k)
                .append(",\"metric\":").append(VectorStoreProvider.quote(metric == null ? "cosine" : metric))
                .append(",\"includeMetadata\":true");
        appendOptionalSearchFields(sb, client, alpha, rrfK, rerank, includeText);
        return client.call("POST", scopedPath(client, "/api/search/hybrid"), sb.append('}').toString());
    }

    private static void appendOptionalSearchFields(
            StringBuilder sb,
            VectorStoreProvider client,
            Double alpha,
            Integer rrfK,
            Boolean rerank,
            Boolean includeText) {
        String mode = client.method();
        if (mode != null && !mode.isEmpty()) {
            sb.append(",\"mode\":").append(VectorStoreProvider.quote("clustered".equals(mode) ? "auto" : mode));
        }
        if (alpha != null) sb.append(",\"alpha\":").append(alpha);
        if (rrfK != null) sb.append(",\"rrfK\":").append(rrfK);
        if (rerank != null) sb.append(",\"rerank\":").append(rerank.booleanValue());
        if (includeText != null) sb.append(",\"includeText\":").append(includeText.booleanValue());
    }

    @Override
    public int delete(VectorStoreProvider client, List<String> ids)
            throws IOException, InterruptedException {
        for (String id : ids) {
            client.call("DELETE", scopedPath(client, "/api/vectors/" + VectorStoreProvider.enc(toNBaseId(id))), null);
        }
        return ids.size();
    }
}
