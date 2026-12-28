"""Weaviate vector database client."""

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

class WeaviateVectorClient(VectorStoreProvider):
    provider = "weaviate"

    def __init__(self, url: str = "http://localhost:8080", class_name: str = "An5Vector", **kwargs: Any):
        super().__init__(_normalize_url(url, "http", "localhost:8080"), **kwargs)
        self.class_name = class_name

    def _default_headers(self) -> Dict[str, str]:
        return {"Authorization": f"Bearer {self.token}"} if self.token else {}

    def health(self) -> Dict[str, Any]:
        try:
            self._request("GET", "/v1/.well-known/ready")
            return {"ok": True, "provider": self.provider, "endpoint": self.endpoint, "status": "ok"}
        except Exception as err:
            return {"ok": False, "provider": self.provider, "endpoint": self.endpoint, "error": str(err)}

    def list_vector_collections(self) -> List[str]:
        res = self._request("GET", "/v1/schema")
        classes = res.get("classes") if isinstance(res, dict) else None
        names: List[str] = []
        for item in classes or []:
            if isinstance(item, dict):
                name = item.get("class") or item.get("name") or ""
                if isinstance(name, str) and name.strip():
                    names.append(name.strip())
        return names

    def upsert(self, vectors: List[Dict[str, Any]], collection: Optional[str] = None, namespace: Optional[str] = None) -> Dict[str, int]:
        if not vectors:
            return {"count": 0}
        cls = collection or self.class_name
        objects = [
            {
                "class": cls,
                "id": str(v["id"]),
                "vector": v["vector"],
                "properties": v.get("metadata") or {},
            }
            for v in vectors
        ]
        self._request("POST", "/v1/batch/objects", {"objects": objects})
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
        cls = collection or self.class_name
        extra = ["id", "distance"] + (["vector"] if include_vectors else [])
        props = f"{self.id_field} {self.model_field} " if include_metadata else ""
        gql = f"{{ Get {{ {cls}(nearVector: {{ vector: {json.dumps(vector)} }}, limit: {k}) {{ {props}_additional {{ {' '.join(extra)} }} }} }} }}"
        res = self._request("POST", "/v1/graphql", {"query": gql})
        if res.get("errors"):
            raise VectorProviderError(self.provider, f"weaviate graphql error: {res['errors']}")
        items = ((res.get("data") or {}).get("Get") or {}).get(cls) or []
        hits: List[Dict[str, Any]] = []
        for item in items:
            add = item.get("_additional") or {}
            meta = {k2: v2 for k2, v2 in item.items() if k2 != "_additional"}
            hit: Dict[str, Any] = {"id": str(add.get("id", "")), "distance": float(add.get("distance", 0.0))}
            if meta:
                hit["metadata"] = meta
            if isinstance(add.get("vector"), list):
                hit["vector"] = add["vector"]
            hits.append(hit)
        return hits

    def delete(self, ids: List[Union[str, int]], collection: Optional[str] = None, namespace: Optional[str] = None) -> Dict[str, int]:
        if not ids:
            return {"deleted": 0}
        cls = urllib.parse.quote(collection or self.class_name, safe="")
        for vid in ids:
            self._request("DELETE", f"/v1/objects/{cls}/{urllib.parse.quote(str(vid), safe='')}")
        return {"deleted": len(ids)}
