import an5.adapters.An5Adapter;
import an5.adapters.An5Aggregate;
import an5.adapters.An5GroupBy;
import an5.adapters.An5Query;
import an5.adapters.An5TableClient;
import an5.adapters.An5ViewClient;
import an5.adapters.base.Dialect;
import an5.adapters.base.JdbcUrls;
import an5.adapters.base.Metadata;
import an5.adapters.base.SqlBuilder;
import an5.adapters.base.SqliteVectors;
import an5.adapters.base.Vectors;
import an5.adapters.vector.VectorStoreProvider;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * End-to-end exercise of the Java adapter against SQLite and live PostgreSQL / SQL Server databases.
 *
 * <p>Covers the parts a compile check cannot reach: identifier quoting per dialect, JDBC URI
 * normalization, pagination forms, generated primary keys, relation EXISTS filters and eager
 * includes, case-insensitive string filters, transaction rollback, and the in-memory vector
 * fallback. Run by {@code scripts/java-sqlite-smoke.js}.
 */
public final class An5AdaptersSmoke {

  private static int failures;

  private An5AdaptersSmoke() {}

  public static void main(String[] args) throws Exception {
    boolean liveOnly = false;
    if (args != null) {
      for (String arg : args) {
        if ("--live-only".equals(arg)) {
          liveOnly = true;
        }
      }
    }

    if (!liveOnly) {
      Class.forName("org.sqlite.JDBC");
    }

    checkDialectDetection();
    checkJdbcUrls();
    checkQuoting();

    if (!liveOnly) {
      checkVectors();
      crud();
      crudSafetyAndProjectionParity();
      autoIncrementCreateAndDialectContracts();
      relations();
      relationFiltersAndIncludes();
      includePaginationAndFilteredCount();
      strictFilterValidation();
      aggregation();
      insensitiveAndHavingValidation();
      transactionRollback();
      viewIsReadOnly();
      vectorFallback();
      sqliteVectorCodecAndPlan();
      sqliteVectorSearch();
      sqliteVectorColumnRoundTrip();
      checkNBaseProtocol();
      checkAllVectorProvidersProtocol();
      checkVectorStoreAdapterIntegration();
    }

    boolean requireLive = "1".equals(System.getenv("REQUIRE_LIVE_DB"));
    String pgUrl = System.getenv("POSTGRES_DATABASE_URL");
    String mysqlUrl = System.getenv("MYSQL_DATABASE_URL");
    String mssqlUrl = System.getenv("MSSQL_DATABASE_URL");

    if (pgUrl != null && !pgUrl.trim().isEmpty()) {
      runLiveJavaAdapterSuite("PostgreSQL", pgUrl.trim(), Dialect.POSTGRES);
    } else if (requireLive) {
      failures++;
      System.out.println("FAIL POSTGRES_DATABASE_URL is required when REQUIRE_LIVE_DB=1");
    }

    if (mysqlUrl != null && !mysqlUrl.trim().isEmpty()) {
      runLiveJavaAdapterSuite("MySQL", mysqlUrl.trim(), Dialect.MYSQL);
    } else if (requireLive) {
      failures++;
      System.out.println("FAIL MYSQL_DATABASE_URL is required when REQUIRE_LIVE_DB=1");
    }

    if (mssqlUrl != null && !mssqlUrl.trim().isEmpty()) {
      runLiveJavaAdapterSuite("SQL Server", mssqlUrl.trim(), Dialect.MSSQL);
    } else if (requireLive) {
      failures++;
      System.out.println("FAIL MSSQL_DATABASE_URL is required when REQUIRE_LIVE_DB=1");
    }

    if (failures > 0) {
      System.out.println("java smoke: " + failures + " check(s) failed");
      System.exit(1);
    }
    System.out.println("java smoke: all checks passed");
  }

  // ─── Units ──────────────────────────────────────────────────────────────────────

  private static void checkNBaseProtocol() throws Exception {
    String wire = VectorStoreProvider.toNBaseId("Doc:1");
    equals("nbase id is a decimal uint64", true, wire.matches("\\d+"));
    equals("nbase hash is deterministic", VectorStoreProvider.hashNBaseId("Doc:1"), wire);
    equals("nbase ids differ per model", false, wire.equals(VectorStoreProvider.toNBaseId("Post:1")));
    equals("nbase numeric id passes through", "42", VectorStoreProvider.toNBaseId("42"));

    final String[] lastPath = {""};
    final String[] lastBody = {""};
    VectorStoreProvider.Transport transport = (method, url, headers, body, timeout) -> {
      lastPath[0] = method + " " + url;
      lastBody[0] = body == null ? "" : body;
      return url.contains("/api/search") ? "{\"results\":[]}" : "{\"added\":1}";
    };
    VectorStoreProvider nbase =
        VectorStoreProvider.fromConnectionString("nbase://localhost:1307?method=hnsw", transport);

    nbase.upsert(java.util.Collections.singletonList(
        new VectorStoreProvider.VectorRecord("Doc:1", java.util.Arrays.asList(1.0, 0.0), null)));
    equals("nbase upsert route", "POST http://localhost:1307/api/vectors", lastPath[0]);
    equals("nbase upsert wraps a vectors array", true, lastBody[0].startsWith("{\"vectors\":[{"));
    equals("nbase upsert hashes the id", true, lastBody[0].contains("\"id\":\"" + wire + "\""));

    nbase.searchRaw(java.util.Arrays.asList(1.0, 0.0), 3, "dot");
    equals("nbase search route", "POST http://localhost:1307/api/search", lastPath[0]);
    equals("nbase search sends query", true, lastBody[0].contains("\"query\":["));
    equals("nbase search sends metric", true, lastBody[0].contains("\"metric\":\"dot\""));
    equals("nbase search sends mode", true, lastBody[0].contains("\"mode\":\"hnsw\""));
    equals("nbase search drops the old field", false, lastBody[0].contains("distanceMetric"));

    equals("nbase resolve from metadata an5Id", "1",
        VectorStoreProvider.resolveNBaseId("99", Collections.<String, Object>singletonMap("an5Id", "1")));
    Map<String, Object> resolvedMeta = new LinkedHashMap<String, Object>();
    resolvedMeta.put("an5Model", "Doc");
    resolvedMeta.put("an5Id", 7);
    equals("nbase resolve from metadata model+id", "Doc:7",
        VectorStoreProvider.resolveNBaseId("99", resolvedMeta));
    equals("nbase resolve numeric without metadata empty", "",
        VectorStoreProvider.resolveNBaseId("99", null));

    nbase.delete(Collections.singletonList("Doc:1"));
    equals("nbase delete route", "DELETE http://localhost:1307/api/vectors/" + wire, lastPath[0]);
  }

  private static void checkAllVectorProvidersProtocol() throws Exception {
    equals("detect qdrant", VectorStoreProvider.Kind.QDRANT, VectorStoreProvider.detectProvider("qdrant://localhost:6333/docs"));
    equals("detect chroma", VectorStoreProvider.Kind.CHROMA, VectorStoreProvider.detectProvider("chroma://localhost:8000/docs"));
    equals("detect pinecone", VectorStoreProvider.Kind.PINECONE, VectorStoreProvider.detectProvider("pinecone://idx.local/ns"));
    equals("detect weaviate", VectorStoreProvider.Kind.WEAVIATE, VectorStoreProvider.detectProvider("weaviate://localhost:8080/Docs"));
    equals("detect milvus", VectorStoreProvider.Kind.MILVUS, VectorStoreProvider.detectProvider("milvus://localhost:19530/docs"));
    equals("is vector true", true, VectorStoreProvider.isVectorConnectionString("qdrant://localhost/docs"));
    equals("is vector sql false", false, VectorStoreProvider.isVectorConnectionString("postgres://user@localhost/db"));

    Map<String, Object> meta = new LinkedHashMap<String, Object>();
    meta.put("id", "ignored-meta-id");
    meta.put("tag", "alpha\n\"quoted\"");
    meta.put("count", 3);

    final List<String> reqs = new ArrayList<String>();
    VectorStoreProvider.Transport recorder = (method, url, headers, body, timeout) -> {
      reqs.add(method + " " + url + " auth=" + headers.get("Authorization") + " key=" + headers.get("api-key") + " body=" + (body == null ? "" : body));
      if (url.endsWith("/collections/my%20docs") || url.endsWith("/collections/docs")) {
        return "{\"id\":\"col-uuid\"}";
      }
      return "{}";
    };

    // NBase status validation + blank apiKey token fallback + clustered -> auto mapping
    reqs.clear();
    VectorStoreProvider nbaseBad = VectorStoreProvider.fromConnectionString("nbase://n.local?apiKey=&token=nb-tok&method=clustered",
        (m, u, h, b, t) -> {
          reqs.add(m + " " + u + " auth=" + h.get("Authorization") + " body=" + (b == null ? "" : b));
          return u.endsWith("/health") ? "{\"status\":\"error\"}" : "{\"results\":[]}";
        });
    equals("nbase blank apiKey falls back to token", true, !nbaseBad.health() && reqs.get(0).contains("auth=Bearer nb-tok"));
    nbaseBad.searchRaw(java.util.Arrays.asList(1.0, 0.0), 1, "cosine");
    equals("nbase clustered mode maps to auto", true, reqs.get(1).contains("\"mode\":\"auto\""));

    reqs.clear();
    VectorStoreProvider nbaseScoped = VectorStoreProvider.fromConnectionString("nbase://n.local/ignored?collection=docs_v2&token=nb-tok", recorder);
    nbaseScoped.health();
    nbaseScoped.upsert(Collections.singletonList(new VectorStoreProvider.VectorRecord("Doc:2", java.util.Arrays.asList(1.0, 0.0), meta)));
    nbaseScoped.searchRaw(java.util.Arrays.asList(1.0, 0.0), 2, "cosine");
    nbaseScoped.delete(Collections.singletonList("Doc:2"));
    equals("nbase scoped health stays root", true, reqs.get(0).startsWith("GET http://n.local/health "));
    equals("nbase scoped upsert route", true, reqs.get(1).startsWith("POST http://n.local/api/collections/docs_v2/vectors "));
    equals("nbase scoped search route", true, reqs.get(2).startsWith("POST http://n.local/api/collections/docs_v2/search "));
    equals("nbase scoped delete route", true, reqs.get(3).startsWith("DELETE http://n.local/api/collections/docs_v2/vectors/"));

    // NBase v1.26+ collections, text search, and hybrid search
    final boolean[] colCreated = new boolean[] {false};
    VectorStoreProvider nbaseCols = VectorStoreProvider.fromConnectionString("nbase://n.local",
        (m, u, h, b, t) -> {
          reqs.add(m + " " + u + " body=" + (b == null ? "" : b));
          if ("GET".equals(m) && u.endsWith("/api/collections")) {
            return "{\"collections\":[{\"name\":\"docs_java\",\"dim\":3}]}";
          }
          if ("GET".equals(m) && u.endsWith("/api/collections/docs_java")) {
            if (!colCreated[0]) throw new java.io.IOException("Vector provider HTTP 404: not found");
            return "{\"name\":\"docs_java\",\"dim\":3}";
          }
          if ("POST".equals(m) && u.endsWith("/api/collections")) {
            colCreated[0] = true;
            return "{\"name\":\"docs_java\",\"dim\":3}";
          }
          if ("DELETE".equals(m) && u.endsWith("/api/collections/docs_java")) {
            colCreated[0] = false;
            return "{\"deleted\":true}";
          }
          if ("POST".equals(m) && u.endsWith("/api/collections/docs_java/search/text")) {
            return "{\"results\":[{\"id\":7,\"distance\":0.12,\"metadata\":{\"an5Id\":\"7\",\"an5Model\":\"Doc\"}}]}";
          }
          if ("POST".equals(m) && u.endsWith("/api/collections/docs_java/search/hybrid")) {
            return "{\"results\":[{\"id\":7,\"distance\":0.03,\"metadata\":{\"an5Id\":\"7\",\"an5Model\":\"Doc\"}}]}";
          }
          throw new java.io.IOException("Vector provider HTTP 404: unexpected");
        });
    equals("nbase collectionExists false", false, nbaseCols.collectionExists("docs_java"));
    Map<String, Object> ensured = nbaseCols.ensureCollection("docs_java", 3, "cosine", 64);
    equals("nbase ensureCollection created", "docs_java", ensured.get("name"));
    equals("nbase collectionExists true", true, nbaseCols.collectionExists("docs_java"));
    equals("nbase listCollections", true, nbaseCols.listCollections().containsKey("collections"));
    List<VectorStoreProvider.SearchHit> txtHits = nbaseCols.searchText("bm25", 2, Boolean.TRUE, Boolean.TRUE, "docs_java");
    equals("nbase searchText id", "Doc:7", txtHits.get(0).id);
    List<VectorStoreProvider.SearchHit> hybHits = nbaseCols.searchHybrid(
        java.util.Arrays.asList(1.0, 0.0, 0.0), "bm25", 2, "cosine", Double.valueOf(0.5), Integer.valueOf(60), Boolean.TRUE, Boolean.TRUE, "docs_java");
    equals("nbase searchHybrid id", "Doc:7", hybHits.get(0).id);
    equals("nbase deleteCollection", Boolean.TRUE, nbaseCols.deleteCollection("docs_java").get("deleted"));

    // Qdrant (percent-decoded path + blank query param filtering)
    reqs.clear();
    VectorStoreProvider qdrant = VectorStoreProvider.fromConnectionString("qdrant://q.local/my%20docs?apiKey=&token=q-secret&collection=", recorder);
    equals("qdrant decoded collection", "my docs", qdrant.collection());
    equals("qdrant health", true, qdrant.health());
    qdrant.upsert(Collections.singletonList(new VectorStoreProvider.VectorRecord("q1", java.util.Arrays.asList(1.0, 0.0), meta)));
    qdrant.searchRaw(java.util.Arrays.asList(1.0, 0.0), 4, "cosine");
    equals("qdrant delete count", 1, qdrant.delete(Collections.singletonList("q1")));
    equals("qdrant health req", true, reqs.get(0).startsWith("GET https://".replace("https", "http") + "q.local/healthz ") && reqs.get(0).contains("key=q-secret"));
    equals("qdrant upsert payload escaped", true, reqs.get(1).contains("\"payload\":") && reqs.get(1).contains("alpha\\n\\\"quoted\\\""));
    equals("qdrant search with_payload", true, reqs.get(2).contains("\"with_payload\":true"));
    equals("qdrant delete route", true, reqs.get(3).startsWith("POST http://q.local/collections/my%20docs/points/delete?wait=true ") && reqs.get(3).contains("\"points\":[\"q1\"]"));

    // Chroma
    reqs.clear();
    VectorStoreProvider chroma = VectorStoreProvider.fromConnectionString("chroma://c.local/my%20docs?tenant=t%201&database=d%201&token=c-secret", recorder);
    equals("chroma health", true, chroma.health());
    chroma.upsert(Collections.singletonList(new VectorStoreProvider.VectorRecord("c1", java.util.Arrays.asList(1.0, 0.0), meta)));
    chroma.searchRaw(java.util.Arrays.asList(1.0, 0.0), 2, "l2");
    equals("chroma delete count", 1, chroma.delete(Collections.singletonList("c1")));
    equals("chroma bearer header", true, reqs.get(0).contains("auth=Bearer c-secret"));
    equals("chroma upsert resolves uuid & sends metadatas", true, reqs.get(2).startsWith("POST http://c.local/api/v2/tenants/t%201/databases/d%201/collections/col-uuid/upsert ") && reqs.get(2).contains("\"metadatas\":[{"));
    equals("chroma search includes distances & metadatas", true, reqs.get(3).contains("\"include\":[\"distances\",\"metadatas\"]"));
    equals("chroma delete route", true, reqs.get(4).startsWith("POST http://c.local/api/v2/tenants/t%201/databases/d%201/collections/col-uuid/delete ") && reqs.get(4).contains("\"ids\":[\"c1\"]"));

    // Pinecone
    reqs.clear();
    VectorStoreProvider pinecone = VectorStoreProvider.fromConnectionString("pinecone://idx.pinecone.io/ns1?apiKey=p-secret", recorder);
    equals("pinecone health", true, pinecone.health());
    pinecone.upsert(Collections.singletonList(new VectorStoreProvider.VectorRecord("p1", java.util.Arrays.asList(1.0, 0.0), meta)));
    pinecone.searchRaw(java.util.Arrays.asList(1.0, 0.0), 2, "cosine");
    equals("pinecone delete count", 1, pinecone.delete(Collections.singletonList("p1")));
    equals("pinecone api-key", true, reqs.get(0).startsWith("POST https://idx.pinecone.io/describe_index_stats ") && reqs.get(0).contains("key=p-secret"));
    equals("pinecone upsert metadata & namespace", true, reqs.get(1).contains("\"metadata\":{") && reqs.get(1).contains("\"namespace\":\"ns1\""));
    equals("pinecone delete route", true, reqs.get(3).startsWith("POST https://idx.pinecone.io/vectors/delete ") && reqs.get(3).contains("\"ids\":[\"p1\"]") && reqs.get(3).contains("\"namespace\":\"ns1\""));

    // Weaviate
    reqs.clear();
    VectorStoreProvider weaviate = VectorStoreProvider.fromConnectionString("weaviate://w.local/My%20Class?token=w-secret", recorder);
    equals("weaviate health", true, weaviate.health());
    weaviate.upsert(Collections.singletonList(new VectorStoreProvider.VectorRecord("w1", java.util.Arrays.asList(1.0, 0.0), meta)));
    weaviate.searchRaw(java.util.Arrays.asList(1.0, 0.0), 2, "cosine");
    equals("weaviate delete count", 1, weaviate.delete(Collections.singletonList("w1")));
    equals("weaviate upsert properties", true, reqs.get(1).startsWith("POST http://w.local/v1/batch/objects ") && reqs.get(1).contains("\"properties\":{"));
    equals("weaviate graphql", true, reqs.get(2).startsWith("POST http://w.local/v1/graphql "));
    equals("weaviate delete route", true, reqs.get(3).startsWith("DELETE http://w.local/v1/objects/My%20Class/w1 "));
    VectorStoreProvider weaviateErr = VectorStoreProvider.fromConnectionString("weaviate://w.local/Docs",
        (m, u, h, b, t) -> "{\"errors\":[{\"message\":\"bad\"}]}");
    boolean weaviateThrew = false;
    try { weaviateErr.searchRaw(java.util.Arrays.asList(1.0, 0.0), 1, "cosine"); } catch (java.io.IOException e) { weaviateThrew = true; }
    equals("weaviate graphql errors throw", true, weaviateThrew);

    // Milvus
    reqs.clear();
    VectorStoreProvider milvus = VectorStoreProvider.fromConnectionString("milvus://m.local/docs?token=m-secret&dbName=prod", recorder);
    equals("milvus health", true, milvus.health());
    milvus.upsert(Collections.singletonList(new VectorStoreProvider.VectorRecord("m1", java.util.Arrays.asList(1.0, 0.0), meta)));
    milvus.searchRaw(java.util.Arrays.asList(1.0, 0.0), 2, "cosine");
    equals("milvus delete count", 1, milvus.delete(Collections.singletonList("m1")));
    equals("milvus health dbName", true, reqs.get(0).contains("\"dbName\":\"prod\""));
    equals("milvus upsert merges metadata & preserves id", true, reqs.get(1).contains("\"id\":\"m1\"") && reqs.get(1).contains("\"tag\":\"alpha\\n\\\"quoted\\\"\"") && !reqs.get(1).contains("ignored-meta-id"));
    equals("milvus search dbName", true, reqs.get(2).contains("\"dbName\":\"prod\""));
    equals("milvus delete route", true, reqs.get(3).startsWith("POST http://m.local/v2/vectordb/entities/delete ") && reqs.get(3).contains("\"ids\":[\"m1\"]") && reqs.get(3).contains("\"dbName\":\"prod\""));
    VectorStoreProvider milvusErr = VectorStoreProvider.fromConnectionString("milvus://m.local/docs?dbName=",
        (m, u, h, b, t) -> "{\"code\":100,\"message\":\"missing\"}");
    equals("milvus blank dbName omitted", true, milvusErr.dbName() == null);
    equals("milvus non-zero code health false", false, milvusErr.health());
    VectorStoreProvider milvusNestedCodeOk = VectorStoreProvider.fromConnectionString("milvus://m.local/docs",
        (m, u, h, b, t) -> "{\"code\":0,\"data\":[{\"id\":\"m1\",\"code\":500}]}");
    equals("milvus nested metadata code ignored", true, milvusNestedCodeOk.searchRaw(java.util.Arrays.asList(1.0, 0.0), 1, "cosine").contains("\"id\":\"m1\""));

    // Structured search() parsing + custom idField/modelField + per-call collection override across providers
    reqs.clear();
    VectorStoreProvider nbCustomKeys = VectorStoreProvider.fromConnectionString(
        "nbase://n.local?collection=docs_v2&idField=docKey&modelField=docType",
        (m, u, h, b, t) -> {
          reqs.add(m + " " + u);
          return "{\"results\":[{\"id\":1,\"distance\":0.02,\"metadata\":{\"docKey\":\"42\",\"docType\":\"Article\"}}]}";
        });
    equals("nbase custom idField parsed", "docKey", nbCustomKeys.idField());
    equals("nbase custom modelField parsed", "docType", nbCustomKeys.modelField());
    List<VectorStoreProvider.SearchHit> nbStructured = nbCustomKeys.search(
        java.util.Arrays.asList(1.0, 0.0), 2, "cosine", "alt_docs", null);
    equals("nbase structured hit count", 1, nbStructured.size());
    equals("nbase custom id/model resolution", "Article:42", nbStructured.get(0).id);
    equals("nbase per-call collection override route", true, reqs.get(0).contains("/api/collections/alt_docs/search"));

    VectorStoreProvider qParsed = VectorStoreProvider.fromConnectionString(
        "qdrant://q.local/docs",
        (m, u, h, b, t) -> "{\"result\":[{\"id\":\"q1\",\"score\":0.9,\"payload\":{\"tag\":\"ok\"}}]}");
    List<VectorStoreProvider.SearchHit> qHits = qParsed.search(java.util.Arrays.asList(1.0, 0.0), 1, "cosine");
    equals("qdrant structured id", "q1", qHits.get(0).id);
    equals("qdrant structured meta", "ok", qHits.get(0).metadata.get("tag"));

    VectorStoreProvider cParsed = VectorStoreProvider.fromConnectionString(
        "chroma://c.local/docs",
        (m, u, h, b, t) -> u.endsWith("/query")
            ? "{\"ids\":[[\"c1\"]],\"distances\":[[0.2]],\"metadatas\":[[{\"tag\":\"alpha\"}]]}"
            : "{\"id\":\"cid-1\"}");
    List<VectorStoreProvider.SearchHit> cHits = cParsed.search(java.util.Arrays.asList(1.0, 0.0), 1, "cosine");
    equals("chroma structured id", "c1", cHits.get(0).id);

    VectorStoreProvider pParsed = VectorStoreProvider.fromConnectionString(
        "pinecone://idx.pinecone.io/ns1",
        (m, u, h, b, t) -> "{\"matches\":[{\"id\":\"p1\",\"score\":0.8,\"metadata\":{\"tag\":\"beta\"}}]}");
    List<VectorStoreProvider.SearchHit> pHits = pParsed.search(java.util.Arrays.asList(1.0, 0.0), 1, "cosine");
    equals("pinecone structured id", "p1", pHits.get(0).id);

    VectorStoreProvider wParsed = VectorStoreProvider.fromConnectionString(
        "weaviate://w.local/Docs",
        (m, u, h, b, t) -> "{\"data\":{\"Get\":{\"Docs\":[{\"tag\":\"ok\",\"_additional\":{\"id\":\"w1\",\"distance\":0.05}}]}}}");
    List<VectorStoreProvider.SearchHit> wHits = wParsed.search(java.util.Arrays.asList(1.0, 0.0), 1, "cosine");
    equals("weaviate structured id", "w1", wHits.get(0).id);

    VectorStoreProvider mParsed = VectorStoreProvider.fromConnectionString(
        "milvus://m.local/docs",
        (m, u, h, b, t) -> "{\"code\":0,\"data\":[{\"id\":\"m1\",\"distance\":0.11,\"tag\":\"ok\"}]}");
    List<VectorStoreProvider.SearchHit> mHits = mParsed.search(java.util.Arrays.asList(1.0, 0.0), 1, "cosine");
    equals("milvus structured id", "m1", mHits.get(0).id);
  }

