//! Milvus wire contract: v2 entity endpoints.

use super::*;

fn check_milvus_status(res: &Value, path: &str) -> VectorResult<()> {
    if let Some(code) = res.get("code").and_then(|v| v.as_i64()) {
        if code != 0 && code != 200 {
            let msg = res.get("message").and_then(|v| v.as_str()).unwrap_or("unknown error");
            return Err(VectorProviderError {
                provider: "milvus".into(),
                status: None,
                message: format!("milvus request {path} failed (code {code}): {msg}"),
            });
        }
    }
    Ok(())
}

pub(super) fn health(client: &HttpVectorClient) -> VectorResult<Value> {
    let mut body = json!({});
    if let Some(ref db) = client.db_name {
        body["dbName"] = json!(db);
    }
    let res = client.call("POST", "/v2/vectordb/collections/list", Some(&body))?;
    check_milvus_status(&res, "/v2/vectordb/collections/list")?;
    Ok(res)
}

pub(super) fn list_vector_collections(client: &HttpVectorClient) -> VectorResult<Vec<String>> {
    let mut body = json!({});
    if let Some(ref db) = client.db_name {
        body["dbName"] = json!(db);
    }
    let res = client.call("POST", "/v2/vectordb/collections/list", Some(&body))?;
    check_milvus_status(&res, "/v2/vectordb/collections/list")?;
    let items = res
        .get("data")
        .and_then(|d| {
            d.as_array()
                .cloned()
                .or_else(|| d.get("collections").and_then(|v| v.as_array()).cloned())
        })
        .unwrap_or_default();
    Ok(items
        .into_iter()
        .filter_map(|c| {
            c.as_str()
                .or_else(|| c.get("collectionName").and_then(|v| v.as_str()))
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
    let data: Vec<Value> = vectors
        .iter()
        .map(|v| {
            let mut m = v.metadata.clone().unwrap_or_default();
            m.insert("id".into(), json!(v.id));
            m.insert("vector".into(), json!(v.vector));
            Value::Object(m)
        })
        .collect();
    let mut body = json!({ "collectionName": col, "data": data });
    if let Some(ref db) = client.db_name {
        body["dbName"] = json!(db);
    }
    let res = client.call("POST", "/v2/vectordb/entities/upsert", Some(&body))?;
    check_milvus_status(&res, "/v2/vectordb/entities/upsert")?;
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
    let mut body = json!({ "collectionName": col, "data": [vector], "limit": k, "outputFields": ["*"] });
    if let Some(ref db) = client.db_name {
        body["dbName"] = json!(db);
    }
    let res = client.call("POST", "/v2/vectordb/entities/search", Some(&body))?;
    check_milvus_status(&res, "/v2/vectordb/entities/search")?;
    let items = res.get("data").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    Ok(items
        .into_iter()
        .map(|item| {
            let id = item
                .get("id")
                .map(|v| v.as_str().map(|s| s.to_string()).unwrap_or_else(|| v.to_string()))
                .unwrap_or_default();
            let distance = item.get("distance").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let mut meta = item.as_object().cloned().unwrap_or_default();
            meta.remove("id");
            meta.remove("distance");
            meta.remove("vector");
            VectorSearchHit { id, distance, metadata: Some(meta), vector: None }
        })
        .collect())
}

pub(super) fn delete(client: &HttpVectorClient, ids: &[String], col: &str) -> VectorResult<usize> {
    let quoted: Vec<String> = ids
        .iter()
        .map(|id| serde_json::to_string(id).unwrap_or_else(|_| "\"\"".into()))
        .collect();
    let mut body = json!({ "collectionName": col, "filter": format!("id in [{}]", quoted.join(", ")) });
    if let Some(ref db) = client.db_name {
        body["dbName"] = json!(db);
    }
    let res = client.call("POST", "/v2/vectordb/entities/delete", Some(&body))?;
    check_milvus_status(&res, "/v2/vectordb/entities/delete")?;
    Ok(ids.len())
}
