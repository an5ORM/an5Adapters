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

fn scoped_path(col: &str, path: &str) -> VectorResult<String> {
    let trimmed = col.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("default") {
        return Ok(path.to_string());
    }
    if trimmed.len() > 64 || !trimmed.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
        return Err(VectorProviderError {
            provider: "nbase".into(),
            status: None,
            message: "NBase collection name must match [A-Za-z0-9_-]{1,64}.".into(),
        });
    }
    if let Some(rest) = path.strip_prefix("/api/") {
        if !path.starts_with("/api/collections") {
            return Ok(format!("/api/collections/{}/{rest}", url_encode_segment(trimmed)));
        }
    }
    Ok(path.to_string())
}

pub(super) fn upsert(
    client: &HttpVectorClient,
    vectors: &[VectorRecord],
    col: &str,
) -> VectorResult<usize> {
    // nbase wants a `vectors` array of uint64 ids, never a bare array or a
    // `Model:id` string.
    let path = scoped_path(col, "/api/vectors")?;
    let payload: Vec<Value> = vectors
        .iter()
        .map(|v| {
            let mut entry = json!({ "id": to_nbase_id(&v.id), "vector": v.vector });
            if let Some(ref meta) = v.metadata {
                entry["metadata"] = json!(meta);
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
    let mut body = json!({
        "query": vector,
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
    let res = client.call("POST", &path, Some(&body))?;
    let hits = res.get("results").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    Ok(hits
        .into_iter()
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
        .collect())
}

pub(super) fn delete(client: &HttpVectorClient, ids: &[String], col: &str) -> VectorResult<usize> {
    for id in ids {
        let wire_id = to_nbase_id(id);
        let path = scoped_path(col, &format!("/api/vectors/{wire_id}"))?;
        client.call("DELETE", &path, None)?;
    }
    Ok(ids.len())
}
