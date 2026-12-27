//! SQLite vector search, end to end against a real database.
//!
//! `sqlx` connects through a pooled `AnyPool` and offers no way to register a SQL
//! function or load an extension, so this exercises the two strategies a stock
//! Rust adapter can reach: `json_each` in plain SQL for a JSON text column, and
//! scoring in Rust for a float32 BLOB column. The module docstring in
//! `src/base/vectors.rs` is the shared specification every runtime implements;
//! test/sqlite-vector.test.js (TypeScript) is the mirror of this coverage.

use an5_adapters::{
    blob_value, AdapterMetadata, An5Adapter, FindManyArgs, HttpVectorClient, IndexVectorsArgs,
    NBaseCollectionOptions, RowMap, UpdateArgs, VectorProviderError, VectorProviderKind,
    VectorRecord, VectorResult, VectorSearchArgs, VectorSearchHit, VectorSearchOptions,
    VectorStoreProvider, VectorTransport,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Once};

static DRIVER: Once = Once::new();

struct TempDb(PathBuf);

impl Drop for TempDb {
    fn drop(&mut self) {
        for suffix in ["", "-wal", "-shm"] {
            let mut path = self.0.clone().into_os_string();
            path.push(suffix);
            let _ = std::fs::remove_file(path);
        }
    }
}

fn next_id() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    COUNTER.fetch_add(1, Ordering::SeqCst)
}

/// Opens a `documents` table whose `VECTOR(n)` column is declared `declared` and
/// filled by `store`.
async fn documents(declared: &str, store: &str) -> (An5Adapter, TempDb) {
    DRIVER.call_once(|| {
        sqlx::any::install_drivers(&[sqlx::sqlite::any::DRIVER]).expect("install sqlite driver");
    });

    let path = std::env::temp_dir().join(format!(
        "an5-rust-vector-{}-{}.sqlite",
        std::process::id(),
        next_id()
    ));
    let _ = std::fs::remove_file(&path);
    let url = format!("sqlite:file:{}?mode=rwc", path.display());
    let guard = TempDb(path);

    let db = An5Adapter::connect(&url).await.expect("connect");
    db.set_metadata(AdapterMetadata {
        model_to_table: HashMap::from([
            ("document".to_string(), "documents".to_string()),
            ("documents".to_string(), "documents".to_string()),
        ]),
        model_fields: HashMap::from([(
            "documents".to_string(),
            json!({
                "id": { "ts": "string", "sql": "TEXT", "isId": true },
                "title": { "ts": "string", "sql": "TEXT" },
                "embedding": { "ts": "number[] | string", "sql": "VECTOR(3)" },
            }),
        )]),
        ..Default::default()
    });
    db.set_metadata(AdapterMetadata {
        model_to_table: HashMap::from([
            ("document".to_string(), "documents".to_string()),
            ("documents".to_string(), "documents".to_string()),
        ]),
        model_fields: HashMap::from([
            ("documents".to_string(), db_fields()),
            ("document".to_string(), db_fields()),
        ]),
        ..Default::default()
    });

    db.execute_raw(
        &format!(
            "CREATE TABLE documents (id TEXT PRIMARY KEY, title TEXT, embedding {declared})"
        ),
        &[],
    )
    .await
    .expect("create documents table");

    for (id, vector) in [
        ("d1", vec![1.0, 0.0, 0.0]),
        ("d2", vec![0.8, 0.2, 0.0]),
        ("d3", vec![0.0, 1.0, 0.0]),
    ] {
        let value = match store {
            "blob" => Value::from(encode_blob(&vector)),
            _ => Value::from(
                serde_json::to_string(&vector).expect("serialise the vector as JSON text"),
            ),
        };
        db.execute_raw(
            "INSERT INTO documents (id, title, embedding) VALUES (?, ?, ?)",
            &[
                Value::from(id),
                Value::from(format!("doc {id}")),
                value,
            ],
        )
        .await
        .expect("insert document");
    }
    // A row with another dimension must never rank against a 3-dimension query,
    // and one with no vector at all must not win by default.
    db.execute_raw(
        "INSERT INTO documents (id, title, embedding) VALUES ('d4', 'wrong size', ?)",
        &[if store == "blob" { encode_blob(&[1.0, 0.0, 0.0, 1.0]) } else { Value::from("[1,0,0,1]") }],
    )
    .await
    .expect("insert the wrong-size row");
    db.execute_raw(
        "INSERT INTO documents (id, title, embedding) VALUES ('d5', 'no vector', NULL)",
        &[],
    )
    .await
    .expect("insert the empty row");

    (db, guard)
}

