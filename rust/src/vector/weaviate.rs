//! Weaviate wire contract: batch objects, the ready probe and GraphQL search.

use super::*;

pub(super) fn health(client: &HttpVectorClient) -> VectorResult<Value> {
    client.call("GET", "/v1/.well-known/ready", None)
}

pub(super) fn list_vector_collections(client: &HttpVectorClient) -> VectorResult<Vec<String>> {
    let res = client.call("GET", "/v1/schema", None)?;
    let classes = res.get("classes").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    Ok(classes
        .into_iter()
        .filter_map(|c| {
            c.get("class")
                .or_else(|| c.get("name"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
        .collect())
}

pub(super) fn upsert(
    client: &HttpVectorClient,
    vectors: &[VectorRecord],
    col: &str,
) -> VectorResult<usize> {
    let objs: Vec<Value> = vectors
        .iter()
        .map(|v| json!({ "class": col, "id": v.id, "vector": v.vector, "properties": v.metadata.clone().unwrap_or_default() }))
        .collect();
    client.call("POST", "/v1/batch/objects", Some(&json!({ "objects": objs })))?;
    Ok(vectors.len())
}

pub(super) fn search(
    client: &HttpVectorClient,
    vector: &[f64],
    _opts: &VectorSearchOptions,
    k: usize,
    _metric: &str,
    col: &str,
) -> VectorResult<Vec<VectorSearchHit>> {
    let vec_json = serde_json::to_string(vector).unwrap_or_else(|_| "[]".into());
    let gql = format!("{{ Get {{ {col}(nearVector: {{ vector: {vec_json} }}, limit: {k}) {{ an5Id an5Model _additional {{ id distance }} }} }} }}");
    let res = client.call("POST", "/v1/graphql", Some(&json!({ "query": gql })))?;
    if let Some(errors) = res.get("errors").and_then(|v| v.as_array()).filter(|arr| !arr.is_empty()) {
        let joined: Vec<String> = errors
            .iter()
            .map(|e| {
                e.get("message")
                    .and_then(|m| m.as_str())
                    .map(str::to_string)
                    .unwrap_or_else(|| e.to_string())
            })
            .collect();
        return Err(VectorProviderError {
            provider: "weaviate".into(),
            status: None,
            message: format!("weaviate graphql error: {}", joined.join("; ")),
        });
    }
    let items = res.pointer(&format!("/data/Get/{col}")).and_then(|v| v.as_array()).cloned().unwrap_or_default();
    Ok(items
        .into_iter()
        .map(|item| {
            let add = item.get("_additional").and_then(|v| v.as_object());
            let id = add.and_then(|a| a.get("id")).and_then(|v| v.as_str()).unwrap_or("").to_string();
            let distance = add.and_then(|a| a.get("distance")).and_then(|v| v.as_f64()).unwrap_or(0.0);
            let mut meta = item.as_object().cloned().unwrap_or_default();
            meta.remove("_additional");
            VectorSearchHit { id, distance, metadata: Some(meta), vector: None }
        })
        .collect())
}

pub(super) fn delete(client: &HttpVectorClient, ids: &[String], col: &str) -> VectorResult<usize> {
    let encoded_col = url_encode_segment(col);
    for id in ids {
        client.call("DELETE", &format!("/v1/objects/{encoded_col}/{}", url_encode_segment(id)), None)?;
    }
    Ok(ids.len())
}
