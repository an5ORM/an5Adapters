"""Shared plumbing and factory for the vector database clients.

Each provider implementation lives in its own package; this module keeps the
base class, connection parsing and the factory, and re-exports the clients so
that existing 'from base.vector_providers import ...' imports keep working.
"""

import json
import re
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Dict, List, Optional, Union


class VectorProviderError(Exception):
    def __init__(
        self,
        provider: str,
        message: str,
        status: Optional[int] = None,
        body: Any = None,
    ):
        super().__init__(message)
        self.provider = provider
        self.status = status
        self.body = body


_PREFIXES = {
    "nbase": re.compile(r"^nbase:(?://)?", re.IGNORECASE),
    "qdrant": re.compile(r"^qdrant:(?://)?", re.IGNORECASE),
    "chroma": re.compile(r"^chroma:(?://)?", re.IGNORECASE),
    "pinecone": re.compile(r"^pinecone:(?://)?", re.IGNORECASE),
    "weaviate": re.compile(r"^weaviate:(?://)?", re.IGNORECASE),
    "milvus": re.compile(r"^milvus:(?://)?", re.IGNORECASE),
}


def detect_vector_provider(connection_string: str) -> Optional[str]:
    raw = (connection_string or "").strip()
    for name, pattern in _PREFIXES.items():
        if pattern.match(raw):
            return name
    return None


def is_vector_connection_string(connection_string: str) -> bool:
    return detect_vector_provider(connection_string) is not None


def _normalize_url(raw_url: str, default_scheme: str = "http", fallback_host: str = "localhost") -> str:
    trimmed = raw_url.strip().rstrip("/")
    if not trimmed:
        return f"{default_scheme}://{fallback_host}"
    if re.match(r"^[a-z]+://", trimmed, re.IGNORECASE):
        return trimmed
    return f"{default_scheme}://{trimmed}"


def _parse_generic_conn(
    provider: str,
    connection_string: str,
    default_scheme: str,
    fallback_host: str,
    path_key: str = "collection",
) -> Dict[str, Any]:
    raw = connection_string.strip()
    pattern = _PREFIXES[provider]
    if not pattern.match(raw):
        raise ValueError(f"Not a {provider} connection string: {raw}")

    stripped = pattern.sub("", raw, count=1)
    if "?" in stripped:
        without_prefix, query = stripped.split("?", 1)
    else:
        without_prefix, query = stripped, ""

    params = urllib.parse.parse_qs(query, keep_blank_values=False)

    def get_param(key: str) -> Optional[str]:
        vals = params.get(key)
        return vals[0] if vals else None

    raw_url = without_prefix.strip().rstrip("/")
    path_val = get_param(path_key)
    if raw_url and not re.match(r"^[a-z]+://", raw_url, re.IGNORECASE) and "/" in raw_url:
        host_part, tail = raw_url.split("/", 1)
        decoded_tail = urllib.parse.unquote(tail)
        if decoded_tail and not path_val:
            path_val = decoded_tail
        raw_url = host_part

    cfg: Dict[str, Any] = {
        "url": _normalize_url(raw_url, default_scheme, fallback_host),
    }
    if path_val:
        cfg[path_key] = path_val
    for k in ("apiKey", "token", "tenant", "database", "collectionId", "dbName", "idField", "modelField", "method", "collection", "namespace", "className"):
        v = get_param(k)
        if v is not None and k not in cfg:
            cfg[k] = v
    timeout = get_param("timeoutMs")
    if timeout is not None:
        cfg["timeout_ms"] = int(timeout)
    return cfg


def _similarity_to_distance(score: float, metric: str = "cosine") -> float:
    if metric == "euclidean":
        return float(score)
    if metric == "dot":
        return -float(score)
    return 1.0 - float(score)