fn db_fields() -> Value {
    json!({
        "id": { "ts": "string", "sql": "TEXT", "isId": true },
        "title": { "ts": "string", "sql": "TEXT" },
        "embedding": { "ts": "number[] | string", "sql": "VECTOR(3)" },
    })
}

/// The row-model value that writes a vector as a real float32 BLOB.
fn encode_blob(values: &[f64]) -> serde_json::Value {
    let mut bytes = Vec::with_capacity(values.len() * 4);
    for value in values {
        bytes.extend_from_slice(&(*value as f32).to_le_bytes());
    }
    blob_value(&bytes)
}

fn ids(rows: &[RowMap]) -> String {
    rows.iter()
        .filter_map(|row| row.get("id").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join(",")
}

async fn search(db: &An5Adapter, take: i64) -> Vec<RowMap> {
    db.table("documents")
        .vector_search(&VectorSearchArgs {
            vector: vec![1.0, 0.0, 0.0],
            take,
            vector_field: "embedding".to_string(),
            distance_metric: "cosine".to_string(),
            ..Default::default()
        })
        .await
        .expect("vector_search")
}

#[tokio::test]
async fn json_each_ranks_a_text_column() {
    let (db, _guard) = documents("TEXT", "json").await;

    for metric in ["cosine", "euclidean", "dot"] {
        let rows = db
            .table("documents")
            .vector_search(&VectorSearchArgs {
                vector: vec![1.0, 0.0, 0.0],
                take: 9,
                vector_field: "embedding".to_string(),
                distance_metric: metric.to_string(),
                ..Default::default()
            })
            .await
            .expect("vector_search");
        assert_eq!(ids(&rows), "d1,d2,d3", "metric {metric}");
        assert!(rows.iter().all(|row| row.get("distance").is_some()));
    }
}

#[tokio::test]
async fn in_memory_ranking_reads_a_blob_column() {
    let (db, _guard) = documents("BLOB", "blob").await;
    let rows = search(&db, 9).await;
    assert_eq!(ids(&rows), "d1,d2,d3");
    assert_eq!(
        rows[0].get("distance").and_then(Value::as_f64),
        Some(0.0)
    );
}

#[tokio::test]
async fn a_pinned_strategy_is_honoured() {
    let (mut db, _guard) = documents("TEXT", "json").await;
    // The same rows, ranked in Rust instead of by json_each.
    db.vector_strategy = Some("memory".to_string());
    let rows = search(&db, 9).await;
    assert_eq!(ids(&rows), "d1,d2,d3");
}

#[tokio::test]
async fn a_where_filter_applies() {
    let (db, _guard) = documents("TEXT", "json").await;
    let rows = db
        .table("documents")
        .vector_search(&VectorSearchArgs {
            vector: vec![1.0, 0.0, 0.0],
            take: 9,
            r#where: Some(json!({ "id": { "in": ["d1", "d3"] } })),
            vector_field: "embedding".to_string(),
            distance_metric: "cosine".to_string(),
            ..Default::default()
        })
        .await
        .expect("vector_search");
    let mut got = ids(&rows);
    got = got.split(',').map(str::to_string).collect::<Vec<_>>().join(",");
    let mut want = vec!["d1", "d3"];
    want.sort();
    assert_eq!(got, want.join(","));
}

#[tokio::test]
async fn a_vector_column_round_trips() {
    let (db, _guard) = documents("BLOB", "blob").await;
    let client = db.table("documents");

    let mut data = RowMap::new();
    data.insert("id".to_string(), Value::from("d9"));
    data.insert("title".to_string(), Value::from("written"));
    data.insert("embedding".to_string(), json!([0.25, 0.5, 1.0]));
    let inserted = client.create(&data).await.expect("create");

    // The inserted row has to come back decoded, not as the blob envelope the
    // database stores: a generated model typed `Option<Vec<f32>>` fails to
    // deserialize a map.
    let returned = inserted
        .get("embedding")
        .and_then(Value::as_array)
        .expect("the created row returns the vector as an array of numbers");
    assert_eq!(returned.len(), 3);
    assert!((returned[0].as_f64().unwrap() - 0.25).abs() < 1e-6);

    // A float64 array is written as a BLOB, so the column stays compact.
    let stored: Vec<RowMap> = db
        .query_raw(
            "SELECT typeof(embedding) AS stored_type FROM documents WHERE id = 'd9'",
            &[],
        )
        .await
        .expect("read back the column type");
    assert_eq!(
        stored[0].get("stored_type").and_then(Value::as_str),
        Some("blob")
    );

    let rows = client
        .find_many(&FindManyArgs::default())
        .await
        .expect("find_many");
    let written = rows
        .iter()
        .find(|row| row.get("id").and_then(Value::as_str) == Some("d9"))
        .expect("the written row");
    let vector = written
        .get("embedding")
        .and_then(Value::as_array)
        .expect("the vector reads back as an array of numbers");
    assert_eq!(vector.len(), 3);
    assert!((vector[0].as_f64().unwrap() - 0.25).abs() < 1e-6);

    client
        .update(&UpdateArgs {
            r#where: Some(json!({ "id": "d1" })),
            data: json!({ "embedding": [0.5, 0.5, 0.0] }),
        })
        .await
        .expect("update");
    let updated = client
        .find_many(&FindManyArgs {
            r#where: Some(json!({ "id": "d1" })),
            ..Default::default()
        })
        .await
        .expect("find_many");
    assert_eq!(
        updated[0].get("embedding").and_then(Value::as_array).map(Vec::len),
        Some(3)
    );

    // A row written as JSON text by an older version still reads as numbers.
    let (text_db, _text_guard) = documents("TEXT", "json").await;
    let rows = text_db
        .table("documents")
        .find_many(&FindManyArgs {
            r#where: Some(json!({ "id": "d1" })),
            ..Default::default()
        })
        .await
        .expect("find_many");
    let vector = rows[0]
        .get("embedding")
        .and_then(Value::as_array)
        .expect("legacy JSON text decodes to an array");
    assert_eq!(vector.len(), 3);
}

#[derive(Default)]
struct MockVectorStoreState {
    upserts: Vec<(Option<String>, Vec<VectorRecord>)>,
    search_collections: Vec<Option<String>>,
    hits: Vec<VectorSearchHit>,
    fail_search: bool,
}

#[derive(Clone)]
struct MockVectorStore {
    state: Arc<Mutex<MockVectorStoreState>>,
}

impl MockVectorStore {
    fn new(hits: Vec<VectorSearchHit>) -> Self {
        Self {
            state: Arc::new(Mutex::new(MockVectorStoreState {
                hits,
                ..Default::default()
            })),
        }
    }
}

impl VectorStoreProvider for MockVectorStore {
    fn provider(&self) -> VectorProviderKind {
        VectorProviderKind::NBase
    }

    fn endpoint(&self) -> &str {
        "http://mock-vector.local:1307"
    }

    fn health(&self) -> VectorResult<Value> {
        Ok(json!({ "status": "ok", "provider": "nbase" }))
    }

    fn upsert(&self, vectors: &[VectorRecord], collection: Option<&str>) -> VectorResult<usize> {
        let mut st = self.state.lock().unwrap();
        st.upserts
            .push((collection.map(str::to_string), vectors.to_vec()));
        Ok(vectors.len())
    }

    fn search(&self, _vector: &[f64], opts: &VectorSearchOptions) -> VectorResult<Vec<VectorSearchHit>> {
        let mut st = self.state.lock().unwrap();
        st.search_collections.push(opts.collection.clone());
        if st.fail_search {
            return Err(VectorProviderError {
                provider: "nbase".into(),
                status: Some(503),
                message: "service unavailable".into(),
            });
        }
        Ok(st.hits.clone())
    }

    fn delete(&self, ids: &[String], _collection: Option<&str>) -> VectorResult<usize> {
        Ok(ids.len())
    }
}

#[tokio::test]
async fn vector_only_adapter_guards_sql_and_routes_search() {
    let connected = An5Adapter::connect("nbase://localhost:1307?collection=docs_v2")
        .await
        .expect("connect auto-detects vector URI");
    assert!(connected.is_vector_store_only());
    assert!(!connected.has_relational_engine());
    assert!(connected.pool().is_none());

    let mut meta = serde_json::Map::new();
    meta.insert("an5Id".into(), json!("99"));
    meta.insert("title".into(), json!("Remote only"));
    let mock = MockVectorStore::new(vec![VectorSearchHit {
        id: "Doc:99".into(),
        distance: 0.03,
        metadata: Some(meta),
        vector: None,
    }]);
    let adapter = An5Adapter::from_vector_store(Arc::new(mock), "nbase://mock:1307");

    let health = adapter.vector_health().await.expect("vector_health");
    assert_eq!(health.get("status").and_then(Value::as_str), Some("ok"));
    assert!(adapter.connect_check().await.is_ok());

    let sql_err = adapter
        .query_raw("SELECT 1", &[])
        .await
        .expect_err("query_raw must reject vector-only mode");
    assert!(sql_err.to_string().contains("vector-only"));

    let exec_err = adapter
        .execute_raw("DELETE FROM documents", &[])
        .await
        .expect_err("execute_raw must reject vector-only mode");
    assert!(exec_err.to_string().contains("vector-only"));

    let tx_err = adapter
        .transaction(|_| Box::pin(async { Ok(()) }))
        .await
        .expect_err("transaction must reject vector-only mode");
    assert!(tx_err.to_string().contains("vector-only"));

    let idx_err = adapter
        .table("documents")
        .index_vectors(&IndexVectorsArgs::default())
        .await
        .expect_err("index_vectors must reject vector-only mode");
    assert!(idx_err.to_string().contains("vector-only"));

    let hits = adapter
        .table("documents")
        .vector_search(&VectorSearchArgs {
            vector: vec![1.0, 0.0, 0.0],
            take: 5,
            ..Default::default()
        })
        .await
        .expect("vector-only search");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].get("id").and_then(Value::as_str), Some("Doc:99"));
    assert_eq!(hits[0].get("title").and_then(Value::as_str), Some("Remote only"));
    assert!((hits[0].get("distance").and_then(Value::as_f64).unwrap() - 0.03).abs() < 1e-9);
}

