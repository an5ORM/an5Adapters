"""Milvus vector database client."""

import json
import urllib.parse
import urllib.request
from typing import Any, Callable, Dict, List, Optional, Union

from base.vector_providers import (
    VectorProviderError,
    VectorStoreProvider,
    _normalize_url,
    _similarity_to_distance,
)

class MilvusVectorClient(VectorStoreProvider):
    provider = "milvus"

    def __init__(self, url: str = "http://localhost:19530", collection: str = "an5", db_name: Optional[str] = None, **kwargs: Any):
        super().__init__(_normalize_url(url, "http", "localhost:19530"), **kwargs)
        self.collection = collection
        self.db_name = db_name

    def _default_headers(self) -> Dict[str, str]:
        return {"Authorization": f"Bearer {self.token}"} if self.token else {}

    def _check_code(self, res: Any, path: str) -> None:
        if isinstance(res, dict) and res.get("code") not in (None, 0, 200):
            raise VectorProviderError(self.provider, f"milvus {path} failed: {res.get('message', res.get('code'))}")

    def health(self) -> Dict[str, Any]:
        try:
            body: Dict[str, Any] = {"dbName": self.db_name} if self.db_name else {}
            res = self._request("POST", "/v2/vectordb/collections/list", body)
            self._check_code(res, "/v2/vectordb/collections/list")
            return {"ok": True, "provider": self.provider, "endpoint": self.endpoint, "status": "ok"}
        except Exception as err:
            return {"ok": False, "provider": self.provider, "endpoint": self.endpoint, "error": str(err)}

    def list_vector_collections(self) -> List[str]:
        body: Dict[str, Any] = {"dbName": self.db_name} if self.db_name else {}
        res = self._request("POST", "/v2/vectordb/collections/list", body)
        self._check_code(res, "/v2/vectordb/collections/list")
        data = res.get("data") if isinstance(res, dict) else None
        raw = data if isinstance(data, list) else (data.get("collections") if isinstance(data, dict) else []) or []
        names: List[str] = []
        for item in raw:
            if isinstance(item, str) and item.strip():
                names.append(item.strip())
            elif isinstance(item, dict):
                name = item.get("collectionName") or item.get("name") or ""
                if isinstance(name, str) and name.strip():
                    names.append(name.strip())
        return names

    def upsert(self, vectors: List[Dict[str, Any]], collection: Optional[str] = None, namespace: Optional[str] = None) -> Dict[str, int]:
        if not vectors:
            return {"count": 0}
        data = [{**(v.get("metadata") or {}), "id": v["id"], "vector": v["vector"]} for v in vectors]
        body: Dict[str, Any] = {"collectionName": collection or self.collection, "data": data}
        if self.db_name:
            body["dbName"] = self.db_name
        res = self._request("POST", "/v2/vectordb/entities/upsert", body)
        self._check_code(res, "/v2/vectordb/entities/upsert")
        count = (res.get("data") or {}).get("upsertCount", len(vectors)) if isinstance(res, dict) else len(vectors)
        return {"count": int(count)}

    def search(
        self,
        vector: List[float],
        k: int = 10,
        distance_metric: str = "cosine",
        filter: Optional[Dict[str, Any]] = None,
        include_metadata: bool = True,
        include_vectors: bool = False,
        collection: Optional[str] = None,
        namespace: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        body: Dict[str, Any] = {
            "collectionName": collection or self.collection,
            "data": [vector],
            "limit": k,
            "outputFields": ["*"] if include_metadata else ["id"],
        }
        if self.db_name:
            body["dbName"] = self.db_name
        if filter and isinstance(filter.get("expr"), str):
            body["filter"] = filter["expr"]
        res = self._request("POST", "/v2/vectordb/entities/search", body)
        self._check_code(res, "/v2/vectordb/entities/search")
        hits: List[Dict[str, Any]] = []
        for item in res.get("data") or []:
            meta = {k2: v2 for k2, v2 in item.items() if k2 not in ("id", "distance", "vector")}
            hit: Dict[str, Any] = {"id": item.get("id", ""), "distance": float(item.get("distance", 0.0))}
            if meta:
                hit["metadata"] = meta
            if isinstance(item.get("vector"), list):
                hit["vector"] = item["vector"]
            hits.append(hit)
        return hits

    def delete(self, ids: List[Union[str, int]], collection: Optional[str] = None, namespace: Optional[str] = None) -> Dict[str, int]:
        if not ids:
            return {"deleted": 0}
        quoted = [str(i) if isinstance(i, int) and not isinstance(i, bool) else json.dumps(str(i)) for i in ids]
        body: Dict[str, Any] = {
            "collectionName": collection or self.collection,
            "filter": f"id in [{', '.join(quoted)}]",
        }
        if self.db_name:
            body["dbName"] = self.db_name
        res = self._request("POST", "/v2/vectordb/entities/delete", body)
        self._check_code(res, "/v2/vectordb/entities/delete")
        return {"deleted": len(ids)}
