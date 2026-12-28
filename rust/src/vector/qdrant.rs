//! Qdrant wire contract: collection points with a `score` result.

use super::*;

pub(super) fn health(client: &HttpVectorClient) -> VectorResult<Value> {
    client.call("GET", "/healthz", None)
}

pub(super) fn list_vector_collections(client: &HttpVectorClient) -> VectorResult<Vec<String>> {
    let res = client.call("GET", "/collections", None)?;
    let items = res
        .pointer("/result/collections")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    Ok(items
        .into_iter()
        .filter_map(|c| c.get("name").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string))
        .collect())
}

pub(super) fn upsert(
    client: &HttpVectorClient,
    vectors: &[VectorRecord],
    col: &str,
) -> VectorResult<usize> {
    let points: Vec<Value> = vectors
        .iter()
        .map(|v| json!({ "id": v.id, "vector": v.vector, "payload": v.metadata.clone().unwrap_or_default() }))
        .collect();
    client.call(
        "PUT",
        &format!("/collections/{}/points?wait=true", url_encode_segment(col)),
        Some(&json!({ "points": points })),
    )?;
    Ok(vectors.len())
}

pub(super) fn search(
    client: &HttpVectorClient,
    vector: &[f64],
    opts: &VectorSearchOptions,
    k: usize,
    metric: &str,
    col: &str,
) -> VectorResult<Vec<VectorSearchHit>> {
    let res = client.call(
        "POST",
        &format!("/collections/{}/points/search", url_encode_segment(col)),
        Some(&json!({ "vector": vector, "limit": k, "with_payload": opts.include_metadata.unwrap_or(true) })),
    )?;
    let items = res.get("result").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    Ok(items
        .into_iter()
        .map(|item| VectorSearchHit {
            id: item
                .get("id")
                .map(|v| v.as_str().map(|s| s.to_string()).unwrap_or_else(|| v.to_string()))
                .unwrap_or_default(),
            distance: similarity_to_distance(item.get("score").and_then(|v| v.as_f64()).unwrap_or(0.0), metric),
            metadata: item.get("payload").and_then(|v| v.as_object()).cloned(),
            vector: None,
        })
        .collect())
}

pub(super) fn delete(client: &HttpVectorClient, ids: &[String], col: &str) -> VectorResult<usize> {
    client.call(
        "POST",
        &format!("/collections/{}/points/delete?wait=true", url_encode_segment(col)),
        Some(&json!({ "points": ids })),
    )?;
    Ok(ids.len())
}