#[tokio::test]
async fn sidecar_vector_store_indexes_hydrates_in_rank_order_and_falls_back() {
    let (mut db, _guard) = documents("BLOB", "blob").await;
    assert_eq!(
        db.vector_health()
            .await
            .expect("unconfigured health")
            .get("ok")
            .and_then(Value::as_bool),
        Some(false)
    );

    let mut m2 = serde_json::Map::new();
    m2.insert("an5Id".into(), json!("d2"));
    m2.insert("an5Model".into(), json!("documents"));
    let mut m3 = serde_json::Map::new();
    m3.insert("an5Id".into(), json!("d3"));
    m3.insert("an5Model".into(), json!("documents"));
    let mock = MockVectorStore::new(vec![
        VectorSearchHit {
            id: "documents:d2".into(),
            distance: 0.01,
            metadata: Some(m2),
            vector: None,
        },
        VectorSearchHit {
            id: "documents:d3".into(),
            distance: 0.04,
            metadata: Some(m3),
            vector: None,
        },
    ]);
    db.set_vector_store(Arc::new(mock.clone()));

    let client = db.table("documents");
    let indexed = client
        .index_vectors(&IndexVectorsArgs {
            vector_field: "embedding".into(),
            collection: Some("docs_v2".into()),
            batch_size: 2,
            ..Default::default()
        })
        .await
        .expect("index_vectors");
    assert_eq!(indexed, 4, "skips NULL embedding row and indexes d1..d4");
    {
        let st = mock.state.lock().unwrap();
        assert_eq!(st.upserts.len(), 2, "batch_size=2 splits 4 rows into 2 batches");
        assert_eq!(st.upserts[0].0.as_deref(), Some("docs_v2"));
        assert_eq!(
            st.upserts[0].1[0]
                .metadata
                .as_ref()
                .and_then(|m| m.get("an5Id"))
                .and_then(Value::as_str),
            Some("d1")
        );
    }

    // Sidecar vector_search preserves external hit rank order (d2 then d3) and decodes BLOB vectors.
    let sidecar_hits = client
        .vector_search_with_scope(
            &VectorSearchArgs {
                vector: vec![1.0, 0.0, 0.0],
                take: 2,
                vector_field: "embedding".into(),
                distance_metric: "cosine".into(),
                ..Default::default()
            },
            Some("docs_v2"),
            None,
        )
        .await
        .expect("sidecar vector_search");
    assert_eq!(ids(&sidecar_hits), "d2,d3");
    assert_eq!(sidecar_hits[0].get("title").and_then(Value::as_str), Some("doc d2"));
    assert_eq!(
        sidecar_hits[0].get("embedding").and_then(Value::as_array).map(Vec::len),
        Some(3)
    );
    assert!((sidecar_hits[0].get("distance").and_then(Value::as_f64).unwrap() - 0.01).abs() < 1e-9);
    assert_eq!(
        mock.state.lock().unwrap().search_collections,
        vec![Some("docs_v2".to_string())]
    );

    // When the external vector store returns VectorProviderError (e.g. HTTP 503), fall back to SQLite scoring.
    mock.state.lock().unwrap().fail_search = true;
    let fallback_hits = client
        .vector_search(&VectorSearchArgs {
            vector: vec![1.0, 0.0, 0.0],
            take: 3,
            vector_field: "embedding".into(),
            distance_metric: "cosine".into(),
            ..Default::default()
        })
        .await
        .expect("fallback vector_search");
    assert_eq!(ids(&fallback_hits), "d1,d2,d3");
}