  private static void checkVectorStoreAdapterIntegration() throws Exception {
    System.out.println("\n[vector store adapter integration (vector-only + sidecar SQLite + fallback)]");
    // 1. Auto-detected vector-only connection string + SQL guards
    An5Adapter autoVec = An5Adapter.createVector("nbase://localhost:1307?collection=docs_v2");
    try {
      equals("auto-detected vectorStoreOnly", true, autoVec.isVectorStoreOnly());
      equals("auto-detected hasRelationalEngine false", false, autoVec.hasRelationalEngine());
      boolean threwQuery = false;
      try {
        autoVec.queryRaw("SELECT 1");
      } catch (IllegalStateException ex) {
        threwQuery = ex.getMessage() != null && ex.getMessage().contains("vector-only");
      }
      equals("vector-only queryRaw throws IllegalStateException", true, threwQuery);
      boolean threwTx = false;
      try {
        autoVec.transaction(tx -> null);
      } catch (IllegalStateException ex) {
        threwTx = ex.getMessage() != null && ex.getMessage().contains("vector-only");
      }
      equals("vector-only transaction throws IllegalStateException", true, threwTx);
      boolean threwIndex = false;
      try {
        autoVec.table("Document").indexVectors();
      } catch (IllegalStateException ex) {
        threwIndex = ex.getMessage() != null && ex.getMessage().contains("vector-only");
      }
      equals("vector-only indexVectors throws IllegalStateException", true, threwIndex);
    } finally {
      autoVec.close();
    }

    // 2. Vector-only An5Adapter backed by mock transport
    VectorStoreProvider mockRemote = VectorStoreProvider.fromConnectionString(
        "nbase://mock:1307?collection=docs_v2",
        (method, url, headers, body, timeout) -> {
          if (url.endsWith("/health")) return "{\"status\":\"ok\"}";
          if (url.endsWith("/search")) {
            return "{\"results\":[{\"id\":\"Doc:99\",\"distance\":0.03,\"metadata\":{\"an5Id\":\"99\",\"title\":\"Remote only\"}}]}";
          }
          return "{\"added\":1}";
        });
    An5Adapter vecOnly = new An5Adapter(mockRemote, "nbase://mock:1307?collection=docs_v2");
    try {
      Map<String, Object> vh = vecOnly.vectorHealth();
      equals("vector-only vectorHealth ok", Boolean.TRUE, vh.get("ok"));
      equals("vector-only vectorHealth provider", "nbase", vh.get("provider"));
      List<Map<String, Object>> onlyHits =
          vecOnly.table("Document").vectorSearch(new double[] {1.0, 0.0, 0.0}, Integer.valueOf(5), null, "embedding", "cosine");
      equals("vector-only hits count", 1, onlyHits.size());
      equals("vector-only hit title", "Remote only", onlyHits.get(0).get("title"));
    } finally {
      vecOnly.close();
    }

    // 3. Sidecar SQLite + external VectorStoreProvider: indexVectors, rank-preserving hydration, and fallback
    final boolean[] failSearch = {false};
    final List<String> urlsSeen = new ArrayList<String>();
    final List<String> bodiesSeen = new ArrayList<String>();
    VectorStoreProvider sidecarStore = VectorStoreProvider.fromConnectionString(
        "nbase://mock:1307?collection=default_col",
        (method, url, headers, body, timeout) -> {
          urlsSeen.add(method + " " + url);
          bodiesSeen.add(body == null ? "" : body);
          if (url.endsWith("/search/text")) {
            return "{\"results\":[{\"id\":\"2\",\"distance\":0.08,\"metadata\":{\"an5Id\":\"d3\",\"an5Model\":\"Document\"}}]}";
          }
          if (url.endsWith("/search/hybrid")) {
            return "{\"results\":["
                + "{\"id\":\"1\",\"distance\":0.01,\"metadata\":{\"an5Id\":\"d2\",\"an5Model\":\"Document\"}},"
                + "{\"id\":\"2\",\"distance\":0.05,\"metadata\":{\"an5Id\":\"d1\",\"an5Model\":\"Document\"}}"
                + "]}";
          }
          if (url.endsWith("/search")) {
            if (failSearch[0]) {
              throw new java.io.IOException("simulated HTTP 503 outage");
            }
            return "{\"results\":["
                + "{\"id\":\"1\",\"distance\":0.01,\"metadata\":{\"an5Id\":\"d2\",\"an5Model\":\"Document\"}},"
                + "{\"id\":\"2\",\"distance\":0.04,\"metadata\":{\"an5Id\":\"d3\",\"an5Model\":\"Document\"}}"
                + "]}";
          }
          return "{\"added\":2}";
        });
    An5Adapter sidecar = openWithBlobDocuments();
    try {
      equals("unconfigured vectorHealth ok false", Boolean.FALSE, sidecar.vectorHealth().get("ok"));
      equals("unconfigured listVectorCollections empty", 0, sidecar.listVectorCollections().size());

      VectorStoreProvider qdCols = VectorStoreProvider.fromConnectionString(
          "qdrant://localhost:6333/fallback_q",
          (m, url, h, b, t) -> url.endsWith("/collections") ? "{\"result\":{\"collections\":[{\"name\":\"q1\"},{\"name\":\"q2\"}]}}" : "{}");
      equals("java qdrant listVectorCollections", java.util.Arrays.asList("q1", "q2"), qdCols.listVectorCollections());
      VectorStoreProvider chCols = VectorStoreProvider.fromConnectionString(
          "chroma://localhost:8000/c",
          (m, url, h, b, t) -> "[{\"name\":\"c1\"},{\"name\":\"c2\"}]");
      equals("java chroma listVectorCollections", java.util.Arrays.asList("c1", "c2"), chCols.listVectorCollections());
      VectorStoreProvider pcCols = VectorStoreProvider.fromConnectionString(
          "pinecone://idx.pinecone.io?namespace=ns1",
          (m, url, h, b, t) -> "{\"namespaces\":{\"\":{\"vectorCount\":1},\"ns1\":{\"vectorCount\":2}}}");
      equals("java pinecone listVectorCollections", Collections.singletonList("ns1"), pcCols.listVectorCollections());
      VectorStoreProvider wvCols = VectorStoreProvider.fromConnectionString(
          "weaviate://localhost:8080/Article",
          (m, url, h, b, t) -> "{\"classes\":[{\"class\":\"Article\"},{\"class\":\"Chunk\"}]}");
      equals("java weaviate listVectorCollections", java.util.Arrays.asList("Article", "Chunk"), wvCols.listVectorCollections());
      VectorStoreProvider mvCols = VectorStoreProvider.fromConnectionString(
          "milvus://localhost:19530/m",
          (m, url, h, b, t) -> "{\"code\":0,\"data\":[\"m1\",{\"collectionName\":\"m2\"}]}");
      equals("java milvus listVectorCollections", java.util.Arrays.asList("m1", "m2"), mvCols.listVectorCollections());
      VectorStoreProvider qdEmpty = VectorStoreProvider.fromConnectionString(
          "qdrant://localhost:6333/fallback_q",
          (m, url, h, b, t) -> "{\"result\":{\"collections\":[]}}");
      sidecar.setVectorStore(qdEmpty);
      equals("java An5Adapter listVectorCollections fallback", Collections.singletonList("fallback_q"), sidecar.listVectorCollections());

      sidecar.setVectorStore(sidecarStore);
      An5TableClient docs = sidecar.table("Document");
      int indexed = docs.indexVectors("embedding", "title", null, null, Integer.valueOf(2), "docs_v2", null);
      equals("sidecar indexVectors count", 4, indexed);
      equals("sidecar indexVectors routed 2 batches to docs_v2", true,
          urlsSeen.size() == 2
              && urlsSeen.get(0).contains("/api/collections/docs_v2/vectors")
              && urlsSeen.get(1).contains("/api/collections/docs_v2/vectors"));
      equals("sidecar indexVectors includes textField payload", true,
          bodiesSeen.get(0).contains("\"text\":\"d1\""));

      List<Map<String, Object>> sidecarHits =
          docs.vectorSearch(new double[] {1, 0, 0}, Integer.valueOf(2), null, "embedding", "cosine", "docs_v2", null);
      equals("sidecar vectorSearch preserves hit rank order", "d2,d3", titles(sidecarHits));
      equals("sidecar vectorSearch decodes BLOB vectors", true, sidecarHits.get(0).get("embedding") instanceof double[]);
      equals("sidecar vectorSearch collection override", true,
          urlsSeen.get(urlsSeen.size() - 1).contains("/api/collections/docs_v2/search"));

      List<Map<String, Object>> textHits = docs.vectorSearch(
          null, "d3", Integer.valueOf(2), null, "embedding", "cosine", "docs_v2", null, null, null, Boolean.TRUE, Boolean.TRUE);
      equals("sidecar text vectorSearch hydrates d3", "d3", titles(textHits));
      equals("sidecar text vectorSearch hits /search/text", true,
          urlsSeen.get(urlsSeen.size() - 1).contains("/api/collections/docs_v2/search/text"));

      List<Map<String, Object>> hybridHits = docs.vectorSearch(
          new double[] {1, 0, 0}, "d2", Integer.valueOf(2), null, "embedding", "cosine", "docs_v2", null, Double.valueOf(0.7), Integer.valueOf(60), Boolean.TRUE, Boolean.TRUE);
      equals("sidecar hybrid vectorSearch rank order", "d2,d1", titles(hybridHits));
      equals("sidecar hybrid vectorSearch sends alpha", true,
          bodiesSeen.get(bodiesSeen.size() - 1).contains("\"alpha\":0.7"));

      failSearch[0] = true;
      List<Map<String, Object>> fallbackHits =
          docs.vectorSearch(new double[] {1, 0, 0}, Integer.valueOf(3), null, "embedding", "cosine");
      equals("sidecar vectorSearch falls back to SQLite on IO outage", "d1,d2,d3", titles(fallbackHits));
    } finally {
      sidecar.close();
    }
  }

