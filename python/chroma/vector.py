"""Chroma vector database client."""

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

class ChromaVectorClient(VectorStoreProvider):
    provider = "chroma"

    def __init__(
        self,
        url: str = "http://localhost:8000",
        collection: str = "an5",
        tenant: str = "default_tenant",
        database: str = "default_database",
        collection_id: Optional[str] = None,
        **kwargs: Any,
    ):
        super().__init__(_normalize_url(url, "http", "localhost:8000"), **kwargs)
        self.collection = collection
        self.tenant = tenant
        self.database = database
        self._collection_ids: Dict[str, str] = {}
        if collection_id:
            self._collection_ids[collection] = collection_id

    def _default_headers(self) -> Dict[str, str]:
        return {"Authorization": f"Bearer {self.token}"} if self.token else {}

    def _base_path(self) -> str:
        t = urllib.parse.quote(self.tenant, safe="")
        d = urllib.parse.quote(self.database, safe="")
        return f"/api/v2/tenants/{t}/databases/{d}/collections"

    def _resolve_collection_id(self, name: str) -> str:
        if name in self._collection_ids:
            return self._collection_ids[name]
        try:
            col = self._request("GET", f"{self._base_path()}/{urllib.parse.quote(name, safe='')}")
            if isinstance(col, dict) and col.get("id"):
                self._collection_ids[name] = str(col["id"])
                return self._collection_ids[name]
        except Exception:
            pass
        created = self._request("POST", self._base_path(), {"name": name, "get_or_create": True})
        cid = str(created.get("id", name)) if isinstance(created, dict) else name
        self._collection_ids[name] = cid
        return cid

    def health(self) -> Dict[str, Any]:
        try:
            res = self._request("GET", "/api/v2/heartbeat")
            return {"ok": True, "provider": self.provider, "endpoint": self.endpoint, **(res if isinstance(res, dict) else {})}
        except Exception as err:
            return {"ok": False, "provider": self.provider, "endpoint": self.endpoint, "error": str(err)}

    def list_vector_collections(self) -> List[str]:
        res = self._request("GET", self._base_path())
        raw = res if isinstance(res, list) else (res.get("collections") if isinstance(res, dict) else []) or []
        names: List[str] = []
        for item in raw:
            if isinstance(item, str) and item.strip():
                names.append(item.strip())
            elif isinstance(item, dict) and isinstance(item.get("name"), str) and item["name"].strip():
                names.append(item["name"].strip())
        return names

    def upsert(self, vectors: List[Dict[str, Any]], collection: Optional[str] = None, namespace: Optional[str] = None) -> Dict[str, int]:
        if not vectors:
            return {"count": 0}
        cid = urllib.parse.quote(self._resolve_collection_id(collection or self.collection), safe="")
        self._request(
            "POST",
            f"{self._base_path()}/{cid}/upsert",
            {
                "ids": [str(v["id"]) for v in vectors],
                "embeddings": [v["vector"] for v in vectors],
                "metadatas": [v.get("metadata") or {} for v in vectors],
            },
        )
        return {"count": len(vectors)}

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
        cid = urllib.parse.quote(self._resolve_collection_id(collection or self.collection), safe="")
        include = ["distances"]
        if include_metadata:
            include.append("metadatas")
        if include_vectors:
            include.append("embeddings")
        payload: Dict[str, Any] = {"query_embeddings": [vector], "n_results": k, "include": include}
        if filter is not None:
            payload["where"] = filter
        res = self._request("POST", f"{self._base_path()}/{cid}/query", payload)
        ids = (res.get("ids") or [[]])[0]
        dists = (res.get("distances") or [[]])[0]
        metas = (res.get("metadatas") or [[]])[0]
        vecs = (res.get("embeddings") or [[]])[0]
        hits: List[Dict[str, Any]] = []
        for idx, vid in enumerate(ids):
            hit: Dict[str, Any] = {"id": vid, "distance": float(dists[idx]) if idx < len(dists) else 0.0}
            if idx < len(metas) and metas[idx] is not None:
                hit["metadata"] = metas[idx]
            if idx < len(vecs) and vecs[idx] is not None:
                hit["vector"] = vecs[idx]
            hits.append(hit)
        return hits

    def delete(self, ids: List[Union[str, int]], collection: Optional[str] = None, namespace: Optional[str] = None) -> Dict[str, int]:
        if not ids:
            return {"deleted": 0}
        cid = urllib.parse.quote(self._resolve_collection_id(collection or self.collection), safe="")
        self._request("POST", f"{self._base_path()}/{cid}/delete", {"ids": [str(i) for i in ids]})
        return {"deleted": len(ids)}
