package an5.adapters.vector;

import an5.adapters.chroma.ChromaVectorProvider;
import an5.adapters.milvus.MilvusVectorProvider;
import an5.adapters.nbase.NBaseVectorProvider;
import an5.adapters.pinecone.PineconeVectorProvider;
import an5.adapters.qdrant.QdrantVectorProvider;
import an5.adapters.weaviate.WeaviateVectorProvider;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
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
        public final String text;

        public VectorRecord(String id, List<Double> vector, Map<String, Object> metadata) {
            this(id, vector, metadata, null);
        }

        public VectorRecord(String id, List<Double> vector, Map<String, Object> metadata, String text) {
            this.id = id;
            this.vector = vector;
            this.metadata = metadata;
            this.text = text;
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
    private final String idField;
    private final String modelField;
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
            String idField,
            String modelField,
            Transport transport,
            WireProvider existingWire) {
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
        this.idField = (idField != null && !idField.trim().isEmpty()) ? idField.trim() : "an5Id";
        this.modelField = (modelField != null && !modelField.trim().isEmpty()) ? modelField.trim() : "an5Model";
        this.transport = transport != null ? transport : DEFAULT_TRANSPORT;
        this.wire = existingWire != null ? existingWire : wireFor(kind);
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

    /** Recovers the logical AN5 id using custom metadata field names. */
    public static String resolveNBaseId(
            String wireId, Map<String, Object> metadata, String idField, String modelField) {
        return NBaseVectorProvider.resolveNBaseId(wireId, metadata, idField, modelField);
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
                String k = dec(pair.substring(0, eq));
                String v = dec(pair.substring(eq + 1));
                if (!v.isEmpty()) {
                    params.put(k, v);
                }
            }
        }
        String host = pathPart.trim().replaceAll("/+$", "");
        String pathParam = null;
        if (!host.isEmpty() && !host.contains("://")) {
            int slash = host.indexOf('/');
            if (slash >= 0) {
                String decodedTail = decPath(host.substring(slash + 1));
                if (!decodedTail.isEmpty()) {
                    pathParam = decodedTail;
                }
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
        String col = kind == Kind.NBASE
                ? params.getOrDefault("collection", params.getOrDefault("namespace", ""))
                : params.getOrDefault("collection",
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
                params.get("idField"),
                params.get("modelField"),
                transport,
                null);
    }

    public Kind getKind() { return kind; }
    public String getEndpoint() { return endpoint; }

    public String collection() { return collection; }
    public String namespace() { return namespace; }
    public String tenant() { return tenant; }
    public String database() { return database; }
    public String dbName() { return dbName; }
    public String method() { return method; }
    public String idField() { return idField; }
    public String modelField() { return modelField; }

    /** Returns a shallow view of this client with collection/namespace overridden for a single call. */
    public VectorStoreProvider withCollection(String collectionOverride, String namespaceOverride) {
        String colOver = collectionOverride != null ? collectionOverride.trim() : "";
        String nsOver = namespaceOverride != null ? namespaceOverride.trim() : "";
        if (colOver.isEmpty() && nsOver.isEmpty()) {
            return this;
        }
        String nextCol = !colOver.isEmpty()
                ? colOver
                : (kind == Kind.NBASE && !nsOver.isEmpty() ? nsOver : this.collection);
        String nextNs = !nsOver.isEmpty() ? nsOver : this.namespace;
        return new VectorStoreProvider(
                kind,
                endpoint,
                nextCol,
                nextNs,
                tenant,
                database,
                dbName,
                token,
                timeout,
                method,
                idField,
                modelField,
                transport,
                wire);
    }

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
        return upsert(vectors, null);
    }

    public int upsert(List<VectorRecord> vectors, String collectionOverride)
            throws IOException, InterruptedException {
        if (vectors == null || vectors.isEmpty()) return 0;
        VectorStoreProvider scoped = withCollection(collectionOverride, null);
        return scoped.wire.upsert(scoped, vectors);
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

    /** Executes similarity search and parses provider results into normalized {@link SearchHit} items. */
    public List<SearchHit> search(List<Double> vector, int k, String metric)
            throws IOException, InterruptedException {
        return search(vector, k, metric, null, null);
    }

    /** Executes similarity search with optional per-call collection and namespace overrides. */
    public List<SearchHit> search(
            List<Double> vector, int k, String metric, String collectionOverride, String namespaceOverride)
            throws IOException, InterruptedException {
        VectorStoreProvider scoped = withCollection(collectionOverride, namespaceOverride);
        String effectiveMetric = (metric == null || metric.trim().isEmpty())
                ? "cosine"
                : metric.trim().toLowerCase(Locale.ROOT);
        int limit = k > 0 ? k : 10;
        String raw = scoped.wire.search(scoped, vector, limit, effectiveMetric);
        return parseSearchHits(scoped, raw, effectiveMetric);
    }

    public int delete(List<String> ids) throws IOException, InterruptedException {
        return delete(ids, null);
    }

    public int delete(List<String> ids, String collectionOverride)
            throws IOException, InterruptedException {
        if (ids == null || ids.isEmpty()) return 0;
        VectorStoreProvider scoped = withCollection(collectionOverride, null);
        return scoped.wire.delete(scoped, ids);
    }

    private void requireNBase(String op) {
        if (kind != Kind.NBASE) {
            throw new IllegalStateException(op + " requires an NBase vector store provider.");
        }
    }

    private static boolean isHttp404(IOException ex) {
        String msg = ex.getMessage();
        return msg != null && (msg.contains("HTTP 404") || msg.contains(" 404:"));
    }

    /** Lists collections on the NBase server. */
    public Map<String, Object> listCollections() throws IOException, InterruptedException {
        requireNBase("listCollections");
        return asStringMap(new SimpleJson(call("GET", "/api/collections", null)).parseValue());
    }

    /** Discovers live collections or namespaces across all 6 external vector providers. */
    public List<String> listVectorCollections() throws IOException, InterruptedException {
        List<String> names = new ArrayList<String>();
        switch (kind) {
            case NBASE: {
                Map<String, Object> root = asStringMap(new SimpleJson(call("GET", "/api/collections", null)).parseValue());
                for (Object itemObj : asObjectList(root.get("collections"))) {
                    if (itemObj instanceof String) {
                        String trimmed = ((String) itemObj).trim();
                        if (!trimmed.isEmpty()) names.add(trimmed);
                    } else {
                        String name = asIdString(asStringMap(itemObj).get("name")).trim();
                        if (!name.isEmpty()) names.add(name);
                    }
                }
                return names;
            }
            case QDRANT: {
                Map<String, Object> root = asStringMap(new SimpleJson(call("GET", "/collections", null)).parseValue());
                Map<String, Object> result = asStringMap(root.get("result"));
                for (Object itemObj : asObjectList(result.get("collections"))) {
                    String name = asIdString(asStringMap(itemObj).get("name")).trim();
                    if (!name.isEmpty()) names.add(name);
                }
                return names;
            }
            case CHROMA: {
                String path = "/api/v2/tenants/" + enc(tenant) + "/databases/" + enc(database) + "/collections";
                Object parsed = new SimpleJson(call("GET", path, null)).parseValue();
                List<Object> items = parsed instanceof List<?>
                        ? asObjectList(parsed)
                        : asObjectList(asStringMap(parsed).get("collections"));
                for (Object itemObj : items) {
                    if (itemObj instanceof String) {
                        String trimmed = ((String) itemObj).trim();
                        if (!trimmed.isEmpty()) names.add(trimmed);
                    } else {
                        String name = asIdString(asStringMap(itemObj).get("name")).trim();
                        if (!name.isEmpty()) names.add(name);
                    }
                }
                return names;
            }
            case PINECONE: {
                Map<String, Object> root = asStringMap(
                        new SimpleJson(call("POST", "/describe_index_stats", "{}")).parseValue());
                Map<String, Object> ns = asStringMap(root.get("namespaces"));
                for (String key : ns.keySet()) {
                    if (key != null) {
                        String trimmed = key.trim();
                        if (!trimmed.isEmpty()) names.add(trimmed);
                    }
                }
                return names;
            }
            case WEAVIATE: {
                Map<String, Object> root = asStringMap(new SimpleJson(call("GET", "/v1/schema", null)).parseValue());
                for (Object itemObj : asObjectList(root.get("classes"))) {
                    Map<String, Object> cls = asStringMap(itemObj);
                    String name = asIdString(cls.get("class")).trim();
                    if (name.isEmpty()) name = asIdString(cls.get("name")).trim();
                    if (!name.isEmpty()) names.add(name);
                }
                return names;
            }
            case MILVUS: {
                String body = dbName != null && !dbName.isEmpty()
                        ? "{\"dbName\":" + quote(dbName) + "}"
                        : "{}";
                String raw = call("POST", "/v2/vectordb/collections/list", body);
                checkMilvusCode(raw, "/v2/vectordb/collections/list");
                Map<String, Object> root = asStringMap(new SimpleJson(raw).parseValue());
                Object data = root.get("data");
                List<Object> items = data instanceof List<?>
                        ? asObjectList(data)
                        : asObjectList(asStringMap(data).get("collections"));
                for (Object itemObj : items) {
                    if (itemObj instanceof String) {
                        String trimmed = ((String) itemObj).trim();
                        if (!trimmed.isEmpty()) names.add(trimmed);
                    } else {
                        Map<String, Object> rec = asStringMap(itemObj);
                        String name = asIdString(rec.get("collectionName")).trim();
                        if (name.isEmpty()) name = asIdString(rec.get("name")).trim();
                        if (!name.isEmpty()) names.add(name);
                    }
                }
                return names;
            }
            default:
                return names;
        }
    }

    /** Fetches metadata for a single NBase collection. */
    public Map<String, Object> getCollection(String name) throws IOException, InterruptedException {
        requireNBase("getCollection");
        String col = NBaseVectorProvider.validateCollectionName(name);
        return asStringMap(new SimpleJson(call("GET", "/api/collections/" + enc(col), null)).parseValue());
    }

    /** Creates an NBase collection. */
    public Map<String, Object> createCollection(String name, int dim)
            throws IOException, InterruptedException {
        return createCollection(name, dim, "cosine", null);
    }

    /** Creates an NBase collection with explicit metric and optional cacheSize. */
    public Map<String, Object> createCollection(String name, int dim, String metric, Integer cacheSize)
            throws IOException, InterruptedException {
        requireNBase("createCollection");
        String col = NBaseVectorProvider.validateCollectionName(name);
        if (dim < 1 || dim > 65536) {
            throw new IllegalArgumentException("dim must be an integer in 1..65536.");
        }
        String normMetric = (metric == null || metric.trim().isEmpty())
                ? "cosine"
                : metric.trim().toLowerCase(Locale.ROOT);
        if (!"cosine".equals(normMetric) && !"euclidean".equals(normMetric) && !"dot".equals(normMetric)) {
            throw new IllegalArgumentException("Invalid metric: " + metric);
        }
        StringBuilder sb = new StringBuilder("{\"name\":").append(quote(col))
                .append(",\"dim\":").append(dim)
                .append(",\"metric\":").append(quote(normMetric));
        if (cacheSize != null) {
            if (cacheSize.intValue() < 0) {
                throw new IllegalArgumentException("cacheSize must be non-negative.");
            }
            sb.append(",\"cacheSize\":").append(cacheSize.intValue());
        }
        String raw = call("POST", "/api/collections", sb.append('}').toString());
        return asStringMap(new SimpleJson(raw).parseValue());
    }

    /** Deletes an NBase collection (refusing {@code default}). */
    public Map<String, Object> deleteCollection(String name) throws IOException, InterruptedException {
        requireNBase("deleteCollection");
        String col = NBaseVectorProvider.validateCollectionName(name);
        if ("default".equalsIgnoreCase(col)) {
            throw new IllegalArgumentException("Cannot delete the default collection.");
        }
        return asStringMap(new SimpleJson(call("DELETE", "/api/collections/" + enc(col), null)).parseValue());
    }

    /** Returns true if an NBase collection exists, false on HTTP 404. */
    public boolean collectionExists(String name) throws IOException, InterruptedException {
        requireNBase("collectionExists");
        try {
            getCollection(name);
            return true;
        } catch (IOException ex) {
            if (isHttp404(ex)) return false;
            throw ex;
        }
    }

    /** Returns the NBase collection if present, or creates it when HTTP 404 is returned. */
    public Map<String, Object> ensureCollection(String name, int dim, String metric, Integer cacheSize)
            throws IOException, InterruptedException {
        requireNBase("ensureCollection");
        try {
            return getCollection(name);
        } catch (IOException ex) {
            if (isHttp404(ex)) return createCollection(name, dim, metric, cacheSize);
            throw ex;
        }
    }

    /** Executes BM25 text search on NBase. */
    public List<SearchHit> searchText(
            String query, int k, Boolean includeText, Boolean rerank, String collectionOverride)
            throws IOException, InterruptedException {
        requireNBase("searchText");
        VectorStoreProvider scoped = withCollection(collectionOverride, null);
        int limit = k > 0 ? k : 10;
        String raw = ((NBaseVectorProvider) scoped.wire).searchText(scoped, query, limit, includeText, rerank);
        return parseSearchHits(scoped, raw, "cosine");
    }

    /** Executes dense + BM25 hybrid search on NBase. */
    public List<SearchHit> searchHybrid(
            List<Double> vector,
            String text,
            int k,
            String metric,
            Double alpha,
            Integer rrfK,
            Boolean rerank,
            Boolean includeText,
            String collectionOverride)
            throws IOException, InterruptedException {
        requireNBase("searchHybrid");
        VectorStoreProvider scoped = withCollection(collectionOverride, null);
        String effectiveMetric = (metric == null || metric.trim().isEmpty())
                ? "cosine"
                : metric.trim().toLowerCase(Locale.ROOT);
        int limit = k > 0 ? k : 10;
        String raw = ((NBaseVectorProvider) scoped.wire).searchHybrid(
                scoped, vector, text, limit, effectiveMetric, alpha, rrfK, rerank, includeText);
        return parseSearchHits(scoped, raw, effectiveMetric);
    }

    private static List<SearchHit> parseSearchHits(
            VectorStoreProvider scoped, String rawJson, String metric) {
        if (rawJson == null || rawJson.trim().isEmpty()) {
            return Collections.emptyList();
        }
        Object parsed = new SimpleJson(rawJson).parseValue();
        Map<String, Object> root = asStringMap(parsed);
        List<SearchHit> hits = new ArrayList<SearchHit>();
        switch (scoped.kind) {
            case NBASE: {
                for (Object itemObj : asObjectList(root.get("results"))) {
                    Map<String, Object> item = asStringMap(itemObj);
                    String wireId = asIdString(item.get("id"));
                    Map<String, Object> meta = asStringMap(item.get("metadata"));
                    String resolved = resolveNBaseId(wireId, meta, scoped.idField, scoped.modelField);
                    String finalId = !resolved.isEmpty() ? resolved : wireId;
                    hits.add(new SearchHit(finalId, asDouble(item.get("distance")), meta.isEmpty() ? null : meta));
                }
                break;
            }
            case QDRANT: {
                for (Object itemObj : asObjectList(root.get("result"))) {
                    Map<String, Object> item = asStringMap(itemObj);
                    String id = asIdString(item.get("id"));
                    double dist = similarityToDistance(asDouble(item.get("score")), metric);
                    Map<String, Object> meta = asStringMap(item.get("payload"));
                    hits.add(new SearchHit(id, dist, meta.isEmpty() ? null : meta));
                }
                break;
            }
            case CHROMA: {
                List<Object> idsOuter = asObjectList(root.get("ids"));
                List<Object> distsOuter = asObjectList(root.get("distances"));
                List<Object> metasOuter = asObjectList(root.get("metadatas"));
                List<Object> ids = idsOuter.isEmpty() ? Collections.emptyList() : asObjectList(idsOuter.get(0));
                List<Object> dists = distsOuter.isEmpty() ? Collections.emptyList() : asObjectList(distsOuter.get(0));
                List<Object> metas = metasOuter.isEmpty() ? Collections.emptyList() : asObjectList(metasOuter.get(0));
                for (int i = 0; i < ids.size(); i++) {
                    String id = asIdString(ids.get(i));
                    double dist = i < dists.size() ? asDouble(dists.get(i)) : 0.0;
                    Map<String, Object> meta = i < metas.size() ? asStringMap(metas.get(i)) : Collections.emptyMap();
                    hits.add(new SearchHit(id, dist, meta.isEmpty() ? null : meta));
                }
                break;
            }
            case PINECONE: {
                for (Object itemObj : asObjectList(root.get("matches"))) {
                    Map<String, Object> item = asStringMap(itemObj);
                    String id = asIdString(item.get("id"));
                    double dist = similarityToDistance(asDouble(item.get("score")), metric);
                    Map<String, Object> meta = asStringMap(item.get("metadata"));
                    hits.add(new SearchHit(id, dist, meta.isEmpty() ? null : meta));
                }
                break;
            }
            case WEAVIATE: {
                Map<String, Object> data = asStringMap(root.get("data"));
                Map<String, Object> getMap = asStringMap(data.get("Get"));
                List<Object> items = asObjectList(getMap.get(scoped.collection));
                if (items.isEmpty() && !getMap.isEmpty()) {
                    for (Object candidate : getMap.values()) {
                        items = asObjectList(candidate);
                        if (!items.isEmpty()) break;
                    }
                }
                for (Object itemObj : items) {
                    Map<String, Object> item = asStringMap(itemObj);
                    Map<String, Object> add = asStringMap(item.get("_additional"));
                    String id = asIdString(add.get("id"));
                    double dist = asDouble(add.get("distance"));
                    Map<String, Object> meta = new LinkedHashMap<String, Object>(item);
                    meta.remove("_additional");
                    hits.add(new SearchHit(id, dist, meta.isEmpty() ? null : meta));
                }
                break;
            }
            case MILVUS: {
                for (Object itemObj : asObjectList(root.get("data"))) {
                    Map<String, Object> item = asStringMap(itemObj);
                    String id = asIdString(item.get("id"));
                    double dist = asDouble(item.get("distance"));
                    Map<String, Object> meta = new LinkedHashMap<String, Object>(item);
                    meta.remove("id");
                    meta.remove("distance");
                    meta.remove("vector");
                    hits.add(new SearchHit(id, dist, meta.isEmpty() ? null : meta));
                }
                break;
            }
        }
        return hits;
    }

    private static double similarityToDistance(double score, String metric) {
        if ("euclidean".equals(metric)) return score;
        if ("dot".equals(metric)) return -score;
        return 1.0 - score;
    }

    private static String asIdString(Object value) {
        return value == null ? "" : String.valueOf(value);
    }

    private static double asDouble(Object value) {
        return value instanceof Number ? ((Number) value).doubleValue() : 0.0;
    }

    private static Map<String, Object> asStringMap(Object value) {
        Map<String, Object> out = new LinkedHashMap<String, Object>();
        if (value instanceof Map<?, ?>) {
            for (Map.Entry<?, ?> entry : ((Map<?, ?>) value).entrySet()) {
                if (entry.getKey() != null) {
                    out.put(String.valueOf(entry.getKey()), entry.getValue());
                }
            }
        }
        return out;
    }

    private static List<Object> asObjectList(Object value) {
        if (value instanceof List<?>) {
            return new ArrayList<Object>((List<?>) value);
        }
        return Collections.emptyList();
    }

    /** Zero-dependency recursive-descent JSON reader for parsing search responses. */
    private static final class SimpleJson {
        private final String src;
        private int pos;

        SimpleJson(String src) {
            this.src = src == null ? "" : src;
        }

        Object parseValue() {
            skipWs();
            if (pos >= src.length()) return null;
            char ch = src.charAt(pos);
            if (ch == '{') return parseObject();
            if (ch == '[') return parseArray();
            if (ch == '"') return parseString();
            if (ch == 't' && src.startsWith("true", pos)) { pos += 4; return Boolean.TRUE; }
            if (ch == 'f' && src.startsWith("false", pos)) { pos += 5; return Boolean.FALSE; }
            if (ch == 'n' && src.startsWith("null", pos)) { pos += 4; return null; }
            return parseNumber();
        }

        private Map<String, Object> parseObject() {
            Map<String, Object> obj = new LinkedHashMap<String, Object>();
            pos++;
            skipWs();
            if (pos < src.length() && src.charAt(pos) == '}') {
                pos++;
                return obj;
            }
            while (pos < src.length()) {
                skipWs();
                if (pos >= src.length() || src.charAt(pos) != '"') break;
                String key = parseString();
                skipWs();
                if (pos < src.length() && src.charAt(pos) == ':') pos++;
                Object val = parseValue();
                obj.put(key, val);
                skipWs();
                if (pos < src.length() && src.charAt(pos) == ',') {
                    pos++;
                } else {
                    if (pos < src.length() && src.charAt(pos) == '}') pos++;
                    break;
                }
            }
            return obj;
        }

        private List<Object> parseArray() {
            List<Object> arr = new ArrayList<Object>();
            pos++;
            skipWs();
            if (pos < src.length() && src.charAt(pos) == ']') {
                pos++;
                return arr;
            }
            while (pos < src.length()) {
                arr.add(parseValue());
                skipWs();
                if (pos < src.length() && src.charAt(pos) == ',') {
                    pos++;
                } else {
                    if (pos < src.length() && src.charAt(pos) == ']') pos++;
                    break;
                }
            }
            return arr;
        }

        private String parseString() {
            StringBuilder out = new StringBuilder();
            pos++;
            while (pos < src.length()) {
                char ch = src.charAt(pos++);
                if (ch == '"') return out.toString();
                if (ch != '\\') {
                    out.append(ch);
                    continue;
                }
                if (pos >= src.length()) break;
                char esc = src.charAt(pos++);
                switch (esc) {
                    case '"': case '\\': case '/': out.append(esc); break;
                    case 'b': out.append('\b'); break;
                    case 'f': out.append('\f'); break;
                    case 'n': out.append('\n'); break;
                    case 'r': out.append('\r'); break;
                    case 't': out.append('\t'); break;
                    case 'u':
                        if (pos + 4 <= src.length()) {
                            try {
                                out.append((char) Integer.parseInt(src.substring(pos, pos + 4), 16));
                            } catch (NumberFormatException ignored) {}
                            pos += 4;
                        }
                        break;
                    default: out.append(esc); break;
                }
            }
            return out.toString();
        }

        private Object parseNumber() {
            int start = pos;
            if (pos < src.length() && src.charAt(pos) == '-') pos++;
            while (pos < src.length() && Character.isDigit(src.charAt(pos))) pos++;
            boolean isFloat = false;
            if (pos < src.length() && src.charAt(pos) == '.') {
                isFloat = true;
                pos++;
                while (pos < src.length() && Character.isDigit(src.charAt(pos))) pos++;
            }
            if (pos < src.length() && (src.charAt(pos) == 'e' || src.charAt(pos) == 'E')) {
                isFloat = true;
                pos++;
                if (pos < src.length() && (src.charAt(pos) == '+' || src.charAt(pos) == '-')) pos++;
                while (pos < src.length() && Character.isDigit(src.charAt(pos))) pos++;
            }
            String token = src.substring(start, pos);
            if (token.isEmpty()) {
                pos++;
                return null;
            }
            if (!isFloat) {
                try {
                    return Long.valueOf(token);
                } catch (NumberFormatException ignored) {
                    // Unsigned uint64 > Long.MAX_VALUE stays exact as String for NBase IDs, or Double if numeric
                    return token;
                }
            }
            try {
                return Double.valueOf(token);
            } catch (NumberFormatException ignored) {
                return Double.valueOf(0.0);
            }
        }

        private void skipWs() {
            while (pos < src.length() && Character.isWhitespace(src.charAt(pos))) pos++;
        }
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

    private static String decPath(String s) {
        if (s == null || s.indexOf('%') < 0) return s == null ? "" : s;
        ByteArrayOutputStream out = new ByteArrayOutputStream(s.length());
        for (int i = 0; i < s.length(); i++) {
            char ch = s.charAt(i);
            if (ch == '%' && i + 2 < s.length()) {
                int hi = Character.digit(s.charAt(i + 1), 16);
                int lo = Character.digit(s.charAt(i + 2), 16);
                if (hi >= 0 && lo >= 0) {
                    out.write((hi << 4) | lo);
                    i += 2;
                    continue;
                }
            }
            byte[] utf8 = String.valueOf(ch).getBytes(StandardCharsets.UTF_8);
            out.write(utf8, 0, utf8.length);
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    /** Extracts a top-level raw JSON value slice from a JSON object string without external deps. */
    private static String scanTopLevelField(String json, String targetKey) {
        if (json == null) return null;
        int n = json.length();
        int i = 0;
        while (i < n && Character.isWhitespace(json.charAt(i))) i++;
        if (i >= n || json.charAt(i) != '{') return null;
        int depth = 0;
        boolean inString = false;
        boolean escaped = false;
        while (i < n) {
            char ch = json.charAt(i);
            if (inString) {
                if (escaped) {
                    escaped = false;
                } else if (ch == '\\') {
                    escaped = true;
                } else if (ch == '"') {
                    inString = false;
                }
                i++;
                continue;
            }
            if (ch == '"') {
                if (depth == 1) {
                    int keyEnd = i + 1;
                    boolean keyEsc = false;
                    StringBuilder keyBuf = new StringBuilder();
                    while (keyEnd < n) {
                        char kc = json.charAt(keyEnd);
                        if (keyEsc) {
                            keyBuf.append(kc);
                            keyEsc = false;
                        } else if (kc == '\\') {
                            keyEsc = true;
                        } else if (kc == '"') {
                            break;
                        } else {
                            keyBuf.append(kc);
                        }
                        keyEnd++;
                    }
                    int colon = keyEnd + 1;
                    while (colon < n && Character.isWhitespace(json.charAt(colon))) colon++;
                    if (colon < n && json.charAt(colon) == ':') {
                        int valStart = colon + 1;
                        while (valStart < n && Character.isWhitespace(json.charAt(valStart))) valStart++;
                        int valEnd = readJsonValueEnd(json, valStart);
                        if (targetKey.equals(keyBuf.toString()) && valStart < valEnd) {
                            return json.substring(valStart, valEnd).trim();
                        }
                        i = valEnd;
                        continue;
                    }
                }
                inString = true;
                i++;
                continue;
            }
            if (ch == '{' || ch == '[') depth++;
            else if (ch == '}' || ch == ']') depth--;
            i++;
        }
        return null;
    }

    private static int readJsonValueEnd(String json, int start) {
        int n = json.length();
        if (start >= n) return n;
        char first = json.charAt(start);
        if (first == '"') {
            int p = start + 1;
            boolean esc = false;
            while (p < n) {
                char c = json.charAt(p);
                if (esc) esc = false;
                else if (c == '\\') esc = true;
                else if (c == '"') return p + 1;
                p++;
            }
            return n;
        }
        if (first == '{' || first == '[') {
            int depth = 0;
            boolean inStr = false;
            boolean esc = false;
            int p = start;
            while (p < n) {
                char c = json.charAt(p);
                if (inStr) {
                    if (esc) esc = false;
                    else if (c == '\\') esc = true;
                    else if (c == '"') inStr = false;
                } else {
                    if (c == '"') inStr = true;
                    else if (c == '{' || c == '[') depth++;
                    else if (c == '}' || c == ']') {
                        depth--;
                        if (depth == 0) return p + 1;
                    }
                }
                p++;
            }
            return n;
        }
        int p = start;
        while (p < n) {
            char c = json.charAt(p);
            if (c == ',' || c == '}' || c == ']') break;
            p++;
        }
        return p;
    }

    public static void checkMilvusCode(String json, String path) throws IOException {
        String codeRaw = scanTopLevelField(json, "code");
        if (codeRaw == null) return;
        int code;
        try {
            code = Integer.parseInt(codeRaw);
        } catch (NumberFormatException ignored) {
            return;
        }
        if (code != 0 && code != 200) {
            String msgRaw = scanTopLevelField(json, "message");
            throw new IOException("Milvus " + path + " failed (code " + code + "): " + (msgRaw != null ? msgRaw : "unknown error"));
        }
    }

    public static void checkNBaseHealth(String json) throws IOException {
        String statusRaw = scanTopLevelField(json, "status");
        if (statusRaw != null && statusRaw.length() >= 2 && statusRaw.charAt(0) == '"') {
            String val = statusRaw.substring(1, statusRaw.length() - 1);
            if (!"ok".equalsIgnoreCase(val)) {
                throw new IOException("NBase unhealthy status: " + val);
            }
        }
    }

    public static void checkWeaviateResponse(String json) throws IOException {
        String errsRaw = scanTopLevelField(json, "errors");
        if (errsRaw != null && errsRaw.startsWith("[")) {
            String inner = errsRaw.substring(1, Math.max(1, errsRaw.length() - 1)).trim();
            if (!inner.isEmpty()) {
                throw new IOException("Weaviate graphql error: " + errsRaw);
            }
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