  private static void checkDialectDetection() {
    equals("mssql adoc", Dialect.MSSQL, Dialect.detect("Server=db;Database=app"));
    equals("postgres scheme", Dialect.POSTGRES, Dialect.detect("postgresql://localhost/app"));
    equals("mysql scheme", Dialect.MYSQL, Dialect.detect("mysql://root:pw@localhost:3306/app"));
    equals("mariadb scheme", Dialect.MYSQL, Dialect.detect("mariadb://root:pw@localhost/app"));
    equals("jdbc mysql scheme", Dialect.MYSQL, Dialect.detect("jdbc:mysql://localhost:3306/app"));
    equals("sqlite scheme", Dialect.SQLITE, Dialect.detect("sqlite:///tmp/app.db"));
    equals("sqlite suffix", Dialect.SQLITE, Dialect.detect("/tmp/app.sqlite3"));
    equals("sqlite memory", Dialect.SQLITE, Dialect.detect(":memory:"));
    equals("sqlite ado", Dialect.SQLITE, Dialect.detect("Data Source=./app.db;Mode=ReadWrite"));
    equals("sqlite ado memory", Dialect.SQLITE, Dialect.detect("Data Source=:memory:"));
    equals("mssql ado data source", Dialect.MSSQL, Dialect.detect("Data Source=sqlhost,1433;Initial Catalog=app"));
    equals("mysql ado flag", Dialect.MYSQL, Dialect.detect("Server=localhost;AllowPublicKeyRetrieval=True;Database=app"));
    equals("postgres ado", Dialect.POSTGRES, Dialect.detect("Host=db.internal;Port=5432;Database=app;Username=alice;SSL Mode=Require"));
    equals("postgres ado host+user", Dialect.POSTGRES, Dialect.detect("Host=db.internal;Database=app;Username=alice"));
  }

  private static void checkJdbcUrls() {
    equals(
        "sqlite url strips wrapper",
        "jdbc:sqlite::memory:",
        JdbcUrls.url("sqlite:///:memory:"));
    equals(
        "sqlite ado url",
        "jdbc:sqlite:./app.db",
        JdbcUrls.url("Data Source=./app.db;Mode=ReadWrite"));
    equals(
        "sqlite ado memory",
        "jdbc:sqlite::memory:",
        JdbcUrls.url("Data Source=:memory:"));
    equals("sqlite ado isMemory", true, JdbcUrls.isMemory("Data Source=:memory:"));
    equals(
        "postgres url gains jdbc prefix",
        "jdbc:postgresql://localhost/app",
        JdbcUrls.url("postgres://localhost/app"));
    equals(
        "postgres ado url",
        "jdbc:postgresql://db.internal:5433/app?sslmode=require&currentSchema=reporting",
        JdbcUrls.url(
            "Host=db.internal,5433;Database=app;Username=alice;Password=s@cret;SSL Mode=Require;Search Path=reporting"));
    String[] pgAdoCreds =
        JdbcUrls.credentials("Host=db.internal,5433;Database=app;Username=alice;Password=s@cret;SSL Mode=Require");
    equals("postgres ado user", "alice", pgAdoCreds[0]);
    equals("postgres ado pass", "s@cret", pgAdoCreds[1]);
    equals(
        "postgres uri strips userinfo and preserves search_path as currentSchema",
        "jdbc:postgresql://db.internal:5433/app?sslmode=require&currentSchema=analytics",
        JdbcUrls.url(
            "postgres://alice:s%40cret@db.internal:5433/app?sslmode=require&options=-c%20search_path%3Danalytics"));
    String[] pgCreds =
        JdbcUrls.credentials("postgres://alice:s%40cret@db.internal:5433/app?sslmode=require");
    equals("postgres uri decodes user", "alice", pgCreds[0]);
    equals(
        "postgres uri decodes password",
        "s@cret",
        pgCreds[1]);
    equals(
        "mysql uri becomes jdbc url with public key retrieval default",
        "jdbc:mysql://db.internal:3307/app?allowPublicKeyRetrieval=true",
        JdbcUrls.url("mysql://alice:s%40cret@db.internal:3307/app"));
    equals(
        "mariadb uri respects explicit useSSL",
        "jdbc:mysql://localhost:3306/app?useSSL=false",
        JdbcUrls.url("mariadb://root:pw@localhost:3306/app?useSSL=false"));
    equals(
        "mysql ado becomes jdbc url",
        "jdbc:mysql://db.internal:3306/app?allowPublicKeyRetrieval=true",
        JdbcUrls.url("Server=db.internal;Port=3306;Database=app;Uid=root;Pwd=pw;"));
    String[] mysqlCreds = JdbcUrls.credentials("mysql://alice:s%40cret@db.internal:3307/app");
    equals("mysql uri decodes user", "alice", mysqlCreds[0]);
    equals("mysql uri decodes password", "s@cret", mysqlCreds[1]);
    equals(
        "mssql adoc becomes a jdbc url",
        "jdbc:sqlserver://db.internal:1434;databaseName=app;encrypt=true;trustServerCertificate=true",
        JdbcUrls.url("Server=db.internal,1434;Database=app"));
    equals(
        "mssql sqlserver:// uri keeps host port and explicit flags",
        "jdbc:sqlserver://localhost:1433;databaseName=tempdb;encrypt=false;trustServerCertificate=true",
        JdbcUrls.url(
            "sqlserver://localhost:1433;database=tempdb;user=sa;password=Str0ng!Pass;encrypt=false;trustServerCertificate=true"));
    String[] mssqlUriCreds =
        JdbcUrls.credentials(
            "sqlserver://localhost:1433;database=tempdb;user=sa;password=Str0ng!Pass;encrypt=false");
    equals("mssql sqlserver:// uri extracts user", "sa", mssqlUriCreds[0]);
    equals("mssql sqlserver:// uri extracts password", "Str0ng!Pass", mssqlUriCreds[1]);
    equals(
        "mssql rfc uri extracts userinfo and database",
        "jdbc:sqlserver://sql.internal:1435;databaseName=app;encrypt=false;trustServerCertificate=true",
        JdbcUrls.url("sqlserver://sa:p%40ss@sql.internal:1435/app?encrypt=false"));
    String[] mssqlRfcCreds = JdbcUrls.credentials("sqlserver://sa:p%40ss@sql.internal:1435/app");
    equals("mssql rfc uri decodes user", "sa", mssqlRfcCreds[0]);
    equals("mssql rfc uri decodes password", "p@ss", mssqlRfcCreds[1]);
    equals("memory detected", true, JdbcUrls.isMemory("sqlite::memory:"));
    equals("file is not memory", false, JdbcUrls.isMemory("/tmp/app.db"));
    equals("credentials read", "sa", JdbcUrls.credentials("Server=db;User=sa;Password=pw")[0]);
  }

  private static void checkQuoting() {
    equals("mssql identifier", "[name]", Dialect.MSSQL.quoteIdentifier("name"));
    equals("mssql escapes bracket", "[we]]ird]", Dialect.MSSQL.quoteIdentifier("we]ird"));
    equals("sqlite identifier", "\"name\"", Dialect.SQLITE.quoteIdentifier("[name]"));
    equals("postgres escapes quote", "\"we\"\"ird\"", Dialect.POSTGRES.quoteIdentifier("we\"ird"));
    equals("mysql identifier", "`name`", Dialect.MYSQL.quoteIdentifier("name"));
    equals("mysql escapes backtick", "`we``ird`", Dialect.MYSQL.quoteIdentifier("we`ird"));
    equals(
        "sqlite drops the dbo schema",
        "\"users\"",
        an5.adapters.base.SqlBuilder.quoteTable("dbo.users", Dialect.SQLITE));
    equals(
        "mysql drops the dbo schema",
        "`users`",
        an5.adapters.base.SqlBuilder.quoteTable("dbo.users", Dialect.MYSQL));
    equals(
        "mssql keeps the dbo schema",
        "[dbo].[users]",
        an5.adapters.base.SqlBuilder.quoteTable("dbo.users", Dialect.MSSQL));
    equals(
        "sqlite limit",
        " LIMIT 10 OFFSET 5",
        Dialect.SQLITE.pagination(Integer.valueOf(10), 5, "ORDER BY id"));
    equals(
        "mssql fetch",
        " OFFSET 5 ROWS FETCH NEXT 10 ROWS ONLY",
        Dialect.MSSQL.pagination(Integer.valueOf(10), 5, "ORDER BY id"));
    equals(
        "mssql fetch without order",
        " ORDER BY (SELECT NULL) OFFSET 5 ROWS FETCH NEXT 10 ROWS ONLY",
        Dialect.MSSQL.pagination(Integer.valueOf(10), 5, ""));
    equals(
        "sqlite offset-only limit",
        " LIMIT -1 OFFSET 2",
        Dialect.SQLITE.pagination(null, 2, "ORDER BY id"));
    equals(
        "postgres offset-only limit",
        " LIMIT ALL OFFSET 2",
        Dialect.POSTGRES.pagination(null, 2, "ORDER BY id"));
    equals(
        "mysql offset-only limit",
        " LIMIT 18446744073709551615 OFFSET 2",
        Dialect.MYSQL.pagination(null, 2, "ORDER BY id"));
    equals(
        "mssql offset-only without order",
        " ORDER BY (SELECT NULL) OFFSET 2 ROWS",
        Dialect.MSSQL.pagination(null, 2, ""));
  }

  private static void checkVectors() {
    equals("unknown metric is normalized to cosine", "cosine", Vectors.normalizeMetric("nonsense"));
    equals("metric SQL injection text is discarded", "cosine", Vectors.normalizeMetric("cosine'; DROP TABLE users; --"));
    equals("dot metric is canonicalized", "dot", Vectors.normalizeMetric(" DOT "));
    equals("euclidean metric is canonicalized", "euclidean", Vectors.normalizeMetric("Euclidean"));
    approximately("cosine of identical vectors", 1.0, Vectors.cosineSimilarity(new double[] {1, 2}, new double[] {1, 2}));
    approximately("cosine of opposites", -1.0, Vectors.cosineSimilarity(new double[] {1, 0}, new double[] {-1, 0}));
    equals("cosine of mismatched lengths", 0.0, Vectors.cosineSimilarity(new double[] {1}, new double[] {1, 2}));
    approximately("euclidean", 5.0, Vectors.euclideanDistance(new double[] {0, 0}, new double[] {3, 4}));
    equals("dot", 11.0, Vectors.dotProduct(new double[] {1, 2}, new double[] {3, 4}));
    approximately("dot distance is negated", -11.0, Vectors.distance("dot", new double[] {1, 2}, new double[] {3, 4}));
    equals("vector parses", 3.0, Vectors.parseVector("[1.0, 2.0, 3.0]", 3)[2]);
    equals("vector rejects wrong length", null, Vectors.parseVector("[1.0, 2.0]", 3));
    equals("vector format", "[1.0, 2.5]", Vectors.formatVector(new double[] {1, 2.5}));
  }

  // ─── CRUD ───────────────────────────────────────────────────────────────────────

  private static void crud() throws Exception {
    An5Adapter adapter = open();
    try {
      An5TableClient users = adapter.table("User");
      Map<String, Object> created = users.create(map("name", "Ada", "score", 10));
      String id = String.valueOf(created.get("id"));
      equals("generated primary key", true, id.length() > 0);
      equals("create returns the stored row", "Ada", created.get("name"));
      equals("count after create", 1L, users.count(null));

      users.create(map("name", "Grace", "score", 20));
      users.create(map("name", "Alan", "score", 30));

      List<Map<String, Object>> ordered =
          users.findMany(new An5Query().orderBy("score", "desc"));
      equals("orderBy desc", "Alan", ordered.get(0).get("name"));

      List<Map<String, Object>> paged =
          users.findMany(new An5Query().orderBy("score", "asc").skip(1).take(1));
      equals("skip and take", "Grace", paged.get(0).get("name"));
      equals("paged result size", 1, paged.size());

      List<Map<String, Object>> filtered =
          users.findMany(new An5Query().where(map("score", map("gte", 20))));
      equals("gte filter", 2, filtered.size());

      List<Map<String, Object>> searched =
          users.findMany(new An5Query().where(map("name", map("contains", "da"))));
      equals("contains filter", 1, searched.size());
      equals(
          "endsWith filter",
          1,
          users.findMany(new An5Query().where(map("name", map("endsWith", "ce")))).size());

      List<Map<String, Object>> inList =
          users.findMany(new An5Query().where(map("name", map("in", list("Ada", "Grace")))));
      equals("in filter", 2, inList.size());
      equals(
          "empty in matches nothing",
          0,
          users.findMany(new An5Query().where(map("name", map("in", list())))).size());
      equals(
          "empty notIn matches everything",
          3,
          users.findMany(new An5Query().where(map("name", map("notIn", list())))).size());

      List<Map<String, Object>> selected =
          users.findMany(new An5Query().select("name"));
      equals("select projects columns", 1, selected.get(0).size());
      equals("select keeps the named column", "Ada", selected.get(0).get("name"));

      Map<String, Object> updated = users.update(map("id", id), map("score", map("increment", 5)));
      equals("increment operator", 15, ((Number) updated.get("score")).intValue());

      equals(
          "updateMany counts rows",
          3,
          ((Number) users.updateMany(null, map("score", map("increment", 1))).get("count")).intValue());

      equals(
          "upsert updates an existing row",
          "Ada L",
          users.upsert(map("id", id), map("name", "x"), map("name", "Ada L")).get("name"));
      equals("upsert left the row count alone", 3L, users.count(null));
      users.upsert(map("name", "Katherine"), map("name", "Katherine", "score", 1), map("score", 2));
      equals("upsert created the missing row", 4L, users.count(null));

      Map<String, Object> deleted = users.delete(map("id", id));
      equals("delete returns the removed row", "Ada L", deleted.get("name"));
      equals("delete removes exactly one row", 3L, users.count(null));
      equals(
          "deleteMany clears the table",
          3,
          ((Number) users.deleteMany(null).get("count")).intValue());
      equals("table is empty", 0L, users.count(null));
    } finally {
      adapter.close();
    }
  }