class VectorStoreProvider:
    provider: str = ""
    endpoint: str = ""
    id_field: str = "an5Id"
    model_field: str = "an5Model"

    def __init__(
        self,
        url: str,
        token: Optional[str] = None,
        api_key: Optional[str] = None,
        timeout_ms: int = 30_000,
        id_field: str = "an5Id",
        model_field: str = "an5Model",
        requester: Optional[Callable[[str, str, Dict[str, str], Optional[Any], float], Any]] = None,
    ):
        self.endpoint = url.rstrip("/")
        self.token = token or api_key
        self.timeout_s = max(timeout_ms / 1000.0, 0.1)
        self.id_field = id_field
        self.model_field = model_field
        self._requester = requester

    def _default_headers(self) -> Dict[str, str]:
        return {}

    def _request(self, method: str, path: str, body: Optional[Any] = None) -> Any:
        headers = {"Content-Type": "application/json", **self._default_headers()}
        if self._requester is not None:
            return self._requester(method, f"{self.endpoint}{path}", headers, body, self.timeout_s)

        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(f"{self.endpoint}{path}", data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout_s) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw) if raw else {}
            except Exception:
                parsed = raw
            raise VectorProviderError(
                self.provider,
                f"{self.provider} request {path} failed: HTTP {err.code}",
                status=err.code,
                body=parsed,
            ) from err
        except Exception as err:
            raise VectorProviderError(
                self.provider,
                f"Could not reach {self.provider} at {self.endpoint}: {err}",
            ) from err

    def health(self) -> Dict[str, Any]:
        raise NotImplementedError

    def list_vector_collections(self) -> List[str]:
        candidate = (
            getattr(self, "collection", None)
            or getattr(self, "class_name", None)
            or getattr(self, "namespace", None)
        )
        return [candidate.strip()] if isinstance(candidate, str) and candidate.strip() else []

    def upsert(
        self,
        vectors: List[Dict[str, Any]],
        collection: Optional[str] = None,
        namespace: Optional[str] = None,
    ) -> Dict[str, int]:
        raise NotImplementedError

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
        raise NotImplementedError

    def delete(
        self,
        ids: List[Union[str, int]],
        collection: Optional[str] = None,
        namespace: Optional[str] = None,
    ) -> Dict[str, int]:
        raise NotImplementedError
