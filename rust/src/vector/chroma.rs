//! Chroma wire contract: v2 tenant/database collections with a resolved
//! collection id.

use super::*;

pub(super) fn health(client: &HttpVectorClient) -> VectorResult<Value> {
    client.call("GET", "/api/v2/heartbeat", None)
}

pub(super) fn list_vector_collections(client: &HttpVectorClient) -> VectorResult<Vec<String>> {
    let res = client.call("GET", &chroma_base(client), None)?;
    let items = res
        .as_array()
        .cloned()
        .or_else(|| res.get("collections").and_then(|v| v.as_array()).cloned())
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

pub(super) fn upsert(
    client: &HttpVectorClient,
    vectors: &[VectorRecord],
    col: &str,
) -> VectorResult<usize> {
    let cid = resolve_chroma_id(client, col)?;
    let ids: Vec<&str> = vectors.iter().map(|v| v.id.as_str()).collect();
    let embs: Vec<&Vec<f64>> = vectors.iter().map(|v| &v.vector).collect();
    let metas: Vec<Map<String, Value>> = vectors.iter().map(|v| v.metadata.clone().unwrap_or_default()).collect();
    client.call(
        "POST",
        &format!("{}/{}/upsert", chroma_base(client), url_encode_segment(&cid)),
        Some(&json!({ "ids": ids, "embeddings": embs, "metadatas": metas })),
    )?;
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
    let cid = resolve_chroma_id(client, col)?;
    let res = client.call(
        "POST",
        &format!("{}/{}/query", chroma_base(client), url_encode_segment(&cid)),
        Some(&json!({ "query_embeddings": [vector], "n_results": k, "include": ["distances", "metadatas"] })),
    )?;
    let ids = res.get("ids").and_then(|v| v.as_array()).and_then(|a| a.first()).and_then(|a| a.as_array()).cloned().unwrap_or_default();
    let dists = res.get("distances").and_then(|v| v.as_array()).and_then(|a| a.first()).and_then(|a| a.as_array()).cloned().unwrap_or_default();
    let metas = res.get("metadatas").and_then(|v| v.as_array()).and_then(|a| a.first()).and_then(|a| a.as_array()).cloned().unwrap_or_default();
    Ok(ids
        .into_iter()
        .enumerate()
        .map(|(i, idv)| VectorSearchHit {
            id: idv.as_str().unwrap_or("").to_string(),
            distance: dists.get(i).and_then(|d| d.as_f64()).unwrap_or(0.0),
            metadata: metas.get(i).and_then(|m| m.as_object()).cloned(),
            vector: None,
        })
        .collect())
}

pub(super) fn delete(client: &HttpVectorClient, ids: &[String], col: &str) -> VectorResult<usize> {
    let cid = resolve_chroma_id(client, col)?;
    client.call(
        "POST",
        &format!("{}/{}/delete", chroma_base(client), url_encode_segment(&cid)),
        Some(&json!({ "ids": ids })),
    )?;
    Ok(ids.len())
}

fn chroma_base(client: &HttpVectorClient) -> String {
    format!(
        "/api/v2/tenants/{}/databases/{}/collections",
        url_encode_segment(&client.tenant),
        url_encode_segment(&client.database)
    )
}

fn resolve_chroma_id(client: &HttpVectorClient, name: &str) -> VectorResult<String> {
    if let Some(id) = client.chroma_collection_ids.lock().unwrap().get(name).cloned() {
        return Ok(id);
    }
    if let Ok(v) = client.call("GET", &format!("{}/{}", chroma_base(client), url_encode_segment(name)), None) {
        if let Some(id) = v.get("id").and_then(|s| s.as_str()) {
            client.chroma_collection_ids.lock().unwrap().insert(name.to_string(), id.to_string());
            return Ok(id.to_string());
        }
    }
    let created = client.call(
        "POST",
        &chroma_base(client),
        Some(&json!({ "name": name, "get_or_create": true })),
    )?;
    let id = created
        .get("id")
        .and_then(|s| s.as_str())
        .unwrap_or(name)
        .to_string();
    client.chroma_collection_ids.lock().unwrap().insert(name.to_string(), id.clone());
    Ok(id)
}
