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
    pub include_text: Option<bool>,
    pub collection: Option<String>,
    pub namespace: Option<String>,
    pub alpha: Option<f64>,
    pub rrf_k: Option<usize>,
    pub rerank: Option<bool>,
    pub reranking_method: Option<String>,
}

/// Options for NBase `create_collection` and `ensure_collection`.
#[derive(Debug, Clone)]
pub struct NBaseCollectionOptions {
    pub name: String,
    pub dim: usize,
    pub metric: Option<String>,
    pub cache_size: Option<usize>,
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

pub(super) fn url_encode_segment(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        let is_unreserved = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if is_unreserved {
            out.push(char::from(*byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn url_decode_component(value: &str) -> String {
    let mut bytes = Vec::with_capacity(value.len());
    let raw = value.as_bytes();
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'+' {
            bytes.push(b' ');
            i += 1;
        } else if raw[i] == b'%' && i + 2 < raw.len() {
            if let Ok(hex) = std::str::from_utf8(&raw[i + 1..i + 3]) {
                if let Ok(b) = u8::from_str_radix(hex, 16) {
                    bytes.push(b);
                    i += 3;
                    continue;
                }
            }
            bytes.push(raw[i]);
            i += 1;
        } else {
            bytes.push(raw[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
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
            params.insert(url_decode_component(k), url_decode_component(v));
        }
    }
    let mut host = path_part.trim().trim_end_matches('/').to_string();
    let mut path_param = None;
    if !host.is_empty() && !host.contains("://") {
        if let Some((h, tail)) = host.split_once('/') {
            if !tail.is_empty() {
                path_param = Some(url_decode_component(tail));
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
    fn id_field(&self) -> &str {
        "an5Id"
    }
    fn model_field(&self) -> &str {
        "an5Model"
    }
    fn health(&self) -> VectorResult<Value>;
    fn list_vector_collections(&self) -> VectorResult<Vec<String>> {
        Ok(Vec::new())
    }
    fn configured_collection(&self) -> Option<&str> {
        None
    }
    fn upsert(&self, vectors: &[VectorRecord], collection: Option<&str>) -> VectorResult<usize>;
    fn upsert_with_texts(
        &self,
        vectors: &[VectorRecord],
        _texts: &[Option<String>],
        collection: Option<&str>,
    ) -> VectorResult<usize> {
        self.upsert(vectors, collection)
    }
    fn search(&self, vector: &[f64], opts: &VectorSearchOptions) -> VectorResult<Vec<VectorSearchHit>>;
    fn search_text(&self, _query: &str, _opts: &VectorSearchOptions) -> VectorResult<Vec<VectorSearchHit>> {
        Err(VectorProviderError {
            provider: self.provider().as_str().to_string(),
            status: None,
            message: "text search requires an NBase vector store".into(),
        })
    }
    fn search_hybrid(
        &self,
        _vector: Option<&[f64]>,
        _text: Option<&str>,
        _opts: &VectorSearchOptions,
    ) -> VectorResult<Vec<VectorSearchHit>> {
        Err(VectorProviderError {
            provider: self.provider().as_str().to_string(),
            status: None,
            message: "hybrid search requires an NBase vector store".into(),
        })
    }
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
    id_field: String,
    model_field: String,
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
            VectorProviderKind::NBase => ("http", "localhost:1307", ""),
            VectorProviderKind::Qdrant => ("http", "localhost:6333", "an5"),
            VectorProviderKind::Chroma => ("http", "localhost:8000", "an5"),
            VectorProviderKind::Pinecone => ("https", "localhost", "an5"),
            VectorProviderKind::Weaviate => ("http", "localhost:8080", "An5Vector"),
            VectorProviderKind::Milvus => ("http", "localhost:19530", "an5"),
        };
        let parsed = parse_vector_conn(kind.as_str(), conn_str, default_scheme, fallback_host)?;
        let non_empty = |key: &str| {
            parsed.params.get(key).map(|s| s.as_str()).filter(|s| !s.is_empty()).map(str::to_string)
        };
        let collection = if kind == VectorProviderKind::NBase {
            non_empty("collection")
                .or_else(|| non_empty("namespace"))
                .unwrap_or_default()
        } else {
            non_empty("collection")
                .or_else(|| non_empty("className"))
                .or_else(|| parsed.path_param.clone())
                .unwrap_or_else(|| default_col.to_string())
        };
        let namespace = non_empty("namespace")
            .or_else(|| if kind == VectorProviderKind::Pinecone { parsed.path_param.clone() } else { None });
        let token = non_empty("apiKey").or_else(|| non_empty("token"));
        let timeout_ms = parsed
            .params
            .get("timeoutMs")
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|&ms| ms > 0)
            .unwrap_or(30_000);

        Ok(Self {
            kind,
            endpoint: parsed.url,
            collection,
            namespace,
            tenant: non_empty("tenant").unwrap_or_else(|| "default_tenant".into()),
            database: non_empty("database").unwrap_or_else(|| "default_database".into()),
            db_name: non_empty("dbName"),
            token,
            method: non_empty("method"),
            id_field: non_empty("idField").unwrap_or_else(|| "an5Id".into()),
            model_field: non_empty("modelField").unwrap_or_else(|| "an5Model".into()),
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

    fn require_nbase(&self, op: &str) -> VectorResult<()> {
        if self.kind != VectorProviderKind::NBase {
            return Err(VectorProviderError {
                provider: self.kind.as_str().to_string(),
                status: None,
                message: format!("{op} requires an NBase client."),
            });
        }
        Ok(())
    }

    /// Lists collections on an NBase server.
    pub fn list_collections(&self) -> VectorResult<Value> {
        self.require_nbase("list_collections")?;
        nbase::list_collections(self)
    }

    /// Discovers live collections or namespaces across all 6 external vector providers.
    pub fn list_vector_collections(&self) -> VectorResult<Vec<String>> {
        match self.kind {
            VectorProviderKind::NBase => nbase::list_vector_collections(self),
            VectorProviderKind::Qdrant => qdrant::list_vector_collections(self),
            VectorProviderKind::Chroma => chroma::list_vector_collections(self),
            VectorProviderKind::Pinecone => pinecone::list_vector_collections(self),
            VectorProviderKind::Weaviate => weaviate::list_vector_collections(self),
            VectorProviderKind::Milvus => milvus::list_vector_collections(self),
        }
    }

    /// Fetches metadata for a single NBase collection.
    pub fn get_collection(&self, name: &str) -> VectorResult<Value> {
        self.require_nbase("get_collection")?;
        nbase::get_collection(self, name)
    }

    /// Creates a new NBase collection.
    pub fn create_collection(&self, opts: &NBaseCollectionOptions) -> VectorResult<Value> {
        self.require_nbase("create_collection")?;
        nbase::create_collection(self, opts)
    }

    /// Deletes an NBase collection (refuses `default`).
    pub fn delete_collection(&self, name: &str) -> VectorResult<Value> {
        self.require_nbase("delete_collection")?;
        nbase::delete_collection(self, name)
    }

    /// Returns true if the NBase collection exists, false on HTTP 404.
    pub fn collection_exists(&self, name: &str) -> VectorResult<bool> {
        self.require_nbase("collection_exists")?;
        nbase::collection_exists(self, name)
    }

    /// Returns the collection if present or creates it on HTTP 404.
    pub fn ensure_collection(&self, opts: &NBaseCollectionOptions) -> VectorResult<Value> {
        self.require_nbase("ensure_collection")?;
        nbase::ensure_collection(self, opts)
    }

    /// Executes BM25 text search on NBase.
    pub fn search_text(&self, query: &str, opts: &VectorSearchOptions) -> VectorResult<Vec<VectorSearchHit>> {
        self.require_nbase("search_text")?;
        let col = opts
            .collection
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| opts.namespace.as_deref().map(str::trim).filter(|s| !s.is_empty()))
            .unwrap_or(&self.collection);
        nbase::search_text(self, query, opts, col)
    }

    /// Executes hybrid dense + text search on NBase.
    pub fn search_hybrid(
        &self,
        vector: Option<&[f64]>,
        text: Option<&str>,
        opts: &VectorSearchOptions,
    ) -> VectorResult<Vec<VectorSearchHit>> {
        self.require_nbase("search_hybrid")?;
        let col = opts
            .collection
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| opts.namespace.as_deref().map(str::trim).filter(|s| !s.is_empty()))
            .unwrap_or(&self.collection);
        nbase::search_hybrid(self, vector, text, opts, col)
    }
}


impl VectorStoreProvider for HttpVectorClient {
    fn provider(&self) -> VectorProviderKind {
        self.kind
    }

    fn endpoint(&self) -> &str {
        &self.endpoint
    }

    fn id_field(&self) -> &str {
        &self.id_field
    }

    fn model_field(&self) -> &str {
        &self.model_field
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

    fn list_vector_collections(&self) -> VectorResult<Vec<String>> {
        HttpVectorClient::list_vector_collections(self)
    }

    fn configured_collection(&self) -> Option<&str> {
        if self.kind == VectorProviderKind::Pinecone {
            self.namespace.as_deref().map(str::trim).filter(|s| !s.is_empty())
        } else {
            let trimmed = self.collection.trim();
            if trimmed.is_empty() { None } else { Some(trimmed) }
        }
    }

    fn upsert(&self, vectors: &[VectorRecord], collection: Option<&str>) -> VectorResult<usize> {
        if vectors.is_empty() {
            return Ok(0);
        }
        let col = collection
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.collection);
        match self.kind {
            VectorProviderKind::NBase => nbase::upsert(self, vectors, col),
            VectorProviderKind::Qdrant => qdrant::upsert(self, vectors, col),
            VectorProviderKind::Chroma => chroma::upsert(self, vectors, col),
            VectorProviderKind::Pinecone => pinecone::upsert(self, vectors, col),
            VectorProviderKind::Weaviate => weaviate::upsert(self, vectors, col),
            VectorProviderKind::Milvus => milvus::upsert(self, vectors, col),
        }
    }

    fn upsert_with_texts(
        &self,
        vectors: &[VectorRecord],
        texts: &[Option<String>],
        collection: Option<&str>,
    ) -> VectorResult<usize> {
        if vectors.is_empty() {
            return Ok(0);
        }
        let col = collection
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.collection);
        match self.kind {
            VectorProviderKind::NBase => nbase::upsert_with_texts(self, vectors, texts, col),
            _ => self.upsert(vectors, collection),
        }
    }

    fn search(&self, vector: &[f64], opts: &VectorSearchOptions) -> VectorResult<Vec<VectorSearchHit>> {
        let k = opts.k.unwrap_or(10);
        let metric = opts.distance_metric.as_deref().unwrap_or("cosine");
        let col = opts
            .collection
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                if self.kind == VectorProviderKind::NBase {
                    opts.namespace.as_deref().map(str::trim).filter(|s| !s.is_empty())
                } else {
                    None
                }
            })
            .unwrap_or(&self.collection);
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
        let col = collection
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.collection);
        match self.kind {
            VectorProviderKind::NBase => nbase::delete(self, ids, col),
            VectorProviderKind::Qdrant => qdrant::delete(self, ids, col),
            VectorProviderKind::Chroma => chroma::delete(self, ids, col),
            VectorProviderKind::Pinecone => pinecone::delete(self, ids, col),
            VectorProviderKind::Weaviate => weaviate::delete(self, ids, col),
            VectorProviderKind::Milvus => milvus::delete(self, ids, col),
        }
    }

    fn search_text(&self, query: &str, opts: &VectorSearchOptions) -> VectorResult<Vec<VectorSearchHit>> {
        HttpVectorClient::search_text(self, query, opts)
    }

    fn search_hybrid(
        &self,
        vector: Option<&[f64]>,
        text: Option<&str>,
        opts: &VectorSearchOptions,
    ) -> VectorResult<Vec<VectorSearchHit>> {
        HttpVectorClient::search_hybrid(self, vector, text, opts)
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
        calls: Mutex<Vec<(String, String, Vec<(String, String)>, Option<Value>)>>,
    }

    impl VectorTransport for RecordingTransport {
        fn request_json(&self, method: &str, url: &str, headers: &[(String, String)], body: Option<&Value>, _timeout_ms: u64) -> VectorResult<Value> {
            let path = url.split("://").nth(1).and_then(|s| s.find('/').map(|i| &s[i..])).unwrap_or("/");
            let key = format!("{method} {path}");
            self.calls.lock().unwrap().push((method.to_string(), path.to_string(), headers.to_vec(), body.cloned()));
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
        assert!(nbase::resolve_nbase_hit(
            &json!({ "id": wire, "metadata": { "an5Id": "1", "an5Model": "Doc" } }),
            "an5Id", "an5Model",
        ).as_deref() == Some("Doc:1"));
        assert_eq!(nbase::resolve_nbase_hit(&json!({ "id": 42 }), "an5Id", "an5Model"), None);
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
        let vectors = add.3.as_ref().unwrap().get("vectors").unwrap().as_array().unwrap();
        assert_eq!(vectors[0].get("id").unwrap().as_str().unwrap(), wire);
        let search = calls.iter().find(|c| c.1 == "/api/search").unwrap();
        let body = search.3.as_ref().unwrap();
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

        let blank_token = HttpVectorClient::from_connection_string_with_transport(
            "qdrant://localhost:6333/my%20docs?apiKey=&token=",
            Arc::new(StubTransport(HashMap::new())),
        ).unwrap();
        assert!(blank_token.headers().is_empty());
        assert_eq!(blank_token.collection, "my docs");
    }

    #[test]
    fn executes_all_providers_with_stub_transport() {
        let mut meta = Map::new();
        meta.insert("id".into(), json!("ignored-id"));
        meta.insert("vector".into(), json!([9.0, 9.0]));
        meta.insert("tag".into(), json!("alpha"));

        // 1. Qdrant (including URL-encoded collection name & api-key header)
        let mut q_routes = HashMap::new();
        q_routes.insert("GET /healthz".into(), json!({ "status": "ok" }));
        q_routes.insert("PUT /collections/my%20docs/points?wait=true".into(), json!({ "status": "ok" }));
        q_routes.insert("POST /collections/my%20docs/points/search".into(), json!({ "result": [{ "id": "Doc:1", "score": 0.9, "payload": { "an5Id": "1", "tag": "alpha" } }] }));
        q_routes.insert("POST /collections/my%20docs/points/delete?wait=true".into(), json!({ "status": "ok" }));
        let q_rec = Arc::new(RecordingTransport { routes: q_routes, calls: Mutex::new(Vec::new()) });
        let q = HttpVectorClient::from_connection_string_with_transport("qdrant://localhost:6333?collection=my%20docs&apiKey=qk", q_rec.clone()).unwrap();
        assert!(q.health().is_ok());
        assert_eq!(q.upsert(&[VectorRecord { id: "Doc:1".into(), vector: vec![1.0, 0.0], metadata: Some(meta.clone()) }], None).unwrap(), 1);
        let q_hits = q.search(&[1.0, 0.0], &VectorSearchOptions::default()).unwrap();
        assert_eq!(q_hits.len(), 1);
        assert!((q_hits[0].distance - 0.1).abs() < 1e-9);
        assert_eq!(q.delete(&["Doc:1".into()], None).unwrap(), 1);
        assert_eq!(q_rec.calls.lock().unwrap()[0].2, vec![("api-key".into(), "qk".into())]);

        // 2. Chroma
        let mut c_routes = HashMap::new();
        c_routes.insert("GET /api/v2/heartbeat".into(), json!({ "nanosecond heartbeat": 1 }));
        c_routes.insert("GET /api/v2/tenants/default_tenant/databases/default_database/collections/docs".into(), json!({ "id": "cid-1" }));
        c_routes.insert("POST /api/v2/tenants/default_tenant/databases/default_database/collections/cid-1/upsert".into(), json!({}));
        c_routes.insert("POST /api/v2/tenants/default_tenant/databases/default_database/collections/cid-1/query".into(), json!({ "ids": [["c1"]], "distances": [[0.2]], "metadatas": [[{"tag": "alpha"}]] }));
        c_routes.insert("POST /api/v2/tenants/default_tenant/databases/default_database/collections/cid-1/delete".into(), json!({}));
        let c_rec = Arc::new(RecordingTransport { routes: c_routes, calls: Mutex::new(Vec::new()) });
        let ch = HttpVectorClient::from_connection_string_with_transport("chroma://localhost:8000/docs?token=ctok", c_rec.clone()).unwrap();
        assert!(ch.health().is_ok());
        assert_eq!(ch.upsert(&[VectorRecord { id: "c1".into(), vector: vec![1.0, 0.0], metadata: Some(meta.clone()) }], None).unwrap(), 1);
        let c_hits = ch.search(&[1.0, 0.0], &VectorSearchOptions::default()).unwrap();
        assert_eq!(c_hits.len(), 1);
        assert_eq!(c_hits[0].id, "c1");
        assert_eq!(ch.delete(&["c1".into()], None).unwrap(), 1);
        assert_eq!(c_rec.calls.lock().unwrap()[0].2, vec![("authorization".into(), "Bearer ctok".into())]);

        // 3. Pinecone
        let mut p_routes = HashMap::new();
        p_routes.insert("POST /describe_index_stats".into(), json!({ "totalVectorCount": 1 }));
        p_routes.insert("POST /vectors/upsert".into(), json!({ "upsertedCount": 1 }));
        p_routes.insert("POST /query".into(), json!({ "matches": [{ "id": "p1", "score": 0.8, "metadata": { "tag": "alpha" } }] }));
        p_routes.insert("POST /vectors/delete".into(), json!({}));
        let p_rec = Arc::new(RecordingTransport { routes: p_routes, calls: Mutex::new(Vec::new()) });
        let pc = HttpVectorClient::from_connection_string_with_transport("pinecone://idx.pinecone.io/ns1?apiKey=pk", p_rec.clone()).unwrap();
        assert!(pc.health().is_ok());
        assert_eq!(pc.upsert(&[VectorRecord { id: "p1".into(), vector: vec![1.0, 0.0], metadata: Some(meta.clone()) }], None).unwrap(), 1);
        let p_hits = pc.search(&[1.0, 0.0], &VectorSearchOptions::default()).unwrap();
        assert_eq!(p_hits.len(), 1);
        assert!((p_hits[0].distance - 0.2).abs() < 1e-9);
        assert_eq!(pc.delete(&["p1".into()], None).unwrap(), 1);
        assert_eq!(p_rec.calls.lock().unwrap()[1].3.as_ref().unwrap()["namespace"], json!("ns1"));

        // 4. Weaviate
        let mut w_routes = HashMap::new();
        w_routes.insert("GET /v1/.well-known/ready".into(), json!({}));
        w_routes.insert("POST /v1/batch/objects".into(), json!([]));
        w_routes.insert("POST /v1/graphql".into(), json!({ "data": { "Get": { "Docs": [{ "an5Id": "1", "_additional": { "id": "w1", "distance": 0.05 } }] } } }));
        w_routes.insert("DELETE /v1/objects/Docs/w1".into(), json!({}));
        let w_rec = Arc::new(RecordingTransport { routes: w_routes, calls: Mutex::new(Vec::new()) });
        let wv = HttpVectorClient::from_connection_string_with_transport("weaviate://localhost:8080/Docs?token=wtok", w_rec.clone()).unwrap();
        assert!(wv.health().is_ok());
        assert_eq!(wv.upsert(&[VectorRecord { id: "w1".into(), vector: vec![1.0, 0.0], metadata: Some(meta.clone()) }], None).unwrap(), 1);
        let w_hits = wv.search(&[1.0, 0.0], &VectorSearchOptions::default()).unwrap();
        assert_eq!(w_hits.len(), 1);
        assert_eq!(w_hits[0].id, "w1");
        assert_eq!(wv.delete(&["w1".into()], None).unwrap(), 1);

        // 5. Milvus (including backslash/quote escaping in delete filter & metadata preserving id/vector)
        let mut m_routes = HashMap::new();
        m_routes.insert("POST /v2/vectordb/collections/list".into(), json!({ "data": ["docs"] }));
        m_routes.insert("POST /v2/vectordb/entities/upsert".into(), json!({}));
        m_routes.insert("POST /v2/vectordb/entities/search".into(), json!({ "data": [{ "id": "m1", "distance": 0.11, "tag": "alpha" }] }));
        m_routes.insert("POST /v2/vectordb/entities/delete".into(), json!({}));
        let m_rec = Arc::new(RecordingTransport { routes: m_routes, calls: Mutex::new(Vec::new()) });
        let mv = HttpVectorClient::from_connection_string_with_transport("milvus://localhost:19530/docs?token=mtok&dbName=prod", m_rec.clone()).unwrap();
        assert!(mv.health().is_ok());
        assert_eq!(mv.upsert(&[VectorRecord { id: "m1".into(), vector: vec![1.0, 0.0], metadata: Some(meta) }], None).unwrap(), 1);
        let m_hits = mv.search(&[1.0, 0.0], &VectorSearchOptions::default()).unwrap();
        assert_eq!(m_hits.len(), 1);
        assert_eq!(m_hits[0].id, "m1");
        assert_eq!(mv.delete(&["a\\b\"c".into()], None).unwrap(), 1);
        let m_calls = m_rec.calls.lock().unwrap();
        assert_eq!(m_calls[1].3.as_ref().unwrap()["data"][0]["id"], json!("m1"));
        assert_eq!(m_calls[1].3.as_ref().unwrap()["dbName"], json!("prod"));
        assert_eq!(m_calls[3].3.as_ref().unwrap()["filter"], json!(r#"id in ["a\\b\"c"]"#));
    }

    #[test]
    fn rejects_milvus_nonzero_code_weaviate_graphql_errors_and_unhealthy_nbase() {
        let mut milvus_err_routes = HashMap::new();
        milvus_err_routes.insert("POST /v2/vectordb/collections/list".into(), json!({ "code": 100, "message": "db offline" }));
        milvus_err_routes.insert("POST /v2/vectordb/entities/upsert".into(), json!({ "code": 101, "message": "bad vector" }));
        milvus_err_routes.insert("POST /v2/vectordb/entities/search".into(), json!({ "code": 102, "message": "missing index" }));
        milvus_err_routes.insert("POST /v2/vectordb/entities/delete".into(), json!({ "code": 103, "message": "denied" }));
        let mv_err = HttpVectorClient::from_connection_string_with_transport(
            "milvus://localhost:19530/docs?timeoutMs=0",
            Arc::new(StubTransport(milvus_err_routes)),
        ).unwrap();
        assert_eq!(mv_err.timeout_ms, 30_000);
        assert!(mv_err.health().unwrap_err().message.contains("code 100"));
        assert!(mv_err.upsert(&[VectorRecord { id: "m1".into(), vector: vec![1.0], metadata: None }], None).unwrap_err().message.contains("code 101"));
        assert!(mv_err.search(&[1.0], &VectorSearchOptions::default()).unwrap_err().message.contains("code 102"));
        assert!(mv_err.delete(&["m1".into()], None).unwrap_err().message.contains("code 103"));

        let mut wv_err_routes = HashMap::new();
        wv_err_routes.insert("POST /v1/graphql".into(), json!({ "errors": [{ "message": "class missing" }] }));
        let wv_err = HttpVectorClient::from_connection_string_with_transport(
            "weaviate://localhost:8080/Missing",
            Arc::new(StubTransport(wv_err_routes)),
        ).unwrap();
        assert!(wv_err.search(&[1.0], &VectorSearchOptions::default()).unwrap_err().message.contains("weaviate graphql error: class missing"));

        let mut nb_err_routes = HashMap::new();
        nb_err_routes.insert("GET /health".into(), json!({ "status": "degraded" }));
        let nb_err = HttpVectorClient::from_connection_string_with_transport(
            "nbase://localhost:1307",
            Arc::new(StubTransport(nb_err_routes)),
        ).unwrap();
        assert!(nb_err.health().unwrap_err().message.contains("nbase unhealthy status: degraded"));

        let mut nb_sc_routes = HashMap::new();
        let nb_wire = nbase::to_nbase_id("Doc:2");
        nb_sc_routes.insert("GET /health".into(), json!({ "status": "ok" }));
        nb_sc_routes.insert("POST /api/collections/docs_v2/vectors".into(), json!({ "added": 1 }));
        nb_sc_routes.insert("POST /api/collections/docs_v2/search".into(), json!({ "results": [{ "id": 1, "distance": 0.04, "metadata": { "an5Id": "2", "an5Model": "Doc" } }] }));
        nb_sc_routes.insert(format!("DELETE /api/collections/docs_v2/vectors/{nb_wire}"), json!({}));
        let nb_rec = Arc::new(RecordingTransport { routes: nb_sc_routes, calls: Mutex::new(Vec::new()) });
        let nb_sc = HttpVectorClient::from_connection_string_with_transport(
            "nbase://localhost:1307/ignored?collection=docs_v2&apiKey=k",
            nb_rec.clone(),
        ).unwrap();
        assert!(nb_sc.health().is_ok());
        assert_eq!(nb_sc.upsert(&[VectorRecord { id: "Doc:2".into(), vector: vec![1.0, 0.0], metadata: None }], None).unwrap(), 1);
        assert_eq!(nb_sc.search(&[1.0, 0.0], &VectorSearchOptions::default()).unwrap()[0].id, "Doc:2");
        assert_eq!(nb_sc.delete(&["Doc:2".into()], None).unwrap(), 1);
        let nb_bad = HttpVectorClient::from_connection_string_with_transport("nbase://localhost:1307?collection=bad/name", Arc::new(StubTransport(HashMap::new()))).unwrap();
        assert!(nb_bad.search(&[1.0, 0.0], &VectorSearchOptions::default()).unwrap_err().message.contains("NBase collection name"));

        // Per-call collection & custom idField/modelField overrides on NBase
        let mut nb_ovr_routes = HashMap::new();
        nb_ovr_routes.insert("POST /api/collections/alt_docs/vectors".into(), json!({ "added": 1 }));
        nb_ovr_routes.insert("POST /api/collections/alt_docs/search".into(), json!({
            "results": [{ "id": 1, "distance": 0.02, "metadata": { "docKey": "42", "docType": "Article" } }]
        }));
        let nb_ovr_rec = Arc::new(RecordingTransport { routes: nb_ovr_routes, calls: Mutex::new(Vec::new()) });
        let nb_ovr = HttpVectorClient::from_connection_string_with_transport(
            "nbase://localhost:1307?collection=docs_v2&idField=docKey&modelField=docType",
            nb_ovr_rec.clone(),
        ).unwrap();
        assert_eq!(nb_ovr.id_field(), "docKey");
        assert_eq!(nb_ovr.model_field(), "docType");
        assert_eq!(
            nb_ovr.upsert(&[VectorRecord { id: "Article:42".into(), vector: vec![1.0, 0.0], metadata: None }], Some("alt_docs")).unwrap(),
            1
        );
        let ovr_hits = nb_ovr.search(&[1.0, 0.0], &VectorSearchOptions { collection: Some("alt_docs".into()), ..Default::default() }).unwrap();
        assert_eq!(ovr_hits[0].id, "Article:42");
        assert_eq!(nb_ovr_rec.calls.lock().unwrap()[0].1, "/api/collections/alt_docs/vectors");

        let mut pc_routes = HashMap::new();
        pc_routes.insert("POST /vectors/upsert".into(), json!({ "upsertedCount": 1 }));
        let pc_rec = Arc::new(RecordingTransport { routes: pc_routes, calls: Mutex::new(Vec::new()) });
        let pc = HttpVectorClient::from_connection_string_with_transport(
            "pinecone://idx.pinecone.io?namespace=",
            pc_rec.clone(),
        ).unwrap();
        assert_eq!(pc.upsert(&[VectorRecord { id: "p1".into(), vector: vec![1.0], metadata: None }], None).unwrap(), 1);
        assert!(pc_rec.calls.lock().unwrap()[0].3.as_ref().unwrap().get("namespace").is_none());

        // Unified list_vector_collections across all 6 providers
        let qd_cols = HttpVectorClient::from_connection_string_with_transport(
            "qdrant://localhost:6333/fallback_q",
            Arc::new(StubTransport(HashMap::from([(
                "GET /collections".into(),
                json!({ "result": { "collections": [{ "name": "q1" }, { "name": "q2" }] } }),
            )]))),
        ).unwrap();
        assert_eq!(qd_cols.list_vector_collections().unwrap(), vec!["q1", "q2"]);

        let ch_cols = HttpVectorClient::from_connection_string_with_transport(
            "chroma://localhost:8000/c",
            Arc::new(StubTransport(HashMap::from([(
                "GET /api/v2/tenants/default_tenant/databases/default_database/collections".into(),
                json!([{ "name": "c1" }, { "name": "c2" }]),
            )]))),
        ).unwrap();
        assert_eq!(ch_cols.list_vector_collections().unwrap(), vec!["c1", "c2"]);

        let pc_cols = HttpVectorClient::from_connection_string_with_transport(
            "pinecone://idx.pinecone.io?namespace=ns1",
            Arc::new(StubTransport(HashMap::from([(
                "POST /describe_index_stats".into(),
                json!({ "namespaces": { "": { "vectorCount": 1 }, "ns1": { "vectorCount": 2 } } }),
            )]))),
        ).unwrap();
        assert_eq!(pc_cols.list_vector_collections().unwrap(), vec!["ns1"]);

        let wv_cols = HttpVectorClient::from_connection_string_with_transport(
            "weaviate://localhost:8080/Article",
            Arc::new(StubTransport(HashMap::from([(
                "GET /v1/schema".into(),
                json!({ "classes": [{ "class": "Article" }, { "class": "Chunk" }] }),
            )]))),
        ).unwrap();
        assert_eq!(wv_cols.list_vector_collections().unwrap(), vec!["Article", "Chunk"]);

        let mv_cols = HttpVectorClient::from_connection_string_with_transport(
            "milvus://localhost:19530/docs",
            Arc::new(StubTransport(HashMap::from([(
                "POST /v2/vectordb/collections/list".into(),
                json!({ "code": 0, "data": ["m1", { "collectionName": "m2" }] }),
            )]))),
        ).unwrap();
        assert_eq!(mv_cols.list_vector_collections().unwrap(), vec!["m1", "m2"]);

        let nb_cols = HttpVectorClient::from_connection_string_with_transport(
            "nbase://localhost:1307",
            Arc::new(StubTransport(HashMap::from([(
                "GET /api/collections".into(),
                json!({ "collections": [{ "name": "nb1" }, { "name": "nb2" }] }),
            )]))),
        ).unwrap();
        assert_eq!(nb_cols.list_vector_collections().unwrap(), vec!["nb1", "nb2"]);
    }
}

