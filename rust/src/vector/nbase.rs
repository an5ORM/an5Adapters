//! NBase wire contract: uint64 ids, a `vectors` array on upsert,
//! `query`/`metric`/`mode` on search and `distance` on each result.

use super::*;

const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;
const INT63_MAX: u64 = 0x7fff_ffff_ffff_ffff;

/// FNV-1a 64-bit hash of the UTF-8 bytes of `value`, masked to 63 bits.
pub fn hash_nbase_id(value: &str) -> String {
    let mut h = FNV_OFFSET;
    for byte in value.as_bytes() {
        h ^= u64::from(*byte);
        h = h.wrapping_mul(FNV_PRIME);
    }
    (h & INT63_MAX).to_string()
}

/// Maps an AN5 id onto the `uint64` id space NBase requires.
pub fn to_nbase_id(id: &str) -> String {
    if !id.is_empty() && id.len() <= 20 && id.bytes().all(|b| b.is_ascii_digit()) {
        if let Ok(n) = id.parse::<u64>() {
            return n.to_string();
        }
    }
    hash_nbase_id(id)
}

/// Recovers the AN5 id a hit was written with, from its metadata first and
/// from a legacy `Model:id` id second.
pub(crate) fn resolve_nbase_hit(hit: &Value, id_field: &str, model_field: &str) -> Option<String> {
    let raw = hit.get("metadata").and_then(|m| m.get(id_field)).and_then(|v| match v {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    });
    if let Some(raw) = raw {
        let model = hit
            .get("metadata")
            .and_then(|m| m.get(model_field))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        return Some(if model.is_empty() { raw } else { format!("{model}:{raw}") });
    }
    let wire = hit.get("id")?;
    if matches!(wire, Value::Number(_)) {
        return None;
    }
    let text = wire.as_str()?;
    Some(text.split_once(':').map(|(_, rest)| rest.to_string()).unwrap_or_else(|| text.to_string()))
}

pub(super) fn health(client: &HttpVectorClient) -> VectorResult<Value> {
    match client.call("GET", "/health", None) {
        Ok(v) => {
            if let Some(status) = v.get("status").and_then(|s| s.as_str()) {
                if !status.eq_ignore_ascii_case("ok") {
                    return Err(VectorProviderError {
                        provider: "nbase".into(),
                        status: None,
                        message: format!("nbase unhealthy status: {status}"),
                    });
                }
            }
            Ok(v)
        }
        // A reachable but unhealthy server answers 503 with a reason; that is
        // different from a transport failure.
        Err(e) if e.status == Some(503) => Ok(json!({
            "ok": false, "status": "error", "error": e.message,
        })),
        Err(e) => Err(e),
    }
}

fn validate_collection_name(col: &str) -> VectorResult<&str> {
    let trimmed = col.trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || !trimmed.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(VectorProviderError {
            provider: "nbase".into(),
            status: None,
            message: "NBase collection name must match [A-Za-z0-9_-]{1,64}.".into(),
        });
    }
    Ok(trimmed)
}

fn scoped_path(col: &str, path: &str) -> VectorResult<String> {
    let trimmed = col.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("default") {
        return Ok(path.to_string());
    }
    validate_collection_name(trimmed)?;
    if let Some(rest) = path.strip_prefix("/api/") {
        if !path.starts_with("/api/collections") {
            return Ok(format!("/api/collections/{}/{rest}", url_encode_segment(trimmed)));
        }
    }
    Ok(path.to_string())
}

pub(super) fn list_collections(client: &HttpVectorClient) -> VectorResult<Value> {
    client.call("GET", "/api/collections", None)
}

