"""Pinecone vector database client."""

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

class PineconeVectorClient(VectorStoreProvider):
    provider = "pinecone"

    def __init__(self, url: str = "https://localhost", namespace: Optional[str] = None, **kwargs: Any):
        super().__init__(_normalize_url(url, "https", "localhost"), **kwargs)
        self.namespace = namespace

    def _default_headers(self) -> Dict[str, str]:
        return {"api-key": self.token} if self.token else {}

    def health(self) -> Dict[str, Any]:
        try:
            res = self._request("POST", "/describe_index_stats", {})
            return {"ok": True, "provider": self.provider, "endpoint": self.endpoint, **(res if isinstance(res, dict) else {})}
        except Exception as err:
            return {"ok": False, "provider": self.provider, "endpoint": self.endpoint, "error": str(err)}

    def list_vector_collections(self) -> List[str]:
        res = self._request("POST", "/describe_index_stats", {})
        ns_map = res.get("namespaces") if isinstance(res, dict) else None
        if not isinstance(ns_map, dict):
            return []
        return [str(k).strip() for k in ns_map.keys() if isinstance(k, str) and k.strip()]

    def upsert(self, vectors: List[Dict[str, Any]], collection: Optional[str] = None, namespace: Optional[str] = None) -> Dict[str, int]:
        if not vectors:
            return {"count": 0}
        ns = namespace or self.namespace
        payload: Dict[str, Any] = {
            "vectors": [
                {
                    "id": str(v["id"]),
                    "values": v["vector"],
                    **({"metadata": v["metadata"]} if v.get("metadata") is not None else {}),
                }
                for v in vectors
            ]
        }
        if ns:
            payload["namespace"] = ns
        res = self._request("POST", "/vectors/upsert", payload)
        return {"count": int(res.get("upsertedCount", len(vectors))) if isinstance(res, dict) else len(vectors)}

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
        ns = namespace or self.namespace
        payload: Dict[str, Any] = {
            "vector": vector,
            "topK": k,
            "includeMetadata": include_metadata,
            "includeValues": include_vectors,
        }
        if ns:
            payload["namespace"] = ns
        if filter is not None:
            payload["filter"] = filter
        res = self._request("POST", "/query", payload)
        return [
            {
                "id": m["id"],
                "distance": _similarity_to_distance(m.get("score", 0.0), distance_metric),
                **({"metadata": m["metadata"]} if m.get("metadata") is not None else {}),
                **({"vector": m["values"]} if m.get("values") is not None else {}),
            }
            for m in res.get("matches") or []
        ]

    def delete(self, ids: List[Union[str, int]], collection: Optional[str] = None, namespace: Optional[str] = None) -> Dict[str, int]:
        if not ids:
            return {"deleted": 0}
        ns = namespace or self.namespace
        payload: Dict[str, Any] = {"ids": [str(i) for i in ids]}
        if ns:
            payload["namespace"] = ns
        self._request("POST", "/vectors/delete", payload)
        return {"deleted": len(ids)}