  private static void crudSafetyAndProjectionParity() throws Exception {
    System.out.println("\n[CRUD safety & projection parity]");
    Map<String, Object> fields = new LinkedHashMap<String, Object>();
    Map<String, Object> strIdField = new LinkedHashMap<String, Object>();
    strIdField.put("name", "id");
    strIdField.put("type", "VARCHAR(36)?");
    strIdField.put("sql", "VARCHAR(36) NOT NULL");
    strIdField.put("isId", Boolean.TRUE);
    Map<String, Object> citextIdField = new LinkedHashMap<String, Object>();
    citextIdField.put("name", "id");
    citextIdField.put("type", "citext");
    citextIdField.put("sql", "CITEXT");
    citextIdField.put("isId", Boolean.TRUE);
    Map<String, Object> nonStrIdField = new LinkedHashMap<String, Object>();
    nonStrIdField.put("name", "id");
    nonStrIdField.put("type", "context");
    nonStrIdField.put("sql", "INTEGER");
    nonStrIdField.put("isId", Boolean.TRUE);

    fields.put("User", list(strIdField, field("name", false), field("score", false)));
    fields.put("Post", list(citextIdField, field("title", false), field("userId", false)));
    fields.put("NonStr", list(nonStrIdField, field("label", false)));

    Map<String, Object> userRels = new LinkedHashMap<String, Object>();
    userRels.put(
        "posts",
        map("modelName", "Post", "relationType", "many", "foreignKey", "userId", "localKey", "id"));
    Metadata.setAdapterMetadata(
        map(
            "modelToTable",
            map("User", "users", "Post", "posts", "NonStr", "nonstr"),
            "modelFields",
            fields,
            "relationMap",
            map("User", userRels)));

    An5Adapter adapter = new An5Adapter(":memory:");
    try {
      adapter.executeRaw("PRAGMA foreign_keys = ON");
      adapter.executeRaw(
          "CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, score INTEGER CHECK (score >= 0))");
      adapter.executeRaw(
          "CREATE TABLE posts (id TEXT PRIMARY KEY, title TEXT NOT NULL, userId TEXT REFERENCES users(id))");
      adapter.executeRaw(
          "CREATE TABLE nonstr (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL)");

      An5TableClient users = adapter.table("User");
      An5TableClient posts = adapter.table("Post");
      An5TableClient nonStr = adapter.table("NonStr");

      // 1. String PK detection with modifiers vs false-positive substring type ("context")
      Map<String, Object> u1 = users.create(map("name", "Alice", "score", 10));
      String u1Id = String.valueOf(u1.get("id"));
      equals("VARCHAR(36)? PK auto-generates UUID", true, u1Id.length() == 36 && u1Id.contains("-"));
      Map<String, Object> p1 = posts.create(map("title", "Hello", "userId", u1Id));
      equals("citext PK auto-generates UUID", true, String.valueOf(p1.get("id")).length() == 36);
      Map<String, Object> ns1 = nonStr.create(map("label", "ok"));
      equals("type 'context' does not trigger UUID PK", 1L, ((Number) ns1.get("id")).longValue());

      // 2. delete rejects null / empty / no-op where before querying or deleting
      boolean nullThrew = false;
      try {
        users.delete((Map<String, Object>) null);
      } catch (IllegalArgumentException expected) {
        nullThrew = true;
      }
      equals("delete(null) throws IllegalArgumentException", true, nullThrew);
      boolean emptyThrew = false;
      try {
        users.delete(Collections.<String, Object>emptyMap());
      } catch (IllegalArgumentException expected) {
        emptyThrew = true;
      }
      equals("delete({}) throws IllegalArgumentException", true, emptyThrew);
      boolean emptyQueryThrew = false;
      try {
        users.delete(new An5Query());
      } catch (IllegalArgumentException expected) {
        emptyQueryThrew = true;
      }
      equals("delete(empty An5Query) throws IllegalArgumentException", true, emptyQueryThrew);
      equals("rejected deletes left table intact", 1L, users.count(null));
      equals("delete unmatched returns null", null, users.delete(map("id", "does-not-exist")));

      // 3. upsert preserves include & select on both create and update branches
      Map<String, Object> upCreated =
          users.upsert(
              map("name", "Bob"),
              map("name", "Bob", "score", 20),
              map("score", 99),
              new An5Query().select("id", "name").include(map("posts", Boolean.TRUE)));
      equals("upsert create select keeps name", "Bob", upCreated.get("name"));
      equals("upsert create select omits score", false, upCreated.containsKey("score"));
      equals("upsert create include loads empty posts", 0, ((List<?>) upCreated.get("posts")).size());

      String bobId = String.valueOf(upCreated.get("id"));
      posts.create(map("title", "Bob Post", "userId", bobId));
      Map<String, Object> upUpdated =
          users.upsert(
              map("id", bobId),
              map("name", "Ignored", "score", 0),
              map("score", 25),
              new An5Query().select("id", "name").include(map("posts", Boolean.TRUE)));
      equals("upsert update select omits score", false, upUpdated.containsKey("score"));
      equals("upsert update include loads posts", 1, ((List<?>) upUpdated.get("posts")).size());

      // 4. delete resolves include & select BEFORE deleting
      Map<String, Object> deletedAlice =
          posts.delete(map("id", p1.get("id")), new An5Query().select("id", "title"));
      equals("delete select returns title", "Hello", deletedAlice.get("title"));
      equals("delete select omits userId", false, deletedAlice.containsKey("userId"));
      Map<String, Object> deletedBob =
          users.delete(
              new An5Query()
                  .where(map("id", bobId))
                  .select("id", "name")
                  .include(map("posts", Boolean.TRUE)));
      // Delete Bob's post first because FK is enabled; test delete include on Alice instead.
      equals("deleted Bob row was returned", "Bob", deletedBob == null ? null : deletedBob.get("name"));
    } catch (Exception fkErr) {
      // Expected because Bob still has a child post with PRAGMA foreign_keys = ON.
      equals(
          "delete on Bob with FK child fails before swallowing",
          true,
          String.valueOf(fkErr.getMessage()).toLowerCase().contains("foreign key"));
    } finally {
      adapter.close();
    }

    // Fresh DB without FK restriction to assert delete(where, include/select) & createMany skipDuplicates
    An5Adapter db2 = new An5Adapter(":memory:");
    try {
      db2.executeRaw("PRAGMA foreign_keys = ON");
      db2.executeRaw(
          "CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, score INTEGER CHECK (score >= 0))");
      db2.executeRaw(
          "CREATE TABLE posts (id TEXT PRIMARY KEY, title TEXT NOT NULL, userId TEXT REFERENCES users(id))");
      An5TableClient users = db2.table("User");
      An5TableClient posts = db2.table("Post");

      Map<String, Object> alice = users.create(map("id", "u-alice", "name", "Alice", "score", 10));
      posts.create(map("id", "p-a1", "title", "A1", "userId", "u-alice"));

      // createMany skipDuplicates skips UNIQUE & PRIMARY KEY violations
      Map<String, Object> inserted =
          users.createMany(
              java.util.Arrays.asList(
                  map("id", "u-alice", "name", "AlicePK", "score", 1),
                  map("id", "u-dup-name", "name", "Alice", "score", 1),
                  map("id", "u-charlie", "name", "Charlie", "score", 30)),
              true);
      equals("createMany skipDuplicates skips PK and UNIQUE only", 1, ((Number) inserted.get("count")).intValue());
      equals("createMany skipDuplicates kept Charlie", 2L, users.count(null));

      // createMany skipDuplicates MUST NOT swallow NOT NULL, CHECK, or FOREIGN KEY violations
      boolean notNullThrew = false;
      try {
        users.createMany(Collections.singletonList(map("id", "u-null", "score", 1)), true);
      } catch (java.sql.SQLException expected) {
        notNullThrew = true;
      }
      equals("createMany skipDuplicates rethrows NOT NULL", true, notNullThrew);

      boolean checkThrew = false;
      try {
        users.createMany(Collections.singletonList(map("id", "u-neg", "name", "Neg", "score", -5)), true);
      } catch (java.sql.SQLException expected) {
        checkThrew = true;
      }
      equals("createMany skipDuplicates rethrows CHECK", true, checkThrew);

      boolean fkThrew = false;
      try {
        posts.createMany(Collections.singletonList(map("id", "p-bad", "title", "Bad", "userId", "missing-user")), true);
      } catch (java.sql.SQLException expected) {
        fkThrew = true;
      }
      equals("createMany skipDuplicates rethrows FOREIGN KEY", true, fkThrew);

      // delete resolves include/select before deleting
      db2.executeRaw("PRAGMA foreign_keys = OFF");
      Map<String, Object> deleted =
          users.delete(
              new An5Query()
                  .where(map("id", alice.get("id")))
                  .select("name")
                  .include(map("posts", Boolean.TRUE)));
      equals("delete resolves select name before delete", "Alice", deleted.get("name"));
      equals("delete select omits score", false, deleted.containsKey("score"));
      equals("delete resolves include posts before delete", 1, ((List<?>) deleted.get("posts")).size());
      equals("delete removed Alice", 1L, users.count(null));
    } finally {
      db2.close();
      Metadata.setAdapterMetadata(metadata());
    }
  }

  // ─── Relations ──────────────────────────────────────────────────────────────────

  private static void relations() throws Exception {
    An5Adapter adapter = open();
    try {
      Map<String, Object> ada = adapter.table("User").create(map("name", "Ada", "score", 1));
      String adaId = String.valueOf(ada.get("id"));
      adapter.table("Post").create(map("title", "first", "userId", adaId));
      adapter.table("Post").create(map("title", "second", "userId", adaId));
      Map<String, Object> grace = adapter.table("User").create(map("name", "Grace", "score", 2));
      adapter.table("Post").create(map("title", "third", "userId", grace.get("id")));

      Map<String, Object> include = new LinkedHashMap<String, Object>();
      include.put("posts", Boolean.TRUE);
      include.put("_count", Boolean.TRUE);
      List<Map<String, Object>> rows =
          adapter.table("User").findMany(new An5Query().orderBy("name", "asc").include(include));

      Map<String, Object> first = rows.get(0);
      equals("rows are ordered as asked", "Ada", first.get("name"));
      equals("many relation eager-loaded", 2, ((List<?>) first.get("posts")).size());
      equals(
          "eager-loaded rows are the related models",
          "first",
          ((Map<?, ?>) ((List<?>) first.get("posts")).get(0)).get("title"));
      equals(
          "relation count eager-loaded",
          2L,
          ((Number) ((Map<?, ?>) first.get("_count")).get("posts")).longValue());

      Map<String, Object> nestedCreate = new LinkedHashMap<String, Object>();
      nestedCreate.put("create", map("title", "third"));
      Map<String, Object> withPosts = new LinkedHashMap<String, Object>();
      withPosts.put("posts", nestedCreate);
      Map<String, Object> nested = new LinkedHashMap<String, Object>(map("name", "Barbara"));
      nested.putAll(withPosts);
      adapter.table("User").create(nested);
      equals("nested relation create writes the child", 4L, adapter.table("Post").count(null));
    } finally {
      adapter.close();
    }
  }

  private static void relationFiltersAndIncludes() throws Exception {
    System.out.println("\n[relation filters & includes]");
    An5Adapter adapter = openRelational();
    try {
      An5TableClient users = adapter.table("User");
      An5TableClient posts = adapter.table("Post");

      // To-many: some / none / every
      equals(
          "to-many some filtered",
          list("Alice", "Bob"),
          sortedValues(users.findMany(new An5Query().where(map("posts", map("some", map("published", Integer.valueOf(1)))))), "name"));
      equals(
          "to-many some empty map",
          list("Alice", "Bob"),
          sortedValues(users.findMany(new An5Query().where(map("posts", map("some", map())))), "name"));
      equals(
          "to-many none filtered",
          list("Bob", "Charlie"),
          sortedValues(users.findMany(new An5Query().where(map("posts", map("none", map("published", Integer.valueOf(0)))))), "name"));
      equals(
          "to-many none empty map",
          list("Charlie"),
          sortedValues(users.findMany(new An5Query().where(map("posts", map("none", map())))), "name"));
      // Vacuous truth for `every`: Bob (all published) + Charlie (0 posts)
      equals(
          "to-many every filtered",
          list("Bob", "Charlie"),
          sortedValues(users.findMany(new An5Query().where(map("posts", map("every", map("published", Integer.valueOf(1)))))), "name"));
      equals(
          "to-many every empty map",
          list("Alice", "Bob", "Charlie"),
          sortedValues(users.findMany(new An5Query().where(map("posts", map("every", map())))), "name"));
      equals(
          "to-many combined some + none",
          list("Bob"),
          sortedValues(
              users.findMany(
                  new An5Query()
                      .where(
                          map(
                              "posts",
                              map(
                                  "some",
                                  map("published", Integer.valueOf(1)),
                                  "none",
                                  map("published", Integer.valueOf(0)))))),
              "name"));

      // Nested scalar not inside relation subquery preserves alias prefix
      equals(
          "to-many some with nested scalar not",
          list("Alice"),
          sortedValues(
              users.findMany(
                  new An5Query()
                      .where(
                          map("posts", map("some", map("title", map("not", map("contains", "Published"))))))),
              "name"));

      // To-one (FK on querying side: Post.author)
      equals(
          "to-one is",
          list("Draft One", "Published One"),
          sortedValues(posts.findMany(new An5Query().where(map("author", map("is", map("name", "Alice"))))), "title"));
      equals(
          "to-one is null",
          list("Orphan Post"),
          sortedValues(posts.findMany(new An5Query().where(map("author", map("is", null)))), "title"));
      equals(
          "to-one isNot",
          list("All Published", "Orphan Post"),
          sortedValues(posts.findMany(new An5Query().where(map("author", map("isNot", map("name", "Alice"))))), "title"));
      equals(
          "to-one is_not null alias",
          list("All Published", "Draft One", "Published One"),
          sortedValues(posts.findMany(new An5Query().where(map("author", map("is_not", null)))), "title"));

      // Inverse one-to-one (FK on related table: User.profile)
      equals(
          "inverse to-one is",
          list("Alice"),
          sortedValues(users.findMany(new An5Query().where(map("profile", map("is", map("bio", map("contains", "Systems")))))), "name"));
      equals(
          "inverse to-one is null",
          list("Charlie"),
          sortedValues(users.findMany(new An5Query().where(map("profile", map("is", null)))), "name"));
      equals(
          "inverse to-one isNot null",
          list("Alice", "Bob"),
          sortedValues(users.findMany(new An5Query().where(map("profile", map("isNot", null)))), "name"));

      // Multi-hop nested relation filter: User -> posts.some -> author.is
      equals(
          "nested multi-hop relation filter",
          list("Alice"),
          sortedValues(
              users.findMany(
                  new An5Query()
                      .where(
                          map(
                              "posts",
                              map("some", map("author", map("is", map("score", map("gte", Integer.valueOf(100))))))))),
              "name"));

      // To-one include (FK-holding Post.author) & inverse 1-to-1 include (User.profile)
      List<Map<String, Object>> postWithAuthor =
          posts.findMany(new An5Query().where(map("id", "p1")).include(map("author", Boolean.TRUE)));
      Object authorObj = postWithAuthor.get(0).get("author");
      equals("to-one include populates author", true, authorObj instanceof Map);
      equals("to-one include author name", "Alice", ((Map<?, ?>) authorObj).get("name"));

      List<Map<String, Object>> userWithProfile =
          users.findMany(new An5Query().where(map("id", "u1")).include(map("profile", Boolean.TRUE)));
      Object profileObj = userWithProfile.get(0).get("profile");
      equals("inverse to-one include populates profile", true, profileObj instanceof Map);
      equals("inverse to-one include profile bio", "Systems engineer", ((Map<?, ?>) profileObj).get("bio"));

      // Count, updateMany, deleteMany with relation filters
      equals("count with relation filter", 1L, users.count(map("posts", map("some", map("published", Integer.valueOf(0))))));
      equals(
          "updateMany with relation filter",
          1,
          ((Number) posts.updateMany(map("author", map("is", map("name", "Bob"))), map("title", "Updated Bob Post")).get("count")).intValue());
      equals("deleteMany with relation filter", 1, ((Number) posts.deleteMany(map("author", map("is", null))).get("count")).intValue());
      equals("remaining posts after relation deleteMany", 3L, posts.count(null));

      // Multi-dialect SQL generation check
      SqlBuilder.Where mssqlWhere =
          SqlBuilder.parseWhere(
              map("posts", map("some", map("published", Integer.valueOf(1)))),
              Dialect.MSSQL,
              new LinkedHashMap<String, Object>(),
              "",
              "User");
      equals(
          "MSSQL relation EXISTS SQL",
          true,
          mssqlWhere.sql.contains("EXISTS (SELECT 1 FROM [posts] AS r_posts_some_ WHERE r_posts_some_.[authorId] = [users].[id]"));
      SqlBuilder.Where pgWhere =
          SqlBuilder.parseWhere(
              map("author", map("is", map("score", map("gte", Integer.valueOf(50))))),
              Dialect.POSTGRES,
              new LinkedHashMap<String, Object>(),
              "",
              "Post");
      equals(
          "Postgres relation EXISTS SQL",
          true,
          pgWhere.sql.contains("EXISTS (SELECT 1 FROM \"users\" AS r_author_is_ WHERE r_author_is_.\"id\" = \"posts\".\"authorId\""));
    } finally {
      adapter.close();
    }
  }

