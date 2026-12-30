from __future__ import annotations

from dataclasses import fields as dc_fields, is_dataclass
import functools
import inspect
import json
import math
import re
import threading
import uuid
from typing import Any, Dict, Generic, List, Optional, Tuple, TypeVar
try:
    from .base import DIALECT_MSSQL, DIALECT_MYSQL, DIALECT_POSTGRES, DIALECT_SQLITE, An5NotFoundError, get_fields_for_model, _build_group_order_by, _build_having, _build_order_by, _flatten_where_keys, _parse_where, _quote, _quote_table, _resolve_table, describe_relation_direction, get_relations_for_model, normalize_cursor_pagination, normalize_distinct_fields, normalize_omit_fields, resolve_field_name, resolve_relation_key, resolve_relation_keys
    from .base.sql import _normalize_dataclass_dict, _sanitize_param_name, run_middleware_chain
    from .base.vectors import decode_vector, encode_vector, is_vector_field, needs_vector_encoding, normalize_max_distance, normalize_metric, run_sqlite_vector_search, vector_distance
    from .base.vector_providers import VectorProviderError
except ImportError:
    from base import DIALECT_MSSQL, DIALECT_MYSQL, DIALECT_POSTGRES, DIALECT_SQLITE, An5NotFoundError, get_fields_for_model, _build_group_order_by, _build_having, _build_order_by, _flatten_where_keys, _parse_where, _quote, _quote_table, _resolve_table, describe_relation_direction, get_relations_for_model, normalize_cursor_pagination, normalize_distinct_fields, normalize_omit_fields, resolve_field_name, resolve_relation_key, resolve_relation_keys
    from base.sql import _normalize_dataclass_dict, _sanitize_param_name, run_middleware_chain
    from base.vectors import decode_vector, encode_vector, is_vector_field, needs_vector_encoding, normalize_max_distance, normalize_metric, run_sqlite_vector_search, vector_distance
    from base.vector_providers import VectorProviderError

# ─── Select / Include helpers ────────────────────────────────────────────────────────

def _selected_fields(select: Any) -> List[str]:
    """Extract scalar column names from a select object (list or dict with truthy values)."""
    if not select:
        return []
    if isinstance(select, str):
        return [select] if select else []
    if isinstance(select, list):
        return [f for f in select if isinstance(f, str) and f]
    if isinstance(select, dict):
        return [str(k) for k, v in select.items() if v]
    return []


def _has_relation_select(select: Any, relations: Dict) -> bool:
    for key in _selected_fields(select):
        if key == "_count" or key in relations:
            return True
    return False


def _collect_include_keys(include: Any) -> List[str]:
    if not isinstance(include, dict):
        return []
    return [str(k) for k, v in include.items() if v]


def _project_fields(row: Dict, select: Any, extra_keys: Optional[List[str]] = None) -> Dict:
    """Keep only selected fields on a row (mirrors TypeScript projectFields)."""
    if not row or not select:
        return row
    projected = {}
    for key in _selected_fields(select):
        if key in row:
            projected[key] = row[key]
    if extra_keys:
        for extra in extra_keys:
            if extra in row and extra not in projected:
                projected[extra] = row[extra]
    if "_count" in row and "_count" not in projected:
        projected["_count"] = row["_count"]
    return projected


def _omit_fields(row: Dict, omitted_keys: List[str]) -> Dict:
    """Return a shallow copy of row with omitted scalar keys removed."""
    if not row or not omitted_keys:
        return row
    omitted_set = set(omitted_keys)
    return {k: v for k, v in row.items() if k not in omitted_set}


def _collect_include_join_keys(model_name: str, include: Any) -> set:
    keys = set()
    if not isinstance(include, dict):
        return keys
    model_relations = get_relations_for_model(model_name)
    for k, val in include.items():
        if not val:
            continue
        if k == "_count":
            selection = val.get("select", val) if isinstance(val, dict) else val
            if selection is True:
                rels = [rel for rel in model_relations.values() if rel.get("relationType") == "many"]
            elif isinstance(selection, dict):
                rels = []
                for rel_k, rel_spec in selection.items():
                    if not rel_spec:
                        continue
                    rk = resolve_relation_key(model_name, str(rel_k)) or str(rel_k)
                    if rk in model_relations:
                        rels.append(model_relations[rk])
            else:
                rels = []
            for rel in rels:
                _, parent_key = resolve_relation_keys(model_name, rel, for_include=True)
                if parent_key:
                    keys.add(parent_key)
            continue
        rk = resolve_relation_key(model_name, str(k)) or str(k)
        rel = model_relations.get(rk)
        if rel:
            _, parent_key = resolve_relation_keys(model_name, rel, for_include=True)
            if parent_key:
                keys.add(parent_key)
    return keys


def _to_list(value: Any) -> List:
    if value is None:
        return []
    if isinstance(value, list):
        return value
    if isinstance(value, tuple):
        return list(value)
    return [value]


def _is_find_args_dataclass(obj: Any) -> bool:
    if not is_dataclass(obj) or isinstance(obj, type):
        return False
    names = {f.name for f in dc_fields(obj)}
    return "where" in names and names.issubset({"where", "order_by", "cursor", "take", "skip", "distinct", "select", "omit", "include"})


def _is_create_many_args_dataclass(obj: Any) -> bool:
    if not is_dataclass(obj) or isinstance(obj, type):
        return False
    names = {f.name for f in dc_fields(obj)}
    return "data" in names and names.issubset({"data", "skip_duplicates", "include", "select", "omit"})


def _is_update_many_args_dataclass(obj: Any) -> bool:
    if not is_dataclass(obj) or isinstance(obj, type):
        return False
    names = {f.name for f in dc_fields(obj)}
    return "data" in names and "where" in names and names.issubset({"where", "data", "include", "select", "omit"})


def _is_group_by_args_dataclass(obj: Any) -> bool:
    if not is_dataclass(obj) or isinstance(obj, type):
        return False
    names = {f.name for f in dc_fields(obj)}
    return "by" in names and names.issubset(
        {"by", "where", "having", "order_by", "skip", "take", "_count", "_sum", "_avg", "_min", "_max"}
    )


def _resolve_select(model_name: str, select: Any) -> Any:
    if not select:
        return select
    if isinstance(select, str):
        if select == "_count":
            return select
        rel_key = resolve_relation_key(model_name, select)
        return rel_key if rel_key is not None else resolve_field_name(model_name, select, strict=True)
    if isinstance(select, list):
        resolved_list: List[Any] = []
        for item in select:
            if isinstance(item, str) and item:
                if item == "_count":
                    resolved_list.append(item)
                else:
                    rel_key = resolve_relation_key(model_name, item)
                    resolved_list.append(rel_key if rel_key is not None else resolve_field_name(model_name, item, strict=True))
            else:
                resolved_list.append(item)
        return resolved_list
    if isinstance(select, dict):
        resolved_dict: Dict[str, Any] = {}
        for k, v in select.items():
            key_str = str(k)
            if key_str == "_count":
                resolved_dict[key_str] = v
                continue
            rel_key = resolve_relation_key(model_name, key_str)
            if rel_key is not None:
                resolved_dict[rel_key] = v
            else:
                resolved_dict[resolve_field_name(model_name, key_str, strict=True)] = v
        return resolved_dict
    return select


def _resolve_include_entry(rel_model_name: str, val: Any) -> Any:
    if val is None or isinstance(val, bool):
        return val
    if getattr(val, "_an5_include", False):
        return {"include": _resolve_include(rel_model_name, val)}
    if is_dataclass(val) and not isinstance(val, type):
        out: Dict[str, Any] = {}
        for f in dc_fields(val):
            raw_v = getattr(val, f.name)
            if raw_v is None:
                continue
            if f.name == "include":
                out["include"] = _resolve_include(rel_model_name, raw_v)
            else:
                normalized = _normalize_dataclass_dict(raw_v) if is_dataclass(raw_v) and not isinstance(raw_v, type) else raw_v
                if is_dataclass(raw_v) and isinstance(normalized, dict) and not normalized:
                    continue
                out[f.name] = normalized
        return out
    if isinstance(val, dict):
        out = dict(val)
        if "include" in out and out["include"] is not None:
            out["include"] = _resolve_include(rel_model_name, out["include"])
        return out
    return val


def _resolve_include(model_name: str, include: Any) -> Any:
    if not include:
        return include
    if is_dataclass(include) and not isinstance(include, type):
        raw_items = [
            (f.name, getattr(include, f.name))
            for f in dc_fields(include)
            if getattr(include, f.name) is not None
        ]
    elif isinstance(include, dict):
        raw_items = list(include.items())
    else:
        return include
    model_relations = get_relations_for_model(model_name)
    resolved: Dict[str, Any] = {}
    for k, v in raw_items:
        key_str = str(k)
        if key_str == "_count":
            resolved[key_str] = v
            continue
        rel_key = resolve_relation_key(model_name, key_str)
        target_key = rel_key if rel_key is not None else key_str
        relation = model_relations.get(target_key)
        if relation and relation.get("modelName"):
            resolved[target_key] = _resolve_include_entry(relation["modelName"], v)
        else:
            resolved[target_key] = v
    return resolved


def _normalize_write_data(model_name: str, data: Any) -> Dict[str, Any]:
    if not data:
        return {}
    raw = _normalize_dataclass_dict(data) if is_dataclass(data) and not isinstance(data, type) else dict(data)
    out: Dict[str, Any] = {}
    for k, v in raw.items():
        rel_key = resolve_relation_key(model_name, k)
        if rel_key is not None:
            out[rel_key] = _normalize_dataclass_dict(v) if is_dataclass(v) and not isinstance(v, type) else v
        else:
            out[resolve_field_name(model_name, k, strict=True)] = v
    return out


def _join_key_token(value: Any) -> Optional[tuple]:
    if value is None:
        return None
    if isinstance(value, bool):
        return ("b", value)
    if isinstance(value, (int, float)):
        return ("n", value)
    if isinstance(value, (bytes, bytearray)):
        return ("s", bytes(value).decode("utf-8", errors="replace"))
    return ("v", str(value))


def _parse_include_bound(value: Any, field: str, rel_key: str) -> tuple[bool, int]:
    if value is None:
        return False, 0
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(f"include.{field} for relation '{rel_key}' must be a non-negative integer")
    return True, value


def _parse_count_targets(model_name: str, model_relations: Dict, count_spec: Any) -> List[tuple[str, Dict, Any]]:
    if not count_spec:
        return []
    if count_spec is True:
        return [
            (rk, rel, None)
            for rk, rel in sorted(model_relations.items())
            if rel.get("relationType") == "many"
        ]
    if is_dataclass(count_spec) and not isinstance(count_spec, type):
        count_spec = _normalize_dataclass_dict(count_spec)
    if not isinstance(count_spec, dict):
        raise ValueError(f"Invalid _count payload for model '{model_name}'")
    selection = count_spec["select"] if "select" in count_spec else count_spec
    if not selection:
        return []
    if not isinstance(selection, dict):
        raise ValueError(f"_count.select for model '{model_name}' must be a dict")
    targets: List[tuple[str, Dict, Any]] = []
    for raw_key, rel_spec in selection.items():
        if not rel_spec:
            continue
        canon_key = resolve_relation_key(model_name, str(raw_key)) or str(raw_key)
        relation = model_relations.get(canon_key)
        if not relation or relation.get("relationType") != "many":
            raise ValueError(f"Unknown or non-list relation '{raw_key}' in _count for model '{model_name}'")
        rel_where = None
        if isinstance(rel_spec, dict):
            unknown = [k for k in rel_spec if k != "where"]
            if unknown:
                raise ValueError(f"Unsupported option(s) in _count.{canon_key}: {', '.join(unknown)}")
            rel_where = rel_spec.get("where")
        elif rel_spec is not True:
            raise ValueError(f"Unsupported _count option for relation '{canon_key}'")
        targets.append((canon_key, relation, rel_where))
    return targets


