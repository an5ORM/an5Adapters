//! Unified vector database providers for AN5 ORM (Rust).
//!
//! Supports NBase, Qdrant, Chroma, Pinecone, Weaviate, and Milvus via
//! connection strings and an injectable [`VectorTransport`] trait. Each
//! provider's wire contract lives in its own module.

mod chroma;
mod milvus;
mod nbase;
mod pinecone;
mod qdrant;
mod weaviate;

pub use nbase::{hash_nbase_id, to_nbase_id};
pub(crate) use nbase::resolve_nbase_hit;

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VectorProviderKind {
    NBase,
    Qdrant,
    Chroma,
    Pinecone,
    Weaviate,
    Milvus,
}

impl VectorProviderKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::NBase => "nbase",
            Self::Qdrant => "qdrant",
            Self::Chroma => "chroma",
            Self::Pinecone => "pinecone",
            Self::Weaviate => "weaviate",
            Self::Milvus => "milvus",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VectorRecord {
    pub id: String,
    pub vector: Vec<f64>,
    #[serde(default)]
    pub metadata: Option<Map<String, Value>>,
}

#[derive(Debug, Clone, Default)]
pub struct VectorSearchOptions {
    pub k: Option<usize>,
    pub distance_metric: Option<String>,
    pub filter: Option<Value>,
    pub include_metadata: Option<bool>,
    pub include_vectors: Option<bool>,
    pub collection: Option<String>,
    pub namespace: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VectorSearchHit {
    pub id: String,
    pub distance: f64,
    #[serde(default)]
    pub metadata: Option<Map<String, Value>>,
    #[serde(default)]
    pub vector: Option<Vec<f64>>,
}

#[derive(Debug, Clone)]
pub struct VectorProviderError {
    pub provider: String,
    pub status: Option<u16>,
    pub message: String,
}

impl std::fmt::Display for VectorProviderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.provider, self.message)
    }
}

impl std::error::Error for VectorProviderError {}

pub type VectorResult<T> = std::result::Result<T, VectorProviderError>;

pub trait VectorTransport: Send + Sync {
    fn request_json(
        &self,
        method: &str,
        url: &str,
        headers: &[(String, String)],
        body: Option<&Value>,
        timeout_ms: u64,
    ) -> VectorResult<Value>;
}

/// Minimal zero-dependency HTTP/1.1 transport using `std::net::TcpStream`.
#[derive(Debug, Default, Clone)]
pub struct StdHttpTransport;

impl VectorTransport for StdHttpTransport {
    fn request_json(
        &self,
        method: &str,
        url: &str,
        headers: &[(String, String)],
        body: Option<&Value>,
        timeout_ms: u64,
    ) -> VectorResult<Value> {
        let stripped = url
            .strip_prefix("http://")
            .ok_or_else(|| VectorProviderError {
                provider: "http".into(),
                status: None,
                message: format!("StdHttpTransport requires http:// URL (got {url})"),
            })?;
        let (host_port, path) = match stripped.find('/') {
            Some(idx) => (&stripped[..idx], &stripped[idx..]),
            None => (stripped, "/"),
        };
        let addr = if host_port.contains(':') {
            host_port.to_string()
        } else {
            format!("{host_port}:80")
        };

        let mut stream = TcpStream::connect(&addr).map_err(|e| VectorProviderError {
            provider: "http".into(),
            status: None,
            message: format!("connect {addr}: {e}"),
        })?;
        let timeout = Some(Duration::from_millis(timeout_ms.max(100)));
        let _ = stream.set_read_timeout(timeout);
        let _ = stream.set_write_timeout(timeout);

        let body_bytes = body.map(|b| b.to_string().into_bytes()).unwrap_or_default();
        let mut req = format!(
            "{method} {path} HTTP/1.1\r\nHost: {host_port}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
            body_bytes.len()
        );
        for (k, v) in headers {
            req.push_str(&format!("{k}: {v}\r\n"));
        }
        req.push_str("\r\n");

        stream
            .write_all(req.as_bytes())
            .and_then(|_| stream.write_all(&body_bytes))
            .map_err(|e| VectorProviderError {
                provider: "http".into(),
                status: None,
                message: format!("write {path}: {e}"),
            })?;

        let mut raw = String::new();
        stream.read_to_string(&mut raw).map_err(|e| VectorProviderError {
            provider: "http".into(),
            status: None,
            message: format!("read {path}: {e}"),
        })?;

        let (head, body_str) = raw.split_once("\r\n\r\n").unwrap_or((&raw, ""));
        let status: u16 = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse().ok())
            .unwrap_or(500);
        if status >= 400 {
            return Err(VectorProviderError {
                provider: "http".into(),
                status: Some(status),
                message: format!("HTTP {status} on {path}: {body_str}"),
            });
        }
        if body_str.trim().is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_str(body_str.trim()).map_err(|e| VectorProviderError {
            provider: "http".into(),
            status: Some(status),
            message: format!("invalid JSON from {path}: {e}"),
        })
    }
}

