"""NBase vector database client."""

import json
import re
import urllib.parse
import urllib.request
from typing import Any, Callable, Dict, List, Optional, Union

from base.vector_providers import (
    VectorProviderError,
    VectorStoreProvider,
    _normalize_url,
    _similarity_to_distance,
)

# ─── NBase uint64 id mapping ───────────────────────────────────────────────────

_NBASE_FNV_OFFSET = 0xCBF29CE484222325
_NBASE_FNV_PRIME = 0x100000001B3
_NBASE_UINT64_MAX = 0xFFFFFFFFFFFFFFFF
_NBASE_INT63_MAX = 0x7FFFFFFFFFFFFFFF
_DECIMAL_ID = re.compile(r"^\d{1,20}$")
_COLLECTION_NAME = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _normalize_collection_name(name: Optional[str]) -> Optional[str]:
    if name is None:
        return None
    cleaned = name.strip()
    if not cleaned or cleaned.lower() == "default":
        return None
    if not _COLLECTION_NAME.match(cleaned):
        raise ValueError("NBase collection name must match [A-Za-z0-9_-]{1,64}.")
    return cleaned


def hash_nbase_id(value: str) -> int:
    """FNV-1a 64-bit hash of the UTF-8 bytes of `value`, masked to 63 bits."""
    h = _NBASE_FNV_OFFSET
    for byte in value.encode("utf-8", errors="replace"):
        h ^= byte
        h = (h * _NBASE_FNV_PRIME) & _NBASE_UINT64_MAX
    return h & _NBASE_INT63_MAX


def to_nbase_id(value: Union[str, int]) -> str:
    """Maps an AN5 id onto the `uint64` id space NBase requires."""
    if isinstance(value, bool):
        raise ValueError(f"NBase vector ids must be non-negative integers, got {value!r}")
    if isinstance(value, int):
        if value < 0:
            raise ValueError(f"NBase vector ids must be non-negative integers, got {value}")
        return str(value)
    text = str(value)
    if _DECIMAL_ID.match(text) and int(text) <= _NBASE_UINT64_MAX:
        return str(int(text))
    return str(hash_nbase_id(text))


def resolve_nbase_hit(
    hit: Dict[str, Any],
    id_field: str = "an5Id",
    model_field: str = "an5Model",
) -> Optional[tuple]:
    """Recovers the `{id, model}` pair a search hit belongs to.

    Returns None when the wire id is a bare uint64 with no AN5 metadata: there
    is no relational row behind such a hit.
    """
    metadata = hit.get("metadata") or {}
    raw_id = metadata.get(id_field)
    if raw_id is not None and raw_id != "":
        model = metadata.get(model_field)
        return (str(raw_id), "" if model is None or model == "" else str(model))
    wire = str(hit.get("id", ""))
    if _DECIMAL_ID.match(wire):
        return None
    if ":" in wire:
        model, raw_id = wire.split(":", 1)
        return (raw_id, model)
    return (wire, "")


class NBaseVectorClient(VectorStoreProvider):
    provider = "nbase"

    def __init__(
        self,
        url: str = "http://localhost:1307",
        method: Optional[str] = None,
        collection: Optional[str] = None,
        **kwargs: Any,
    ):
        super().__init__(_normalize_url(url, "http", "localhost:1307"), **kwargs)
        self.method = method
        self.collection = _normalize_collection_name(collection)

    def _default_headers(self) -> Dict[str, str]:
        return {"Authorization": f"Bearer {self.token}"} if self.token else {}

    def _scoped_path(
        self,
        path: str,
        collection: Optional[str] = None,
        namespace: Optional[str] = None,
    ) -> str:
        col = _normalize_collection_name(collection if collection is not None else namespace)
        if col is None:
            col = self.collection
        if col and path.startswith("/api/") and not path.startswith("/api/collections"):
            return f"/api/collections/{urllib.parse.quote(col, safe='')}{path[4:]}"
        return path

    def health(self) -> Dict[str, Any]:
        try:
            res = self._request("GET", "/health")
            return {"ok": res.get("status") == "ok", "provider": self.provider, "endpoint": self.endpoint, **res}
        except VectorProviderError as err:
            # A reachable but unhealthy server answers 503; that is not the
            # same as an unreachable one, so keep the reason it reported.
            if err.status == 503 and isinstance(err.body, dict):
                reason = err.body.get("error", err.body)
                return {"ok": False, "provider": self.provider, "endpoint": self.endpoint,
                        "status": "error", "error": reason}
            return {"ok": False, "provider": self.provider, "endpoint": self.endpoint, "error": str(err)}
        except Exception as err:
            return {"ok": False, "provider": self.provider, "endpoint": self.endpoint, "error": str(err)}

    def upsert(self, vectors: List[Dict[str, Any]], collection: Optional[str] = None, namespace: Optional[str] = None) -> Dict[str, int]:
        if not vectors:
            return {"count": 0, "ids": []}
        payload = [
            {
                "id": to_nbase_id(v["id"]),
                "vector": v["vector"],
                **({"metadata": v["metadata"]} if v.get("metadata") is not None else {}),
                **({"text": v["text"]} if "text" in v else {}),
            }
            for v in vectors
        ]
        # nbase requires an array of vectors, even for a single vector.
        path = self._scoped_path("/api/vectors", collection=collection, namespace=namespace)
        res = self._request("POST", path, {"vectors": payload})
        return {
            "count": int(res.get("added", res.get("count", len(vectors)))),
            "ids": [p["id"] for p in payload],
        }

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
        # nbase 1.x reads `query`/`metric`/`mode`; the old `vector`,
        # `distanceMetric` and `method` keys were silently ignored.
        payload: Dict[str, Any] = {
            "query": vector,
            "k": k,
            "metric": distance_metric if distance_metric in ("cosine", "euclidean", "dot") else "cosine",
            "includeMetadata": include_metadata,
            "includeVectors": include_vectors,
        }
        if self.method:
            payload["mode"] = (
                self.method if self.method in ("auto", "exact", "hnsw")
                else "auto" if self.method == "clustered" else self.method
            )
        if filter is not None:
            payload["filters"] = filter
        path = self._scoped_path("/api/search", collection=collection, namespace=namespace)
        res = self._request("POST", path, payload)
        hits: List[Dict[str, Any]] = []
        for h in res.get("results") or []:
            resolved = resolve_nbase_hit(h, self.id_field, self.model_field)
            if resolved is None:
                hit_id = h.get("id", "")
            else:
                row_id, model = resolved
                hit_id = f"{model}:{row_id}" if model else row_id
            hits.append({
                "id": hit_id,
                "distance": float(h.get("distance", 0.0)),
                **({"metadata": h["metadata"]} if "metadata" in h and h["metadata"] is not None else {}),
                **({"vector": h["vector"]} if "vector" in h and h["vector"] is not None else {}),
                **({"text": h["text"]} if "text" in h and h["text"] is not None else {}),
            })
        return hits

    def delete(self, ids: List[Union[str, int]], collection: Optional[str] = None, namespace: Optional[str] = None) -> Dict[str, int]:
        deleted = 0
        for vid in ids:
            wire_id = to_nbase_id(vid)
            path = self._scoped_path(f"/api/vectors/{urllib.parse.quote(wire_id, safe='')}", collection=collection, namespace=namespace)
            self._request("DELETE", path)
            deleted += 1
        return {"deleted": deleted}