def _resolve_includes(model_name: str, rows: List[Dict], include: Any, adapter: Any) -> None:
    """Eager-load relation rows and attach them onto each row (mirrors TypeScript resolveIncludes)."""
    if not rows or not include:
        return
    include = _resolve_include(model_name, include)
    if not isinstance(include, dict):
        return
    model_relations = get_relations_for_model(model_name)

    for key, value in include.items():
        if not value:
            continue

        if key == "_count":
            for row in rows:
                if "_count" not in row or row["_count"] is None:
                    row["_count"] = {}
            for rel_key, relation, count_where in _parse_count_targets(model_name, model_relations, value):
                match_key, join_key = resolve_relation_keys(model_name, relation)
                unique_keys: List[Any] = []
                seen_tokens = set()
                for row in rows:
                    rv = row.get(join_key)
                    tok = _join_key_token(rv)
                    if tok is not None and tok not in seen_tokens:
                        seen_tokens.add(tok)
                        unique_keys.append(rv)
                if unique_keys:
                    base_where: Dict[str, Any] = {match_key: {"in": unique_keys}}
                    if is_dataclass(count_where) and not isinstance(count_where, type):
                        count_where = _normalize_dataclass_dict(count_where)
                    if isinstance(count_where, dict) and count_where:
                        sub_where: Dict[str, Any] = {"AND": [base_where, count_where]}
                    else:
                        sub_where = base_where
                    rel_client = adapter.table(relation["modelName"])
                    related = rel_client.find_many(where=sub_where)
                    count_map: Dict[tuple, int] = {}
                    for r in related:
                        tok = _join_key_token(r.get(match_key))
                        if tok is not None:
                            count_map[tok] = count_map.get(tok, 0) + 1
                    for row in rows:
                        tok = _join_key_token(row.get(join_key))
                        row["_count"][rel_key] = count_map.get(tok, 0) if tok is not None else 0
                else:
                    for row in rows:
                        row["_count"][rel_key] = 0
            continue

        relation = model_relations.get(key)
        if not relation:
            continue

        is_many = relation.get("relationType") == "many"
        match_key, join_key = resolve_relation_keys(model_name, relation)
        normalized_value = _resolve_include_entry(relation["modelName"], value)
        sub_args = dict(normalized_value) if isinstance(normalized_value, dict) else {}
        has_take, take_val = _parse_include_bound(sub_args.get("take"), "take", key)
        _, skip_val = _parse_include_bound(sub_args.get("skip"), "skip", key)

        unique_keys: List[Any] = []
        seen_tokens = set()
        for row in rows:
            rv = row.get(join_key)
            tok = _join_key_token(rv)
            if tok is not None and tok not in seen_tokens:
                seen_tokens.add(tok)
                unique_keys.append(rv)

        if not unique_keys or (is_many and has_take and take_val == 0):
            for row in rows:
                row[key] = [] if is_many else None
            continue

        base_where = {match_key: {"in": unique_keys}}
        extra_where = sub_args.get("where")
        if extra_where:
            if is_dataclass(extra_where) and not isinstance(extra_where, type):
                extra_where = _normalize_dataclass_dict(extra_where)
            if isinstance(extra_where, dict) and extra_where:
                sub_where: Dict[str, Any] = {"AND": [base_where, extra_where]}
            else:
                sub_where = base_where
        else:
            sub_where = base_where

        rel_client = adapter.table(relation["modelName"])
        related = rel_client.find_many(
            where=sub_where,
            order_by=sub_args.get("orderBy") or sub_args.get("order_by"),
        )

        group_map: Dict[tuple, List[Dict]] = {}
        for r in related:
            tok = _join_key_token(r.get(match_key))
            if tok is not None:
                group_map.setdefault(tok, []).append(r)

        sliced_map: Dict[tuple, List[Dict]] = {}
        surviving: List[Dict] = []
        seen_ids = set()
        for tok, bucket in group_map.items():
            if is_many:
                end = skip_val + take_val if has_take else None
                picked = bucket[skip_val:end]
            else:
                picked = bucket[:1]
            sliced_map[tok] = picked
            for item in picked:
                obj_id = id(item)
                if obj_id not in seen_ids:
                    seen_ids.add(obj_id)
                    surviving.append(item)

        nested_include = sub_args.get("include")
        if nested_include and surviving:
            _resolve_includes(relation["modelName"], surviving, nested_include, adapter)

        nested_select_raw = sub_args.get("select")
        nested_select = _resolve_select(relation["modelName"], nested_select_raw) if nested_select_raw else None
        nested_omit_cols = normalize_omit_fields(sub_args.get("omit"), relation["modelName"], nested_select)
        if nested_select and surviving:
            child_rels = get_relations_for_model(relation["modelName"])
            if _has_relation_select(nested_select, child_rels):
                _resolve_includes(relation["modelName"], surviving, nested_select, adapter)

        preserve_keys = _collect_include_keys(_resolve_include(relation["modelName"], nested_include))
        projected_by_id: Dict[int, Dict] = {}
        if nested_select:
            for item in surviving:
                projected_by_id[id(item)] = _project_fields(item, nested_select, preserve_keys)
        elif nested_omit_cols:
            for item in surviving:
                projected_by_id[id(item)] = _omit_fields(item, nested_omit_cols)

        for row in rows:
            tok = _join_key_token(row.get(join_key))
            raw_matches = sliced_map.get(tok, []) if tok is not None else []
            if projected_by_id:
                final_matches = [projected_by_id[id(item)] for item in raw_matches]
            else:
                final_matches = raw_matches
            row[key] = final_matches if is_many else (final_matches[0] if final_matches else None)


def _split_relation_writes(model_name: str, data: Dict) -> (Dict, Dict):
    """Separate relation-write objects from scalar data using model metadata."""
    relations = get_relations_for_model(model_name)
    scalars = {}
    rel_writes = {}
    for k, v in data.items():
        if k in relations and isinstance(v, dict) and v is not None:
            rel_writes[k] = v
        else:
            scalars[k] = v
    return scalars, rel_writes

# ─── Table Client ───────────────────────────────────────────────────────────────────

def _selected_aggregate_fields(fields: Any) -> List[str]:
    if not fields:
        return []
    if isinstance(fields, str):
        return [fields]
    if isinstance(fields, list):
        return [f for f in fields if isinstance(f, str) and f]
    if isinstance(fields, dict):
        return [str(f) for f, enabled in fields.items() if enabled]
    return []


def _resolve_count_field_targets(count_spec: Any) -> Optional[List[str]]:
    """Extracts per-field `_count` targets when `_count` specifies fields (list, dict, or non-`_all` string)."""
    if not count_spec:
        return None
    if isinstance(count_spec, str):
        return None if count_spec == "_all" else [count_spec]
    if isinstance(count_spec, (list, dict)):
        return _selected_aggregate_fields(count_spec)
    return None


def _normalize_by_fields(by: Any) -> List[str]:
    if isinstance(by, str):
        return [by]
    if isinstance(by, list):
        return [f for f in by if isinstance(f, str) and f]
    return []


def _to_non_negative_int(value: Any, fallback: int = 0) -> int:
    try:
        n = int(value)
        return n if n >= 0 else fallback
    except Exception:
        return fallback


def _append_update_set(set_parts: List[str], values: List[Any], col: str, val: Any, dialect: str) -> None:
    quoted = _quote(col, dialect)
    # Only PostgreSQL uses `%s`; MSSQL and SQLite both use `?`. The condition is
    # written as "is it Postgres" rather than "is it MSSQL" so a new dialect cannot
    # fall into the `%s` branch by default — which once made SQLite generate SQL it
    # could not parse.
    placeholder = "%s" if dialect in (DIALECT_POSTGRES, DIALECT_MYSQL) else "?"
    if isinstance(val, dict):
        if "increment" in val:
            set_parts.append(f"{quoted} = {quoted} + {placeholder}")
            values.append(val["increment"])
            return
        if "decrement" in val:
            set_parts.append(f"{quoted} = {quoted} - {placeholder}")
            values.append(val["decrement"])
            return
        if "multiply" in val:
            set_parts.append(f"{quoted} = {quoted} * {placeholder}")
            values.append(val["multiply"])
            return
        if "divide" in val:
            set_parts.append(f"{quoted} = {quoted} / {placeholder}")
            values.append(val["divide"])
            return
        if "set" in val:
            set_parts.append(f"{quoted} = {placeholder}")
            values.append(val["set"])
            return

    set_parts.append(f"{quoted} = {placeholder}")
    values.append(val)


def _is_unsupported_native_vector_error(err: Exception, dialect: str) -> bool:
    """Return True only when native SQL vector search failed due to missing vector type/operator support."""
    msg = str(err).lower()
    if dialect == DIALECT_POSTGRES:
        return "vector" in msg or "operator does not exist" in msg
    if dialect == DIALECT_MSSQL:
        return any(
            token in msg
            for token in (
                "vector_distance",
                "syntax near",
                "not a recognized built-in function",
                "not a defined system type",
                "vector",
                "limit of 1998",
                "limit of 3996",
            )
        )
    return False


def _collect_where_columns(where: Any, model_name: str = "", out: Optional[set] = None, seen: Optional[set] = None) -> set:
    """Recursively collects canonical scalar field names referenced by a `where` filter."""
    if out is None:
        out = set()
    if seen is None:
        seen = set()
    if where is None:
        return out
    if is_dataclass(where) and not isinstance(where, type):
        where = _normalize_dataclass_dict(where)
    obj_id = id(where)
    if obj_id in seen:
        return out
    seen.add(obj_id)
    if isinstance(where, (list, tuple)):
        for item in where:
            _collect_where_columns(item, model_name=model_name, out=out, seen=seen)
        return out
    if isinstance(where, dict):
        clean_where = _flatten_where_keys(model_name, where) if model_name else where
        for key, value in clean_where.items():
            if key in ("AND", "OR", "NOT"):
                _collect_where_columns(value, model_name=model_name, out=out, seen=seen)
            elif model_name and resolve_relation_key(model_name, str(key)) is not None:
                continue
            else:
                resolved = resolve_field_name(model_name, str(key), strict=False) if model_name else str(key)
                out.add(str(resolved))
    return out


def _resolve_post_update_scalar(prev_value: Any, spec: Any) -> Tuple[bool, Any]:
    """Computes a scalar column's post-update value from a literal or atomic operator."""
    if isinstance(spec, dict):
        if "set" in spec:
            return True, spec["set"]
        if isinstance(prev_value, (int, float)) and not isinstance(prev_value, bool):
            for op, fn in (
                ("increment", lambda a, b: a + b),
                ("decrement", lambda a, b: a - b),
                ("multiply", lambda a, b: a * b),
            ):
                rhs = spec.get(op)
                if isinstance(rhs, (int, float)) and not isinstance(rhs, bool):
                    return True, fn(prev_value, rhs)
            rhs_div = spec.get("divide")
            if isinstance(rhs_div, (int, float)) and not isinstance(rhs_div, bool) and rhs_div != 0:
                return True, prev_value / rhs_div
        return False, None
    return True, spec


def _in_transaction(adapter: Any) -> bool:
    """Return True when the adapter has an active transaction (thread-local or legacy)."""
    get_txn = getattr(adapter, "_get_txn_conn", None)
    if callable(get_txn):
        return get_txn() is not None
    return getattr(adapter, "_txn_conn", None) is not None


T = TypeVar("T")


_AUTO_STRING_ID_TYPES = frozenset({
    "string",
    "str",
    "uuid",
    "uniqueidentifier",
    "nvarchar",
    "varchar",
    "char",
    "nchar",
    "text",
    "ntext",
})


def _is_duplicate_key_error(err: Exception, dialect: str) -> bool:
    """Match only unique/primary-key constraint violations for skip_duplicates."""
    if getattr(err, "code", None) == "P2002":
        return True
    msg = str(err).lower()
    if dialect == DIALECT_POSTGRES:
        code = getattr(err, "pgcode", None) or getattr(err, "sqlstate", None)
        if code == "23505":
            return True
        return "duplicate key value violates unique constraint" in msg
    if dialect == DIALECT_MYSQL:
        errno = getattr(err, "errno", None)
        if errno == 1062:
            return True
        args = getattr(err, "args", ())
        if args and args[0] == 1062:
            return True
        return "duplicate entry" in msg
    if dialect == DIALECT_SQLITE:
        errcode = getattr(err, "sqlite_errorcode", None)
        errname = getattr(err, "sqlite_errorname", None)
        if errcode in (1555, 2067) or errname in ("SQLITE_CONSTRAINT_PRIMARYKEY", "SQLITE_CONSTRAINT_UNIQUE"):
            return True
        return "unique constraint failed" in msg
    if dialect == DIALECT_MSSQL:
        return (
            "2601" in msg
            or "2627" in msg
            or "cannot insert duplicate key" in msg
            or "violation of primary key constraint" in msg
            or "violation of unique key constraint" in msg
        )
    return False