  @SuppressWarnings("unchecked")
  private static void includePaginationAndFilteredCount() throws Exception {
    System.out.println("\n[include pagination, filtered _count, AND where, select+include preservation]");
    An5Adapter adapter = openRelational();
    try {
      An5TableClient users = adapter.table("User");
      An5TableClient posts = adapter.table("Post");
      posts.create(map("id", "p5", "title", "Alice Paid 2", "published", Integer.valueOf(1), "authorId", "u1"));
      posts.create(map("id", "p6", "title", "Bob Second", "published", Integer.valueOf(0), "authorId", "u2"));
      posts.create(map("id", "p7", "title", "Bob Third", "published", Integer.valueOf(1), "authorId", "u2"));

      Map<String, Object> include = new LinkedHashMap<String, Object>();
      include.put(
          "posts",
          map(
              "where",
              map("authorId", map("in", list("u1", "u2"))),
              "orderBy",
              map("id", "asc"),
              "skip",
              Integer.valueOf(1),
              "take",
              Integer.valueOf(1),
              "select",
              list("id", "title"),
              "include",
              map("author", map("select", list("name")))));
      include.put(
          "_count",
          map("select", map("posts", map("where", map("published", Integer.valueOf(1))))));

      List<Map<String, Object>> rows =
          users.findMany(new An5Query().orderBy("id", "asc").select("name").include(include));
      equals("include parity: parent count", 3, rows.size());
      equals("include parity: Select omits id", false, rows.get(0).containsKey("id"));
      equals("include parity: Alice filtered _count.posts == 2", 2, ((Number) ((Map<?, ?>) rows.get(0).get("_count")).get("posts")).intValue());
      equals("include parity: Bob filtered _count.posts == 2", 2, ((Number) ((Map<?, ?>) rows.get(1).get("_count")).get("posts")).intValue());
      equals("include parity: Charlie filtered _count.posts == 0", 0, ((Number) ((Map<?, ?>) rows.get(2).get("_count")).get("posts")).intValue());

      List<Map<String, Object>> alicePosts = (List<Map<String, Object>>) rows.get(0).get("posts");
      equals("include parity: Alice per-parent skip=1,take=1 count", 1, alicePosts.size());
      equals("include parity: Alice per-parent post id", "p2", alicePosts.get(0).get("id"));
      equals("include parity: nested select omits authorId", false, alicePosts.get(0).containsKey("authorId"));
      Map<?, ?> nestedAuthor = (Map<?, ?>) alicePosts.get(0).get("author");
      equals("include parity: nested author preserved", "Alice", nestedAuthor.get("name"));

      List<Map<String, Object>> bobPosts = (List<Map<String, Object>>) rows.get(1).get("posts");
      equals("include parity: Bob per-parent skip=1,take=1 count", 1, bobPosts.size());
      equals("include parity: Bob per-parent post id", "p6", bobPosts.get(0).get("id"));

      List<Map<String, Object>> zeroTake =
          users.findMany(new An5Query().orderBy("id", "asc").include(map("posts", map("take", Integer.valueOf(0)))));
      equals("include parity: take=0 yields empty list", 0, ((List<?>) zeroTake.get(0).get("posts")).size());

      try {
        users.findMany(new An5Query().include(map("posts", map("take", Integer.valueOf(-1)))));
        equals("include parity: negative take throws", true, false);
      } catch (IllegalArgumentException expected) {
        equals("include parity: negative take throws", true, true);
      }
      try {
        users.findMany(new An5Query().include(map("_count", map("select", map("bogus", Boolean.TRUE)))));
        equals("include parity: unknown _count relation throws", true, false);
      } catch (IllegalArgumentException expected) {
        equals("include parity: unknown _count relation throws", true, true);
      }
    } finally {
      adapter.close();
    }
  }

  private static void strictFilterValidation() throws Exception {
    System.out.println("\n[strict filter validation]");
    An5Adapter adapter = openRelational();
    try {
      An5TableClient users = adapter.table("User");
      An5TableClient posts = adapter.table("Post");

      expectInvalidQuery("unknown scalar op", users, map("name", map("bogus", "Ada")));
      expectInvalidQuery("unregistered relation op", users, map("ghosts", map("some", map("title", "x"))));
      expectInvalidQuery("to-one op on to-many relation", users, map("posts", map("is", map("title", "x"))));
      expectInvalidQuery("to-many op on to-one relation", posts, map("author", map("some", map("name", "Alice"))));
      expectInvalidQuery("unknown relation op", users, map("posts", map("bogus", map("title", "x"))));
      expectInvalidQuery("non-map relation filter", users, map("posts", "not-a-map"));
      expectInvalidQuery("non-map some body", users, map("posts", map("some", "not-a-map")));
      expectInvalidQuery("non-map is body", posts, map("author", map("is", Integer.valueOf(123))));
      expectInvalidQuery("non-list OR filter", users, map("OR", "invalid"));
      expectInvalidQuery("non-list in operand", users, map("score", map("in", "not-a-list")));
    } finally {
      adapter.close();
    }
  }

  private static void expectInvalidQuery(String label, An5TableClient client, Map<String, Object> where) {
    try {
      client.findMany(new An5Query().where(where));
      equals(label + " throws IllegalArgumentException", true, false);
    } catch (IllegalArgumentException expected) {
      equals(label + " throws IllegalArgumentException", true, true);
    } catch (Exception other) {
      equals(label + " throws IllegalArgumentException (got " + other + ")", true, false);
    }
  }

  private static List<Object> sortedValues(List<Map<String, Object>> rows, String key) {
    List<String> values = new ArrayList<String>();
    for (Map<String, Object> row : rows) {
      Object raw = row.get(key);
      if (raw != null) {
        values.add(String.valueOf(raw));
      }
    }
    Collections.sort(values);
    return new ArrayList<Object>(values);
  }

  private static Map<String, Object> relationalMetadata(
      String usersTable, String postsTable, String profilesTable) {
    Map<String, Object> fields = new LinkedHashMap<String, Object>();
    fields.put("User", list(field("id", true), field("name", false), field("score", false)));
    fields.put(
        "Post",
        list(field("id", true), field("title", false), field("published", false), field("authorId", false)));
    fields.put("Profile", list(field("id", true), field("bio", false), field("userId", false)));

    Map<String, Object> userRels = new LinkedHashMap<String, Object>();
    userRels.put(
        "posts",
        map("modelName", "Post", "relationType", "many", "foreignKey", "authorId", "localKey", "id"));
    userRels.put(
        "profile",
        map("modelName", "Profile", "relationType", "one", "foreignKey", "userId", "localKey", "id"));
    Map<String, Object> postRels = new LinkedHashMap<String, Object>();
    postRels.put(
        "author",
        map("modelName", "User", "relationType", "one", "foreignKey", "authorId", "localKey", "id"));
    Map<String, Object> profileRels = new LinkedHashMap<String, Object>();
    profileRels.put(
        "user",
        map("modelName", "User", "relationType", "one", "foreignKey", "userId", "localKey", "id"));

    Map<String, Object> relations = new LinkedHashMap<String, Object>();
    relations.put("User", userRels);
    relations.put("Post", postRels);
    relations.put("Profile", profileRels);

    Map<String, Object> tables = new LinkedHashMap<String, Object>();
    tables.put("User", usersTable);
    tables.put("Post", postsTable);
    tables.put("Profile", profilesTable);

    return map("modelToTable", tables, "modelFields", fields, "relationMap", relations);
  }

  private static An5Adapter openRelational() throws Exception {
    Metadata.setAdapterMetadata(relationalMetadata("users", "posts", "profiles"));
    An5Adapter adapter = new An5Adapter(":memory:");
    adapter.executeRaw("CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, score INTEGER)");
    adapter.executeRaw("CREATE TABLE posts (id TEXT PRIMARY KEY, title TEXT, published INTEGER, authorId TEXT)");
    adapter.executeRaw("CREATE TABLE profiles (id TEXT PRIMARY KEY, bio TEXT, userId TEXT)");

    seedRelationalFixtures(adapter);
    return adapter;
  }

  private static void seedRelationalFixtures(An5Adapter adapter) throws Exception {
    adapter.table("User").create(map("id", "u1", "name", "Alice", "score", Integer.valueOf(100)));
    adapter.table("User").create(map("id", "u2", "name", "Bob", "score", Integer.valueOf(50)));
    adapter.table("User").create(map("id", "u3", "name", "Charlie", "score", Integer.valueOf(10)));

    adapter.table("Profile").create(map("id", "pr1", "bio", "Systems engineer", "userId", "u1"));
    adapter.table("Profile").create(map("id", "pr2", "bio", "Draft writer", "userId", "u2"));

    adapter.table("Post").create(map("id", "p1", "title", "Published One", "published", Integer.valueOf(1), "authorId", "u1"));
    adapter.table("Post").create(map("id", "p2", "title", "Draft One", "published", Integer.valueOf(0), "authorId", "u1"));
    adapter.table("Post").create(map("id", "p3", "title", "All Published", "published", Integer.valueOf(1), "authorId", "u2"));
    adapter.table("Post").create(map("id", "p4", "title", "Orphan Post", "published", Integer.valueOf(1)));
  }

  private static void autoIncrementCreateAndDialectContracts() throws Exception {
    System.out.println("\n[auto-increment create() + dialect contracts]");
    Map<String, Object> intId = new LinkedHashMap<String, Object>();
    intId.put("name", "id");
    intId.put("type", "number");
    intId.put("sql", "INTEGER");
    intId.put("isId", Boolean.TRUE);
    Map<String, Object> intUserId = new LinkedHashMap<String, Object>();
    intUserId.put("name", "userId");
    intUserId.put("type", "number");
    intUserId.put("sql", "INTEGER");

    Map<String, Object> fields = new LinkedHashMap<String, Object>();
    fields.put("AutoUser", list(intId, field("name", false)));
    fields.put("AutoOrder", list(intId, intUserId, field("label", false)));
    Map<String, Object> ordersRel = new LinkedHashMap<String, Object>();
    ordersRel.put("modelName", "AutoOrder");
    ordersRel.put("relationType", "many");
    ordersRel.put("foreignKey", "userId");
    ordersRel.put("localKey", "id");
    Metadata.setAdapterMetadata(
        map(
            "modelToTable",
            map("AutoUser", "auto_users", "AutoOrder", "auto_orders"),
            "modelFields",
            fields,
            "relationMap",
            map("AutoUser", map("orders", ordersRel))));

    An5Adapter sqlite = new An5Adapter(":memory:");
    try {
      sqlite.executeRaw(
          "CREATE TABLE auto_users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL DEFAULT 'anon')");
      sqlite.executeRaw(
          "CREATE TABLE auto_orders (id INTEGER PRIMARY KEY AUTOINCREMENT, userId INTEGER NOT NULL, label TEXT NOT NULL)");
      An5TableClient autoUsers = sqlite.table("AutoUser");

      Map<String, Object> defaulted = autoUsers.create(Collections.<String, Object>emptyMap());
      equals("sqlite empty DEFAULT VALUES id", 1L, ((Number) defaulted.get("id")).longValue());
      equals("sqlite empty DEFAULT VALUES name", "anon", String.valueOf(defaulted.get("name")));

      Map<String, Object> firstDup = autoUsers.create(map("name", "Repeat"));
      equals("sqlite first duplicate non-PK id", 2L, ((Number) firstDup.get("id")).longValue());

      Map<String, Object> secondDup =
          autoUsers.create(
              map("name", "Repeat", "orders", map("create", list(map("label", "second-order")))),
              new An5Query().include(map("orders", Boolean.TRUE)));
      equals("sqlite second duplicate non-PK id", 3L, ((Number) secondDup.get("id")).longValue());
      @SuppressWarnings("unchecked")
      List<Map<String, Object>> orders = (List<Map<String, Object>>) secondDup.get("orders");
      equals("sqlite nested order count", 1, orders.size());
      equals("sqlite nested order fk bound to new PK", 3L, ((Number) orders.get(0).get("userId")).longValue());

      Map<String, Object> explicit = autoUsers.create(map("id", 99, "name", "Explicit"));
      equals("sqlite explicit integer PK preserved", 99L, ((Number) explicit.get("id")).longValue());
    } finally {
      sqlite.close();
    }

    // Recording stubs verify PostgreSQL RETURNING *, MSSQL OUTPUT INSERTED.* & trigger fallback,
    // MySQL executeInsert() generated key, and stub ORDER BY id DESC fallback.
    final List<String> pgQueries = new ArrayList<String>();
    An5Adapter pgStub =
        new An5Adapter("postgres://user:pass@localhost:5432/app") {
          @Override
          public List<Map<String, Object>> exec(String q, List<Object> params) {
            pgQueries.add(q);
            return Collections.singletonList(
                map("id", 7L, "name", params.isEmpty() ? "anon" : params.get(0)));
          }
        };
    Map<String, Object> pgRow = pgStub.table("AutoUser").create(map("name", "Ada"));
    equals("postgres RETURNING * id", 7L, ((Number) pgRow.get("id")).longValue());
    equals(
        "postgres RETURNING SQL",
        "INSERT INTO \"auto_users\" (\"name\") VALUES (?) RETURNING *",
        pgQueries.get(0));
    pgStub.table("AutoUser").create(Collections.<String, Object>emptyMap());
    equals(
        "postgres DEFAULT VALUES RETURNING SQL",
        "INSERT INTO \"auto_users\" DEFAULT VALUES RETURNING *",
        pgQueries.get(1));

    final List<String> msQueries = new ArrayList<String>();
    An5Adapter msOk =
        new An5Adapter("Server=localhost;Database=app;") {
          @Override
          public List<Map<String, Object>> exec(String q, List<Object> params) {
            msQueries.add(q);
            return Collections.singletonList(
                map("id", 12L, "name", params.isEmpty() ? "anon" : params.get(0)));
          }
        };
    equals("mssql OUTPUT INSERTED id", 12L, ((Number) msOk.table("AutoUser").create(map("name", "Grace")).get("id")).longValue());
    equals(
        "mssql OUTPUT INSERTED SQL",
        "INSERT INTO [auto_users] ([name]) OUTPUT INSERTED.* VALUES (?)",
        msQueries.get(0));
    msOk.table("AutoUser").create(Collections.<String, Object>emptyMap());
    equals(
        "mssql DEFAULT VALUES OUTPUT INSERTED SQL",
        "INSERT INTO [auto_users] OUTPUT INSERTED.* DEFAULT VALUES",
        msQueries.get(1));

    final List<String> trigQueries = new ArrayList<String>();
    final List<String> trigExecs = new ArrayList<String>();
    An5Adapter msTrigger =
        new An5Adapter("Server=localhost;Database=app;") {
          @Override
          public List<Map<String, Object>> exec(String q, List<Object> params)
              throws java.sql.SQLException {
            trigQueries.add(q);
            if (q.contains("OUTPUT INSERTED.*")) {
              throw new java.sql.SQLException(
                  "The target table 'auto_users' of the DML statement cannot have any enabled triggers "
                      + "if the statement contains an OUTPUT clause without an INTO clause.");
            }
            return Collections.singletonList(map("id", 15L, "name", "Triggered"));
          }

          @Override
          public int execute(String q, List<Object> params) {
            trigExecs.add(q);
            return 1;
          }
        };
    equals(
        "mssql trigger fallback id",
        15L,
        ((Number) msTrigger.table("AutoUser").create(map("name", "Triggered")).get("id")).longValue());
    equals(
        "mssql trigger fallback plain INSERT",
        "INSERT INTO [auto_users] ([name]) VALUES (?)",
        trigExecs.get(0));
    equals(
        "mssql trigger fallback ORDER BY DESC",
        true,
        trigQueries.get(1).contains("ORDER BY [id] DESC"));

    final List<String> mysqlExecs = new ArrayList<String>();
    An5Adapter mysqlStub =
        new An5Adapter("mysql://root:pass@localhost:3306/app") {
          @Override
          public Long executeInsert(String q, List<Object> params) {
            mysqlExecs.add(q);
            return q.contains("() VALUES ()") ? Long.valueOf(6L) : Long.valueOf(5L);
          }

          @Override
          public List<Map<String, Object>> exec(String q, List<Object> params) {
            return Collections.singletonList(map("id", params.get(0), "name", "Linus"));
          }
        };
    equals("mysql executeInsert id", 5L, ((Number) mysqlStub.table("AutoUser").create(map("name", "Linus")).get("id")).longValue());
    equals(
        "mysql empty create id",
        6L,
        ((Number) mysqlStub.table("AutoUser").create(Collections.<String, Object>emptyMap()).get("id")).longValue());
    equals("mysql empty () VALUES () SQL", "INSERT INTO `auto_users` () VALUES ()", mysqlExecs.get(1));

    final List<String> stubQueries = new ArrayList<String>();
    An5Adapter sqliteStub =
        new An5Adapter(":memory:") {
          @Override
          public List<Map<String, Object>> exec(String q, List<Object> params) {
            stubQueries.add(q);
            if (q.startsWith("SELECT")) {
              return Collections.singletonList(map("id", 2L, "name", "Dup"));
            }
            return Collections.emptyList();
          }
        };
    equals("sqlite stub fallback id", 2L, ((Number) sqliteStub.table("AutoUser").create(map("name", "Dup")).get("id")).longValue());
    equals(
        "sqlite stub fallback ORDER BY DESC",
        true,
        stubQueries.get(1).contains("ORDER BY \"id\" DESC"));
  }