def create_vector_store(
    conn_or_provider: Union[str, VectorStoreProvider],
    requester: Optional[Callable[[str, str, Dict[str, str], Optional[Any], float], Any]] = None,
) -> VectorStoreProvider:
    from chroma.vector import ChromaVectorClient
    from milvus.vector import MilvusVectorClient
    from nbase.vector import NBaseVectorClient
    from pinecone.vector import PineconeVectorClient
    from qdrant.vector import QdrantVectorClient
    from weaviate.vector import WeaviateVectorClient
    if isinstance(conn_or_provider, VectorStoreProvider):
        return conn_or_provider

    provider = detect_vector_provider(conn_or_provider)
    if provider == "nbase":
        cfg = _parse_generic_conn("nbase", conn_or_provider, "http", "localhost:1307")
        return NBaseVectorClient(
            url=cfg["url"],
            token=cfg.get("token") or cfg.get("apiKey"),
            method=cfg.get("method"),
            collection=cfg.get("collection") or cfg.get("namespace"),
            timeout_ms=cfg.get("timeout_ms", 30_000),
            id_field=cfg.get("idField", "an5Id"),
            model_field=cfg.get("modelField", "an5Model"),
            requester=requester,
        )
    if provider == "qdrant":
        cfg = _parse_generic_conn("qdrant", conn_or_provider, "http", "localhost:6333", "collection")
        return QdrantVectorClient(
            url=cfg["url"],
            collection=cfg.get("collection", "an5"),
            api_key=cfg.get("apiKey") or cfg.get("token"),
            timeout_ms=cfg.get("timeout_ms", 30_000),
            id_field=cfg.get("idField", "an5Id"),
            model_field=cfg.get("modelField", "an5Model"),
            requester=requester,
        )
    if provider == "chroma":
        cfg = _parse_generic_conn("chroma", conn_or_provider, "http", "localhost:8000", "collection")
        return ChromaVectorClient(
            url=cfg["url"],
            collection=cfg.get("collection", "an5"),
            tenant=cfg.get("tenant", "default_tenant"),
            database=cfg.get("database", "default_database"),
            collection_id=cfg.get("collectionId"),
            token=cfg.get("token") or cfg.get("apiKey"),
            timeout_ms=cfg.get("timeout_ms", 30_000),
            id_field=cfg.get("idField", "an5Id"),
            model_field=cfg.get("modelField", "an5Model"),
            requester=requester,
        )
    if provider == "pinecone":
        cfg = _parse_generic_conn("pinecone", conn_or_provider, "https", "localhost", "namespace")
        return PineconeVectorClient(
            url=cfg["url"],
            namespace=cfg.get("namespace"),
            api_key=cfg.get("apiKey") or cfg.get("token"),
            timeout_ms=cfg.get("timeout_ms", 30_000),
            id_field=cfg.get("idField", "an5Id"),
            model_field=cfg.get("modelField", "an5Model"),
            requester=requester,
        )
    if provider == "weaviate":
        cfg = _parse_generic_conn("weaviate", conn_or_provider, "http", "localhost:8080", "className")
        return WeaviateVectorClient(
            url=cfg["url"],
            class_name=cfg.get("className") or cfg.get("collection") or "An5Vector",
            api_key=cfg.get("apiKey") or cfg.get("token"),
            timeout_ms=cfg.get("timeout_ms", 30_000),
            id_field=cfg.get("idField", "an5Id"),
            model_field=cfg.get("modelField", "an5Model"),
            requester=requester,
        )
    if provider == "milvus":
        cfg = _parse_generic_conn("milvus", conn_or_provider, "http", "localhost:19530", "collection")
        return MilvusVectorClient(
            url=cfg["url"],
            collection=cfg.get("collection", "an5"),
            db_name=cfg.get("dbName"),
            token=cfg.get("token") or cfg.get("apiKey"),
            timeout_ms=cfg.get("timeout_ms", 30_000),
            id_field=cfg.get("idField", "an5Id"),
            model_field=cfg.get("modelField", "an5Model"),
            requester=requester,
        )
    raise ValueError(f"Unsupported vector database connection string: {conn_or_provider}")


# ─── Compatibility facade ─────────────────────────────────────────────────────
# The provider implementations live in their own packages (nbase, qdrant,
# chroma, pinecone, weaviate, milvus). They are imported lazily so that a
# provider module can import this shared surface without a circular import.

_LAZY_EXPORTS = {
    "NBaseVectorClient": "nbase.vector",
    "hash_nbase_id": "nbase.vector",
    "to_nbase_id": "nbase.vector",
    "resolve_nbase_hit": "nbase.vector",
    "QdrantVectorClient": "qdrant.vector",
    "ChromaVectorClient": "chroma.vector",
    "PineconeVectorClient": "pinecone.vector",
    "WeaviateVectorClient": "weaviate.vector",
    "MilvusVectorClient": "milvus.vector",
}


def __getattr__(name: str) -> Any:
    target = _LAZY_EXPORTS.get(name)
    if target is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    import importlib

    return getattr(importlib.import_module(target), name)


__all__ = [
    "VectorProviderError",
    "VectorStoreProvider",
    "detect_vector_provider",
    "is_vector_connection_string",
    "create_vector_store",
    "NBaseVectorClient",
    "QdrantVectorClient",
    "ChromaVectorClient",
    "PineconeVectorClient",
    "WeaviateVectorClient",
    "MilvusVectorClient",
    "hash_nbase_id",
    "to_nbase_id",
    "resolve_nbase_hit",
]