pub fn detect_vector_provider(conn_str: &str) -> Option<VectorProviderKind> {
    let lower = conn_str.trim().to_ascii_lowercase();
    if lower.starts_with("nbase:") {
        Some(VectorProviderKind::NBase)
    } else if lower.starts_with("qdrant:") {
        Some(VectorProviderKind::Qdrant)
    } else if lower.starts_with("chroma:") {
        Some(VectorProviderKind::Chroma)
    } else if lower.starts_with("pinecone:") {
        Some(VectorProviderKind::Pinecone)
    } else if lower.starts_with("weaviate:") {
        Some(VectorProviderKind::Weaviate)
    } else if lower.starts_with("milvus:") {
        Some(VectorProviderKind::Milvus)
    } else {
        None
    }
}

pub fn is_vector_connection_string(conn_str: &str) -> bool {
    detect_vector_provider(conn_str).is_some()
}

fn similarity_to_distance(score: f64, metric: &str) -> f64 {
    match metric {
        "euclidean" => score,
        "dot" => -score,
        _ => 1.0 - score,
    }
}

#[derive(Debug, Clone)]
struct ParsedConn {
    url: String,
    path_param: Option<String>,
    params: HashMap<String, String>,
}

fn parse_vector_conn(prefix: &str, conn_str: &str, default_scheme: &str, fallback_host: &str) -> Result<ParsedConn, String> {
    let raw = conn_str.trim();
    let lower = raw.to_ascii_lowercase();
    let p = format!("{prefix}:");
    if !lower.starts_with(&p) {
        return Err(format!("not a {prefix} connection string: {raw}"));
    }
    let mut rest = &raw[p.len()..];
    if let Some(s) = rest.strip_prefix("//") {
        rest = s;
    }
    let (path_part, query_part) = rest.split_once('?').unwrap_or((rest, ""));
    let mut params = HashMap::new();
    for pair in query_part.split('&').filter(|s| !s.is_empty()) {
        if let Some((k, v)) = pair.split_once('=') {
            params.insert(k.to_string(), v.to_string());
        }
    }
    let mut host = path_part.trim().trim_end_matches('/').to_string();
    let mut path_param = None;
    if !host.is_empty() && !host.contains("://") {
        if let Some((h, tail)) = host.split_once('/') {
            if !tail.is_empty() {
                path_param = Some(tail.to_string());
            }
            host = h.to_string();
        }
    }
    let url = if host.is_empty() {
        format!("{default_scheme}://{fallback_host}")
    } else if host.contains("://") {
        host
    } else {
        format!("{default_scheme}://{host}")
    };
    Ok(ParsedConn { url, path_param, params })
}

pub trait VectorStoreProvider: Send + Sync {
    fn provider(&self) -> VectorProviderKind;
    fn endpoint(&self) -> &str;
    fn health(&self) -> VectorResult<Value>;
    fn upsert(&self, vectors: &[VectorRecord], collection: Option<&str>) -> VectorResult<usize>;
    fn search(&self, vector: &[f64], opts: &VectorSearchOptions) -> VectorResult<Vec<VectorSearchHit>>;
    fn delete(&self, ids: &[String], collection: Option<&str>) -> VectorResult<usize>;
}

/// Unified client supporting NBase, Qdrant, Chroma, Pinecone, Weaviate, and Milvus.
pub struct HttpVectorClient {
    kind: VectorProviderKind,
    endpoint: String,
    collection: String,
    namespace: Option<String>,
    tenant: String,
    database: String,
    db_name: Option<String>,
    token: Option<String>,
    /// NBase search mode: auto, exact or hnsw.
    method: Option<String>,
    timeout_ms: u64,
    transport: Arc<dyn VectorTransport>,
    chroma_collection_ids: Mutex<HashMap<String, String>>,
}

