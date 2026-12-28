//! Pinecone wire contract: /vectors endpoints and a `matches` result.

use super::*;

pub(super) fn health(client: &HttpVectorClient) -> VectorResult<Value> {
    client.call("POST", "/describe_index_stats", Some(&json!({})))
}

pub(super) fn list_vector_collections(client: &HttpVectorClient) -> VectorResult<Vec<String>> {
    let res = client.call("POST", "/describe_index_stats", Some(&json!({})))?;
    let mut names = Vec::new();
    if let Some(ns_map) = res.get("namespaces").and_then(|v| v.as_object()) {
        for key in ns_map.keys() {
            let trimmed = key.trim();
            if !trimmed.is_empty() {
                names.push(trimmed.to_string());
            }
        }
    }
    Ok(names)
}

pub(super) fn upsert(
    client: &HttpVectorClient,
    vectors: &[VectorRecord],
    _col: &str,
) -> VectorResult<usize> {
    let vecs: Vec<Value> = vectors
        .iter()
        .map(|v| json!({ "id": v.id, "values": v.vector, "metadata": v.metadata.clone().unwrap_or_default() }))
        .collect();
    let mut body = json!({ "vectors": vecs });
    if let Some(ref ns) = client.namespace {
        body["namespace"] = json!(ns);
    }
    let res = client.call("POST", "/vectors/upsert", Some(&body))?;
    Ok(res.get("upsertedCount").and_then(|v| v.as_u64()).unwrap_or(vectors.len() as u64) as usize)
}

pub(super) fn search(
    client: &HttpVectorClient,
    vector: &[f64],
    opts: &VectorSearchOptions,
    k: usize,
    metric: &str,
    _col: &str,
) -> VectorResult<Vec<VectorSearchHit>> {
    let mut body = json!({ "vector": vector, "topK": k, "includeMetadata": true });
    if let Some(ns) = opts.namespace.as_ref().or(client.namespace.as_ref()) {
        body["namespace"] = json!(ns);
    }
    let res = client.call("POST", "/query", Some(&body))?;
    let matches = res.get("matches").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    Ok(matches
        .into_iter()
        .map(|m| VectorSearchHit {
            id: m.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            distance: similarity_to_distance(m.get("score").and_then(|v| v.as_f64()).unwrap_or(0.0), metric),
            metadata: m.get("metadata").and_then(|v| v.as_object()).cloned(),
            vector: None,
        })
        .collect())
}

pub(super) fn delete(client: &HttpVectorClient, ids: &[String], _col: &str) -> VectorResult<usize> {
    let mut body = json!({ "ids": ids });
    if let Some(ref ns) = client.namespace {
        body["namespace"] = json!(ns);
    }
    client.call("POST", "/vectors/delete", Some(&body))?;
    Ok(ids.len())
}
