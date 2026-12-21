package an5.adapters.vector;

import an5.adapters.chroma.ChromaVectorProvider;
import an5.adapters.milvus.MilvusVectorProvider;
import an5.adapters.nbase.NBaseVectorProvider;
import an5.adapters.pinecone.PineconeVectorProvider;
import an5.adapters.qdrant.QdrantVectorProvider;
import an5.adapters.weaviate.WeaviateVectorProvider;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.UnsupportedEncodingException;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.*;

/**
 * Unified vector database client for AN5 ORM (Java) using {@code java.net.HttpURLConnection}.
 * Supports NBase, Qdrant, Chroma, Pinecone, Weaviate, and Milvus with zero external dependencies,
 * fully compatible with Java 8 / Android bytecode targets.
 *
 * <p>This class owns connection parsing, the shared JSON helpers and dispatch. Each
 * backend lives in its own package ({@code an5.adapters.nbase}, {@code .qdrant}, ...)
 * behind the internal {@link WireProvider} contract.</p>
 */
public final class VectorStoreProvider {

    public enum Kind {
        NBASE("nbase"),
        QDRANT("qdrant"),
        CHROMA("chroma"),
        PINECONE("pinecone"),
        WEAVIATE("weaviate"),
        MILVUS("milvus");

        private final String id;

        Kind(String id) {
            this.id = id;
        }

        public String id() {
            return id;
        }
    }

    public static final class VectorRecord {
        public final String id;
        public final List<Double> vector;
        public final Map<String, Object> metadata;

        public VectorRecord(String id, List<Double> vector, Map<String, Object> metadata) {
            this.id = id;
            this.vector = vector;
            this.metadata = metadata;
        }
    }

    public static final class SearchHit {
        public final String id;
        public final double distance;
        public final Map<String, Object> metadata;

        public SearchHit(String id, double distance, Map<String, Object> metadata) {
            this.id = id;
            this.distance = distance;
            this.metadata = metadata;
        }
    }

    @FunctionalInterface
    public interface Transport {
        String request(String method, String url, Map<String, String> headers, String body, Duration timeout)
                throws IOException, InterruptedException;
    }