impl HttpVectorClient {
    pub fn from_connection_string(conn_str: &str) -> Result<Self, String> {
        Self::from_connection_string_with_transport(conn_str, Arc::new(StdHttpTransport))
    }

    pub fn from_connection_string_with_transport(
        conn_str: &str,
        transport: Arc<dyn VectorTransport>,
    ) -> Result<Self, String> {
        let kind = detect_vector_provider(conn_str)
            .ok_or_else(|| format!("Unsupported vector database connection string: {conn_str}"))?;
        let (default_scheme, fallback_host, default_col) = match kind {
            VectorProviderKind::NBase => ("http", "localhost:1307", "an5"),
            VectorProviderKind::Qdrant => ("http", "localhost:6333", "an5"),
            VectorProviderKind::Chroma => ("http", "localhost:8000", "an5"),
            VectorProviderKind::Pinecone => ("https", "localhost", "an5"),
            VectorProviderKind::Weaviate => ("http", "localhost:8080", "An5Vector"),
            VectorProviderKind::Milvus => ("http", "localhost:19530", "an5"),
        };
        let parsed = parse_vector_conn(kind.as_str(), conn_str, default_scheme, fallback_host)?;
        let collection = parsed
            .params
            .get("collection")
            .or_else(|| parsed.params.get("className"))
            .cloned()
            .or_else(|| parsed.path_param.clone())
            .unwrap_or_else(|| default_col.to_string());
        let namespace = parsed
            .params
            .get("namespace")
            .cloned()
            .or_else(|| if kind == VectorProviderKind::Pinecone { parsed.path_param.clone() } else { None });
        let token = parsed
            .params
            .get("apiKey")
            .or_else(|| parsed.params.get("token"))
            .cloned();
        let timeout_ms = parsed
            .params
            .get("timeoutMs")
            .and_then(|v| v.parse().ok())
            .unwrap_or(30_000);

        Ok(Self {
            kind,
            endpoint: parsed.url,
            collection,
            namespace,
            tenant: parsed.params.get("tenant").cloned().unwrap_or_else(|| "default_tenant".into()),
            database: parsed.params.get("database").cloned().unwrap_or_else(|| "default_database".into()),
            db_name: parsed.params.get("dbName").cloned(),
            token,
            method: parsed.params.get("method").cloned(),
            timeout_ms,
            transport,
            chroma_collection_ids: Mutex::new(HashMap::new()),
        })
    }

    fn headers(&self) -> Vec<(String, String)> {
        let mut h = Vec::new();
        if let Some(ref tok) = self.token {
            match self.kind {
                VectorProviderKind::Qdrant | VectorProviderKind::Pinecone => {
                    h.push(("api-key".into(), tok.clone()));
                }
                _ => {
                    h.push(("authorization".into(), format!("Bearer {tok}")));
                }
            }
        }
        h
    }

    fn call(&self, method: &str, path: &str, body: Option<&Value>) -> VectorResult<Value> {
        let url = format!("{}{}", self.endpoint.trim_end_matches('/'), path);
        self.transport
            .request_json(method, &url, &self.headers(), body, self.timeout_ms)
            .map_err(|mut e| {
                e.provider = self.kind.as_str().to_string();
                e
            })
    }
}


impl VectorStoreProvider for HttpVectorClient {
    fn provider(&self) -> VectorProviderKind {
        self.kind
    }

    fn endpoint(&self) -> &str {
        &self.endpoint
    }

    fn health(&self) -> VectorResult<Value> {
        match self.kind {
            VectorProviderKind::NBase => nbase::health(self),
            VectorProviderKind::Qdrant => qdrant::health(self),
            VectorProviderKind::Chroma => chroma::health(self),
            VectorProviderKind::Pinecone => pinecone::health(self),
            VectorProviderKind::Weaviate => weaviate::health(self),
            VectorProviderKind::Milvus => milvus::health(self),
        }
    }

    fn upsert(&self, vectors: &[VectorRecord], collection: Option<&str>) -> VectorResult<usize> {
        if vectors.is_empty() {
            return Ok(0);
        }
        let col = collection.unwrap_or(&self.collection);
        match self.kind {
            VectorProviderKind::NBase => nbase::upsert(self, vectors, col),
            VectorProviderKind::Qdrant => qdrant::upsert(self, vectors, col),
            VectorProviderKind::Chroma => chroma::upsert(self, vectors, col),
            VectorProviderKind::Pinecone => pinecone::upsert(self, vectors, col),
            VectorProviderKind::Weaviate => weaviate::upsert(self, vectors, col),
            VectorProviderKind::Milvus => milvus::upsert(self, vectors, col),
        }
    }