pub(super) fn list_vector_collections(client: &HttpVectorClient) -> VectorResult<Vec<String>> {
    let res = list_collections(client)?;
    let items = res
        .get("collections")
        .and_then(|v| v.as_array())
        .cloned()
        .or_else(|| res.as_array().cloned())
        .unwrap_or_default();
    Ok(items
        .into_iter()
        .filter_map(|c| {
            c.as_str()
                .or_else(|| c.get("name").and_then(|v| v.as_str()))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
        .collect())
}

pub(super) fn get_collection(client: &HttpVectorClient, name: &str) -> VectorResult<Value> {
    let col = validate_collection_name(name)?;
    client.call("GET", &format!("/api/collections/{}", url_encode_segment(col)), None)
}

pub(super) fn create_collection(
    client: &HttpVectorClient,
    opts: &NBaseCollectionOptions,
) -> VectorResult<Value> {
    let col = validate_collection_name(&opts.name)?;
    if opts.dim < 1 || opts.dim > 65_536 {
        return Err(VectorProviderError {
            provider: "nbase".into(),
            status: None,
            message: "dim must be an integer in 1..65536.".into(),
        });
    }
    let metric = opts.metric.as_deref().unwrap_or("cosine");
    if !matches!(metric, "cosine" | "euclidean" | "dot") {
        return Err(VectorProviderError {
            provider: "nbase".into(),
            status: None,
            message: format!("Invalid metric: {metric}"),
        });
    }
    let mut body = json!({ "name": col, "dim": opts.dim, "metric": metric });
    if let Some(cache_size) = opts.cache_size {
        body["cacheSize"] = json!(cache_size);
    }
    client.call("POST", "/api/collections", Some(&body))
}

pub(super) fn delete_collection(client: &HttpVectorClient, name: &str) -> VectorResult<Value> {
    let col = validate_collection_name(name)?;
    if col.eq_ignore_ascii_case("default") {
        return Err(VectorProviderError {
            provider: "nbase".into(),
            status: None,
            message: "Cannot delete the default collection.".into(),
        });
    }
    client.call("DELETE", &format!("/api/collections/{}", url_encode_segment(col)), None)
}

pub(super) fn collection_exists(client: &HttpVectorClient, name: &str) -> VectorResult<bool> {
    match get_collection(client, name) {
        Ok(_) => Ok(true),
        Err(e) if e.status == Some(404) => Ok(false),
        Err(e) => Err(e),
    }
}

pub(super) fn ensure_collection(
    client: &HttpVectorClient,
    opts: &NBaseCollectionOptions,
) -> VectorResult<Value> {
    match get_collection(client, &opts.name) {
        Ok(v) => Ok(v),
        Err(e) if e.status == Some(404) => create_collection(client, opts),
        Err(e) => Err(e),
    }
}

pub(super) fn upsert(
    client: &HttpVectorClient,
    vectors: &[VectorRecord],
    col: &str,
) -> VectorResult<usize> {
    upsert_with_texts(client, vectors, &[], col)
}

pub(super) fn upsert_with_texts(
    client: &HttpVectorClient,
    vectors: &[VectorRecord],
    texts: &[Option<String>],
    col: &str,
) -> VectorResult<usize> {
    // nbase wants a `vectors` array of uint64 ids, never a bare array or a
    // `Model:id` string.
    let path = scoped_path(col, "/api/vectors")?;
    let payload: Vec<Value> = vectors
        .iter()
        .enumerate()
        .map(|(idx, v)| {
            let mut entry = json!({ "id": to_nbase_id(&v.id), "vector": v.vector });
            if let Some(ref meta) = v.metadata {
                entry["metadata"] = json!(meta);
            }
            if let Some(text) = texts.get(idx).and_then(|t| t.as_deref()) {
                if !text.is_empty() {
                    entry["text"] = json!(text);
                }
            }
            entry
        })
        .collect();
    let body = json!({ "vectors": payload });
    let res = client.call("POST", &path, Some(&body))?;
    let count = res
        .get("added")
        .or_else(|| res.get("count"))
        .and_then(|v| v.as_u64())
        .unwrap_or(vectors.len() as u64);
    Ok(count as usize)
}

fn build_search_body(
    client: &HttpVectorClient,
    opts: &VectorSearchOptions,
    k: usize,
    metric: &str,
) -> Value {
    let mut body = json!({
        "k": k,
        "metric": metric,
        "includeMetadata": opts.include_metadata.unwrap_or(true),
        "includeVectors": opts.include_vectors.unwrap_or(false),
    });
    if let Some(ref mode) = client.method {
        body["mode"] = json!(if mode == "clustered" { "auto" } else { mode.as_str() });
    }
    if let Some(ref filter) = opts.filter {
        body["filters"] = filter.clone();
    }
    if let Some(include_text) = opts.include_text {
        body["includeText"] = json!(include_text);
    }
    if let Some(alpha) = opts.alpha {
        body["alpha"] = json!(alpha);
    }
    if let Some(rrf_k) = opts.rrf_k {
        body["rrfK"] = json!(rrf_k);
    }
    if let Some(rerank) = opts.rerank {
        body["rerank"] = json!(rerank);
    }
    if let Some(ref method) = opts.reranking_method {
        body["rerankingMethod"] = json!(method);
    }
    body
}

fn map_hits(client: &HttpVectorClient, res: Value) -> Vec<VectorSearchHit> {
    let hits = res.get("results").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    hits.into_iter()
        .map(|h| {
            let wire_id = match h.get("id") {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Number(n)) => n.to_string(),
                _ => String::new(),
            };
            VectorSearchHit {
                id: resolve_nbase_hit(&h, &client.id_field, &client.model_field).unwrap_or(wire_id),
                distance: h.get("distance").and_then(|v| v.as_f64()).unwrap_or(0.0),
                metadata: h.get("metadata").and_then(|v| v.as_object()).cloned(),
                vector: h.get("vector").and_then(|v| serde_json::from_value(v.clone()).ok()),
            }
        })
        .collect()
}

pub(super) fn search(
    client: &HttpVectorClient,
    vector: &[f64],
    opts: &VectorSearchOptions,
    k: usize,
    metric: &str,
    col: &str,
) -> VectorResult<Vec<VectorSearchHit>> {
    // nbase 1.x reads query/metric/mode and returns `distance`;
    // vector/distanceMetric/dist were silently ignored.
    let path = scoped_path(col, "/api/search")?;
    let mut body = build_search_body(client, opts, k, metric);
    body["query"] = json!(vector);
    Ok(map_hits(client, client.call("POST", &path, Some(&body))?))
}

pub(super) fn search_text(
    client: &HttpVectorClient,
    query: &str,
    opts: &VectorSearchOptions,
    col: &str,
) -> VectorResult<Vec<VectorSearchHit>> {
    let path = scoped_path(col, "/api/search/text")?;
    let k = opts.k.unwrap_or(10);
    let metric = opts.distance_metric.as_deref().unwrap_or("cosine");
    let mut body = build_search_body(client, opts, k, metric);
    body["query"] = json!(query);
    Ok(map_hits(client, client.call("POST", &path, Some(&body))?))
}

pub(super) fn search_hybrid(
    client: &HttpVectorClient,
    vector: Option<&[f64]>,
    text: Option<&str>,
    opts: &VectorSearchOptions,
    col: &str,
) -> VectorResult<Vec<VectorSearchHit>> {
    let has_vec = vector.is_some_and(|v| !v.is_empty());
    let has_text = text.is_some_and(|t| !t.trim().is_empty());
    if !has_vec && !has_text {
        return Err(VectorProviderError {
            provider: "nbase".into(),
            status: None,
            message: "Provide a query vector or non-empty text.".into(),
        });
    }
    let path = scoped_path(col, "/api/search/hybrid")?;
    let k = opts.k.unwrap_or(10);
    let metric = opts.distance_metric.as_deref().unwrap_or("cosine");
    let mut body = build_search_body(client, opts, k, metric);
    body["query"] = vector.map(|v| json!(v)).unwrap_or(Value::Null);
    body["text"] = text.map(|t| json!(t)).unwrap_or(Value::Null);
    Ok(map_hits(client, client.call("POST", &path, Some(&body))?))
}

pub(super) fn delete(client: &HttpVectorClient, ids: &[String], col: &str) -> VectorResult<usize> {
    for id in ids {
        let wire_id = to_nbase_id(id);
        let path = scoped_path(col, &format!("/api/vectors/{wire_id}"))?;
        client.call("DELETE", &path, None)?;
    }
    Ok(ids.len())
}