  private static void runLiveJavaAdapterSuite(
      String label, String connectionString, Dialect expectedDialect) throws Exception {
    System.out.println("\n[live " + label + " adapter]");
    String suffix = UUID.randomUUID().toString().replace("-", "").substring(0, 12);
    String usersTbl = "an5_java_adap_users_" + suffix;
    String postsTbl = "an5_java_adap_posts_" + suffix;
    String profilesTbl = "an5_java_adap_profiles_" + suffix;
    String activeView = "an5_java_adap_active_" + suffix;

    Metadata.setAdapterMetadata(relationalMetadata(usersTbl, postsTbl, profilesTbl));
    An5Adapter adapter = new An5Adapter(connectionString);
    equals("live " + label + " dialect detected", expectedDialect, adapter.dialect());

    String strCol =
        expectedDialect == Dialect.MSSQL
            ? "NVARCHAR(255)"
            : expectedDialect == Dialect.MYSQL ? "VARCHAR(191)" : "TEXT";
    String qUsers = expectedDialect.quoteIdentifier(usersTbl);
    String qPosts = expectedDialect.quoteIdentifier(postsTbl);
    String qProfiles = expectedDialect.quoteIdentifier(profilesTbl);
    String qView = expectedDialect.quoteIdentifier(activeView);
    String qId = expectedDialect.quoteIdentifier("id");
    String qName = expectedDialect.quoteIdentifier("name");
    String qScore = expectedDialect.quoteIdentifier("score");
    String qTitle = expectedDialect.quoteIdentifier("title");
    String qPublished = expectedDialect.quoteIdentifier("published");
    String qAuthorId = expectedDialect.quoteIdentifier("authorId");
    String qBio = expectedDialect.quoteIdentifier("bio");
    String qUserId = expectedDialect.quoteIdentifier("userId");

    try {
      adapter.executeRaw(
          "CREATE TABLE "
              + qUsers
              + " ("
              + qId
              + " "
              + strCol
              + " PRIMARY KEY, "
              + qName
              + " "
              + strCol
              + ", "
              + qScore
              + " INT)");
      adapter.executeRaw(
          "CREATE TABLE "
              + qPosts
              + " ("
              + qId
              + " "
              + strCol
              + " PRIMARY KEY, "
              + qTitle
              + " "
              + strCol
              + ", "
              + qPublished
              + " INT, "
              + qAuthorId
              + " "
              + strCol
              + ")");
      adapter.executeRaw(
          "CREATE TABLE "
              + qProfiles
              + " ("
              + qId
              + " "
              + strCol
              + " PRIMARY KEY, "
              + qBio
              + " "
              + strCol
              + ", "
              + qUserId
              + " "
              + strCol
              + ")");
      adapter.executeRaw(
          "CREATE VIEW "
              + qView
              + " AS SELECT "
              + qId
              + ", "
              + qName
              + ", "
              + qScore
              + " FROM "
              + qUsers
              + " WHERE "
              + qScore
              + " >= 50");

      seedRelationalFixtures(adapter);

      An5TableClient users = adapter.table("User");
      An5TableClient posts = adapter.table("Post");

      // 1. Relation EXISTS filters: some / none / every / is / isNot / nested multi-hop
      equals(
          "live " + label + " to-many some filtered",
          list("Alice", "Bob"),
          sortedValues(
              users.findMany(new An5Query().where(map("posts", map("some", map("published", Integer.valueOf(1)))))),
              "name"));
      equals(
          "live " + label + " to-many every vacuous truth",
          list("Bob", "Charlie"),
          sortedValues(
              users.findMany(new An5Query().where(map("posts", map("every", map("published", Integer.valueOf(1)))))),
              "name"));
      equals(
          "live " + label + " to-many none filtered",
          list("Bob", "Charlie"),
          sortedValues(
              users.findMany(new An5Query().where(map("posts", map("none", map("published", Integer.valueOf(0)))))),
              "name"));
      equals(
          "live " + label + " to-one is nested",
          list("Alice"),
          sortedValues(
              users.findMany(new An5Query().where(map("profile", map("is", map("bio", "Systems engineer"))))),
              "name"));
      equals(
          "live " + label + " to-one is null",
          list("Orphan Post"),
          sortedValues(
              posts.findMany(new An5Query().where(map("author", map("is", null)))),
              "title"));
      equals(
          "live " + label + " multi-hop nested relation filter",
          list("Alice"),
          sortedValues(
              users.findMany(
                  new An5Query()
                      .where(
                          map(
                              "posts",
                              map(
                                  "some",
                                  map("author", map("is", map("profile", map("is", map("bio", "Systems engineer"))))))))),
              "name"));

      // 2. Include pagination + filtered _count + to-one include
      Map<String, Object> include = new LinkedHashMap<String, Object>();
      include.put(
          "posts",
          map(
              "orderBy",
              map("id", "asc"),
              "skip",
              Integer.valueOf(1),
              "take",
              Integer.valueOf(1),
              "select",
              list("id", "title")));
      include.put("_count", map("select", map("posts", map("where", map("published", Integer.valueOf(1))))));
      List<Map<String, Object>> included =
          users.findMany(
              new An5Query()
                  .where(map("name", map("in", list("Alice", "Bob"))))
                  .orderBy("name", "asc")
                  .include(include));
      equals("live " + label + " include row count", 2, included.size());
      @SuppressWarnings("unchecked")
      List<Map<String, Object>> alicePosts = (List<Map<String, Object>>) included.get(0).get("posts");
      equals("live " + label + " include skip/take size", 1, alicePosts.size());
      equals("live " + label + " include skip/take id", "p2", alicePosts.get(0).get("id"));
      @SuppressWarnings("unchecked")
      Map<String, Object> aliceCounts = (Map<String, Object>) included.get(0).get("_count");
      equals(
          "live " + label + " filtered _count.posts",
          1L,
          ((Number) aliceCounts.get("posts")).longValue());

      // 3. Case-insensitive StringFilter + nested NOT inheritance
      equals(
          "live " + label + " insensitive startsWith",
          list("Alice"),
          sortedValues(
              users.findMany(new An5Query().where(map("name", map("startsWith", "ali", "mode", "insensitive")))),
              "name"));
      equals(
          "live " + label + " insensitive nested not",
          list("Bob", "Charlie"),
          sortedValues(
              users.findMany(
                  new An5Query()
                      .where(map("name", map("not", map("equals", "ALICE"), "mode", "insensitive")))),
              "name"));

      // 4. groupBy + HAVING + read-only view
      List<Map<String, Object>> grouped =
          posts.groupBy(
              new An5GroupBy()
                  .by("authorId")
                  .where(map("authorId", map("not", null)))
                  .count()
                  .sum("published")
                  .having(map("_sum", map("published", map("gte", Integer.valueOf(1)))))
                  .orderBy("authorId", "asc"));
      equals("live " + label + " groupBy having count", 2, grouped.size());
      equals(
          "live " + label + " groupBy first author",
          "u1",
          String.valueOf(grouped.get(0).get("authorId")));

      List<Map<String, Object>> activeRows =
          adapter.view(activeView).findMany(new An5Query().orderBy("name", "asc"));
      equals("live " + label + " view row count", 2, activeRows.size());
      equals("live " + label + " view first row", "Alice", String.valueOf(activeRows.get(0).get("name")));

      // 5. Transaction commit & rollback on same connection
      adapter.transaction(
          tx -> {
            tx.table("User").create(map("id", "u_tx_ok", "name", "Committed", "score", Integer.valueOf(5)));
            return null;
          });
      equals("live " + label + " tx commit count", 4L, users.count(null));

      try {
        adapter.transaction(
            tx -> {
              tx.table("User").create(map("id", "u_tx_rb", "name", "RolledBack", "score", Integer.valueOf(9)));
              throw new IllegalStateException("force rollback");
            });
        equals("live " + label + " tx rollback threw", true, false);
      } catch (IllegalStateException expected) {
        equals("live " + label + " tx rollback threw", true, true);
      }
      equals("live " + label + " tx rollback count", 4L, users.count(null));

      // 6. Auto-increment create(), nested create FK binding, and empty DEFAULT VALUES
      String autoSuffix = UUID.randomUUID().toString().replace("-", "").substring(0, 8);
      String autoUsersTbl = "an5_java_autoinc_users_" + autoSuffix;
      String autoOrdersTbl = "an5_java_autoinc_orders_" + autoSuffix;
      String qAutoUsers = expectedDialect.quoteIdentifier(autoUsersTbl);
      String qAutoOrders = expectedDialect.quoteIdentifier(autoOrdersTbl);
      try {
        if (expectedDialect == Dialect.POSTGRES) {
          adapter.executeRaw(
              "CREATE TABLE " + qAutoUsers + " (" + expectedDialect.quoteIdentifier("id") + " SERIAL PRIMARY KEY, " + expectedDialect.quoteIdentifier("name") + " TEXT NOT NULL DEFAULT 'anon')");
          adapter.executeRaw(
              "CREATE TABLE " + qAutoOrders + " (" + expectedDialect.quoteIdentifier("id") + " SERIAL PRIMARY KEY, " + expectedDialect.quoteIdentifier("userId") + " INT NOT NULL, " + expectedDialect.quoteIdentifier("label") + " TEXT NOT NULL)");
        } else if (expectedDialect == Dialect.MSSQL) {
          adapter.executeRaw(
              "CREATE TABLE " + qAutoUsers + " (" + expectedDialect.quoteIdentifier("id") + " INT IDENTITY(1,1) PRIMARY KEY, " + expectedDialect.quoteIdentifier("name") + " NVARCHAR(255) NOT NULL DEFAULT 'anon')");
          adapter.executeRaw(
              "CREATE TABLE " + qAutoOrders + " (" + expectedDialect.quoteIdentifier("id") + " INT IDENTITY(1,1) PRIMARY KEY, " + expectedDialect.quoteIdentifier("userId") + " INT NOT NULL, " + expectedDialect.quoteIdentifier("label") + " NVARCHAR(255) NOT NULL)");
        } else {
          adapter.executeRaw(
              "CREATE TABLE " + qAutoUsers + " (" + expectedDialect.quoteIdentifier("id") + " INT AUTO_INCREMENT PRIMARY KEY, " + expectedDialect.quoteIdentifier("name") + " VARCHAR(191) NOT NULL DEFAULT 'anon')");
          adapter.executeRaw(
              "CREATE TABLE " + qAutoOrders + " (" + expectedDialect.quoteIdentifier("id") + " INT AUTO_INCREMENT PRIMARY KEY, " + expectedDialect.quoteIdentifier("userId") + " INT NOT NULL, " + expectedDialect.quoteIdentifier("label") + " VARCHAR(191) NOT NULL)");
        }

        Map<String, Object> numId = new LinkedHashMap<String, Object>();
        numId.put("name", "id");
        numId.put("type", "number");
        numId.put("sql", "INT");
        numId.put("isId", Boolean.TRUE);
        Map<String, Object> numUserId = new LinkedHashMap<String, Object>();
        numUserId.put("name", "userId");
        numUserId.put("type", "number");
        numUserId.put("sql", "INT");
        Map<String, Object> autoFields = new LinkedHashMap<String, Object>();
        autoFields.put("AutoUser", list(numId, field("name", false)));
        autoFields.put("AutoOrder", list(numId, numUserId, field("label", false)));
        Map<String, Object> autoRel = new LinkedHashMap<String, Object>();
        autoRel.put("modelName", "AutoOrder");
        autoRel.put("relationType", "many");
        autoRel.put("foreignKey", "userId");
        autoRel.put("localKey", "id");
        Map<String, Object> autoRels = new LinkedHashMap<String, Object>();
        autoRels.put("AutoUser", map("orders", autoRel));
        Metadata.setAdapterMetadata(
            map(
                "modelToTable",
                map("AutoUser", autoUsersTbl, "AutoOrder", autoOrdersTbl),
                "modelFields",
                autoFields,
                "relationMap",
                autoRels));

        An5TableClient autoUsers = adapter.table("AutoUser");
        Map<String, Object> firstAuto = autoUsers.create(map("name", "Repeat"));
        equals("live " + label + " autoinc first id", 1L, ((Number) firstAuto.get("id")).longValue());
        equals("live " + label + " autoinc first name", "Repeat", String.valueOf(firstAuto.get("name")));

        Map<String, Object> secondAuto =
            autoUsers.create(
                map("name", "Repeat", "orders", map("create", list(map("label", "second-order")))),
                new An5Query().include(map("orders", Boolean.TRUE)));
        equals("live " + label + " autoinc second id", 2L, ((Number) secondAuto.get("id")).longValue());
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> secondOrders = (List<Map<String, Object>>) secondAuto.get("orders");
        equals("live " + label + " autoinc nested order count", 1, secondOrders.size());
        equals(
            "live " + label + " autoinc nested order fk",
            2L,
            ((Number) secondOrders.get(0).get("userId")).longValue());

        Map<String, Object> defaultAuto = autoUsers.create(Collections.<String, Object>emptyMap());
        equals("live " + label + " autoinc empty data id", 3L, ((Number) defaultAuto.get("id")).longValue());
        equals("live " + label + " autoinc empty data name", "anon", String.valueOf(defaultAuto.get("name")));
      } finally {
        for (String tbl : new String[] {autoOrdersTbl, autoUsersTbl}) {
          String qt = expectedDialect.quoteIdentifier(tbl);
          String dropAuto =
              expectedDialect == Dialect.MSSQL
                  ? "IF OBJECT_ID('" + tbl + "', 'U') IS NOT NULL DROP TABLE " + qt
                  : "DROP TABLE IF EXISTS " + qt;
          try {
            adapter.executeRaw(dropAuto);
          } catch (Exception ignored) {
          }
        }
      }
    } finally {
      String dropView =
          expectedDialect == Dialect.MSSQL
              ? "IF OBJECT_ID('" + activeView + "', 'V') IS NOT NULL DROP VIEW " + qView
              : "DROP VIEW IF EXISTS " + qView;
      try {
        adapter.executeRaw(dropView);
      } catch (Exception ignored) {
      }
      String[] dropTables = new String[] {postsTbl, profilesTbl, usersTbl};
      for (String tbl : dropTables) {
        String qt = expectedDialect.quoteIdentifier(tbl);
        String dropTbl =
            expectedDialect == Dialect.MSSQL
                ? "IF OBJECT_ID('" + tbl + "', 'U') IS NOT NULL DROP TABLE " + qt
                : "DROP TABLE IF EXISTS " + qt;
        try {
          adapter.executeRaw(dropTbl);
        } catch (Exception ignored) {
        }
      }
      adapter.close();
      Metadata.setAdapterMetadata(metadata());
    }
  }

  // ─── Aggregation ────────────────────────────────────────────────────────────────