    private static final Transport DEFAULT_TRANSPORT = (method, urlStr, headers, body, timeout) -> {
        URL url = URI.create(urlStr).toURL();
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        int timeoutMs = (int) Math.min(timeout.toMillis(), (long) Integer.MAX_VALUE);
        conn.setConnectTimeout(timeoutMs);
        conn.setReadTimeout(timeoutMs);
        conn.setRequestMethod(method);
        conn.setRequestProperty("Content-Type", "application/json");
        conn.setRequestProperty("Accept", "application/json");
        if (headers != null) {
            for (Map.Entry<String, String> entry : headers.entrySet()) {
                conn.setRequestProperty(entry.getKey(), entry.getValue());
            }
        }
        if (body != null && !body.isEmpty()) {
            conn.setDoOutput(true);
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bytes);
                os.flush();
            }
        }
        int code = conn.getResponseCode();
        InputStream is = (code >= 400) ? conn.getErrorStream() : conn.getInputStream();
        if (is == null) {
            if (code >= 400) {
                throw new IOException("HTTP " + code + " from " + urlStr);
            }
            return "";
        }
        StringBuilder resp = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
            char[] buf = new char[4096];
            int n;
            while ((n = reader.read(buf)) != -1) {
                resp.append(buf, 0, n);
            }
        }
        if (code >= 400) {
            throw new IOException("HTTP " + code + " from " + urlStr + ": " + resp.toString());
        }
        return resp.toString();
    };

    private final Kind kind;
    private final String endpoint;
    private final String collection;
    private final String namespace;
    private final String tenant;
    private final String database;
    private final String dbName;
    private final String token;
    private final Duration timeout;
    /** NBase search mode: auto, exact or hnsw. */
    private final String method;
    private final Transport transport;
    private final WireProvider wire;

    private VectorStoreProvider(
            Kind kind,
            String endpoint,
            String collection,
            String namespace,
            String tenant,
            String database,
            String dbName,
            String token,
            Duration timeout,
            String method,
            Transport transport) {
        this.kind = kind;
        this.endpoint = endpoint;
        this.collection = collection;
        this.namespace = namespace;
        this.tenant = tenant;
        this.database = database;
        this.dbName = dbName;
        this.token = token;
        this.timeout = timeout;
        this.method = method;
        this.transport = transport != null ? transport : DEFAULT_TRANSPORT;
        this.wire = wireFor(kind);
    }

    private static WireProvider wireFor(Kind kind) {
        switch (kind) {
            case NBASE:
                return new NBaseVectorProvider();
            case QDRANT:
                return new QdrantVectorProvider();
            case CHROMA:
                return new ChromaVectorProvider();
            case PINECONE:
                return new PineconeVectorProvider();
            case WEAVIATE:
                return new WeaviateVectorProvider();
            case MILVUS:
                return new MilvusVectorProvider();
            default:
                throw new IllegalArgumentException("Unhandled vector database kind: " + kind);
        }
    }

    /** FNV-1a 64-bit hash of the UTF-8 bytes of {@code value}, masked to 63 bits. */
    public static String hashNBaseId(String value) {
        return NBaseVectorProvider.hashNBaseId(value);
    }

    /** Maps an AN5 id onto the uint64 id space NBase requires. */
    public static String toNBaseId(String id) {
        return NBaseVectorProvider.toNBaseId(id);
    }

    /** Recovers the logical AN5 id a search hit was written with from metadata or wire id. */
    public static String resolveNBaseId(String wireId, Map<String, Object> metadata) {
        return NBaseVectorProvider.resolveNBaseId(wireId, metadata);
    }

    public static Kind detectProvider(String connStr) {
        if (connStr == null) return null;
        String lower = connStr.trim().toLowerCase(Locale.ROOT);
        for (Kind k : Kind.values()) {
            if (lower.startsWith(k.id + ":")) return k;
        }
        return null;
    }

    public static boolean isVectorConnectionString(String connStr) {
        return detectProvider(connStr) != null;
    }

    public static VectorStoreProvider fromConnectionString(String connStr) {
        return fromConnectionString(connStr, DEFAULT_TRANSPORT);
    }

    public static VectorStoreProvider fromConnectionString(String connStr, Transport transport) {
        Kind kind = detectProvider(connStr);
        if (kind == null) {
            throw new IllegalArgumentException("Unsupported vector database connection string: " + connStr);
        }
        String raw = connStr.trim();
        String rest = raw.substring(kind.id.length() + 1);
        if (rest.startsWith("//")) rest = rest.substring(2);
        String pathPart = rest;
        String queryPart = "";
        int qIdx = rest.indexOf('?');
        if (qIdx >= 0) {
            pathPart = rest.substring(0, qIdx);
            queryPart = rest.substring(qIdx + 1);
        }
        Map<String, String> params = new HashMap<>();
        for (String pair : queryPart.split("&")) {
            if (pair.isEmpty()) continue;
            int eq = pair.indexOf('=');
            if (eq > 0) {
                params.put(dec(pair.substring(0, eq)), dec(pair.substring(eq + 1)));
            }
        }
        String host = pathPart.trim().replaceAll("/+$", "");
        String pathParam = null;
        if (!host.isEmpty() && !host.contains("://")) {
            int slash = host.indexOf('/');
            if (slash >= 0) {
                pathParam = host.substring(slash + 1);
                host = host.substring(0, slash);
            }
        }
        String defaultScheme = kind == Kind.PINECONE ? "https" : "http";
        String fallbackHost;
        switch (kind) {
            case NBASE:
                fallbackHost = "localhost:1307";
                break;
            case QDRANT:
                fallbackHost = "localhost:6333";
                break;
            case CHROMA:
                fallbackHost = "localhost:8000";
                break;
            case PINECONE:
                fallbackHost = "localhost";
                break;
            case WEAVIATE:
                fallbackHost = "localhost:8080";
                break;
            case MILVUS:
                fallbackHost = "localhost:19530";
                break;
            default:
                fallbackHost = "localhost";
                break;
        }
        String endpoint = host.isEmpty()
                ? defaultScheme + "://" + fallbackHost
                : (host.contains("://") ? host : defaultScheme + "://" + host);
        String defaultCol = kind == Kind.WEAVIATE ? "An5Vector" : "an5";
        String col = params.getOrDefault("collection",
                params.getOrDefault("className", pathParam != null && !pathParam.isEmpty() ? pathParam : defaultCol));
        String ns = params.getOrDefault("namespace", kind == Kind.PINECONE ? pathParam : null);
        String tok = params.getOrDefault("apiKey", params.get("token"));
        long ms = 30_000L;
        if (params.containsKey("timeoutMs")) {
            try { ms = Long.parseLong(params.get("timeoutMs")); } catch (NumberFormatException ignored) {}
        }
        return new VectorStoreProvider(
                kind,
                endpoint,
                col,
                ns,
                params.getOrDefault("tenant", "default_tenant"),
                params.getOrDefault("database", "default_database"),
                params.get("dbName"),
                tok,
                Duration.ofMillis(Math.max(ms, 100L)),
                params.get("method"),
                transport);
    }

    public Kind getKind() { return kind; }
    public String getEndpoint() { return endpoint; }

    public String collection() { return collection; }
    public String namespace() { return namespace; }
    public String tenant() { return tenant; }
    public String database() { return database; }
    public String dbName() { return dbName; }
    public String method() { return method; }

    private Map<String, String> headers() {
        Map<String, String> h = new HashMap<>();
        if (token != null && !token.isEmpty()) {
            if (kind == Kind.QDRANT || kind == Kind.PINECONE) {
                h.put("api-key", token);
            } else {
                h.put("Authorization", "Bearer " + token);
            }
        }
        return h;
    }

    public String call(String method, String path, String body) throws IOException, InterruptedException {
        return transport.request(method, endpoint + path, headers(), body, timeout);
    }

    public boolean health() {
        try {
            return wire.health(this);
        } catch (Exception e) {
            return false;
        }
    }

    public int upsert(List<VectorRecord> vectors) throws IOException, InterruptedException {
        if (vectors == null || vectors.isEmpty()) return 0;
        return wire.upsert(this, vectors);
    }

    public String searchRaw(List<Double> vector, int k) throws IOException, InterruptedException {
        return searchRaw(vector, k, "cosine");
    }

    /**
     * Runs a similarity search. {@code metric} is nbase's metric name: cosine,
     * euclidean, dot, etc. NBase reads {@code query}/{@code metric}/{@code mode}
     * and returns {@code distance}; the old {@code vector}/{@code distanceMetric}
     * keys were silently ignored.
     */
    public String searchRaw(List<Double> vector, int k, String metric) throws IOException, InterruptedException {
        return wire.search(this, vector, k, metric);
    }

    public int delete(List<String> ids) throws IOException, InterruptedException {
        if (ids == null || ids.isEmpty()) return 0;
        return wire.delete(this, ids);
    }

    /** Serialises a metadata value without pulling in a JSON dependency. */
    public static String jsonValue(Object value) {
        if (value == null) return "null";
        if (value instanceof String) return quote((String) value);
        if (value instanceof Number || value instanceof Boolean) return String.valueOf(value);
        if (value instanceof Map) {
            StringBuilder sb = new StringBuilder("{");
            boolean first = true;
            for (Map.Entry<?, ?> e : ((Map<?, ?>) value).entrySet()) {
                if (!first) sb.append(',');
                first = false;
                sb.append(quote(String.valueOf(e.getKey()))).append(':').append(jsonValue(e.getValue()));
            }
            return sb.append('}').toString();
        }
        if (value instanceof Collection) {
            StringBuilder sb = new StringBuilder("[");
            boolean first = true;
            for (Object item : (Collection<?>) value) {
                if (!first) sb.append(',');
                first = false;
                sb.append(jsonValue(item));
            }
            return sb.append(']').toString();
        }
        return quote(String.valueOf(value));
    }

    public static String metadataJson(Map<String, Object> metadata) {
        if (metadata == null || metadata.isEmpty()) return null;
        StringBuilder sb = new StringBuilder("{");
        boolean first = true;
        for (Map.Entry<String, Object> e : metadata.entrySet()) {
            if (!first) sb.append(',');
            first = false;
            sb.append(quote(e.getKey())).append(':').append(jsonValue(e.getValue()));
        }
        return sb.append('}').toString();
    }

    public static String enc(String s) {
        try {
            return URLEncoder.encode(s, "UTF-8").replace("+", "%20");
        } catch (UnsupportedEncodingException e) {
            throw new RuntimeException(e);
        }
    }

    private static String dec(String s) {
        try {
            return URLDecoder.decode(s, "UTF-8");
        } catch (UnsupportedEncodingException e) {
            throw new RuntimeException(e);
        }
    }

    public static String quote(String s) {
        if (s == null) return "null";
        StringBuilder sb = new StringBuilder(s.length() + 2).append('"');
        for (int i = 0; i < s.length(); i++) {
            char ch = s.charAt(i);
            switch (ch) {
                case '\\': sb.append("\\\\"); break;
                case '"': sb.append("\\\""); break;
                case '\b': sb.append("\\b"); break;
                case '\f': sb.append("\\f"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                default:
                    if (ch < 0x20) {
                        sb.append(String.format(Locale.ROOT, "\\u%04x", (int) ch));
                    } else {
                        sb.append(ch);
                    }
                    break;
            }
        }
        return sb.append('"').toString();
    }

    public static String jsonStringArray(List<String> values) {
        StringBuilder sb = new StringBuilder("[");
        for (int i = 0; i < values.size(); i++) {
            if (i > 0) sb.append(',');
            sb.append(quote(values.get(i)));
        }
        return sb.append(']').toString();
    }

    public static String vecJson(List<Double> v) {
        StringBuilder sb = new StringBuilder("[");
        for (int i = 0; i < v.size(); i++) {
            if (i > 0) sb.append(',');
            sb.append(v.get(i));
        }
        sb.append(']');
        return sb.toString();
    }
}
