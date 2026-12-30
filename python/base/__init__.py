from .dialects import DIALECT_MSSQL, DIALECT_MYSQL, DIALECT_POSTGRES, DIALECT_SQLITE, detect_dialect
from .metadata import (
    model_to_table,
    model_fields,
    relation_map,
    set_adapter_metadata,
    get_relations_for_model,
    get_model_to_table,
    get_fields_for_model,
    to_snake_case,
    get_field_map_for_model,
    resolve_field_name,
    resolve_relation_key,
)
from .sql import (
    An5DatabaseError,
    An5NotFoundError,
    _quote,
    _flatten_where_keys,
    _parse_where,
    _build_having,
    _build_order_by,
    _build_group_order_by,
    _resolve_table,
    _quote_table,
    describe_relation_direction,
    normalize_cursor_pagination,
    normalize_database_error,
    normalize_distinct_fields,
    normalize_omit_fields,
    normalize_transaction_options,
    prepare_raw_query,
    resolve_relation_keys,
)
from .vectors import (
    AN5_VECTOR_FUNCTIONS,
    SQLITE_VEC_FUNCTIONS,
    SqliteVectorSupport,
    decode_vector,
    encode_vector,
    is_vector_field,
    make_distance_function,
    needs_vector_encoding,
    normalize_max_distance,
    parse_vector,
    plan_sqlite_vector_strategies,
    read_sqlite_column_type,
    run_sqlite_vector_search,
    vector_distance,
)
from .vector_providers import (
    VectorProviderError,
    VectorStoreProvider,
    create_vector_store,
    detect_vector_provider,
    is_vector_connection_string,
)

# The provider implementations live in their own packages. They are imported
# lazily so that importing a provider package (which imports the shared surface
# above) never re-enters this package initialiser.
_VECTOR_EXPORTS = {
    "NBaseVectorClient": "nbase.vector",
    "QdrantVectorClient": "qdrant.vector",
    "ChromaVectorClient": "chroma.vector",
    "PineconeVectorClient": "pinecone.vector",
    "WeaviateVectorClient": "weaviate.vector",
    "MilvusVectorClient": "milvus.vector",
}


def __getattr__(name: str):
    target = _VECTOR_EXPORTS.get(name)
    if target is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    import importlib

    return getattr(importlib.import_module(target), name)