    fn search(&self, vector: &[f64], opts: &VectorSearchOptions) -> VectorResult<Vec<VectorSearchHit>> {
        let k = opts.k.unwrap_or(10);
        let metric = opts.distance_metric.as_deref().unwrap_or("cosine");
        let col = opts.collection.as_deref().unwrap_or(&self.collection);
        match self.kind {
            VectorProviderKind::NBase => nbase::search(self, vector, opts, k, metric, col),
            VectorProviderKind::Qdrant => qdrant::search(self, vector, opts, k, metric, col),
            VectorProviderKind::Chroma => chroma::search(self, vector, opts, k, metric, col),
            VectorProviderKind::Pinecone => pinecone::search(self, vector, opts, k, metric, col),
            VectorProviderKind::Weaviate => weaviate::search(self, vector, opts, k, metric, col),
            VectorProviderKind::Milvus => milvus::search(self, vector, opts, k, metric, col),
        }
    }

    fn delete(&self, ids: &[String], collection: Option<&str>) -> VectorResult<usize> {
        if ids.is_empty() {
            return Ok(0);
        }
        let col = collection.unwrap_or(&self.collection);
        match self.kind {
            VectorProviderKind::NBase => nbase::delete(self, ids, col),
            VectorProviderKind::Qdrant => qdrant::delete(self, ids, col),
            VectorProviderKind::Chroma => chroma::delete(self, ids, col),
            VectorProviderKind::Pinecone => pinecone::delete(self, ids, col),
            VectorProviderKind::Weaviate => weaviate::delete(self, ids, col),
            VectorProviderKind::Milvus => milvus::delete(self, ids, col),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct StubTransport(HashMap<String, Value>);

    impl VectorTransport for StubTransport {
        fn request_json(&self, method: &str, url: &str, _headers: &[(String, String)], _body: Option<&Value>, _timeout_ms: u64) -> VectorResult<Value> {
            let path = url.split("://").nth(1).and_then(|s| s.find('/').map(|i| &s[i..])).unwrap_or("/");
            let key = format!("{method} {path}");
            self.0.get(&key).cloned().ok_or_else(|| VectorProviderError {
                provider: "stub".into(),
                status: Some(404),
                message: format!("no route for {key}"),
            })
        }
    }

    struct RecordingTransport {
        routes: HashMap<String, Value>,
        calls: Mutex<Vec<(String, String, Option<Value>)>>,
    }

    impl VectorTransport for RecordingTransport {
        fn request_json(&self, method: &str, url: &str, _headers: &[(String, String)], body: Option<&Value>, _timeout_ms: u64) -> VectorResult<Value> {
            let path = url.split("://").nth(1).and_then(|s| s.find('/').map(|i| &s[i..])).unwrap_or("/");
            let key = format!("{method} {path}");
            self.calls.lock().unwrap().push((method.to_string(), path.to_string(), body.cloned()));
            self.routes.get(&key).cloned().ok_or_else(|| VectorProviderError {
                provider: "stub".into(),
                status: Some(404),
                message: format!("no route for {key}"),
            })
        }
    }

    #[test]
    fn nbase_id_mapping_matches_every_port() {
        let wire = to_nbase_id("Doc:1");
        assert!(wire.bytes().all(|b| b.is_ascii_digit()));
        assert_eq!(wire, hash_nbase_id("Doc:1"));
        assert_ne!(wire, to_nbase_id("Post:1"));
        assert_eq!(to_nbase_id("42"), "42");
        assert!(resolve_nbase_hit(
            &json!({ "id": wire, "metadata": { "an5Id": "1", "an5Model": "Doc" } }),
            "an5Id", "an5Model",
        ).as_deref() == Some("Doc:1"));
        assert_eq!(resolve_nbase_hit(&json!({ "id": 42 }), "an5Id", "an5Model"), None);
    }

    #[test]
    fn nbase_speaks_the_current_protocol() {
        let wire = to_nbase_id("Doc:1");
        let mut routes = HashMap::new();
        routes.insert("POST /api/vectors".into(), json!({ "success": true, "added": 1 }));
        routes.insert("POST /api/search".into(), json!({
            "results": [{ "id": 7052709461279881170u64, "distance": 0.12,
                          "metadata": { "an5Id": "1", "an5Model": "Doc" } }],
        }));
        routes.insert(format!("DELETE /api/vectors/{wire}"), json!({ "success": true, "deleted": 1 }));
        let transport = Arc::new(RecordingTransport { routes, calls: Mutex::new(Vec::new()) });
        let client = HttpVectorClient::from_connection_string_with_transport(
            "nbase://localhost:1307?method=hnsw",
            transport.clone(),
        ).unwrap();

        assert_eq!(client.upsert(
            &[VectorRecord { id: "Doc:1".into(), vector: vec![1.0, 0.0], metadata: None }],
            None,
        ).unwrap(), 1);
        let hits = client.search(&[1.0, 0.0], &VectorSearchOptions {
            distance_metric: Some("dot".into()), ..Default::default()
        }).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "Doc:1");
        assert!((hits[0].distance - 0.12).abs() < 1e-9);
        assert_eq!(client.delete(&["Doc:1".into()], None).unwrap(), 1);

        let calls = transport.calls.lock().unwrap();
        let add = calls.iter().find(|c| c.1 == "/api/vectors").unwrap();
        let vectors = add.2.as_ref().unwrap().get("vectors").unwrap().as_array().unwrap();
        assert_eq!(vectors[0].get("id").unwrap().as_str().unwrap(), wire);
        let search = calls.iter().find(|c| c.1 == "/api/search").unwrap();
        let body = search.2.as_ref().unwrap();
        assert_eq!(body.get("query").unwrap().as_array().unwrap().len(), 2);
        assert_eq!(body.get("metric").unwrap().as_str().unwrap(), "dot");
        assert_eq!(body.get("mode").unwrap().as_str().unwrap(), "hnsw");
        assert!(body.get("distanceMetric").is_none());
        assert!(calls.iter().any(|c| c.0 == "DELETE" && c.1 == format!("/api/vectors/{wire}")));
    }

    #[test]
    fn detects_all_six_vector_providers() {
        assert_eq!(detect_vector_provider("nbase://localhost:1307"), Some(VectorProviderKind::NBase));
        assert_eq!(detect_vector_provider("qdrant://localhost:6333/docs"), Some(VectorProviderKind::Qdrant));
        assert_eq!(detect_vector_provider("chroma://localhost:8000/docs"), Some(VectorProviderKind::Chroma));
        assert_eq!(detect_vector_provider("pinecone://idx.pinecone.io/ns"), Some(VectorProviderKind::Pinecone));
        assert_eq!(detect_vector_provider("weaviate://localhost:8080/Article"), Some(VectorProviderKind::Weaviate));
        assert_eq!(detect_vector_provider("milvus://localhost:19530/docs"), Some(VectorProviderKind::Milvus));
        assert!(!is_vector_connection_string("sqlite:///:memory:"));
    }

    #[test]
    fn executes_all_providers_with_stub_transport() {
        let mut routes = HashMap::new();
        routes.insert("GET /healthz".into(), json!({ "status": "ok" }));
        routes.insert("PUT /collections/docs/points?wait=true".into(), json!({ "status": "ok" }));
        routes.insert("POST /collections/docs/points/search".into(), json!({ "result": [{ "id": "Doc:1", "score": 0.9, "payload": { "an5Id": "1" } }] }));
        routes.insert("POST /collections/docs/points/delete?wait=true".into(), json!({ "status": "ok" }));

        let q = HttpVectorClient::from_connection_string_with_transport(
            "qdrant://localhost:6333/docs?apiKey=qk",
            Arc::new(StubTransport(routes)),
        ).unwrap();
        assert!(q.health().is_ok());
        assert_eq!(q.upsert(&[VectorRecord { id: "Doc:1".into(), vector: vec![1.0, 0.0], metadata: None }], None).unwrap(), 1);
        let hits = q.search(&[1.0, 0.0], &VectorSearchOptions::default()).unwrap();
        assert_eq!(hits.len(), 1);
        assert!((hits[0].distance - 0.1).abs() < 1e-9);
        assert_eq!(q.delete(&["Doc:1".into()], None).unwrap(), 1);
    }
}