struct MockNBaseTransport {
    created: Mutex<bool>,
}

impl VectorTransport for MockNBaseTransport {
    fn request_json(
        &self,
        method: &str,
        url: &str,
        _headers: &[(String, String)],
        _body: Option<&Value>,
        _timeout_ms: u64,
    ) -> VectorResult<Value> {
        if method == "GET" && url.ends_with("/api/collections") {
            return Ok(json!({ "collections": [{ "name": "docs_rs", "dim": 3 }] }));
        }
        if method == "GET" && url.ends_with("/api/collections/docs_rs") {
            if !*self.created.lock().unwrap() {
                return Err(VectorProviderError {
                    provider: "nbase".into(),
                    status: Some(404),
                    message: "not found".into(),
                });
            }
            return Ok(json!({ "name": "docs_rs", "dim": 3 }));
        }
        if method == "POST" && url.ends_with("/api/collections") {
            *self.created.lock().unwrap() = true;
            return Ok(json!({ "name": "docs_rs", "dim": 3 }));
        }
        if method == "DELETE" && url.ends_with("/api/collections/docs_rs") {
            *self.created.lock().unwrap() = false;
            return Ok(json!({ "deleted": true }));
        }
        if method == "POST" && url.ends_with("/api/collections/docs_rs/search/text") {
            return Ok(json!({
                "results": [{ "id": 15, "distance": 0.11, "metadata": { "an5Id": "15", "an5Model": "Doc" } }]
            }));
        }
        if method == "POST" && url.ends_with("/api/collections/docs_rs/search/hybrid") {
            return Ok(json!({
                "results": [{ "id": 15, "distance": 0.02, "metadata": { "an5Id": "15", "an5Model": "Doc" } }]
            }));
        }
        Err(VectorProviderError {
            provider: "nbase".into(),
            status: Some(404),
            message: format!("unexpected {method} {url}"),
        })
    }
}