def _is_json_field(definition: Any) -> bool:
    """True when generated metadata describes a `JSON` or `JSONB` column."""
    if not isinstance(definition, dict):
        return False
    if definition.get("kind") == "json":
        return True
    sql = str(definition.get("sql") or definition.get("type") or "").strip().upper()
    return sql in ("JSON", "JSONB")


def _json_default(value: Any) -> Any:
    if hasattr(value, "isoformat"):
        return value.isoformat()
    raise TypeError(f"Object of type {type(value).__name__} is not JSON serializable")


def _encode_json_value(value: Any) -> Any:
    if value is None or isinstance(value, (str, bytes, bytearray, memoryview)):
        return value
    return json.dumps(value, default=_json_default)


_MW_ACTIVE = threading.local()


def _middleware_action(action: str):
    """Wrap public AdapterTableClient methods with adapter middlewares without re-entry on internal cross-calls."""
    def decorator(fn):
        sig = inspect.signature(fn)

        @functools.wraps(fn)
        def wrapper(self, *args, **kwargs):
            adapter_dict = getattr(self._adapter, "__dict__", {})
            middlewares = adapter_dict.get("_middlewares") or []
            if not middlewares or getattr(_MW_ACTIVE, "active", False):
                return fn(self, *args, **kwargs)

            bound = sig.bind(self, *args, **kwargs)
            bound.apply_defaults()
            initial_args = {k: v for k, v in bound.arguments.items() if k != "self"}

            def _terminal(final_args):
                prev = getattr(_MW_ACTIVE, "active", False)
                _MW_ACTIVE.active = True
                try:
                    return fn(self, **final_args)
                finally:
                    _MW_ACTIVE.active = prev

            return run_middleware_chain(middlewares, self._model, action, initial_args, _terminal)

        return wrapper

    return decorator