  private static void aggregation() throws Exception {
    An5Adapter adapter = open();
    try {
      An5TableClient users = adapter.table("User");
      users.create(map("name", "Ada", "score", 10));
      users.create(map("name", "Grace", "score", 20));
      users.create(map("name", "Alan", "score", 30));

      Map<String, Object> totals = users.aggregate(new An5Aggregate().count().sum("score").avg("score"));
      equals("aggregate count", 3L, ((Number) totals.get("_count")).longValue());
      equals("aggregate sum", 60.0, ((Number) totals.get("_sum_score")).doubleValue());
      equals("aggregate avg", 20.0, ((Number) totals.get("_avg_score")).doubleValue());

      List<Map<String, Object>> groups =
          users.groupBy(new An5GroupBy().by("name").sum("score"));
      equals("groupBy row per group", 3, groups.size());
      equals("groupBy counts", 1L, ((Number) groups.get(0).get("_count")).longValue());

      equals("groupBy needs a by column", "groupBy requires at least one 'by' column",
          failure(new Runnable() {
            @Override
            public void run() {
              try {
                users.groupBy(new An5GroupBy());
              } catch (Exception error) {
                throw new RuntimeException(error.getMessage());
              }
            }
          }));
    } finally {
      adapter.close();
    }
  }

  private static void insensitiveAndHavingValidation() throws Exception {
    System.out.println("\n[insensitive mode, groupBy having & per-field count]");
    Map<String, Object> fields = new LinkedHashMap<String, Object>();
    fields.put(
        "GrpOrder",
        list(field("id", true), field("status", false), field("total", false), field("note", false)));
    Map<String, Object> tables = new LinkedHashMap<String, Object>();
    tables.put("GrpOrder", "grp_orders");
    Metadata.setAdapterMetadata(map("modelToTable", tables, "modelFields", fields));

    An5Adapter adapter = new An5Adapter(":memory:");
    try {
      adapter.executeRaw(
          "CREATE TABLE grp_orders (id INTEGER PRIMARY KEY, status TEXT, total INTEGER, note TEXT)");
      An5TableClient grp = adapter.table("GrpOrder");
      grp.create(map("id", "1", "status", "paid", "total", Integer.valueOf(150), "note", "vip"));
      grp.create(map("id", "2", "status", "paid", "total", Integer.valueOf(50), "note", null));
      grp.create(map("id", "3", "status", "open", "total", Integer.valueOf(120), "note", "hold"));
      grp.create(
          map("id", "4", "status", "cancelled", "total", Integer.valueOf(40), "note", null));

      equals(
          "insensitive equals",
          1,
          grp.findMany(new An5Query().where(map("status", map("equals", "OPEN", "mode", "insensitive"))))
              .size());
      equals(
          "insensitive not",
          2,
          grp.findMany(new An5Query().where(map("status", map("not", "PAID", "mode", "insensitive"))))
              .size());
      equals(
          "insensitive nested not inherits mode",
          3,
          grp.findMany(
                  new An5Query()
                      .where(
                          map(
                              "status",
                              map(
                                  "mode",
                                  "insensitive",
                                  "not",
                                  map("contains", "CANCEL")))))
              .size());
      equals(
          "insensitive startsWith",
          2,
          grp.findMany(new An5Query().where(map("status", map("startsWith", "PA", "mode", "insensitive"))))
              .size());
      equals(
          "insensitive endsWith",
          1,
          grp.findMany(new An5Query().where(map("status", map("endsWith", "EN", "mode", "insensitive"))))
              .size());
      equals(
          "insensitive in",
          3,
          grp.findMany(
                  new An5Query()
                      .where(map("status", map("in", list("PAID", "OPEN"), "mode", "insensitive"))))
              .size());
      equals(
          "insensitive notIn",
          2,
          grp.findMany(
                  new An5Query()
                      .where(map("status", map("notIn", list("PAID"), "mode", "insensitive"))))
              .size());

      List<Object> inWithNull = new ArrayList<Object>();
      inWithNull.add("PAID");
      inWithNull.add(null);
      SqlBuilder.Where pgInNull =
          SqlBuilder.parseWhere(
              map("note", map("in", inWithNull, "mode", "insensitive")),
              Dialect.POSTGRES,
              new LinkedHashMap<String, Object>(),
              "");
      equals(
          "postgres in with null and insensitive",
          "(LOWER(\"note\") IN (LOWER(?)) OR \"note\" IS NULL)",
          pgInNull.sql);
      SqlBuilder.Where pgNotInNull =
          SqlBuilder.parseWhere(
              map("note", map("notIn", inWithNull)),
              Dialect.POSTGRES,
              new LinkedHashMap<String, Object>(),
              "");
      equals(
          "postgres notIn with null",
          "(\"note\" NOT IN (?) AND \"note\" IS NOT NULL)",
          pgNotInNull.sql);
      List<Object> onlyNull = new ArrayList<Object>();
      onlyNull.add(null);
      equals(
          "postgres in [null]",
          "\"note\" IS NULL",
          SqlBuilder.parseWhere(
              map("note", map("in", onlyNull)),
              Dialect.POSTGRES,
              new LinkedHashMap<String, Object>(),
              "").sql);
      equals(
          "postgres notIn [null]",
          "\"note\" IS NOT NULL",
          SqlBuilder.parseWhere(
              map("note", map("notIn", onlyNull)),
              Dialect.POSTGRES,
              new LinkedHashMap<String, Object>(),
              "").sql);

      SqlBuilder.Where pgInsensitive =
          SqlBuilder.parseWhere(
              map("status", map("contains", "paid", "mode", "insensitive")),
              Dialect.POSTGRES,
              new LinkedHashMap<String, Object>(),
              "",
              "GrpOrder");
      equals("Postgres insensitive ILIKE SQL", true, pgInsensitive.sql.contains("ILIKE"));

      Map<String, Object> pgEscParams = new LinkedHashMap<String, Object>();
      SqlBuilder.Where pgEsc =
          SqlBuilder.parseWhere(
              map("code", map("contains", "100%_!x", "mode", "insensitive")),
              Dialect.POSTGRES,
              pgEscParams,
              "");
      equals("Postgres LIKE escape SQL", "\"code\" ILIKE ? ESCAPE '!'", pgEsc.sql);
      equals("Postgres LIKE escape param", "%100!%!_!!x%", pgEscParams.values().iterator().next());

      Map<String, Object> mssqlEscParams = new LinkedHashMap<String, Object>();
      SqlBuilder.Where mssqlEsc =
          SqlBuilder.parseWhere(
              map("code", map("startsWith", "[a_b]%")),
              Dialect.MSSQL,
              mssqlEscParams,
              "");
      equals("MSSQL LIKE escape SQL", "[code] LIKE ? ESCAPE '!'", mssqlEsc.sql);
      equals("MSSQL LIKE escape param", "![a!_b]!%%", mssqlEscParams.values().iterator().next());

      Map<String, Object> mysqlEscParams = new LinkedHashMap<String, Object>();
      SqlBuilder.Where mysqlEsc =
          SqlBuilder.parseWhere(
              map("path", map("endsWith", "a\\b")),
              Dialect.MYSQL,
              mysqlEscParams,
              "");
      equals("MySQL LIKE escape SQL", "`path` LIKE ? ESCAPE '!'", mysqlEsc.sql);
      equals("MySQL LIKE escape param", "%a\\b", mysqlEscParams.values().iterator().next());

      Map<String, Object> nullsLast = map("score", map("sort", "desc", "nulls", "last"));
      equals(
          "Postgres orderBy nulls last",
          "ORDER BY \"score\" DESC NULLS LAST",
          SqlBuilder.buildOrderBy(nullsLast, Dialect.POSTGRES));
      equals(
          "SQLite orderBy nulls last",
          "ORDER BY \"score\" DESC NULLS LAST",
          SqlBuilder.buildOrderBy(nullsLast, Dialect.SQLITE));
      equals(
          "MSSQL orderBy nulls last",
          "ORDER BY CASE WHEN [score] IS NULL THEN 1 ELSE 0 END ASC, [score] DESC",
          SqlBuilder.buildOrderBy(nullsLast, Dialect.MSSQL));
      Map<String, Object> nullsFirst = map("score", map("sort", "asc", "nulls", "first"));
      equals(
          "MySQL orderBy nulls first",
          "ORDER BY CASE WHEN `score` IS NULL THEN 0 ELSE 1 END ASC, `score` ASC",
          SqlBuilder.buildOrderBy(nullsFirst, Dialect.MYSQL));

      List<Map<String, Object>> noteLastRows =
          grp.findMany(new An5Query().orderBy("note", "desc", "last"));
      equals("An5Query orderBy nulls last keeps null last", true, noteLastRows.get(noteLastRows.size() - 1).get("note") == null);
      List<Map<String, Object>> noteFirstRows =
          grp.findMany(new An5Query().orderBy("note", "asc", "first"));
      equals("An5Query orderBy nulls first keeps null first", true, noteFirstRows.get(0).get("note") == null);
      List<Map<String, Object>> groupNoteFirst =
          grp.groupBy(new An5GroupBy().by("note").count().orderBy("note", "asc", "first"));
      equals("An5GroupBy orderBy nulls first keeps null first", true, groupNoteFirst.get(0).get("note") == null);
      List<Map<String, Object>> groupNoteLast =
          grp.groupBy(new An5GroupBy().by("note").count().orderBy("note", "desc", "last"));
      equals("An5GroupBy orderBy nulls last keeps null last", true, groupNoteLast.get(groupNoteLast.size() - 1).get("note") == null);

      Map<String, Object> agg =
          grp.aggregate(
              new An5Aggregate()
                  .count("_all", "note")
                  .sum("total")
                  .avg("total")
                  .min("status", "total")
                  .max("status", "total"));
      equals("aggregate per-field _count", 4L, ((Number) agg.get("_count")).longValue());
      equals("aggregate per-field _count_note", 2L, ((Number) agg.get("_count_note")).longValue());
      equals("aggregate string _min_status", "cancelled", agg.get("_min_status"));
      equals("aggregate string _max_status", "paid", agg.get("_max_status"));

      Map<String, Object> havingOr =
          map(
              "OR",
              list(
                  map("_count", map("_all", map("gte", Integer.valueOf(2)))),
                  map("_sum", map("total", map("gte", Integer.valueOf(120))))),
              "NOT",
              map("status", "cancelled"));
      List<Map<String, Object>> grouped =
          grp.groupBy(
              new An5GroupBy()
                  .by("status")
                  .count("_all", "note")
                  .sum("total")
                  .avg("total")
                  .min("total")
                  .max("total")
                  .having(havingOr)
                  .orderBy("status", "asc"));
      equals("groupBy having row count", 2, grouped.size());
      equals("groupBy having first status", "open", grouped.get(0).get("status"));
      equals("groupBy having second status", "paid", grouped.get(1).get("status"));
      equals("paid _count", 2L, ((Number) grouped.get(1).get("_count")).longValue());
      equals("paid _count_note", 1L, ((Number) grouped.get(1).get("_count_note")).longValue());
      equals("paid _sum_total", 200.0, ((Number) grouped.get(1).get("_sum_total")).doubleValue());
      equals("paid _avg_total", 100.0, ((Number) grouped.get(1).get("_avg_total")).doubleValue());
      equals("paid _min_total", 50L, ((Number) grouped.get(1).get("_min_total")).longValue());
      equals("paid _max_total", 150L, ((Number) grouped.get(1).get("_max_total")).longValue());

      // Grouped scalar field filter in HAVING with mode: insensitive + WHERE binding order
      List<Map<String, Object>> scopedGroup =
          grp.groupBy(
              new An5GroupBy()
                  .by("status")
                  .where(map("total", map("gte", Integer.valueOf(50))))
                  .having(
                      map(
                          "status",
                          map("in", list("PAID"), "mode", "insensitive"),
                          "_sum",
                          map("total", map("gte", Integer.valueOf(200)))))
                  .orderBy("status", "asc"));
      equals("where + having parameter order count", 1, scopedGroup.size());
      equals("where + having status", "paid", scopedGroup.get(0).get("status"));

      // Offset-only pagination on SQLite GroupBy (LIMIT -1 OFFSET 1)
      List<Map<String, Object>> offsetOnly =
          grp.groupBy(new An5GroupBy().by("status").orderBy("status", "asc").skip(1));
      equals("groupBy skip-only returns 2 groups", 2, offsetOnly.size());
      equals("groupBy skip-only first status", "open", offsetOnly.get(0).get("status"));

      // take=0 short-circuits cleanly without emitting FETCH NEXT 0 ROWS ONLY on MSSQL
      List<Map<String, Object>> findTakeZero =
          grp.findMany(new An5Query().skip(1).take(0));
      equals("findMany skip=1 take=0 empty", 0, findTakeZero.size());
      List<Map<String, Object>> groupTakeZero =
          grp.groupBy(new An5GroupBy().by("status").skip(1).take(0));
      equals("groupBy skip=1 take=0 empty", 0, groupTakeZero.size());

      // Strict validation checks
      expectInvalidQuery("invalid filter mode", grp, map("status", map("equals", "paid", "mode", "fuzzy")));
      expectInvalidQuery("unknown model field in where", grp, map("bogus", "paid"));
      expectInvalidQuery("collection on direct scalar", grp, map("status", list("paid")));
      expectInvalidQuery("collection on equals", grp, map("status", map("equals", list("paid"))));
      expectInvalidQuery("collection on not", grp, map("status", map("not", list("paid"))));
      expectInvalidQuery("collection on gt", grp, map("total", map("gt", list(Integer.valueOf(10)))));
      expectInvalidQuery("non-string contains", grp, map("status", map("contains", Integer.valueOf(42))));

      expectInvalidGroupBy(
          "ungrouped scalar in having",
          grp,
          new An5GroupBy().by("status").having(map("total", map("gte", Integer.valueOf(100)))));
      expectInvalidGroupBy(
          "_all inside _sum in having",
          grp,
          new An5GroupBy().by("status").having(map("_sum", map("_all", Integer.valueOf(1)))));
      expectInvalidGroupBy(
          "unknown field in having",
          grp,
          new An5GroupBy().by("status").having(map("_count", map("bogus", Integer.valueOf(1)))));
      expectInvalidGroupBy(
          "non-list OR in having",
          grp,
          new An5GroupBy().by("status").having(map("OR", map("status", "paid"))));
      expectInvalidGroupBy(
          "unknown field in aggregate count",
          grp,
          new An5GroupBy().by("status").count("bogus"));
    } finally {
      Metadata.setAdapterMetadata(null);
      adapter.close();
    }
  }

  private static void expectInvalidGroupBy(String label, An5TableClient client, An5GroupBy spec) {
    try {
      client.groupBy(spec);
      equals(label + " throws IllegalArgumentException", true, false);
    } catch (IllegalArgumentException expected) {
      equals(label + " throws IllegalArgumentException", true, true);
    } catch (Exception other) {
      equals(label + " throws IllegalArgumentException (got " + other + ")", true, false);
    }
  }

  // ─── Transactions ───────────────────────────────────────────────────────────────

  private static void transactionRollback() throws Exception {
    final An5Adapter adapter = open();
    try {
      adapter.table("User").create(map("name", "outside"));
      try {
        adapter.transaction(
            new An5Adapter.TransactionWork<Void>() {
              @Override
              public Void run(An5Adapter scoped) throws java.sql.SQLException {
                scoped.table("User").create(map("name", "inside"));
                throw new IllegalStateException("rollback");
              }
            });
        equals("transaction rethrows", false, true);
      } catch (IllegalStateException expected) {
        equals("transaction rethrows the cause", "rollback", expected.getMessage());
      }
      equals("rollback discarded the inner insert", 1L, adapter.table("User").count(null));

      adapter.transaction(
          new An5Adapter.TransactionWork<Void>() {
            @Override
            public Void run(An5Adapter scoped) throws java.sql.SQLException {
              scoped.table("User").create(map("name", "committed"));
              return null;
            }
          });
      equals("commit kept the insert", 2L, adapter.table("User").count(null));
    } finally {
      adapter.close();
    }
  }

  private static void viewIsReadOnly() throws Exception {
    An5Adapter adapter = open();
    try {
      adapter.table("User").create(map("name", "Ada", "score", 1));
      An5ViewClient view = adapter.view("User");
      equals("view reads", 1, view.findMany().size());
      equals("view counts", 1L, view.count());
      equals(
          "view refuses writes",
          true,
          failure(new Runnable() {
            @Override
            public void run() {
              try {
                new An5Adapter(":memory:").view("User").create(map("name", "x"));
              } catch (UnsupportedOperationException expected) {
                throw new RuntimeException("read-only");
              } catch (Exception error) {
                throw new RuntimeException(error.getMessage());
              }
            }
          }).equals("read-only"));
    } finally {
      adapter.close();
    }
  }