#[test]
fn nbase_collections_text_and_hybrid_search() {
    let client = HttpVectorClient::from_connection_string_with_transport(
        "nbase://localhost:1307",
        Arc::new(MockNBaseTransport {
            created: Mutex::new(false),
        }),
    )
    .expect("nbase client");

    assert!(!client.collection_exists("docs_rs").unwrap());
    let ensured = client
        .ensure_collection(&NBaseCollectionOptions {
            name: "docs_rs".into(),
            dim: 3,
            metric: Some("cosine".into()),
            cache_size: Some(64),
        })
        .unwrap();
    assert_eq!(ensured["name"].as_str(), Some("docs_rs"));
    assert!(client.collection_exists("docs_rs").unwrap());
    assert!(client.list_collections().unwrap().get("collections").is_some());

    let text_hits = client
        .search_text(
            "bm25",
            &VectorSearchOptions {
                k: Some(2),
                collection: Some("docs_rs".into()),
                rerank: Some(true),
                include_text: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(text_hits[0].id, "Doc:15");

    let hyb_hits = client
        .search_hybrid(
            Some(&[1.0, 0.0, 0.0]),
            Some("bm25"),
            &VectorSearchOptions {
                k: Some(2),
                collection: Some("docs_rs".into()),
                alpha: Some(0.6),
                rrf_k: Some(60),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(hyb_hits[0].id, "Doc:15");

    assert!(client.delete_collection("default").is_err());
    assert_eq!(client.delete_collection("docs_rs").unwrap()["deleted"].as_bool(), Some(true));
}

#[tokio::test]
async fn table_client_text_and_hybrid_vector_search() {
    struct HybridTransport {
        calls: Mutex<Vec<(String, String, Option<Value>)>>,
    }
    impl VectorTransport for HybridTransport {
        fn request_json(
            &self,
            method: &str,
            url: &str,
            _headers: &[(String, String)],
            body: Option<&Value>,
            _timeout_ms: u64,
        ) -> VectorResult<Value> {
            self.calls
                .lock()
                .unwrap()
                .push((method.to_string(), url.to_string(), body.cloned()));
            if url.ends_with("/api/collections/docs_rs/vectors") {
                let count = body
                    .and_then(|b| b.get("vectors"))
                    .and_then(Value::as_array)
                    .map(Vec::len)
                    .unwrap_or(0);
                return Ok(json!({ "added": count }));
            }
            if url.ends_with("/api/collections/docs_rs/search/text") {
                return Ok(json!({
                    "results": [{ "id": 2, "distance": 0.11, "metadata": { "an5Id": "d2", "an5Model": "documents" } }]
                }));
            }
            if url.ends_with("/api/collections/docs_rs/search/hybrid") {
                return Ok(json!({
                    "results": [
                        { "id": 3, "distance": 0.02, "metadata": { "an5Id": "d3", "an5Model": "documents" } },
                        { "id": 1, "distance": 0.08, "metadata": { "an5Id": "d1", "an5Model": "documents" } }
                    ]
                }));
            }
            Err(VectorProviderError {
                provider: "nbase".into(),
                status: Some(404),
                message: format!("unexpected {method} {url}"),
            })
        }
    }

    let (mut db, _guard) = documents("BLOB", "blob").await;
    let transport = Arc::new(HybridTransport {
        calls: Mutex::new(Vec::new()),
    });
    let nbase = HttpVectorClient::from_connection_string_with_transport(
        "nbase://localhost:1307?collection=docs_rs",
        transport.clone(),
    )
    .expect("nbase");
    db.set_vector_store(Arc::new(nbase));

    let client = db.table("documents");
    let indexed = client
        .index_vectors_with_text(
            &IndexVectorsArgs {
                vector_field: "embedding".into(),
                collection: Some("docs_rs".into()),
                batch_size: 4,
                ..Default::default()
            },
            Some("title"),
        )
        .await
        .expect("index_vectors_with_text");
    assert_eq!(indexed, 4);

    let text_hits = client
        .vector_search_hybrid(&an5_adapters::HybridVectorSearchArgs {
            text: Some("doc d2".into()),
            take: 2,
            collection: Some("docs_rs".into()),
            rerank: Some(true),
            include_text: Some(true),
            ..Default::default()
        })
        .await
        .expect("text search");
    assert_eq!(ids(&text_hits), "d2");

    let hyb_hits = client
        .vector_search_hybrid(&an5_adapters::HybridVectorSearchArgs {
            vector: Some(vec![0.0, 1.0, 0.0]),
            text: Some("doc d3".into()),
            take: 2,
            collection: Some("docs_rs".into()),
            alpha: Some(0.7),
            rrf_k: Some(60),
            rerank: Some(true),
            include_text: Some(true),
            ..Default::default()
        })
        .await
        .expect("hybrid search");
    assert_eq!(ids(&hyb_hits), "d3,d1");

    {
        let calls = transport.calls.lock().unwrap();
        let upsert_body = calls[0].2.as_ref().unwrap();
        assert_eq!(upsert_body["vectors"][0]["text"].as_str(), Some("doc d1"));
        let hyb_body = calls[2].2.as_ref().unwrap();
        assert_eq!(hyb_body["alpha"].as_f64(), Some(0.7));
        assert_eq!(hyb_body["rrfK"].as_u64(), Some(60));
    }

    let qdrant = HttpVectorClient::from_connection_string_with_transport(
        "qdrant://localhost:6333/docs",
        transport,
    )
    .expect("qdrant");
    db.set_vector_store(Arc::new(qdrant));
    let err = db
        .table("documents")
        .vector_search_hybrid(&an5_adapters::HybridVectorSearchArgs {
            vector: Some(vec![1.0, 0.0, 0.0]),
            text: Some("doc d1".into()),
            ..Default::default()
        })
        .await
        .expect_err("non-NBase hybrid rejected");
    assert!(err.to_string().contains("NBase"));
}