class AdapterTableClient(Generic[T]):
    """Typed table client.

    Bind a row type for ORM-standard autocomplete, e.g.
    ``AdapterTableClient[UserRow]`` where ``UserRow`` is the generated
    ``TypedDict`` describing the model's row shape (the runtime returns
    plain dicts). Unparameterized ``AdapterTableClient`` behaves as before.
    """
    def __init__(self, adapter: An5Adapter, model_name: str):
        self._adapter = adapter
        self._model = model_name
        self._dialect = adapter._dialect

    @property
    def _table(self) -> str:
        return _resolve_table(self._model)

    @property
    def _table_sql(self) -> str:
        return _quote_table(self._table, self._dialect)

    @property
    def _nolock(self) -> str:
        # `WITH (NOLOCK)` is an MSSQL table hint. PostgreSQL, MySQL, and SQLite
        # have no equivalent concept at all — leaving it in makes every generated
        # SELECT invalid SQL, failing on the first one.
        return "" if self._dialect in (DIALECT_POSTGRES, DIALECT_SQLITE, DIALECT_MYSQL) else " WITH (NOLOCK)"

    @property
    def _fields(self) -> List[Dict]:
        # Uses the metadata resolver instead of a plain lookup: the generated
        # client names tables in PascalCase while the metadata keys them in
        # camelCase, so a plain lookup yields an empty list and silently skips
        # `isId` (never generating the primary key).
        fields = get_fields_for_model(self._model)
        if isinstance(fields, dict):
            raise TypeError(
                "AN5 Python metadata is out of date. Regenerate with @an5/orm >= 1.0.4 "
                "so MODEL_FIELDS uses a list of field objects."
            )
        return fields or []

    @property
    def _vector_fields(self) -> List[str]:
        """The `VECTOR(n)` columns of this model, from the generated metadata."""
        return [f["name"] for f in self._fields if is_vector_field(f)]

    @property
    def _json_fields(self) -> List[str]:
        """The `JSON` / `JSONB` columns of this model, from the generated metadata."""
        return [
            f["name"]
            for f in self._fields
            if isinstance(f, dict) and not is_vector_field(f) and _is_json_field(f)
        ]

    def _encode_vector_fields(self, data: Dict, unwrap_set: bool = False) -> Dict:
        """Encodes `VECTOR(n)` and `JSON`/`JSONB` column values for SQL storage.

        - `VECTOR(n)` -> float32 BLOBs on SQLite, or JSON vector literals (`"[0.1, 0.2]"`)
          for PostgreSQL (`pgvector`) and MSSQL (`VECTOR(n)`).
        - `JSON`/`JSONB` -> JSON strings so dicts/lists/primitives bind cleanly across
          PostgreSQL (`psycopg2`), MySQL (`pymysql`), SQLite, and MSSQL without failing
          on unadapted dicts or PostgreSQL `ARRAY[...]` list binding.
        """
        if self._dialect not in (DIALECT_SQLITE, DIALECT_POSTGRES, DIALECT_MYSQL, DIALECT_MSSQL):
            return data
        vector_fields = (
            self._vector_fields
            if self._dialect in (DIALECT_SQLITE, DIALECT_POSTGRES, DIALECT_MSSQL)
            else []
        )
        json_fields = self._json_fields
        if not vector_fields and not json_fields:
            return data
        out = dict(data)
        for name in vector_fields:
            value = out.get(name)
            if needs_vector_encoding(value):
                parsed = [float(v) for v in value]
                if not parsed:
                    continue
                if any(math.isnan(v) or math.isinf(v) for v in parsed):
                    raise ValueError("Vector elements must be finite numbers")
                out[name] = encode_vector(parsed) if self._dialect == DIALECT_SQLITE else json.dumps(parsed)
        for name in json_fields:
            if name not in out:
                continue
            value = out[name]
            if unwrap_set and isinstance(value, dict) and set(value.keys()) == {"set"}:
                out[name] = {"set": _encode_json_value(value["set"])}
            else:
                out[name] = _encode_json_value(value)
        return out

    def _decode_vector_fields(self, rows: List[Dict]) -> List[Dict]:
        """Decodes `VECTOR(n)` arrays and `JSON`/`JSONB` strings after a read."""
        if self._dialect not in (DIALECT_SQLITE, DIALECT_POSTGRES, DIALECT_MYSQL, DIALECT_MSSQL) or not rows:
            return rows
        names = (
            self._vector_fields
            if self._dialect in (DIALECT_SQLITE, DIALECT_POSTGRES, DIALECT_MSSQL)
            else []
        )
        json_names = self._json_fields
        if not names and not json_names:
            return rows
        decoded = []
        for row in rows:
            changed = False
            out = dict(row)
            for name in names:
                if name in out:
                    values = decode_vector(out[name])
                    if values:
                        out[name] = values
                        changed = True
            for name in json_names:
                if name in out and isinstance(out[name], str):
                    trimmed = out[name].strip()
                    if trimmed:
                        try:
                            out[name] = json.loads(out[name])
                            changed = True
                        except Exception:
                            pass
            decoded.append(out if changed else row)
        return decoded

    def _pagination(self, take: Optional[int], skip: int, order_sql: str) -> str:
        final_skip = _to_non_negative_int(skip)
        if take is None and final_skip <= 0:
            return ""
        if self._dialect in (DIALECT_POSTGRES, DIALECT_SQLITE, DIALECT_MYSQL):
            if take is not None:
                return f" LIMIT {_to_non_negative_int(take)} OFFSET {final_skip}"
            if self._dialect == DIALECT_SQLITE:
                return f" LIMIT -1 OFFSET {final_skip}"
            if self._dialect == DIALECT_MYSQL:
                return f" LIMIT 18446744073709551615 OFFSET {final_skip}"
            return f" LIMIT ALL OFFSET {final_skip}"
        order_prefix = "" if order_sql else " ORDER BY (SELECT NULL)"
        if take is not None:
            return f"{order_prefix} OFFSET {final_skip} ROWS FETCH NEXT {_to_non_negative_int(take)} ROWS ONLY"
        return f"{order_prefix} OFFSET {final_skip} ROWS"

    def _primary_key(self) -> str:
        fields = get_fields_for_model(self._model)
        if isinstance(fields, list) and fields:
            id_field = next((f for f in fields if isinstance(f, dict) and f.get("isId")), None)
            if id_field and id_field.get("name"):
                return id_field["name"]
            if any(isinstance(f, dict) and f.get("name") == "id" for f in fields):
                return "id"
            first_name = fields[0].get("name") if isinstance(fields[0], dict) else None
            if first_name:
                return first_name
        elif isinstance(fields, dict) and fields and "id" not in fields:
            return next(iter(fields.keys()))
        return "id"

    def _resolve_agg_fields(self, fields: Any, allow_all: bool = False) -> Any:
        if not fields:
            return fields
        if isinstance(fields, str):
            if allow_all and fields == "_all":
                return fields
            return resolve_field_name(self._model, fields, strict=True)
        if isinstance(fields, list):
            return [
                f if (allow_all and f == "_all") else resolve_field_name(self._model, f, strict=True)
                if isinstance(f, str) and f else f
                for f in fields
            ]
        if isinstance(fields, dict):
            return {
                (str(k) if (allow_all and str(k) == "_all") else resolve_field_name(self._model, str(k), strict=True)): v
                for k, v in fields.items()
            }
        return fields

    @_middleware_action("find_many")
    def find_many(self, where=None, order_by=None, skip: int = 0, take: Optional[int] = None, select=None, include=None, distinct=None, omit=None, cursor=None) -> List[T]:
        if _is_find_args_dataclass(where):
            args = where
            where = args.where
            if order_by is None:
                order_by = getattr(args, "order_by", None)
            if cursor is None:
                cursor = getattr(args, "cursor", None)
            if skip == 0 and getattr(args, "skip", 0):
                skip = args.skip
            if take is None:
                take = getattr(args, "take", None)
            if select is None:
                select = getattr(args, "select", None)
            if include is None:
                include = getattr(args, "include", None)
            if distinct is None:
                distinct = getattr(args, "distinct", None)
            if omit is None:
                omit = getattr(args, "omit", None)

        distinct_cols = normalize_distinct_fields(distinct, self._model)
        select = _resolve_select(self._model, select)
        omitted_cols = normalize_omit_fields(omit, self._model, select)
        include = _resolve_include(self._model, include)
        cursor_meta = normalize_cursor_pagination(cursor, skip, take) if cursor is not None else None

        params: Dict = {}
        anchor_pred = ""
        if cursor_meta:
            anchor_pred = _parse_where(self._model, cursor, params, self._dialect, prefix="cur_")
            if not anchor_pred:
                raise ValueError("cursor must be a non-empty filter mapping or dataclass")

        where_sql = _parse_where(self._model, where, params, self._dialect)
        order_sql = _build_order_by(order_by, self._dialect, model_name=self._model)

        relations = get_relations_for_model(self._model)
        has_include = bool(include and isinstance(include, dict) and any(include.values()))
        col_expr = "*"
        if select and len(_selected_fields(select)) > 0 and not _has_relation_select(select, relations) and not has_include:
            col_expr = ", ".join(_quote(c, self._dialect) for c in _selected_fields(select))
        elif omitted_cols and self._fields:
            omitted_set = set(omitted_cols)
            join_keys = _collect_include_join_keys(self._model, include) if has_include else set()
            keep_cols = [
                f["name"]
                for f in self._fields
                if isinstance(f, dict) and f.get("name") and (f["name"] not in omitted_set or f["name"] in join_keys)
            ]
            if keep_cols:
                col_expr = ", ".join(_quote(c, self._dialect) for c in keep_cols)

        if cursor_meta and cursor_meta["has_take"] and cursor_meta["take"] == 0:
            return []

        if cursor_meta:
            effective_order_sql = order_sql
            if not effective_order_sql:
                default_col = self._primary_key()
                effective_order_sql = f"ORDER BY {_quote(default_col, self._dialect)} ASC"
            ord_col = _quote("__an5_c_ord", self._dialect)
            pos_col = _quote("__an5_c_pos", self._dialect)
            ord_alias = _quote("__an5_c_src", self._dialect)
            win_alias = _quote("__an5_c_win", self._dialect)

            cursor_source = f"{self._table_sql}{self._nolock}"
            cursor_source_where = f" WHERE {where_sql}" if where_sql else ""
            if distinct_cols:
                rn_col = _quote("__an5_rn", self._dialect)
                partition_by = ", ".join(_quote(c, self._dialect) for c in distinct_cols)
                distinct_inner = f"SELECT *, ROW_NUMBER() OVER (PARTITION BY {partition_by} {effective_order_sql}) AS {rn_col} FROM {self._table_sql}{self._nolock}{cursor_source_where}"
                distinct_alias = _quote("__an5_distinct", self._dialect)
                cursor_source = f"({distinct_inner}) AS {distinct_alias}"
                cursor_source_where = f" WHERE {rn_col} = 1"

            ordered_sub = f"SELECT *, ROW_NUMBER() OVER ({effective_order_sql}) AS {ord_col} FROM {cursor_source}{cursor_source_where}"
            windowed_sub = f"SELECT *, MIN(CASE WHEN {anchor_pred} THEN {ord_col} END) OVER () AS {pos_col} FROM ({ordered_sub}) AS {ord_alias}"
            skip_val = cursor_meta["skip"]
            if cursor_meta["is_backward"]:
                upper_expr = f"{pos_col} - {skip_val}" if skip_val > 0 else pos_col
                lower_offset = skip_val + cursor_meta["abs_take"] - 1
                lower_expr = f"{pos_col} - {lower_offset}" if lower_offset > 0 else pos_col
                range_sql = f"{ord_col} >= {lower_expr} AND {ord_col} <= {upper_expr}"
            elif cursor_meta["has_take"]:
                lower_expr = f"{pos_col} + {skip_val}" if skip_val > 0 else pos_col
                upper_offset = skip_val + cursor_meta["abs_take"]
                upper_expr = f"{pos_col} + {upper_offset}" if upper_offset > 0 else pos_col
                range_sql = f"{ord_col} >= {lower_expr} AND {ord_col} < {upper_expr}"
            else:
                lower_expr = f"{pos_col} + {skip_val}" if skip_val > 0 else pos_col
                range_sql = f"{ord_col} >= {lower_expr}"
            query = f"SELECT {col_expr} FROM ({windowed_sub}) AS {win_alias} WHERE {pos_col} IS NOT NULL AND {range_sql} ORDER BY {ord_col} ASC"
        elif distinct_cols:
            rn_col = _quote("__an5_rn", self._dialect)
            partition_by = ", ".join(_quote(c, self._dialect) for c in distinct_cols)
            window_order = f" {order_sql}" if order_sql else (" ORDER BY (SELECT NULL)" if self._dialect == DIALECT_MSSQL else "")
            inner_where = f" WHERE {where_sql}" if where_sql else ""
            inner = f"SELECT *, ROW_NUMBER() OVER (PARTITION BY {partition_by}{window_order}) AS {rn_col} FROM {self._table_sql}{self._nolock}{inner_where}"
            distinct_alias = _quote("__an5_distinct", self._dialect)
            query = f"SELECT {col_expr} FROM ({inner}) AS {distinct_alias} WHERE {rn_col} = 1"
            if order_sql:
                query += f" {order_sql}"
            query += self._pagination(take, skip, order_sql)
        else:
            query = f"SELECT {col_expr} FROM {self._table_sql}{self._nolock}"
            if where_sql:
                query += f" WHERE {where_sql}"
            if order_sql:
                query += f" {order_sql}"
            query += self._pagination(take, skip, order_sql)

        if not cursor_meta and take is not None and _to_non_negative_int(take) == 0:
            rows = []
        else:
            raw_rows = self._adapter.exec(query, list(params.values()))
            if distinct_cols or cursor_meta:
                internal_cols = {"__an5_rn", "__an5_c_ord", "__an5_c_pos"}
                raw_rows = [{k: v for k, v in r.items() if k not in internal_cols} for r in raw_rows]
            rows = self._decode_vector_fields(raw_rows)

        if include:
            _resolve_includes(self._model, rows, include, self._adapter)
        if select:
            if _has_relation_select(select, relations):
                _resolve_includes(self._model, rows, select, self._adapter)
            rows = [_project_fields(r, select, _collect_include_keys(include)) for r in rows]
        elif omitted_cols:
            rows = [_omit_fields(r, omitted_cols) for r in rows]
        return rows

    @_middleware_action("find_first")
    def find_first(self, where=None, order_by=None, select=None, include=None, distinct=None, omit=None, cursor=None, skip: int = 0) -> Optional[T]:
        if _is_find_args_dataclass(where):
            args = where
            where = args.where
            if order_by is None:
                order_by = getattr(args, "order_by", None)
            if cursor is None:
                cursor = getattr(args, "cursor", None)
            if skip == 0 and getattr(args, "skip", 0):
                skip = args.skip
            if select is None:
                select = getattr(args, "select", None)
            if include is None:
                include = getattr(args, "include", None)
            if distinct is None:
                distinct = getattr(args, "distinct", None)
            if omit is None:
                omit = getattr(args, "omit", None)
        rows = self.find_many(where=where, order_by=order_by, skip=skip, take=1, select=select, include=include, distinct=distinct, omit=omit, cursor=cursor)
        return rows[0] if rows else None

    @_middleware_action("find_first_or_throw")
    def find_first_or_throw(self, where=None, order_by=None, select=None, include=None, distinct=None, omit=None, cursor=None, skip: int = 0) -> T:
        row = self.find_first(where=where, order_by=order_by, select=select, include=include, distinct=distinct, omit=omit, cursor=cursor, skip=skip)
        if row is None:
            raise An5NotFoundError(model_name=self._model)
        return row

    @_middleware_action("find_unique")
    def find_unique(self, where: Any, select=None, include=None, omit=None) -> Optional[T]:
        return self.find_first(where=where, select=select, include=include, omit=omit)

    @_middleware_action("find_unique_or_throw")
    def find_unique_or_throw(self, where: Any, select=None, include=None, omit=None) -> T:
        row = self.find_unique(where=where, select=select, include=include, omit=omit)
        if row is None:
            raise An5NotFoundError(model_name=self._model)
        return row

    @_middleware_action("count")
    def count(self, where=None) -> int:
        params: Dict = {}
        where_sql = _parse_where(self._model, where, params, self._dialect)
        query = f"SELECT COUNT(*) AS {_quote('cnt', self._dialect)} FROM {self._table_sql}{self._nolock}"
        if where_sql:
            query += f" WHERE {where_sql}"
        rows = self._adapter.exec(query, list(params.values()))
        return int(rows[0]["cnt"]) if rows else 0

    def _resolve_id_field(self) -> Optional[Dict[str, Any]]:
        fields = [f for f in self._fields if isinstance(f, dict) and f.get("name")]
        explicit = next((f for f in fields if f.get("isId")), None)
        if explicit is not None:
            return explicit
        exact_id = next((f for f in fields if f["name"] == "id"), None)
        if exact_id is not None:
            return exact_id
        lower_id = next((f for f in fields if f["name"].lower() == "id"), None)
        if lower_id is not None:
            return lower_id
        return next(
            (f for f in fields if f["name"].endswith("_id") or f["name"].endswith("Id")),
            None,
        )

    @staticmethod
    def _is_string_id_field(id_field: Dict[str, Any]) -> bool:
        raw_type = str(
            id_field.get("type")
            or id_field.get("ts")
            or id_field.get("py")
            or id_field.get("sql")
            or ""
        ).strip().lower()
        if not raw_type:
            return False
        if raw_type.startswith("optional[") and raw_type.endswith("]"):
            raw_type = raw_type[len("optional["):-1].strip()
        base = re.sub(r"\(.*\)$", "", raw_type.rstrip("?").strip()).strip()
        return base in _AUTO_STRING_ID_TYPES

    @_middleware_action("create")
    def create(self, data: Any, include=None, select=None, omit=None) -> T:
        select = _resolve_select(self._model, select)
        omitted_cols = normalize_omit_fields(omit, self._model, select)
        include = _resolve_include(self._model, include)
        id_field = self._resolve_id_field()
        id_name = id_field["name"] if id_field else None
        data = _normalize_write_data(self._model, data)
        if id_field and id_name and self._is_string_id_field(id_field) and not data.get(id_name):
            data = {**data, id_name: str(uuid.uuid4())}
        has_explicit_or_generated_id = bool(id_name and data.get(id_name) is not None)

        data, relation_writes = _split_relation_writes(self._model, data)
        if relation_writes:
            self._prepare_parent_fk_relation_writes(relation_writes, data, None, is_update=False)
        data = self._encode_vector_fields(data, unwrap_set=True)

        cols = [k for k, v in data.items() if v is not None]
        values = [data[c] for c in cols]
        ph = "%s" if self._dialect in (DIALECT_POSTGRES, DIALECT_MYSQL) else "?"
        placeholders = ", ".join([ph] * len(cols))
        col_list = ", ".join(_quote(c, self._dialect) for c in cols)
        if cols:
            base_insert_sql = f"INSERT INTO {self._table_sql} ({col_list}) VALUES ({placeholders})"
        elif self._dialect == DIALECT_MYSQL:
            base_insert_sql = f"INSERT INTO {self._table_sql} () VALUES ()"
        else:
            base_insert_sql = f"INSERT INTO {self._table_sql} DEFAULT VALUES"

        created = None
        if has_explicit_or_generated_id:
            self._adapter.execute(base_insert_sql, values)
            created = self.find_first(where={id_name: data[id_name]}) or data
        else:
            if self._dialect in (DIALECT_POSTGRES, DIALECT_SQLITE):
                rows = self._decode_vector_fields(self._adapter.exec(f"{base_insert_sql} RETURNING *", values))
                created = rows[0] if rows else None
            elif self._dialect == DIALECT_MSSQL:
                mssql_insert = (
                    f"INSERT INTO {self._table_sql} ({col_list}) OUTPUT INSERTED.* VALUES ({placeholders})"
                    if cols
                    else f"INSERT INTO {self._table_sql} OUTPUT INSERTED.* DEFAULT VALUES"
                )
                try:
                    rows = self._decode_vector_fields(self._adapter.exec(mssql_insert, values))
                    created = rows[0] if rows else None
                except Exception as err:
                    if "output clause without an into clause" not in str(err).lower():
                        raise
                    self._adapter.execute(base_insert_sql, values)
            elif self._dialect == DIALECT_MYSQL:
                if hasattr(self._adapter, "_execute_insert"):
                    last_id = self._adapter._execute_insert(base_insert_sql, values)
                else:
                    self._adapter.execute(base_insert_sql, values)
                    last_id = None
                if id_name and last_id is not None and last_id != 0:
                    created = self.find_first(where={id_name: last_id})
            else:
                self._adapter.execute(base_insert_sql, values)

            if created is None:
                json_names = set(self._json_fields)
                fallback_where = {
                    c: data[c]
                    for c in cols
                    if c not in json_names and not isinstance(data[c], (bytes, bytearray, memoryview))
                }
                order_by = {id_name: "desc"} if id_name else None
                created = self.find_first(where=fallback_where or None, order_by=order_by) or data

        # Handle nested relation writes
        if relation_writes:
            self._apply_nested_relation_writes(created, relation_writes, is_update=False)

        return self._finalize_rows([created], select=select, include=include, omitted_cols=omitted_cols)[0]

    def _finalize_rows(
        self,
        rows: List[Dict],
        select=None,
        include=None,
        omitted_cols: Optional[List[str]] = None,
    ) -> List[T]:
        if not rows:
            return []
        relations = get_relations_for_model(self._model)
        if include:
            _resolve_includes(self._model, rows, include, self._adapter)
        if select:
            if _has_relation_select(select, relations):
                _resolve_includes(self._model, rows, select, self._adapter)
            preserve_keys = _collect_include_keys(include)
            return [_project_fields(r, select, preserve_keys) for r in rows]
        if omitted_cols:
            return [_omit_fields(r, omitted_cols) for r in rows]
        return rows

    def _prepare_create_many_batch(self, data: List[Any]) -> Tuple[bool, List[Dict[str, Any]], List[str], bool]:
        id_field = self._resolve_id_field()
        id_name = id_field["name"] if id_field else None
        generates_id = bool(id_field and id_name and self._is_string_id_field(id_field))

        has_relation_writes = False
        prepared: List[Dict[str, Any]] = []
        for raw_row in data:
            norm = _normalize_write_data(self._model, raw_row)
            row_data, rel_writes = _split_relation_writes(self._model, norm)
            if rel_writes:
                has_relation_writes = True
            elif generates_id and id_name and not row_data.get(id_name):
                row_data = {**row_data, id_name: str(uuid.uuid4())}
            prepared.append(row_data)

        if not prepared:
            return has_relation_writes, [], [], False

        first_cols = [k for k, v in prepared[0].items() if v is not None]
        first_col_set = set(first_cols)
        same_columns = all(
            len([k for k, v in r.items() if v is not None]) == len(first_cols)
            and all(k in first_col_set for k, v in r.items() if v is not None)
            for r in prepared
        )
        return has_relation_writes, prepared, first_cols, same_columns

    @staticmethod
    def _scope_relation_where(fk_key: str, fk_value: Any, sub_where: Any) -> Dict[str, Any]:
        base_where: Dict[str, Any] = {fk_key: fk_value}
        if isinstance(sub_where, dict) and sub_where:
            return {"AND": [base_where, sub_where]}
        return base_where

    def _prepare_parent_fk_relation_writes(
        self,
        relation_writes: Dict[str, Any],
        scalar_data: Dict[str, Any],
        existing_parent: Optional[Dict[str, Any]],
        is_update: bool,
    ) -> List[Tuple[Any, Dict[str, Any]]]:
        relations = get_relations_for_model(self._model)
        pending_deletes: List[Tuple[Any, Dict[str, Any]]] = []

        for rel_key, rel_write in relation_writes.items():
            relation = relations.get(rel_key)
            if not relation or not isinstance(rel_write, dict):
                continue
            child_holds_fk, child_key, parent_key = describe_relation_direction(self._model, relation)
            if child_holds_fk:
                continue

            rel_client = self._adapter.table(relation["modelName"])

            if rel_write.get("create") is not None:
                created = rel_client.create(data=rel_write["create"])
                if isinstance(created, dict) and created.get(child_key) is not None:
                    scalar_data[parent_key] = created[child_key]
                continue

            if rel_write.get("connect") is not None:
                target = rel_client.find_first(where=rel_write["connect"])
                if target is None:
                    raise An5NotFoundError(model_name=relation["modelName"])
                scalar_data[parent_key] = target.get(child_key)
                continue

            coc = rel_write.get("connectOrCreate", rel_write.get("connect_or_create"))
            if isinstance(coc, dict):
                where_obj = coc.get("where")
                existing = rel_client.find_first(where=where_obj) if isinstance(where_obj, dict) and where_obj else None
                if existing is not None:
                    scalar_data[parent_key] = existing.get(child_key)
                else:
                    created = rel_client.create(data=coc.get("create") or {})
                    if isinstance(created, dict) and created.get(child_key) is not None:
                        scalar_data[parent_key] = created[child_key]
                continue

            if not is_update:
                continue

            if "set" in rel_write:
                set_val = rel_write["set"]
                if set_val is None:
                    scalar_data[parent_key] = None
                elif isinstance(set_val, dict):
                    target = rel_client.find_first(where=set_val)
                    if target is None:
                        raise An5NotFoundError(model_name=relation["modelName"])
                    scalar_data[parent_key] = target.get(child_key)

            disc_val = rel_write.get("disconnect")
            if disc_val is True:
                scalar_data[parent_key] = None
            elif isinstance(disc_val, dict):
                fk_val = existing_parent.get(parent_key) if existing_parent else None
                if fk_val is not None:
                    matched = rel_client.find_first(where=self._scope_relation_where(child_key, fk_val, disc_val))
                    if matched is not None:
                        scalar_data[parent_key] = None

            del_val = rel_write.get("delete")
            if del_val is not None and del_val is not False:
                fk_val = existing_parent.get(parent_key) if existing_parent else None
                if fk_val is not None:
                    if del_val is True:
                        scalar_data[parent_key] = None
                        pending_deletes.append((rel_client, {child_key: fk_val}))
                    elif isinstance(del_val, dict):
                        del_where = self._scope_relation_where(child_key, fk_val, del_val)
                        if rel_client.find_first(where=del_where) is not None:
                            scalar_data[parent_key] = None
                            pending_deletes.append((rel_client, del_where))

        return pending_deletes

    def _apply_nested_relation_writes(
        self,
        parent_record: Dict[str, Any],
        relation_writes: Dict[str, Any],
        pending_deletes: Optional[List[Tuple[Any, Dict[str, Any]]]] = None,
        is_update: bool = False,
    ) -> None:
        relations = get_relations_for_model(self._model)
        for rel_client, del_where in pending_deletes or []:
            rel_client.delete_many(where=del_where)

        for rel_key, rel_write in relation_writes.items():
            relation = relations.get(rel_key)
            if not relation or not isinstance(rel_write, dict):
                continue

            child_holds_fk, child_key, parent_key = describe_relation_direction(self._model, relation)
            child_client = self._adapter.table(relation["modelName"])

            if not child_holds_fk:
                if not is_update:
                    continue
                linked_fk = parent_record.get(parent_key)
                id_field = self._resolve_id_field()
                id_col = id_field["name"] if id_field else ("id" if "id" in parent_record else parent_key)

                if rel_write.get("update") is not None:
                    if linked_fk is None:
                        raise An5NotFoundError(model_name=relation["modelName"])
                    upd_raw = rel_write["update"]
                    entry = upd_raw[0] if isinstance(upd_raw, list) and upd_raw else upd_raw
                    if isinstance(entry, dict) and isinstance(entry.get("data"), dict):
                        upd_data = entry["data"]
                        upd_where = self._scope_relation_where(child_key, linked_fk, entry.get("where"))
                    else:
                        upd_data = entry if isinstance(entry, dict) else {}
                        upd_where = {child_key: linked_fk}
                    updated_child = child_client.update(where=upd_where, data=upd_data)
                    if updated_child is None:
                        raise An5NotFoundError(model_name=relation["modelName"])

                if rel_write.get("upsert") is not None:
                    up_raw = rel_write["upsert"]
                    up = up_raw[0] if isinstance(up_raw, list) and up_raw else up_raw
                    target_where = (
                        self._scope_relation_where(child_key, linked_fk, up.get("where"))
                        if linked_fk is not None and isinstance(up, dict)
                        else None
                    )
                    existing_child = child_client.find_first(where=target_where) if target_where else None
                    if existing_child is not None and target_where:
                        child_client.update(where=target_where, data=(up.get("update") or {}) if isinstance(up, dict) else {})
                    else:
                        created_child = child_client.create(data=(up.get("create") or {}) if isinstance(up, dict) else {})
                        if isinstance(created_child, dict) and created_child.get(child_key) is not None and parent_record.get(id_col) is not None:
                            self.update(where={id_col: parent_record[id_col]}, data={parent_key: created_child[child_key]})
                            parent_record[parent_key] = created_child[child_key]
                continue

            parent_val = parent_record.get(parent_key)

            if "set" in rel_write and is_update:
                child_client.update_many(where={child_key: parent_val}, data={child_key: None})
                set_val = rel_write["set"]
                if set_val is not None:
                    for item in _to_list(set_val):
                        updated = child_client.update(where=item, data={child_key: parent_val})
                        if updated is None:
                            raise An5NotFoundError(model_name=relation["modelName"])

            if rel_write.get("create") is not None:
                for item in _to_list(rel_write["create"]):
                    item_dict = _normalize_dataclass_dict(item) if is_dataclass(item) and not isinstance(item, type) else dict(item)
                    child_client.create(data={**item_dict, child_key: parent_val})

            if rel_write.get("connect") is not None:
                for item in _to_list(rel_write["connect"]):
                    updated = child_client.update(where=item, data={child_key: parent_val})
                    if updated is None:
                        raise An5NotFoundError(model_name=relation["modelName"])

            coc = rel_write.get("connectOrCreate", rel_write.get("connect_or_create"))
            if coc is not None:
                for entry in _to_list(coc):
                    if not isinstance(entry, dict):
                        continue
                    where_obj = entry.get("where")
                    existing = child_client.find_first(where=where_obj) if isinstance(where_obj, dict) and where_obj else None
                    if existing is not None:
                        child_client.update(where=where_obj, data={child_key: parent_val})
                    else:
                        child_client.create(data={**(entry.get("create") or {}), child_key: parent_val})

            if not is_update:
                continue

            if rel_write.get("update") is not None:
                for u in _to_list(rel_write["update"]):
                    if isinstance(u, dict):
                        child_client.update(
                            where=self._scope_relation_where(child_key, parent_val, u.get("where")),
                            data=u.get("data") or {},
                        )

            upd_many = rel_write.get("updateMany", rel_write.get("update_many"))
            if upd_many is not None:
                for u in _to_list(upd_many):
                    if isinstance(u, dict):
                        child_client.update_many(
                            where=self._scope_relation_where(child_key, parent_val, u.get("where")),
                            data=u.get("data") or {},
                        )

            if rel_write.get("upsert") is not None:
                for up in _to_list(rel_write["upsert"]):
                    if not isinstance(up, dict):
                        continue
                    scoped_where = self._scope_relation_where(child_key, parent_val, up.get("where"))
                    if child_client.find_first(where=scoped_where) is not None:
                        child_client.update(where=scoped_where, data=up.get("update") or {})
                    else:
                        child_client.create(data={**(up.get("create") or {}), child_key: parent_val})

            disc_val = rel_write.get("disconnect")
            if disc_val is True:
                child_client.update_many(where={child_key: parent_val}, data={child_key: None})
            elif disc_val is not None and disc_val is not False:
                for disc in _to_list(disc_val):
                    child_client.update_many(
                        where=self._scope_relation_where(child_key, parent_val, disc),
                        data={child_key: None},
                    )

            del_val = rel_write.get("delete")
            if del_val is True:
                child_client.delete_many(where={child_key: parent_val})
            elif del_val is not None and del_val is not False:
                for del_item in _to_list(del_val):
                    child_client.delete_many(where=self._scope_relation_where(child_key, parent_val, del_item))

            del_many = rel_write.get("deleteMany", rel_write.get("delete_many"))
            if del_many is not None:
                for del_item in _to_list(del_many):
                    child_client.delete_many(where=self._scope_relation_where(child_key, parent_val, del_item))

    @_middleware_action("create_many")
    def create_many(self, data: Any, skip_duplicates: bool = False) -> Dict:
        if _is_create_many_args_dataclass(data):
            args = data
            data = args.data
            if not skip_duplicates:
                skip_duplicates = bool(getattr(args, "skip_duplicates", False))
        if not data:
            return {"count": 0}

        has_relation_writes, prepared, first_cols, same_columns = self._prepare_create_many_batch(data)
        if not prepared:
            return {"count": 0}

        # Batch homogeneous inserts (including PG/SQLite `ON CONFLICT DO NOTHING`
        # so skipped duplicates inside a PostgreSQL transaction never cause 25P02).
        supports_conflict = self._dialect in (DIALECT_POSTGRES, DIALECT_SQLITE)
        if not has_relation_writes and first_cols and same_columns and (not skip_duplicates or supports_conflict):
            max_batch_rows = max(1, min(1000, 900 // len(first_cols)))
            ph = "%s" if self._dialect in (DIALECT_POSTGRES, DIALECT_MYSQL) else "?"
            single_row_ph = "(" + ", ".join([ph] * len(first_cols)) + ")"
            col_list = ", ".join(_quote(c, self._dialect) for c in first_cols)
            conflict_clause = " ON CONFLICT DO NOTHING" if skip_duplicates else ""
            inserted = 0

            for offset in range(0, len(prepared), max_batch_rows):
                chunk = prepared[offset : offset + max_batch_rows]
                values: List[Any] = []
                for row in chunk:
                    encoded = self._encode_vector_fields(row)
                    for col in first_cols:
                        values.append(encoded[col])
                sql = (
                    f"INSERT INTO {self._table_sql} ({col_list}) VALUES "
                    + ", ".join([single_row_ph] * len(chunk))
                    + conflict_clause
                )
                affected = self._adapter.execute(sql, values)
                inserted += int(affected or 0) if skip_duplicates else len(chunk)
            return {"count": inserted}

        use_pg_savepoint = (
            self._dialect == DIALECT_POSTGRES
            and bool(skip_duplicates)
            and _in_transaction(self._adapter)
        )
        count = 0
        for raw_row, prepared_row in zip(data, prepared):
            target = raw_row if has_relation_writes else prepared_row
            if use_pg_savepoint:
                self._adapter.execute("SAVEPOINT an5_skip_dup")
                try:
                    self.create(target)
                    self._adapter.execute("RELEASE SAVEPOINT an5_skip_dup")
                    count += 1
                except Exception as err:
                    if not _is_duplicate_key_error(err, self._dialect):
                        try:
                            self._adapter.execute("ROLLBACK TO SAVEPOINT an5_skip_dup")
                        except Exception:
                            pass
                        raise
                    self._adapter.execute("ROLLBACK TO SAVEPOINT an5_skip_dup")
                    self._adapter.execute("RELEASE SAVEPOINT an5_skip_dup")
            else:
                try:
                    self.create(target)
                    count += 1
                except Exception as err:
                    if not skip_duplicates or not _is_duplicate_key_error(err, self._dialect):
                        raise
        return {"count": count}

    @_middleware_action("create_many_and_return")
    def create_many_and_return(
        self,
        data: Any,
        skip_duplicates: bool = False,
        include=None,
        select=None,
        omit=None,
    ) -> List[T]:
        if _is_create_many_args_dataclass(data):
            args = data
            data = args.data
            if not skip_duplicates:
                skip_duplicates = bool(getattr(args, "skip_duplicates", False))
            if include is None:
                include = getattr(args, "include", None)
            if select is None:
                select = getattr(args, "select", None)
            if omit is None:
                omit = getattr(args, "omit", None)

        select = _resolve_select(self._model, select)
        omitted_cols = normalize_omit_fields(omit, self._model, select)
        include = _resolve_include(self._model, include)
        if not data:
            return []

        has_relation_writes, prepared, first_cols, same_columns = self._prepare_create_many_batch(data)
        if not prepared:
            return []

        supports_batch_returning = (
            not has_relation_writes
            and bool(first_cols)
            and same_columns
            and (
                self._dialect in (DIALECT_POSTGRES, DIALECT_SQLITE)
                or (self._dialect == DIALECT_MSSQL and not skip_duplicates)
            )
        )

        created_rows: List[Dict[str, Any]] = []
        fallback_offset = 0

        if supports_batch_returning:
            max_batch_rows = max(1, min(1000, 900 // len(first_cols)))
            ph = "%s" if self._dialect == DIALECT_POSTGRES else "?"
            single_row_ph = "(" + ", ".join([ph] * len(first_cols)) + ")"
            col_list = ", ".join(_quote(c, self._dialect) for c in first_cols)
            output_prefix = " OUTPUT INSERTED.*" if self._dialect == DIALECT_MSSQL else ""
            returning_suffix = (
                (" ON CONFLICT DO NOTHING" if skip_duplicates else "") + " RETURNING *"
                if self._dialect in (DIALECT_POSTGRES, DIALECT_SQLITE)
                else ""
            )

            for offset in range(0, len(prepared), max_batch_rows):
                chunk = prepared[offset : offset + max_batch_rows]
                values: List[Any] = []
                for row in chunk:
                    encoded = self._encode_vector_fields(row)
                    for col in first_cols:
                        values.append(encoded[col])
                sql = (
                    f"INSERT INTO {self._table_sql} ({col_list}){output_prefix} VALUES "
                    + ", ".join([single_row_ph] * len(chunk))
                    + returning_suffix
                )
                try:
                    raw_rows = self._decode_vector_fields(self._adapter.exec(sql, values))
                    created_rows.extend(raw_rows)
                    fallback_offset = offset + len(chunk)
                except Exception as err:
                    if self._dialect == DIALECT_MSSQL and "output clause without an into clause" in str(err).lower():
                        fallback_offset = offset
                        break
                    raise

        if fallback_offset < len(prepared):
            use_pg_savepoint = (
                self._dialect == DIALECT_POSTGRES
                and bool(skip_duplicates)
                and _in_transaction(self._adapter)
            )
            for raw_row, prepared_row in zip(data[fallback_offset:], prepared[fallback_offset:]):
                target = raw_row if has_relation_writes else prepared_row
                if use_pg_savepoint:
                    self._adapter.execute("SAVEPOINT an5_skip_dup")
                    try:
                        created = self.create(target)
                        self._adapter.execute("RELEASE SAVEPOINT an5_skip_dup")
                        if created is not None:
                            created_rows.append(created)
                    except Exception as err:
                        if not _is_duplicate_key_error(err, self._dialect):
                            try:
                                self._adapter.execute("ROLLBACK TO SAVEPOINT an5_skip_dup")
                            except Exception:
                                pass
                            raise
                        self._adapter.execute("ROLLBACK TO SAVEPOINT an5_skip_dup")
                        self._adapter.execute("RELEASE SAVEPOINT an5_skip_dup")
                else:
                    try:
                        created = self.create(target)
                        if created is not None:
                            created_rows.append(created)
                    except Exception as err:
                        if not skip_duplicates or not _is_duplicate_key_error(err, self._dialect):
                            raise

        return self._finalize_rows(created_rows, select=select, include=include, omitted_cols=omitted_cols)

    @_middleware_action("update")
    def update(self, where: Any, data: Any, include=None, select=None, omit=None) -> Optional[T]:
        select = _resolve_select(self._model, select)
        omitted_cols = normalize_omit_fields(omit, self._model, select)
        include = _resolve_include(self._model, include)
        params: Dict = {}
        where_sql = _parse_where(self._model, where, params, self._dialect, "w_")
        if not where_sql:
            raise ValueError("update requires a non-empty where filter")
        data = _normalize_write_data(self._model, data)
        data, relation_writes = _split_relation_writes(self._model, data)
        where_cols_lower = {c.lower() for c in _collect_where_columns(where, model_name=self._model)}
        # Unset dataclass fields (None) are already omitted by _normalize_write_data;
        # explicit None entries in dicts mutate columns to NULL and must trigger pre-fetch.
        initial_scalar_keys = list(data.keys())
        where_overlaps_update = any(str(col).lower() in where_cols_lower for col in initial_scalar_keys)
        existing_before: Optional[Dict[str, Any]] = None
        if where_overlaps_update or relation_writes:
            existing_before = self.find_first(where=where)
            if existing_before is None:
                return None

        pending_deletes = (
            self._prepare_parent_fk_relation_writes(relation_writes, data, existing_before, is_update=True)
            if relation_writes
            else []
        )
        raw_scalar_data = dict(data)
        data = self._encode_vector_fields(data, unwrap_set=True)
        set_parts: List[str] = []
        set_values: List = []
        for col, val in data.items():
            _append_update_set(set_parts, set_values, col, val, self._dialect)

        where_overlaps_after_rel = bool(set_parts) and any(str(col).lower() in where_cols_lower for col in raw_scalar_data)

        if set_parts:
            all_values = set_values + list(params.values())
            query = f"UPDATE {self._table_sql} SET {', '.join(set_parts)}"
            if where_sql:
                query += f" WHERE {where_sql}"
            self._adapter.execute(query, all_values)

        relations = get_relations_for_model(self._model)
        refetch_where = where
        if where_overlaps_after_rel and existing_before is not None:
            id_field = self._resolve_id_field()
            id_name = id_field.get("name") if id_field else None
            has_primary_id = bool(
                id_name
                and existing_before.get(id_name) is not None
                and (id_field.get("isId") is True or id_name == "id")
            )
            if has_primary_id and id_name:
                if id_name in raw_scalar_data:
                    resolved, next_id = _resolve_post_update_scalar(existing_before.get(id_name), raw_scalar_data[id_name])
                    if resolved:
                        refetch_where = {id_name: next_id}
                else:
                    refetch_where = {id_name: existing_before[id_name]}
            else:
                skip_cols = set(self._json_fields) | set(self._vector_fields) | set(relations.keys())
                fallback_where: Dict[str, Any] = {}
                for col, prev_val in existing_before.items():
                    if col in skip_cols or isinstance(prev_val, (list, dict, bytes, bytearray, memoryview)):
                        continue
                    if col in raw_scalar_data:
                        resolved, post_val = _resolve_post_update_scalar(prev_val, raw_scalar_data[col])
                        if resolved and not isinstance(post_val, (list, dict, bytes, bytearray, memoryview)):
                            fallback_where[col] = post_val
                    else:
                        fallback_where[col] = prev_val
                if fallback_where:
                    refetch_where = fallback_where

        updated = self.find_first(where=refetch_where)
        if updated is None:
            return None

        # Handle nested relation writes
        if relation_writes or pending_deletes:
            self._apply_nested_relation_writes(updated, relation_writes, pending_deletes=pending_deletes, is_update=True)

        if include:
            _resolve_includes(self._model, [updated], include, self._adapter)
        if select:
            if _has_relation_select(select, relations):
                _resolve_includes(self._model, [updated], select, self._adapter)
            return _project_fields(updated, select, _collect_include_keys(include))
        if omitted_cols:
            return _omit_fields(updated, omitted_cols)
        return updated

    def _refetch_rows_after_update_many(
        self,
        existing_rows: List[Dict[str, Any]],
        raw_scalar_data: Dict[str, Any],
    ) -> List[Dict[str, Any]]:
        id_field = self._resolve_id_field()
        id_name = id_field.get("name") if id_field else None
        has_primary_id = bool(
            id_name
            and (id_field.get("isId") is True or id_name == "id")
            and all(r.get(id_name) is not None for r in existing_rows)
        )
        if has_primary_id and id_name:
            post_ids: List[Any] = []
            for row in existing_rows:
                if id_name in raw_scalar_data:
                    resolved, next_id = _resolve_post_update_scalar(row.get(id_name), raw_scalar_data[id_name])
                    if resolved:
                        post_ids.append(next_id)
                else:
                    post_ids.append(row[id_name])
            if len(post_ids) == len(existing_rows) and post_ids:
                fetched_by_id: Dict[Any, Dict[str, Any]] = {}
                for idx in range(0, len(post_ids), 500):
                    chunk = post_ids[idx : idx + 500]
                    for row in self.find_many(where={id_name: {"in": chunk}}):
                        fetched_by_id[row[id_name]] = row
                return [fetched_by_id[pk] for pk in post_ids if pk in fetched_by_id]

        relations = get_relations_for_model(self._model)
        skip_cols = set(self._json_fields) | set(self._vector_fields) | set(relations.keys())
        row_filters: List[Dict[str, Any]] = []
        for row in existing_rows:
            fallback_where: Dict[str, Any] = {}
            for col, prev_val in row.items():
                if col in skip_cols or isinstance(prev_val, (list, dict, bytes, bytearray, memoryview)):
                    continue
                if col in raw_scalar_data:
                    resolved, post_val = _resolve_post_update_scalar(prev_val, raw_scalar_data[col])
                    if resolved and not isinstance(post_val, (list, dict, bytes, bytearray, memoryview)):
                        fallback_where[col] = post_val
                else:
                    fallback_where[col] = prev_val
            if fallback_where:
                row_filters.append(fallback_where)
        if not row_filters:
            return []
        results: List[Dict[str, Any]] = []
        for idx in range(0, len(row_filters), 50):
            chunk = row_filters[idx : idx + 50]
            where_chunk = chunk[0] if len(chunk) == 1 else {"OR": chunk}
            results.extend(self.find_many(where=where_chunk))
        return results

    @_middleware_action("update_many")
    def update_many(self, where: Optional[Any] = None, data: Any = None) -> Dict:
        if _is_update_many_args_dataclass(where):
            args = where
            where = args.where
            if data is None:
                data = args.data
        params: Dict = {}
        where_sql = _parse_where(self._model, where, params, self._dialect, "w_")
        data = _normalize_write_data(self._model, data)
        data = self._encode_vector_fields(data, unwrap_set=True)
        set_parts: List[str] = []
        set_values: List = []
        for col, val in data.items():
            _append_update_set(set_parts, set_values, col, val, self._dialect)

        if not set_parts:
            return {"count": 0}

        all_values = set_values + list(params.values())
        query = f"UPDATE {self._table_sql} SET {', '.join(set_parts)}"
        if where_sql:
            query += f" WHERE {where_sql}"
        count = self._adapter.execute(query, all_values)
        return {"count": count}

    @_middleware_action("update_many_and_return")
    def update_many_and_return(
        self,
        where: Optional[Any] = None,
        data: Any = None,
        include=None,
        select=None,
        omit=None,
    ) -> List[T]:
        if _is_update_many_args_dataclass(where):
            args = where
            where = args.where
            if data is None:
                data = args.data
            if include is None:
                include = getattr(args, "include", None)
            if select is None:
                select = getattr(args, "select", None)
            if omit is None:
                omit = getattr(args, "omit", None)

        select = _resolve_select(self._model, select)
        omitted_cols = normalize_omit_fields(omit, self._model, select)
        include = _resolve_include(self._model, include)

        norm_data = _normalize_write_data(self._model, data or {})
        scalar_data, rel_writes = _split_relation_writes(self._model, norm_data)
        if rel_writes:
            raise ValueError("update_many_and_return does not support nested relation writes")

        raw_scalar_data = dict(scalar_data)
        encoded = self._encode_vector_fields(scalar_data, unwrap_set=True)
        params: Dict = {}
        where_sql = _parse_where(self._model, where, params, self._dialect, "w_")
        set_parts: List[str] = []
        set_values: List = []
        for col, val in encoded.items():
            _append_update_set(set_parts, set_values, col, val, self._dialect)
        if not set_parts:
            return []

        all_values = set_values + list(params.values())
        set_clause = ", ".join(set_parts)
        where_clause = f" WHERE {where_sql}" if where_sql else ""

        if self._dialect in (DIALECT_POSTGRES, DIALECT_SQLITE):
            query = f"UPDATE {self._table_sql} SET {set_clause}{where_clause} RETURNING *"
            rows = self._decode_vector_fields(self._adapter.exec(query, all_values))
            return self._finalize_rows(rows, select=select, include=include, omitted_cols=omitted_cols)

        if self._dialect == DIALECT_MSSQL:
            mssql_query = f"UPDATE {self._table_sql} SET {set_clause} OUTPUT INSERTED.*{where_clause}"
            try:
                rows = self._decode_vector_fields(self._adapter.exec(mssql_query, all_values))
                return self._finalize_rows(rows, select=select, include=include, omitted_cols=omitted_cols)
            except Exception as err:
                if "output clause without an into clause" not in str(err).lower():
                    raise

        existing_rows = self.find_many(where=where)
        if not existing_rows:
            return []
        self._adapter.execute(f"UPDATE {self._table_sql} SET {set_clause}{where_clause}", all_values)
        updated_rows = self._refetch_rows_after_update_many(existing_rows, raw_scalar_data)
        return self._finalize_rows(updated_rows, select=select, include=include, omitted_cols=omitted_cols)

    @_middleware_action("delete")
    def delete(self, where: Dict, include=None, select=None, omit=None) -> Optional[T]:
        params: Dict = {}
        where_sql = _parse_where(self._model, where, params, self._dialect)
        if not where_sql:
            raise ValueError("delete requires a non-empty where filter")
        existing = self.find_first(where=where, include=include, select=select, omit=omit)
        query = f"DELETE FROM {self._table_sql} WHERE {where_sql}"
        self._adapter.execute(query, list(params.values()))
        return existing

    @_middleware_action("delete_many")
    def delete_many(self, where: Optional[Dict] = None) -> Dict:
        params: Dict = {}
        where_sql = _parse_where(self._model, where, params, self._dialect)
        query = f"DELETE FROM {self._table_sql}"
        if where_sql:
            query += f" WHERE {where_sql}"
        count = self._adapter.execute(query, list(params.values()))
        return {"count": count}

    @_middleware_action("upsert")
    def upsert(self, where: Dict, create: Dict, update: Dict, include=None, select=None, omit=None) -> T:
        select = _resolve_select(self._model, select)
        normalize_omit_fields(omit, self._model, select)
        check_params: Dict = {}
        if not _parse_where(self._model, where, check_params, self._dialect):
            raise ValueError("upsert requires a non-empty where filter")
        existing = self.find_first(where=where)
        if existing:
            updated = self.update(where=where, data=update, include=include, select=select, omit=omit)
            if updated is not None:
                return updated

        use_pg_savepoint = self._dialect == DIALECT_POSTGRES and _in_transaction(self._adapter)
        if use_pg_savepoint:
            self._adapter.execute("SAVEPOINT an5_upsert")
        try:
            created = self.create(data=create, include=include, select=select, omit=omit)
            if use_pg_savepoint:
                self._adapter.execute("RELEASE SAVEPOINT an5_upsert")
            return created
        except Exception as err:
            if use_pg_savepoint:
                try:
                    self._adapter.execute("ROLLBACK TO SAVEPOINT an5_upsert")
                except Exception:
                    pass
                if _is_duplicate_key_error(err, self._dialect):
                    try:
                        self._adapter.execute("RELEASE SAVEPOINT an5_upsert")
                    except Exception:
                        pass
            if _is_duplicate_key_error(err, self._dialect):
                raced = self.update(where=where, data=update, include=include, select=select, omit=omit)
                if raced is not None:
                    return raced
            raise

    def _build_agg_select_clauses(
        self,
        dialect: str,
        always_count_all: bool,
        _count=None,
        _sum=None,
        _avg=None,
        _min=None,
        _max=None,
    ) -> List[str]:
        """Builds quoted aggregate projection clauses so PostgreSQL preserves camelCase alias casing."""
        aggs: List[str] = []
        if always_count_all or _count:
            aggs.append(f"COUNT(*) AS {_quote('_count', dialect)}")
            count_targets = _resolve_count_field_targets(_count)
            if count_targets is not None:
                for f in count_targets:
                    if f != "_all":
                        alias = f"_count_{_sanitize_param_name(f)}"
                        aggs.append(f"COUNT({_quote(f, dialect)}) AS {_quote(alias, dialect)}")
        for agg_key, sql_fn, spec in (
            ("_sum", "SUM", _sum),
            ("_avg", "AVG", _avg),
            ("_min", "MIN", _min),
            ("_max", "MAX", _max),
        ):
            if spec:
                for f in _selected_aggregate_fields(spec):
                    alias = f"{agg_key}_{_sanitize_param_name(f)}"
                    aggs.append(f"{sql_fn}({_quote(f, dialect)}) AS {_quote(alias, dialect)}")
        return aggs

    @staticmethod
    def _reshape_agg_buckets(
        row: Dict,
        scalar_count: bool,
        _count=None,
        _sum=None,
        _avg=None,
        _min=None,
        _max=None,
    ) -> Dict[str, Any]:
        result: Dict[str, Any] = {}
        if _count:
            all_count = int(row.get("_count") or 0)
            count_targets = _resolve_count_field_targets(_count)
            if count_targets is not None:
                result["_count"] = {"_all": all_count}
                for f in count_targets:
                    if f != "_all":
                        alias = f"_count_{_sanitize_param_name(f)}"
                        result["_count"][f] = int(row.get(alias, all_count))
            else:
                result["_count"] = all_count if scalar_count else {"_all": all_count}
        for agg_key, spec, float_cast in (
            ("_sum", _sum, True),
            ("_avg", _avg, True),
            ("_min", _min, False),
            ("_max", _max, False),
        ):
            if not spec:
                continue
            bucket: Dict[str, Any] = {}
            for f in _selected_aggregate_fields(spec):
                v = row.get(f"{agg_key}_{_sanitize_param_name(f)}")
                bucket[f] = (float(v) if v is not None else None) if float_cast else v
            result[agg_key] = bucket
        return result

    @_middleware_action("aggregate")
    def aggregate(self, where=None, _count=None, _sum=None, _avg=None, _min=None, _max=None) -> Dict:
        _count = self._resolve_agg_fields(_count, allow_all=True) if isinstance(_count, (str, list, dict)) else _count
        _sum = self._resolve_agg_fields(_sum)
        _avg = self._resolve_agg_fields(_avg)
        _min = self._resolve_agg_fields(_min)
        _max = self._resolve_agg_fields(_max)
        params: Dict = {}
        where_sql = _parse_where(self._model, where, params, self._dialect)
        aggs = self._build_agg_select_clauses(
            self._dialect,
            always_count_all=False,
            _count=_count,
            _sum=_sum,
            _avg=_avg,
            _min=_min,
            _max=_max,
        )
        if not aggs:
            raise ValueError("Aggregate requires at least one aggregator field")

        query = f"SELECT {', '.join(aggs)} FROM {self._table_sql}"
        if where_sql:
            query += f" WHERE {where_sql}"
        rows = self._adapter.exec(query, list(params.values()))
        row = rows[0] if rows else {}
        return self._reshape_agg_buckets(
            row,
            scalar_count=False,
            _count=_count,
            _sum=_sum,
            _avg=_avg,
            _min=_min,
            _max=_max,
        )

    @_middleware_action("group_by")
    def group_by(self, by, where=None, order_by=None, skip: int = 0, take: Optional[int] = None,
                 _count=None, _sum=None, _avg=None, _min=None, _max=None, having=None) -> List[Dict]:
        if _is_group_by_args_dataclass(by):
            args = by
            by = args.by
            if where is None:
                where = getattr(args, "where", None)
            if having is None:
                having = getattr(args, "having", None)
            if order_by is None:
                order_by = getattr(args, "order_by", None)
            if skip == 0 and getattr(args, "skip", 0):
                skip = args.skip
            if take is None:
                take = getattr(args, "take", None)
            if _count is None:
                _count = getattr(args, "_count", None)
            if _sum is None:
                _sum = getattr(args, "_sum", None)
            if _avg is None:
                _avg = getattr(args, "_avg", None)
            if _min is None:
                _min = getattr(args, "_min", None)
            if _max is None:
                _max = getattr(args, "_max", None)

        _count = self._resolve_agg_fields(_count, allow_all=True) if isinstance(_count, (str, list, dict)) else _count
        _sum = self._resolve_agg_fields(_sum)
        _avg = self._resolve_agg_fields(_avg)
        _min = self._resolve_agg_fields(_min)
        _max = self._resolve_agg_fields(_max)
        params: Dict = {}
        where_sql = _parse_where(self._model, where, params, self._dialect)
        by_fields = [resolve_field_name(self._model, f, strict=True) for f in _normalize_by_fields(by)]
        if not by_fields:
            raise ValueError("group_by requires 'by' fields")

        by_cols = ", ".join(_quote(f, self._dialect) for f in by_fields)
        aggs = self._build_agg_select_clauses(
            self._dialect,
            always_count_all=True,
            _count=_count,
            _sum=_sum,
            _avg=_avg,
            _min=_min,
            _max=_max,
        )

        having_sql = _build_having(having, params, self._dialect, by_fields=by_fields, model_name=self._model)
        query = f"SELECT {by_cols}, {', '.join(aggs)} FROM {self._table_sql}"
        if where_sql:
            query += f" WHERE {where_sql}"
        query += f" GROUP BY {by_cols}"
        if having_sql:
            query += f" HAVING {having_sql}"
        order_sql = _build_group_order_by(order_by, self._dialect, by_fields=by_fields, model_name=self._model)
        has_take = take is not None
        final_take = _to_non_negative_int(take, 1) if has_take else 0
        if has_take and final_take == 0:
            return []
        has_skip = skip is not None and skip > 0
        if order_sql:
            query += f" {order_sql}"
        elif has_take or has_skip:
            query += f" ORDER BY {by_cols}"
        if has_take or has_skip:
            final_skip = _to_non_negative_int(skip)
            if self._dialect in (DIALECT_POSTGRES, DIALECT_SQLITE, DIALECT_MYSQL):
                if has_take:
                    query += f" LIMIT {final_take}"
                elif self._dialect == DIALECT_SQLITE:
                    query += " LIMIT -1"
                elif self._dialect == DIALECT_MYSQL:
                    query += " LIMIT 18446744073709551615"
                else:
                    query += " LIMIT ALL"
                query += f" OFFSET {final_skip}"
            else:
                query += f" OFFSET {final_skip} ROWS"
                if has_take:
                    query += f" FETCH NEXT {final_take} ROWS ONLY"

        rows = self._adapter.exec(query, list(params.values()))
        if not (_sum or _avg or _min or _max or _count):
            return rows
        reshaped = []
        for r in rows:
            item = dict(r)
            item.update(
                self._reshape_agg_buckets(
                    r,
                    scalar_count=True,
                    _count=_count,
                    _sum=_sum,
                    _avg=_avg,
                    _min=_min,
                    _max=_max,
                )
            )
            reshaped.append(item)
        return reshaped

    @_middleware_action("index_vectors")
    def index_vectors(
        self,
        vector_field: str = "embedding",
        where=None,
        take: Optional[int] = None,
        batch_size: int = 200,
        collection: Optional[str] = None,
        namespace: Optional[str] = None,
        text_field: Optional[str] = None,
    ) -> Dict[str, int]:
        store = self._adapter.vector_store() if hasattr(self._adapter, "vector_store") else None
        if store is None:
            raise RuntimeError("No vector store configured on this adapter.")
        if getattr(self._adapter, "vector_store_only", False):
            raise RuntimeError("index_vectors requires a relational database, but this adapter is vector-only.")
        vector_field = resolve_field_name(self._model, vector_field, strict=True)
        resolved_text_field = (
            resolve_field_name(self._model, text_field, strict=True)
            if isinstance(text_field, str) and text_field.strip()
            else None
        )
        pk = self._primary_key()
        rows = self.find_many(where=where, take=take)
        indexed = 0
        for i in range(0, len(rows), batch_size):
            batch = rows[i : i + batch_size]
            vectors: List[Dict[str, Any]] = []
            for row in batch:
                raw = row.get(vector_field)
                if raw is None:
                    continue
                vec = decode_vector(raw)
                if not vec:
                    continue
                rid = str(row.get(pk, ""))
                item: Dict[str, Any] = {
                    "id": f"{self._model}:{rid}",
                    "vector": vec,
                    "metadata": {store.id_field: rid, store.model_field: self._model},
                }
                if resolved_text_field is not None:
                    raw_text = row.get(resolved_text_field)
                    if raw_text is not None:
                        item["text"] = str(raw_text)
                vectors.append(item)
            if vectors:
                res = store.upsert(vectors, collection=collection, namespace=namespace)
                indexed += int(res.get("count", len(vectors)))
        return {"indexed": indexed}

    @_middleware_action("vector_search")
    def vector_search(
        self,
        vector: Optional[List[float]] = None,
        take: int = 10,
        where=None,
        vector_field: str = "embedding",
        distance_metric: str = "cosine",
        collection: Optional[str] = None,
        namespace: Optional[str] = None,
        text: Optional[str] = None,
        alpha: Optional[float] = None,
        rrf_k: Optional[int] = None,
        rerank: Optional[bool] = None,
        include_text: Optional[bool] = None,
        max_distance: Optional[float] = None,
    ) -> List[Dict]:
        max_dist = normalize_max_distance(max_distance)
        has_vec = bool(vector)
        has_text = isinstance(text, str) and bool(text.strip())
        if not has_vec and not has_text:
            raise ValueError("vector_search requires a query vector or non-empty text.")
        vector_field = resolve_field_name(
            self._model,
            vector_field,
            strict=not getattr(self._adapter, "vector_store_only", False) and not has_text,
        )
        store = self._adapter.vector_store() if hasattr(self._adapter, "vector_store") else None
        if store is not None:
            try:
                nbase_extra = {"max_distance": max_dist} if max_dist is not None and getattr(store, "provider", None) == "nbase" else {}
                if has_text:
                    if not (hasattr(store, "search_hybrid") and hasattr(store, "search_text")):
                        raise ValueError("text or hybrid vector_search requires an NBase vector store.")
                    if has_vec:
                        hits = store.search_hybrid(
                            query=vector,
                            text=text,
                            k=take,
                            distance_metric=distance_metric,
                            include_metadata=True,
                            include_text=include_text,
                            alpha=alpha,
                            rrf_k=rrf_k,
                            rerank=rerank,
                            collection=collection,
                            namespace=namespace,
                            **nbase_extra,
                        )
                    else:
                        hits = store.search_text(
                            query=text,
                            k=take,
                            include_metadata=True,
                            include_text=include_text,
                            rerank=rerank,
                            collection=collection,
                            namespace=namespace,
                            **nbase_extra,
                        )
                else:
                    hits = store.search(
                        vector,
                        k=take,
                        distance_metric=distance_metric,
                        include_metadata=True,
                        collection=collection,
                        namespace=namespace,
                        **nbase_extra,
                    )
                if max_dist is not None:
                    hits = [h for h in hits if h.get("distance") is not None and float(h["distance"]) <= max_dist]
                if getattr(self._adapter, "vector_store_only", False):
                    return [
                        {
                            "id": h["id"],
                            **(h.get("metadata") or {}),
                            "distance": h["distance"],
                            **({"text": h["text"]} if "text" in h and h["text"] is not None else {}),
                        }
                        for h in hits
                    ]
                ids: List[str] = []
                distances: Dict[str, float] = {}
                for h in hits:
                    meta = h.get("metadata") or {}
                    raw_id = meta.get(store.id_field)
                    if raw_id is None:
                        s_id = str(h["id"])
                        raw_id = s_id.split(":", 1)[1] if ":" in s_id else s_id
                    rid = str(raw_id)
                    if rid:
                        ids.append(rid)
                        distances[rid] = float(h["distance"])
                if not ids:
                    return []
                pk = self._primary_key()
                ph = "%s" if self._dialect in (DIALECT_POSTGRES, DIALECT_MYSQL) else "?"
                in_list = ", ".join([ph] * len(ids))
                pk_sql = _quote(pk, self._dialect)
                rows = self._adapter.exec(f"SELECT * FROM {self._table_sql} WHERE {pk_sql} IN ({in_list})", ids)
                by_key = {str(r.get(pk)): r for r in rows}
                hydrated: List[Dict] = []
                for rid in ids:
                    row = by_key.get(rid)
                    if row is not None:
                        hydrated.append({**row, "distance": distances[rid]})
                        if len(hydrated) >= take:
                            break
                return self._decode_vector_fields(hydrated)
            except VectorProviderError:
                if not has_vec:
                    raise

        if not has_vec:
            raise ValueError("vector_search requires a query vector when NBase is unavailable.")
        if isinstance(take, bool):
            raise ValueError("vector_search take must be an integer.")
        take = int(take)
        if take <= 0:
            return []

        parsed_vec = [float(v) for v in vector]
        if any(math.isnan(v) or math.isinf(v) for v in parsed_vec):
            raise ValueError("Vector elements must be finite numbers")
        dim = len(parsed_vec)
        vec_json = json.dumps(parsed_vec)
        metric = normalize_metric(distance_metric)
        params: Dict = {}
        where_sql = _parse_where(self._model, where, params, self._dialect)
        field_sql = _quote(vector_field, self._dialect)

        # 1. SQLite ranks through sqlite-vec, a driver function or json_each,
        #    whichever this connection supports, so the table never leaves the
        #    database unless it has to.
        if self._dialect == DIALECT_SQLITE:
            rows = run_sqlite_vector_search(
                exec_fn=self._adapter.exec,
                table=self._table_sql,
                raw_table=self._table.strip("[]"),
                column=field_sql,
                raw_column=vector_field,
                vector=vector,
                metric=distance_metric,
                take=take,
                tail=f" WHERE {where_sql}" if where_sql else "",
                params=list(params.values()),
                support=self._adapter.vector_support(),
                preference=getattr(self._adapter, "vector_strategy", None),
                max_distance=max_dist,
            )
            if rows is not None:
                return self._decode_vector_fields(rows)
            return self._score_vectors_in_memory(vector, take, where, vector_field, distance_metric, max_dist)

        # 2. Native dialect execution (PostgreSQL pgvector / MSSQL VECTOR_DISTANCE).
        if self._dialect in (DIALECT_POSTGRES, DIALECT_MSSQL):
            use_pg_savepoint = self._dialect == DIALECT_POSTGRES and _in_transaction(self._adapter)
            if use_pg_savepoint:
                self._adapter.execute("SAVEPOINT an5_vector_search")
            try:
                if self._dialect == DIALECT_POSTGRES:
                    op = "<=>" if metric == "cosine" else ("<->" if metric == "euclidean" else "<#>")
                    dist_expr = f"({field_sql} {op} %s::vector)"
                    query = f"SELECT *, {dist_expr} AS distance FROM {self._table_sql}"
                    query_params = [vec_json] + list(params.values())
                    where_clause = f"{field_sql} IS NOT NULL AND ({where_sql})" if where_sql else f"{field_sql} IS NOT NULL"
                    if max_dist is not None:
                        where_clause += f" AND {dist_expr} <= %s"
                        # dist_expr appears twice in the SQL, so bind vec_json for the second vector literal too.
                        query_params.extend([vec_json, max_dist])
                    query += f" WHERE {where_clause} ORDER BY distance ASC LIMIT {take}"
                else:
                    placeholder = "?"
                    dist_expr = f"VECTOR_DISTANCE('{metric}', CAST({field_sql} AS VECTOR({dim}, float32)), CAST({placeholder} AS VECTOR({dim}, float32)))"
                    query_params = [vec_json] + list(params.values())
                    where_clause = f"{field_sql} IS NOT NULL AND ({where_sql})" if where_sql else f"{field_sql} IS NOT NULL"
                    if max_dist is not None:
                        inner = f"SELECT *, {dist_expr} AS distance FROM {self._table_sql}{self._nolock} WHERE {where_clause}"
                        query = f"SELECT TOP ({take}) * FROM ({inner}) AS an5_vec WHERE distance IS NOT NULL AND distance <= ? ORDER BY distance ASC"
                        query_params.append(max_dist)
                    else:
                        query = f"SELECT TOP ({take}) *, {dist_expr} AS distance FROM {self._table_sql}{self._nolock} WHERE {where_clause} ORDER BY distance ASC"

                rows = self._adapter.exec(query, query_params)
                if use_pg_savepoint:
                    self._adapter.execute("RELEASE SAVEPOINT an5_vector_search")
                return self._decode_vector_fields(rows)
            except Exception as err:
                if use_pg_savepoint:
                    try:
                        self._adapter.execute("ROLLBACK TO SAVEPOINT an5_vector_search")
                        self._adapter.execute("RELEASE SAVEPOINT an5_vector_search")
                    except Exception:
                        pass
                if not _is_unsupported_native_vector_error(err, self._dialect):
                    raise

        # 3. Fallback: score the column in Python.
        return self._score_vectors_in_memory(vector, take, where, vector_field, distance_metric, max_dist)

    def _score_vectors_in_memory(
        self,
        vector: List[float],
        take: int,
        where,
        vector_field: str,
        distance_metric: str,
        max_distance: Optional[float] = None,
    ) -> List[Dict]:
        """Ranks the vector column in Python.

        The last resort for every provider, and the only option on a SQLite
        connection that offers neither sqlite-vec, a driver function nor JSON1.
        The whole table is loaded, so it is only reasonable for a table small
        enough to fit in memory.
        """
        scored = []
        for row in self.find_many(where=where):
            vec = decode_vector(row.get(vector_field))
            if not vec or len(vec) != len(vector):
                continue
            dist = vector_distance(vector, vec, distance_metric)
            if dist is None:
                continue
            if max_distance is not None and dist > max_distance:
                continue
            scored.append((row, dist))

        scored.sort(key=lambda x: x[1])
        return [{**row, "distance": dist} for row, dist in scored[:take]]


class ViewClient:
    """Read-only view client for querying database views without permitting mutations."""

    def __init__(self, adapter: Any, view_name: str):
        self._client = AdapterTableClient(adapter, view_name)
        self.view_name = view_name

    def find_many(self, *args, **kwargs):
        return self._client.find_many(*args, **kwargs)

    def find_first(self, *args, **kwargs):
        return self._client.find_first(*args, **kwargs)

    def find_first_or_throw(self, *args, **kwargs):
        return self._client.find_first_or_throw(*args, **kwargs)

    def find_unique(self, *args, **kwargs):
        return self._client.find_unique(*args, **kwargs)

    def find_unique_or_throw(self, *args, **kwargs):
        return self._client.find_unique_or_throw(*args, **kwargs)

    def count(self, *args, **kwargs):
        return self._client.count(*args, **kwargs)

    def aggregate(self, *args, **kwargs):
        return self._client.aggregate(*args, **kwargs)

    def group_by(self, *args, **kwargs):
        return self._client.group_by(*args, **kwargs)

    def vector_search(self, *args, **kwargs):
        return self._client.vector_search(*args, **kwargs)

    def create(self, *args, **kwargs):
        raise PermissionError(f"View '{self.view_name}' is read-only. Mutation operations (create) are not allowed.")

    def create_many(self, *args, **kwargs):
        raise PermissionError(f"View '{self.view_name}' is read-only. Mutation operations (create_many) are not allowed.")

    def create_many_and_return(self, *args, **kwargs):
        raise PermissionError(f"View '{self.view_name}' is read-only. Mutation operations (create_many_and_return) are not allowed.")

    def update(self, *args, **kwargs):
        raise PermissionError(f"View '{self.view_name}' is read-only. Mutation operations (update) are not allowed.")

    def update_many(self, *args, **kwargs):
        raise PermissionError(f"View '{self.view_name}' is read-only. Mutation operations (update_many) are not allowed.")

    def update_many_and_return(self, *args, **kwargs):
        raise PermissionError(f"View '{self.view_name}' is read-only. Mutation operations (update_many_and_return) are not allowed.")

    def delete(self, *args, **kwargs):
        raise PermissionError(f"View '{self.view_name}' is read-only. Mutation operations (delete) are not allowed.")

    def delete_many(self, *args, **kwargs):
        raise PermissionError(f"View '{self.view_name}' is read-only. Mutation operations (delete_many) are not allowed.")

    def upsert(self, *args, **kwargs):
        raise PermissionError(f"View '{self.view_name}' is read-only. Mutation operations (upsert) are not allowed.")