  private static void vectorFallback() throws Exception {
    An5Adapter adapter = open();
    try {
      An5TableClient docs = adapter.table("Document");
      // Orthogonal to the query: cosine distance is scale-invariant, so a longer vector
      // pointing the same way would still rank as the closest.
      docs.create(map("title", "far", "embedding", "[0.0, 1.0]"));
      docs.create(map("title", "near", "embedding", "[1.0, 0.1]"));
      docs.create(map("title", "no vector", "embedding", null));

      List<Map<String, Object>> hits =
          docs.vectorSearch(new double[] {1, 0}, Integer.valueOf(2), null, "embedding", "cosine");
      equals("vector search skips rows without a vector", 2, hits.size());
      equals("vector search orders by distance", "near", hits.get(0).get("title"));
      equals("vector search reports the distance", true, hits.get(0).containsKey("distance"));
    } finally {
      adapter.close();
    }
  }

  /**
   * SQLite vector codec and strategy plan.
   *
   * <p>The docstring in {@code SqliteVectors} is the shared specification every runtime
   * implements; test/sqlite-vector.test.js (TypeScript) is the mirror of this coverage.
   */
  private static void sqliteVectorCodecAndPlan() {
    System.out.println("\n[sqlite vector codec]");
    byte[] encoded = SqliteVectors.encodeVector(new double[] {1, -2, 0.5});
    equals("float32 blob length", Integer.valueOf(12), Integer.valueOf(encoded.length));
    equals(
        "little-endian 1.0",
        "0,0,128,63",
        (encoded[0] & 0xff) + "," + (encoded[1] & 0xff) + "," + (encoded[2] & 0xff) + ","
            + (encoded[3] & 0xff));
    equals(
        "blob round trip",
        "[1.0, -2.0, 0.5]",
        java.util.Arrays.toString(SqliteVectors.decodeVector(encoded, 0)));
    equals(
        "legacy JSON text",
        "[1.0, 0.0, 0.0]",
        java.util.Arrays.toString(SqliteVectors.decodeVector("[1, 0, 0]", 0)));
    equals(
        "a float array reads back",
        "[1.0, 2.0]",
        java.util.Arrays.toString(SqliteVectors.decodeVector(new float[] {1, 2}, 0)));
    equals(
        "a mismatched dimension is rejected",
        null,
        SqliteVectors.decodeVector(encoded, Integer.valueOf(5)));
    equals("a partial blob is rejected", null, SqliteVectors.decodeVectorBytes(new byte[3], 0));
    equals("text that is not JSON is rejected", null, SqliteVectors.decodeVector("nope", 0));
    equals("a null vector stays null", null, SqliteVectors.decodeVector(null, 0));
    equals(
        "cosine of a vector with itself",
        0.0,
        Vectors.distance("cosine", new double[] {1, 0}, new double[] {1, 0}));
    equals(
        "euclidean distance",
        5.0,
        Vectors.distance("euclidean", new double[] {0, 3}, new double[] {4, 0}));
    equals(
        "dot distance is negated",
        -10.0,
        Vectors.distance("dot", new double[] {1, 2}, new double[] {2, 4}));
    equals("a VECTOR column", true, SqliteVectors.isVectorField("VECTOR(3)"));
    equals("a TEXT column", false, SqliteVectors.isVectorField("TEXT"));

    System.out.println("\n[sqlite vector strategy plan]");
    SqliteVectors.Capabilities all = new SqliteVectors.Capabilities(true, true, true);
    equals(
        "sqlite-vec and the driver function come first",
        "[sqlite-vec, udf]",
        SqliteVectors.planStrategies(all, "BLOB", null).toString());
    // A BLOB column has no JSON to read, so json_each could only produce NULLs.
    equals(
        "a BLOB column drops the JSON strategy",
        "[]",
        SqliteVectors.planStrategies(
            new SqliteVectors.Capabilities(false, false, true), "BLOB", null).toString());
    equals(
        "a TEXT column keeps the JSON strategy",
        "[sql]",
        SqliteVectors.planStrategies(
            new SqliteVectors.Capabilities(false, false, true), "TEXT", null).toString());
    equals(
        "a pinned strategy wins",
        "[udf]",
        SqliteVectors.planStrategies(all, "BLOB", "udf").toString());
    equals(
        "memory is the caller's own path",
        "[]",
        SqliteVectors.planStrategies(all, "BLOB", "memory").toString());
    equals(
        "an unknown metric falls back to cosine",
        "an5_vec_cosine",
        SqliteVectors.distanceFunction("udf", "nonsense"));

    System.out.println("\n[sqlite vector ranking sql]");
    List<Object> bind = new ArrayList<Object>();
    String udf =
        SqliteVectors.buildRankingQuery(
            "udf", "cosine", "[documents]", "[embedding]", new double[] {1, 0, 0}, 5,
            " WHERE [id] = ?", "?", bind);
    equals(
        "one WHERE in the ranked subquery",
        Integer.valueOf(1),
        Integer.valueOf(countOf(udf.substring(0, udf.indexOf("an5_ranked")), " WHERE ")));
    equals(
        "the tail stays inside the subquery",
        true,
        udf.indexOf("WHERE [id] = ?") < udf.indexOf("an5_ranked"));
    equals("a NULL distance is filtered", true, udf.contains("WHERE distance IS NOT NULL"));
    equals("the query vector is bound as bytes", true, bind.get(0) instanceof byte[]);
    bind.clear();
    String json =
        SqliteVectors.buildRankingQuery(
            "sql", "cosine", "[documents]", "[embedding]", new double[] {1, 0, 0}, 5, "", "?", bind);
    equals("json_each reads the vector as text", "[1.0, 0.0, 0.0]", bind.get(0));
    equals("the JSON path walks the column", true, json.contains("json_each"));
  }

  private static int countOf(String haystack, String needle) {
    int count = 0;
    int index = haystack.indexOf(needle);
    while (index >= 0) {
      count++;
      index = haystack.indexOf(needle, index + needle.length());
    }
    return count;
  }

  /**
   * SQLite ranks a {@code VECTOR(n)} column inside the database.
   *
   * <p>Plain JDBC cannot register a user function or load an extension, so a stock adapter
   * reaches the {@code json_each} strategy for a JSON text column and the in-memory fallback
   * for a float32 BLOB one.
   */
  private static void sqliteVectorSearch() throws Exception {
    System.out.println("\n[sqlite vector search -> json_each on a TEXT column]");
    An5Adapter adapter = open();
    try {
      An5TableClient docs = adapter.table("Document");
      docs.create(map("title", "d1", "embedding", "[1.0, 0.0, 0.0]"));
      docs.create(map("title", "d2", "embedding", "[0.8, 0.2, 0.0]"));
      docs.create(map("title", "d3", "embedding", "[0.0, 1.0, 0.0]"));
      // A row with another dimension must never rank against a 3-dimension query.
      docs.create(map("title", "d4", "embedding", "[1.0, 0.0, 0.0, 1.0]"));
      docs.create(map("title", "d5", "embedding", null));

      for (String metric : new String[] {"cosine", "euclidean", "dot"}) {
        List<Map<String, Object>> hits =
            docs.vectorSearch(new double[] {1, 0, 0}, Integer.valueOf(9), null, "embedding", metric);
        equals(metric + ": row order", "d1,d2,d3", titles(hits));
        equals(metric + ": the distance is a number", true, hits.get(0).get("distance") instanceof Double);
      }

      System.out.println("\n[sqlite vector search -> in-memory on a BLOB column]");
      An5Adapter blobAdapter = openWithBlobDocuments();
      try {
        List<Map<String, Object>> hits =
            blobAdapter
                .table("Document")
                .vectorSearch(new double[] {1, 0, 0}, Integer.valueOf(9), null, "embedding", "cosine");
        equals("row order", "d1,d2,d3", titles(hits));
        equals("the vector decodes to numbers", true, hits.get(0).get("embedding") instanceof double[]);
      } finally {
        blobAdapter.close();
      }

      System.out.println("\n[sqlite vector search -> a pinned strategy]");
      An5Adapter pinned = open();
      try {
        An5TableClient pinnedDocs = pinned.table("Document");
        pinnedDocs.create(map("title", "d1", "embedding", "[1.0, 0.0, 0.0]"));
        pinnedDocs.create(map("title", "d2", "embedding", "[0.8, 0.2, 0.0]"));
        pinnedDocs.create(map("title", "d3", "embedding", "[0.0, 1.0, 0.0]"));
        // `memory` yields no query plan, so the rows are scored in Java instead.
        pinned.setVectorStrategy("memory");
        List<Map<String, Object>> hits =
            pinned
                .table("Document")
                .vectorSearch(new double[] {1, 0, 0}, Integer.valueOf(9), null, "embedding", "cosine");
        equals("the memory fallback ranks correctly", "d1,d2,d3", titles(hits));
      } finally {
        pinned.close();
      }
    } finally {
      adapter.close();
    }
  }

  private static String titles(List<Map<String, Object>> rows) {
    StringBuilder out = new StringBuilder();
    for (int i = 0; i < rows.size(); i++) {
      if (i > 0) {
        out.append(',');
      }
      out.append(rows.get(i).get("title"));
    }
    return out.toString();
  }

  /** A database whose vector column holds float32 BLOBs, as {@code VECTOR(n)} now maps to. */
  private static An5Adapter openWithBlobDocuments() throws Exception {
    Metadata.setAdapterMetadata(blobMetadata());
    An5Adapter adapter = new An5Adapter(":memory:");
    adapter.executeRaw("CREATE TABLE documents (id TEXT PRIMARY KEY, title TEXT, embedding BLOB)");
    double[][] vectors = {{1, 0, 0}, {0.8, 0.2, 0}, {0, 1, 0}};
    for (int i = 0; i < vectors.length; i++) {
      adapter.executeRaw(
          "INSERT INTO documents (id, title, embedding) VALUES (?, ?, ?)",
          "d" + (i + 1),
          "d" + (i + 1),
          SqliteVectors.encodeVector(vectors[i]));
    }
    // A row with another dimension must never rank against a 3-dimension query.
    adapter.executeRaw(
        "INSERT INTO documents (id, title, embedding) VALUES ('d4', 'd4', ?)",
        SqliteVectors.encodeVector(new double[] {1, 0, 0, 1}));
    return adapter;
  }

  private static Map<String, Object> blobMetadata() {
    Map<String, Object> metadata = metadata();
    @SuppressWarnings("unchecked")
    Map<String, Object> fields = (Map<String, Object>) metadata.get("modelFields");
    Map<String, Object> embedding = new LinkedHashMap<String, Object>();
    embedding.put("name", "embedding");
    embedding.put("type", "number[] | string");
    embedding.put("sql", "VECTOR(3)");
    embedding.put("isOptional", Boolean.TRUE);
    embedding.put("hasDefault", Boolean.FALSE);
    embedding.put("isId", Boolean.FALSE);
    fields.put("Document", list(field("id", true), field("title", false), embedding));
    return metadata;
  }

  /** A {@code VECTOR(n)} column stores float32 bytes and reads back as numbers. */
  private static void sqliteVectorColumnRoundTrip() throws Exception {
    System.out.println("\n[sqlite vector column round trip]");
    An5Adapter adapter = openWithBlobDocuments();
    try {
      An5TableClient docs = adapter.table("Document");
      Map<String, Object> written =
          docs.create(
              map("id", "d9", "title", "written", "embedding", new double[] {0.25, 0.5, 1.0}));
      equals(
          "create returns numbers",
          "[0.25, 0.5, 1.0]",
          java.util.Arrays.toString((double[]) written.get("embedding")));

      List<Map<String, Object>> stored =
          adapter.exec("SELECT typeof(embedding) AS t FROM documents WHERE id = 'd9'");
      equals("a double[] is written as a BLOB", "blob", stored.get(0).get("t"));

      List<Map<String, Object>> rows = docs.findMany(new An5Query().where(map("id", "d9")));
      equals(
          "findMany returns numbers",
          "[0.25, 0.5, 1.0]",
          java.util.Arrays.toString((double[]) rows.get(0).get("embedding")));

      docs.update(map("id", "d1"), map("embedding", new double[] {0.5, 0.5, 0}));
      List<Map<String, Object>> updated = docs.findMany(new An5Query().where(map("id", "d1")));
      equals(
          "update encodes",
          "[0.5, 0.5, 0.0]",
          java.util.Arrays.toString((double[]) updated.get(0).get("embedding")));

      docs.updateMany(map("id", "d2"), map("embedding", new double[] {0, 0, 1}));
      List<Map<String, Object>> many = docs.findMany(new An5Query().where(map("id", "d2")));
      equals(
          "updateMany encodes",
          "[0.0, 0.0, 1.0]",
          java.util.Arrays.toString((double[]) many.get(0).get("embedding")));

      equals(
          "a non-vector column is untouched",
          "d1",
          String.valueOf(docs.findMany(new An5Query().where(map("id", "d1"))).get(0).get("title")));
    } finally {
      adapter.close();
    }
  }

  // ─── Harness ────────────────────────────────────────────────────────────────────

  /** A fresh in-memory database with the fixture schema and metadata registered. */
  private static An5Adapter open() {
    Metadata.setAdapterMetadata(metadata());
    An5Adapter adapter = new An5Adapter(":memory:");
    try {
      adapter.executeRaw(
          "CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, score INTEGER, embedding TEXT)");
      adapter.executeRaw("CREATE TABLE documents (id TEXT PRIMARY KEY, title TEXT, embedding TEXT)");
      adapter.executeRaw("CREATE TABLE posts (id TEXT PRIMARY KEY, title TEXT, userId TEXT)");
    } catch (Exception error) {
      throw new RuntimeException(error);
    }
    return adapter;
  }

  private static Map<String, Object> metadata() {
    Map<String, Object> fields = new LinkedHashMap<String, Object>();
    fields.put("User", list(field("id", true), field("name", false), field("score", false)));
    fields.put("Post", list(field("id", true), field("title", false), field("userId", false)));
    fields.put("Document", list(field("id", true), field("title", false), field("embedding", false)));

    Map<String, Object> userPosts = new LinkedHashMap<String, Object>();
    userPosts.put("modelName", "Post");
    userPosts.put("relationType", "many");
    userPosts.put("foreignKey", "userId");
    userPosts.put("localKey", "id");
    Map<String, Object> userRelations = new LinkedHashMap<String, Object>();
    userRelations.put("posts", userPosts);

    Map<String, Object> relations = new LinkedHashMap<String, Object>();
    relations.put("User", userRelations);

    Map<String, Object> tables = new LinkedHashMap<String, Object>();
    tables.put("User", "users");
    tables.put("Post", "posts");
    tables.put("Document", "documents");

    Map<String, Object> metadata = new LinkedHashMap<String, Object>();
    metadata.put("modelToTable", tables);
    metadata.put("modelFields", fields);
    metadata.put("relationMap", relations);
    return metadata;
  }

  private static Map<String, Object> field(String name, boolean id) {
    Map<String, Object> field = new LinkedHashMap<String, Object>();
    field.put("name", name);
    field.put("type", "string");
    field.put("sql", "NVARCHAR(255)");
    field.put("isOptional", Boolean.FALSE);
    field.put("hasDefault", Boolean.FALSE);
    field.put("isId", Boolean.valueOf(id));
    return field;
  }

  /** A row map from alternating key/value pairs, in declaration order. */
  private static Map<String, Object> map(Object... pairs) {
    Map<String, Object> map = new LinkedHashMap<String, Object>();
    for (int i = 0; i + 1 < pairs.length; i += 2) {
      map.put(String.valueOf(pairs[i]), pairs[i + 1]);
    }
    return map;
  }

  private static List<Object> list(Object... values) {
    List<Object> list = new ArrayList<Object>();
    for (Object value : values) {
      list.add(value);
    }
    return list;
  }

  private static String failure(Runnable body) {
    try {
      body.run();
      return "<no failure>";
    } catch (RuntimeException error) {
      return error.getMessage();
    }
  }

  /** Compares within a tolerance, so a floating-point result is not a rounding failure. */
  private static void approximately(String what, double expected, double actual) {
    if (Math.abs(expected - actual) <= 1e-9) {
      System.out.println("ok   " + what);
      return;
    }
    failures++;
    System.out.println("FAIL " + what + ": expected " + expected + ", got " + actual);
  }

  private static void equals(String what, Object expected, Object actual) {
    boolean same = expected == null ? actual == null : expected.equals(actual);
    if (same) {
      System.out.println("ok   " + what);
      return;
    }
    failures++;
    System.out.println("FAIL " + what + ": expected " + expected + ", got " + actual);
  }
}