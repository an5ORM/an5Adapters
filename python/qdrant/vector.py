"""Qdrant vector database client."""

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

class QdrantVectorClient(VectorStoreProvider):
    provider = "qdrant"

    def __init__(self, url: str = "http://localhost:6333", collection: str = "an5", **kwargs: Any):
        super().__init__(_normalize_url(url, "http", "localhost:6333"), **kwargs)
        self.collection = collection

    def _default_headers(self) -> Dict[str, str]:
        return {"api-key": self.token} if self.token else {}

    def health(self) -> Dict[str, Any]:
        try:
            res = self._request("GET", "/healthz")
            return {"ok": True, "provider": self.provider, "endpoint": self.endpoint, **(res if isinstance(res, dict) else {})}
        except Exception as err:
            return {"ok": False, "provider": self.provider, "endpoint": self.endpoint, "error": str(err)}

    def list_vector_collections(self) -> List[str]:
        res = self._request("GET", "/collections")
        cols = (res.get("result") or {}).get("collections") if isinstance(res, dict) else None
        return [str(c.get("name", "")).strip() for c in (cols or []) if isinstance(c, dict) and str(c.get("name", "")).strip()]

    def upsert(self, vectors: List[Dict[str, Any]], collection: Optional[str] = None, namespace: Optional[str] = None) -> Dict[str, int]:
        if not vectors:
            return {"count": 0}
        col = urllib.parse.quote(collection or self.collection, safe="")
        points = [
            {
                "id": v["id"],
                "vector": v["vector"],
                **({"payload": v["metadata"]} if v.get("metadata") is not None else {}),
            }
            for v in vectors
        ]
        self._request("PUT", f"/collections/{col}/points?wait=true", {"points": points})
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
        col = urllib.parse.quote(collection or self.collection, safe="")
        payload: Dict[str, Any] = {
            "vector": vector,
            "limit": k,
            "with_payload": include_metadata,
            "with_vector": include_vectors,
        }
        if filter is not None:
            payload["filter"] = filter
        res = self._request("POST", f"/collections/{col}/points/search", payload)
        return [
            {
                "id": item["id"],
                "distance": _similarity_to_distance(item.get("score", 0.0), distance_metric),
                **({"metadata": item["payload"]} if item.get("payload") is not None else {}),
                **({"vector": item["vector"]} if item.get("vector") is not None else {}),
            }
            for item in res.get("result") or []
        ]

    def delete(self, ids: List[Union[str, int]], collection: Optional[str] = None, namespace: Optional[str] = None) -> Dict[str, int]:
        if not ids:
            return {"deleted": 0}
        col = urllib.parse.quote(collection or self.collection, safe="")
        self._request("POST", f"/collections/{col}/points/delete?wait=true", {"points": ids})
        return {"deleted": len(ids)}
