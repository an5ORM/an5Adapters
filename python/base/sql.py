import math
import re
from dataclasses import fields as dc_fields, is_dataclass
from typing import Any, Dict, List, Optional, Tuple
from .dialects import DIALECT_MSSQL, DIALECT_MYSQL, DIALECT_POSTGRES, DIALECT_SQLITE
from .metadata import (
    model_to_table,
    model_fields,
    resolve_model_key,
    get_relations_for_model,
    get_field_map_for_model,
    resolve_field_name,
    resolve_relation_key,
)

# ─── Quoting ───────────────────────────────────────────────────────────────────────

def _strip_wrapping(name: str, left: str, right: str) -> str:
    return name[len(left):-len(right)] if name.startswith(left) and name.endswith(right) else name


def _quote(name: str, dialect: str) -> str:
    raw = str(name)
    if dialect == DIALECT_MYSQL:
        unwrapped = _strip_wrapping(_strip_wrapping(_strip_wrapping(raw, "[", "]"), '"', '"'), "`", "`")
        return f"`{unwrapped.replace('`', '``')}`"
    if dialect in (DIALECT_POSTGRES, DIALECT_SQLITE):
        unwrapped = _strip_wrapping(_strip_wrapping(raw, "[", "]"), '"', '"')
        return f'"{unwrapped.replace(chr(34), chr(34) * 2)}"'
    unwrapped = _strip_wrapping(raw, "[", "]")
    return f"[{unwrapped.replace(']', ']]')}]"


def _sanitize_param_name(name: str) -> str:
    cleaned = "".join(ch if ch.isalnum() or ch == "_" else "_" for ch in str(name))
    return cleaned if cleaned[:1].isalpha() else f"p_{cleaned}"


def _bind_param(params: Dict[str, Any], name: str, value: Any) -> str:
    """Allocate a unique parameter key in insertion order without overwriting siblings."""
    candidate = name
    suffix = 1
    while candidate in params:
        candidate = f"{name}_{suffix}"
        suffix += 1
    params[candidate] = value
    return candidate


def _escape_like_pattern(raw: str, dialect: str) -> Tuple[str, bool]:
    needs_escape = (
        "%" in raw
        or "_" in raw
        or (dialect == DIALECT_MSSQL and "[" in raw)
        or (dialect == DIALECT_MYSQL and "\\" in raw)
    )
    if not needs_escape:
        return raw, False
    escaped = raw.replace("!", "!!").replace("%", "!%").replace("_", "!_")
    if dialect == DIALECT_MSSQL:
        escaped = escaped.replace("[", "![")
    return escaped, True


def _format_pattern_condition(
    expr: str,
    placeholder: str,
    dialect: str,
    insensitive: bool,
    has_escape: bool = False,
) -> str:
    escape_clause = " ESCAPE '!'" if has_escape else ""
    if not insensitive:
        return f"{expr} LIKE {placeholder}{escape_clause}"
    if dialect == DIALECT_POSTGRES:
        return f"{expr} ILIKE {placeholder}{escape_clause}"
    return f"LOWER({expr}) LIKE LOWER({placeholder}){escape_clause}"


def _normalize_sort_spec(direction: Any) -> Tuple[str, Optional[str]]:
    if isinstance(direction, str):
        upper = direction.strip().upper()
        if upper not in ("ASC", "DESC"):
            raise ValueError(f"Invalid sort direction '{direction}'. Expected 'asc' or 'desc'.")
        return upper, None
    if isinstance(direction, dict):
        unknown = [k for k in direction.keys() if k not in ("sort", "nulls")]
        if unknown:
            raise ValueError(
                f"Unknown order_by option '{unknown[0]}'. Supported keys are 'sort' and 'nulls'."
            )
        raw_sort = direction.get("sort")
        if not isinstance(raw_sort, str) or raw_sort.strip().upper() not in ("ASC", "DESC"):
            raise ValueError(f"Invalid order_by sort direction '{raw_sort}'. Expected 'asc' or 'desc'.")
        sort_dir = raw_sort.strip().upper()
        raw_nulls = direction.get("nulls")
        nulls_opt: Optional[str] = None
        if raw_nulls is not None:
            if not isinstance(raw_nulls, str) or raw_nulls.strip().upper() not in ("FIRST", "LAST"):
                raise ValueError(f"Invalid order_by nulls option '{raw_nulls}'. Expected 'first' or 'last'.")
            nulls_opt = raw_nulls.strip().upper()
        return sort_dir, nulls_opt
    raise ValueError("Invalid order_by direction. Expected 'asc', 'desc', or {'sort', 'nulls'}.")


# ─── Connection helpers live in provider modules ────────────────────────────────

# ─── Where clause builder ──────────────────────────────────────────────────────────

_OPERATOR_KEYS = {"equals", "in", "notIn", "contains", "startsWith", "endsWith", "not", "gte", "lte", "gt", "lt", "mode"}
_HAVING_AGGREGATES = {
    "_count": "COUNT",
    "_sum": "SUM",
    "_avg": "AVG",
    "_min": "MIN",
    "_max": "MAX",
}
_OPERATOR_ALIASES = {
    "not_": "not",
    "in_": "in",
    "not_in": "notIn",
    "starts_with": "startsWith",
    "ends_with": "endsWith",
}
_RELATION_MANY_KEYS = {"some", "none", "every"}
_RELATION_ONE_KEYS = {"is", "isNot"}
_RELATION_OPERATOR_ALIASES = {"is_not": "isNot", "is_": "is"}


def _is_dataclass_instance(value: Any) -> bool:
    return is_dataclass(value) and not isinstance(value, type)


def _normalize_dataclass_dict(value: Any) -> Any:
    """Convert generated filter/input dataclasses into plain dictionaries recursively.

    Unset (`None`) attributes on dataclasses and empty all-`None` nested filter
    dataclasses (e.g. `StringFilter()`) are omitted, while explicit `None` entries
    inside plain dicts are preserved for IS NULL / IS NOT NULL semantics.
    """
    if is_dataclass(value) and not isinstance(value, type):
        out: Dict[str, Any] = {}
        for f in dc_fields(value):
            raw_val = getattr(value, f.name)
            if raw_val is None:
                continue
            val = _normalize_dataclass_dict(raw_val)
            if is_dataclass(raw_val) and isinstance(val, dict) and not val:
                continue
            out[f.name] = val
        return out
    if isinstance(value, list):
        return [_normalize_dataclass_dict(item) for item in value]
    if isinstance(value, dict):
        return {k: _normalize_dataclass_dict(v) for k, v in value.items()}
    return value


def _is_operator_value(value: Any) -> bool:
    return isinstance(value, dict) and any(_OPERATOR_ALIASES.get(op, op) in _OPERATOR_KEYS for op in value)


def _is_relation_operator_value(value: Any) -> bool:
    return isinstance(value, dict) and any(
        _RELATION_OPERATOR_ALIASES.get(op, op) in (_RELATION_MANY_KEYS | _RELATION_ONE_KEYS)
        for op in value
    )


def _normalize_operator_dict(raw: Dict[str, Any], field_name: str) -> Dict[str, Any]:
    normalized: Dict[str, Any] = {}
    for k, v in raw.items():
        canonical = _OPERATOR_ALIASES.get(k, k)
        normalized[canonical] = v
    unknown = [k for k in normalized if k not in _OPERATOR_KEYS]
    if unknown:
        raise ValueError(
            f"Unsupported filter operator(s) for '{field_name}': {', '.join(unknown)}"
        )
    return normalized


def describe_relation_direction(model_name: str, relation: Dict[str, str]) -> tuple[bool, str, str]:
    """Return `(child_holds_fk, child_key, parent_key)` matching FK-side vs inverse relations."""
    raw_fk = relation.get("foreignKey", "id")
    raw_lk = relation.get("localKey", "id")
    if relation.get("relationType") == "many":
        return True, raw_fk, raw_lk
    parent_fields = get_field_map_for_model(model_name)
    child_fields = get_field_map_for_model(relation.get("modelName", ""))
    if (
        (child_fields and raw_fk in child_fields and raw_lk not in child_fields)
        or (parent_fields and raw_lk in parent_fields and raw_fk not in parent_fields)
    ):
        return True, raw_fk, raw_lk
    return False, raw_lk, raw_fk


def resolve_relation_keys(model_name: str, relation: Dict[str, str]) -> tuple[str, str]:
    """Return `(child_key, parent_key)` matching FK-side vs inverse relations."""
    _, child_key, parent_key = describe_relation_direction(model_name, relation)
    return child_key, parent_key


def _parse_relation_filter(model_name: str, relation: Dict[str, str], value: Any, params: Dict, dialect: str, prefix: str = "", self_ref: str = "") -> Optional[str]:
    if is_dataclass(value) and not isinstance(value, type):
        value = _normalize_dataclass_dict(value)
    if not isinstance(value, dict) or not relation:
        raise ValueError(f"Relation filter on '{model_name}' must be a mapping or filter object")

    normalized: Dict[str, Any] = {
        _RELATION_OPERATOR_ALIASES.get(k, k): v for k, v in value.items()
    }
    is_many = relation.get("relationType") == "many"
    allowed = _RELATION_MANY_KEYS if is_many else _RELATION_ONE_KEYS
    unknown = [k for k in normalized if k not in allowed]
    if unknown:
        raise ValueError(
            f"Unsupported relation filter operator(s): {', '.join(unknown)}"
        )

    child_table = _quote_table(_resolve_table(relation.get("modelName", "")), dialect)
    child_alias = f"r_{_sanitize_param_name(prefix)}"
    child_key, parent_key = resolve_relation_keys(model_name, relation)

    fk = _quote(child_key, dialect)
    lk = _quote(parent_key, dialect)

    parent_ref = f"{self_ref}." if self_ref else f"{_quote_table(_resolve_table(model_name), dialect)}."
    correlation = f"{child_alias}.{fk} = {parent_ref}{lk}"

    def build_exists(inner_where: str) -> str:
        inner = f" AND ({inner_where})" if inner_where else ""
        return f"EXISTS (SELECT 1 FROM {child_table} AS {child_alias} WHERE {correlation}{inner})"

    parts: List[str] = []

    if is_many:
        if "some" in normalized and normalized["some"] is not None:
            inner = _parse_where(relation.get("modelName", ""), normalized["some"], params, dialect, f"{prefix}some_", self_ref=child_alias, col_prefix=f"{child_alias}.")
            parts.append(build_exists(inner))
        if "none" in normalized and normalized["none"] is not None:
            inner = _parse_where(relation.get("modelName", ""), normalized["none"], params, dialect, f"{prefix}none_", self_ref=child_alias, col_prefix=f"{child_alias}.")
            parts.append(f"NOT {build_exists(inner)}")
        if "every" in normalized and normalized["every"] is not None:
            inner = _parse_where(relation.get("modelName", ""), normalized["every"], params, dialect, f"{prefix}every_", self_ref=child_alias, col_prefix=f"{child_alias}.")
            negated = f"NOT ({inner})" if inner else ""
            violated = f"EXISTS (SELECT 1 FROM {child_table} AS {child_alias} WHERE {correlation}{f' AND {negated}' if negated else ' AND 1=0'})"
            parts.append(f"NOT {violated}")
    else:
        if "is" in normalized:
            if normalized["is"] is None:
                parts.append(f"NOT {build_exists('')}")
            else:
                inner = _parse_where(relation.get("modelName", ""), normalized["is"], params, dialect, f"{prefix}is_", self_ref=child_alias, col_prefix=f"{child_alias}.")
                parts.append(build_exists(inner))
        if "isNot" in normalized:
            if normalized["isNot"] is None:
                parts.append(build_exists(''))
            else:
                inner = _parse_where(relation.get("modelName", ""), normalized["isNot"], params, dialect, f"{prefix}isNot_", self_ref=child_alias, col_prefix=f"{child_alias}.")
                parts.append(f"NOT {build_exists(inner)}")

    return " AND ".join(parts) if parts else None


def _append_membership_condition(
    conditions: List[str],
    expr: str,
    vals: Any,
    negate: bool,
    params: Dict[str, Any],
    param_base: str,
    placeholder: str,
    insensitive: bool,
) -> None:
    if not vals:
        conditions.append("1=1" if negate else "1=0")
        return
    has_null = any(v is None for v in vals)
    non_null = [v for v in vals if v is not None]
    if not non_null:
        conditions.append(f"{expr} IS NOT NULL" if negate else f"{expr} IS NULL")
        return
    lower = insensitive and any(isinstance(x, str) for x in non_null)
    suffix = "notin" if negate else "in"
    item_placeholders: List[str] = []
    for i, v in enumerate(non_null):
        _bind_param(params, f"{param_base}_{suffix}{i}", v)
        item_placeholders.append(f"LOWER({placeholder})" if lower and isinstance(v, str) else placeholder)
    lhs = f"LOWER({expr})" if lower else expr
    sql_op = "NOT IN" if negate else "IN"
    list_pred = f"{lhs} {sql_op} ({', '.join(item_placeholders)})"
    if has_null:
        joiner = "AND" if negate else "OR"
        null_pred = f"{expr} IS NOT NULL" if negate else f"{expr} IS NULL"
        conditions.append(f"({list_pred} {joiner} {null_pred})")
    else:
        conditions.append(list_pred)


def _build_expr_conditions(
    expr: str,
    field_label: str,
    value: Any,
    params: Dict[str, Any],
    dialect: str,
    param_base: str,
    nested_prefix: str = "",
    inherited_insensitive: bool = False,
) -> List[str]:
    if _is_dataclass_instance(value):
        value = _normalize_dataclass_dict(value)
    if isinstance(value, (list, tuple, set)):
        raise ValueError(f"Invalid collection filter value for field '{field_label}'; use {{'in': [...]}} instead")

    conditions: List[str] = []
    placeholder = "%s" if dialect in (DIALECT_POSTGRES, DIALECT_MYSQL) else "?"

    if value is None:
        conditions.append(f"{expr} IS NULL")
        return conditions

    if isinstance(value, dict):
        value = _normalize_operator_dict(value, field_label)
        if "mode" in value and value["mode"] is not None:
            if value["mode"] not in ("default", "insensitive"):
                raise ValueError(
                    f"Invalid filter mode '{value['mode']}' on field '{field_label}'; expected 'default' or 'insensitive'"
                )
            insensitive = value["mode"] == "insensitive"
        else:
            insensitive = inherited_insensitive

        if "not" in value:
            not_val = value["not"]
            if not_val is None:
                conditions.append(f"{expr} IS NOT NULL")
            elif isinstance(not_val, (list, tuple, set)):
                raise ValueError(f"Filter operator 'not' on field '{field_label}' cannot be a collection; use 'notIn' instead")
            elif isinstance(not_val, dict) or _is_dataclass_instance(not_val):
                next_prefix = nested_prefix or _sanitize_param_name(f"{param_base}_not")
                nested = _build_expr_conditions(
                    expr,
                    field_label,
                    not_val,
                    params,
                    dialect,
                    next_prefix,
                    _sanitize_param_name(f"{next_prefix}_not"),
                    inherited_insensitive=insensitive,
                )
                if nested:
                    conditions.append(f"NOT ({' AND '.join(nested)})")
            else:
                _bind_param(params, f"{param_base}_not", not_val)
                if insensitive and isinstance(not_val, str):
                    conditions.append(f"LOWER({expr}) <> LOWER({placeholder})")
                else:
                    conditions.append(f"{expr} <> {placeholder}")

        if "equals" in value:
            if value["equals"] is None:
                conditions.append(f"{expr} IS NULL")
            elif isinstance(value["equals"], (list, tuple, set, dict)) or _is_dataclass_instance(value["equals"]):
                raise ValueError(f"Filter operator 'equals' on field '{field_label}' must be a scalar value or None")
            else:
                eq_val = value["equals"]
                _bind_param(params, f"{param_base}_eq", eq_val)
                if insensitive and isinstance(eq_val, str):
                    conditions.append(f"LOWER({expr}) = LOWER({placeholder})")
                else:
                    conditions.append(f"{expr} = {placeholder}")

        for op, suffix, lead_wild, trail_wild in (
            ("contains", "co", "%", "%"),
            ("startsWith", "sw", "", "%"),
            ("endsWith", "ew", "%", ""),
        ):
            if op in value:
                if not isinstance(value[op], str):
                    raise ValueError(f"Filter operator '{op}' on field '{field_label}' must be a string")
                escaped_val, has_escape = _escape_like_pattern(value[op], dialect)
                _bind_param(params, f"{param_base}_{suffix}", f"{lead_wild}{escaped_val}{trail_wild}")
                conditions.append(_format_pattern_condition(expr, placeholder, dialect, insensitive, has_escape))

        for op, sql_op, suffix in (("gte", ">=", "gte"), ("lte", "<=", "lte"), ("gt", ">", "gt"), ("lt", "<", "lt")):
            if op in value:
                operand = value[op]
                if operand is None or isinstance(operand, (list, tuple, set, dict)) or _is_dataclass_instance(operand):
                    raise ValueError(f"Filter operator '{op}' on field '{field_label}' must be a scalar comparison value")
                _bind_param(params, f"{param_base}_{suffix}", operand)
                conditions.append(f"{expr} {sql_op} {placeholder}")

        if "in" in value:
            vals = value["in"]
            if not isinstance(vals, (list, tuple)):
                raise ValueError(f"Filter operator 'in' on field '{field_label}' must be a list or tuple")
            _append_membership_condition(conditions, expr, vals, False, params, param_base, placeholder, insensitive)

        if "notIn" in value:
            vals = value["notIn"]
            if not isinstance(vals, (list, tuple)):
                raise ValueError(f"Filter operator 'notIn' on field '{field_label}' must be a list or tuple")
            _append_membership_condition(conditions, expr, vals, True, params, param_base, placeholder, insensitive)

        return conditions

    _bind_param(params, param_base, value)
    conditions.append(f"{expr} = {placeholder}")
    return conditions


def _parse_logical_group(key: str, value: Any, recurse_fn: Any, prefix: str) -> Optional[str]:
    if key == "OR":
        if not isinstance(value, (list, tuple)):
            raise ValueError("OR filter must be a list of filter mappings or dataclasses")
        sub = []
        for i, v in enumerate(value):
            if not (isinstance(v, dict) or _is_dataclass_instance(v)):
                raise ValueError("OR filter entries must be mappings or filter dataclasses")
            sub.append(recurse_fn(v, f"{prefix}or{i}_") or "1=1")
        return f"({' OR '.join(sub)})" if sub else "1=0"

    if not (isinstance(value, (list, tuple, dict)) or _is_dataclass_instance(value)):
        raise ValueError(f"{key} filter must be a mapping, filter dataclass, or list thereof")
    items = value if isinstance(value, (list, tuple)) else [value]
    sub = []
    for i, v in enumerate(items):
        if not (isinstance(v, dict) or _is_dataclass_instance(v)):
            raise ValueError(f"{key} filter entries must be mappings or filter dataclasses")
        part = recurse_fn(v, f"{prefix}{key.lower()}{i}_")
        if key == "NOT":
            sub.append(part or "1=1")
        elif part:
            sub.append(part)
    if not sub:
        return None
    if key == "NOT":
        return f"NOT ({' OR '.join(sub)})"
    return f"({' AND '.join(sub)})"


def _flatten_where_keys(model_name: str, where: Dict[str, Any]) -> Dict[str, Any]:
    """Expand valid compound-unique key objects (e.g. `tenantId_email`) into scalar filter keys."""
    field_map = get_field_map_for_model(model_name) if model_name else {}
    clean_where: Dict[str, Any] = {}
    for key, raw_value in where.items():
        val = _normalize_dataclass_dict(raw_value) if _is_dataclass_instance(raw_value) else raw_value
        if (
            "_" in key
            and key not in field_map
            and resolve_relation_key(model_name, key) is None
            and isinstance(val, dict)
            and len(val) > 0
            and not _is_operator_value(val)
            and not _is_relation_operator_value(val)
            and (not field_map or all(sub_k in field_map for sub_k in val))
        ):
            clean_where.update(val)
        else:
            clean_where[key] = val
    return clean_where


def _parse_where(model_name: str, where: Optional[Any], params: Dict, dialect: str, prefix: str = "", self_ref: str = "", col_prefix: str = "") -> str:
    if where is None:
        return ""
    if _is_dataclass_instance(where):
        where = _normalize_dataclass_dict(where)
    if not isinstance(where, dict):
        raise ValueError("Where clause must be a mapping or filter dataclass")
    if not where:
        return ""
    conditions: List[str] = []

    clean_where = _flatten_where_keys(model_name, where)

    for key, value in clean_where.items():
        if key == "OR" or key == "AND" or key == "NOT":
            logical_sql = _parse_logical_group(
                key,
                value,
                lambda sub_val, sub_prefix: _parse_where(model_name, sub_val, params, dialect, sub_prefix, self_ref=self_ref, col_prefix=col_prefix),
                prefix,
            )
            if logical_sql is not None:
                conditions.append(logical_sql)
        else:
            rel_key = resolve_relation_key(model_name, key)
            if rel_key is not None:
                if not isinstance(value, dict):
                    raise ValueError(f"Relation filter for '{rel_key}' must be a mapping or filter object")
                model_relations = get_relations_for_model(model_name)
                rel_sql = _parse_relation_filter(model_name, model_relations[rel_key], value, params, dialect, f"{prefix}{rel_key}_", self_ref=self_ref)
                if rel_sql:
                    conditions.append(rel_sql)
                continue

            resolved_key = resolve_field_name(model_name, key, strict=True)
            col = f"{col_prefix}{_quote(resolved_key, dialect)}"
            pname = _sanitize_param_name(f"{prefix}{resolved_key}")
            conditions.extend(_build_expr_conditions(col, resolved_key, value, params, dialect, pname))

    return " AND ".join(conditions)


def _build_having(
    having: Any,
    params: Dict[str, Any],
    dialect: str,
    by_fields: Optional[List[str]] = None,
    model_name: str = "",
    prefix: str = "having_",
) -> str:
    """Build a SQL HAVING clause from group_by(having=...) filters."""
    if having is None:
        return ""
    if _is_dataclass_instance(having):
        having = _normalize_dataclass_dict(having)
    if not isinstance(having, dict):
        raise ValueError("Having clause must be a mapping or filter dataclass")
    if not having:
        return ""

    conditions: List[str] = []
    by_field_set = {
        (resolve_field_name(model_name, f, strict=False) if model_name else str(f)).lower()
        for f in (by_fields or [])
    }

    for key, raw_value in having.items():
        value = _normalize_dataclass_dict(raw_value) if _is_dataclass_instance(raw_value) else raw_value
        if key == "OR" or key == "AND" or key == "NOT":
            logical_sql = _parse_logical_group(
                key,
                value,
                lambda sub_val, sub_prefix: _build_having(
                    sub_val, params, dialect, by_fields=by_fields, model_name=model_name, prefix=sub_prefix
                ),
                prefix,
            )
            if logical_sql is not None:
                conditions.append(logical_sql)
        elif key in _HAVING_AGGREGATES:
            sql_fn = _HAVING_AGGREGATES[key]
            if not isinstance(value, dict):
                raise ValueError(f"Having '{key}' filter must be a mapping or filter dataclass")
            for field, agg_filter in value.items():
                if field == "_all":
                    if key != "_count":
                        raise ValueError(f"Having '{key}' does not support '_all'; specify a field name")
                    expr = "COUNT(*)"
                    resolved_field = "_all"
                else:
                    resolved_field = resolve_field_name(model_name, field, strict=True) if model_name else field
                    expr = f"{sql_fn}({_quote(resolved_field, dialect)})"
                param_base = _sanitize_param_name(f"{prefix}{key}_{resolved_field}")
                conditions.extend(
                    _build_expr_conditions(expr, f"{key}.{resolved_field}", agg_filter, params, dialect, param_base)
                )
        elif str(key).startswith("_"):
            raise ValueError(f"Unknown having aggregate key '{key}'")
        else:
            resolved_key = resolve_field_name(model_name, key, strict=True) if model_name else key
            if by_field_set and resolved_key.lower() not in by_field_set:
                raise ValueError(
                    f"Field '{resolved_key}' in having must be included in group_by 'by' fields or wrapped in an aggregate (_count, _sum, _avg, _min, _max)"
                )
            param_base = _sanitize_param_name(f"{prefix}{resolved_key}")
            conditions.extend(
                _build_expr_conditions(_quote(resolved_key, dialect), resolved_key, value, params, dialect, param_base)
            )

    return " AND ".join(conditions)


def _format_order_expr(col_sql: str, sort_dir: str, nulls_opt: Optional[str], dialect: str) -> str:
    if nulls_opt is None:
        return f"{col_sql} {sort_dir}"
    if dialect in (DIALECT_POSTGRES, DIALECT_SQLITE):
        return f"{col_sql} {sort_dir} NULLS {nulls_opt}"
    null_rank, non_null_rank = (0, 1) if nulls_opt == "FIRST" else (1, 0)
    return f"CASE WHEN {col_sql} IS NULL THEN {null_rank} ELSE {non_null_rank} END ASC, {col_sql} {sort_dir}"


def _build_order_by(order_by: Any, dialect: str, model_name: Optional[str] = None) -> str:
    if not order_by:
        return ""
    if is_dataclass(order_by) and not isinstance(order_by, type):
        order_by = _normalize_dataclass_dict(order_by)
    if not order_by:
        return ""
    entries = order_by if isinstance(order_by, list) else [order_by]
    parts: List[str] = []
    for raw_entry in entries:
        entry = _normalize_dataclass_dict(raw_entry)
        if not entry:
            continue
        if not isinstance(entry, dict):
            raise ValueError("order_by entries must be mappings or OrderByInput dataclasses")
        for col, direction in entry.items():
            if direction is None:
                continue
            resolved_col = resolve_field_name(model_name, col, strict=True) if model_name else col
            sort_dir, nulls_opt = _normalize_sort_spec(direction)
            parts.append(_format_order_expr(_quote(resolved_col, dialect), sort_dir, nulls_opt, dialect))
    return f"ORDER BY {', '.join(parts)}" if parts else ""


def _build_group_order_by(
    order_by: Any,
    dialect: str,
    by_fields: Optional[List[str]] = None,
    model_name: str = "",
) -> str:
    """Build an ORDER BY clause for group_by(), supporting scalar grouped fields and aggregates."""
    if not order_by:
        return ""
    order_by = _normalize_dataclass_dict(order_by)
    if not order_by:
        return ""
    entries = order_by if isinstance(order_by, list) else [order_by]
    by_field_set = {
        (resolve_field_name(model_name, f, strict=False) if model_name else str(f)).lower()
        for f in (by_fields or [])
    }
    has_model_fields = bool(model_name and get_field_map_for_model(model_name))
    parts: List[str] = []

    for raw_entry in entries:
        entry = _normalize_dataclass_dict(raw_entry)
        if not entry:
            continue
        if not isinstance(entry, dict):
            raise ValueError("group_by order_by entries must be mappings or OrderByInput dataclasses")
        for key, raw_spec in entry.items():
            if raw_spec is None:
                continue
            if key == "_count":
                is_sort_obj = (
                    isinstance(raw_spec, dict)
                    and "sort" in raw_spec
                    and all(k in ("sort", "nulls") for k in raw_spec)
                    and ("nulls" in raw_spec or not has_model_fields or resolve_field_name(model_name, "sort", strict=False) != "sort")
                )
                if isinstance(raw_spec, str) or is_sort_obj:
                    sort_dir, nulls_opt = _normalize_sort_spec(raw_spec)
                    parts.append(_format_order_expr("COUNT(*)", sort_dir, nulls_opt, dialect))
                    continue
                if not isinstance(raw_spec, dict):
                    raise ValueError("order_by._count must be a sort direction, SortOrderInput, or a field mapping")
                sub_items = [(f, v) for f, v in raw_spec.items() if v is not None]
                if not sub_items:
                    raise ValueError("order_by._count must contain at least one field")
                for agg_field, agg_spec in sub_items:
                    sort_dir, nulls_opt = _normalize_sort_spec(agg_spec)
                    if agg_field == "_all":
                        parts.append(_format_order_expr("COUNT(*)", sort_dir, nulls_opt, dialect))
                    else:
                        resolved_agg = resolve_field_name(model_name, agg_field, strict=True) if model_name else agg_field
                        parts.append(_format_order_expr(f"COUNT({_quote(resolved_agg, dialect)})", sort_dir, nulls_opt, dialect))
            elif key in _HAVING_AGGREGATES:
                sql_fn = _HAVING_AGGREGATES[key]
                if not isinstance(raw_spec, dict):
                    raise ValueError(f"order_by.{key} must be a mapping of field names to sort directions")
                sub_items = [(f, v) for f, v in raw_spec.items() if v is not None]
                if not sub_items:
                    raise ValueError(f"order_by.{key} must contain at least one field")
                for agg_field, agg_spec in sub_items:
                    if agg_field == "_all":
                        raise ValueError(f"order_by.{key} does not support '_all'")
                    resolved_agg = resolve_field_name(model_name, agg_field, strict=True) if model_name else agg_field
                    sort_dir, nulls_opt = _normalize_sort_spec(agg_spec)
                    parts.append(_format_order_expr(f"{sql_fn}({_quote(resolved_agg, dialect)})", sort_dir, nulls_opt, dialect))
            elif str(key).startswith("_"):
                raise ValueError(f"Unknown order_by aggregate key '{key}'")
            else:
                resolved_key = resolve_field_name(model_name, key, strict=True) if model_name else key
                if by_field_set and resolved_key.lower() not in by_field_set:
                    raise ValueError(
                        f"Field '{resolved_key}' in order_by must be included in group_by 'by' fields or wrapped in an aggregate (_count, _sum, _avg, _min, _max)"
                    )
                sort_dir, nulls_opt = _normalize_sort_spec(raw_spec)
                parts.append(_format_order_expr(_quote(resolved_key, dialect), sort_dir, nulls_opt, dialect))

    return f"ORDER BY {', '.join(parts)}" if parts else ""


def normalize_distinct_fields(distinct: Any, model_name: Optional[str] = None) -> List[str]:
    """Validates and deduplicates `distinct` scalar field names (`str` or sequence)."""
    if distinct is None:
        return []
    if isinstance(distinct, str):
        raw = [distinct]
    elif isinstance(distinct, (list, tuple)):
        if not distinct:
            return []
        raw = list(distinct)
    else:
        raise ValueError("distinct must be a field name or a list of field names")

    seen = set()
    out: List[str] = []
    for entry in raw:
        if not isinstance(entry, str) or not entry.strip():
            raise ValueError("distinct must contain only non-empty field name strings")
        trimmed = entry.strip()
        resolved = resolve_field_name(model_name, trimmed, strict=True) if model_name else trimmed
        if resolved not in seen:
            seen.add(resolved)
            out.append(resolved)
    return out


def normalize_omit_fields(omit: Any, model_name: Optional[str] = None, select: Any = None) -> List[str]:
    """Validates and normalizes `omit` field-exclusion dicts or dataclasses, enforcing mutual exclusion with `select`."""
    if omit is None:
        return []
    if select is not None:
        raise ValueError(f"Cannot use both select and omit on '{model_name or 'model'}'")
    if is_dataclass(omit) and not isinstance(omit, type):
        raw_items = [(f.name, getattr(omit, f.name)) for f in dc_fields(omit)]
    elif isinstance(omit, dict):
        raw_items = [(str(k), v) for k, v in omit.items()]
    else:
        raise TypeError("omit must be a dict or dataclass mapping field names to booleans")

    seen = set()
    out: List[str] = []
    for raw_key, flag in raw_items:
        trimmed = raw_key.strip()
        if not trimmed:
            raise TypeError("omit must contain only non-empty field name strings")
        if flag is not None and not isinstance(flag, bool):
            raise TypeError(f"omit value for '{trimmed}' must be a boolean")
        resolved = resolve_field_name(model_name, trimmed, strict=True) if model_name else trimmed
        if flag is True and resolved not in seen:
            seen.add(resolved)
            out.append(resolved)
    return out


class An5NotFoundError(LookupError):
    """Raised by `find_first_or_throw` and `find_unique_or_throw` when no matching record exists."""

    code = "P2025"

    def __init__(self, message: Optional[str] = None, model_name: Optional[str] = None):
        msg = message or (f"No {model_name} record found" if model_name else "No record found")
        super().__init__(msg)
        self.code = "P2025"
        self.model_name = model_name
        self.meta = {"modelName": model_name} if model_name else {}


class An5DatabaseError(Exception):
    """Normalized database constraint/value error (`P2002`, `P2003`, `P2011`, `P2000`)."""

    def __init__(
        self,
        message: str,
        code: str,
        driver_code: Optional[Any] = None,
        dialect: Optional[str] = None,
        meta: Optional[Dict[str, Any]] = None,
        cause: Optional[BaseException] = None,
    ):
        super().__init__(message)
        self.code = code
        self.driver_code = driver_code
        self.dialect = dialect
        self.meta = dict(meta or {})
        self.cause = cause


def _classify_sql_error(exc: BaseException, dialect: Optional[str] = None) -> Tuple[Optional[str], Optional[Any]]:
    pgcode = getattr(exc, "pgcode", None) or getattr(exc, "sqlstate", None)
    errno = getattr(exc, "errno", None)
    if errno is None:
        args = getattr(exc, "args", ())
        if args and isinstance(args[0], int):
            errno = args[0]
    sqlite_code = getattr(exc, "sqlite_errorcode", None)
    sqlite_name = getattr(exc, "sqlite_errorname", None)
    msg = str(exc).lower()

    if dialect == DIALECT_POSTGRES or (not dialect and pgcode in ("23505", "23503", "23502", "22001")):
        if pgcode == "23505" or "duplicate key value violates unique constraint" in msg:
            return "P2002", pgcode or "23505"
        if pgcode == "23503":
            return "P2003", pgcode
        if pgcode == "23502":
            return "P2011", pgcode
        if pgcode == "22001":
            return "P2000", pgcode

    if dialect == DIALECT_MYSQL or (not dialect and errno in (1062, 1216, 1217, 1451, 1452, 1048, 1364, 1406)):
        if errno == 1062 or "duplicate entry" in msg:
            return "P2002", errno or 1062
        if errno in (1216, 1217, 1451, 1452) or "foreign key constraint" in msg:
            return "P2003", errno
        if errno in (1048, 1364) or "cannot be null" in msg:
            return "P2011", errno
        if errno == 1406 or "data too long" in msg:
            return "P2000", errno

    if dialect == DIALECT_SQLITE or (not dialect and (sqlite_code is not None or sqlite_name is not None)):
        if sqlite_code in (1555, 2067) or sqlite_name in ("SQLITE_CONSTRAINT_PRIMARYKEY", "SQLITE_CONSTRAINT_UNIQUE") or "unique constraint failed" in msg:
            return "P2002", sqlite_code or sqlite_name
        if sqlite_code == 787 or sqlite_name == "SQLITE_CONSTRAINT_FOREIGNKEY" or "foreign key constraint failed" in msg:
            return "P2003", sqlite_code or sqlite_name
        if sqlite_code == 1299 or sqlite_name == "SQLITE_CONSTRAINT_NOTNULL" or "not null constraint failed" in msg:
            return "P2011", sqlite_code or sqlite_name

    if dialect == DIALECT_MSSQL:
        if "2601" in msg or "2627" in msg or "cannot insert duplicate key" in msg or "violation of primary key constraint" in msg or "violation of unique key constraint" in msg:
            return "P2002", 2627 if "2627" in msg else 2601
        if "547" in msg or "foreign key constraint" in msg or "reference constraint" in msg:
            return "P2003", 547
        if "515" in msg or "cannot insert the value null" in msg:
            return "P2011", 515
        if "2628" in msg or "8152" in msg or "string or binary data would be truncated" in msg:
            return "P2000", 2628 if "2628" in msg else 8152

    return None, None


def normalize_database_error(
    exc: BaseException,
    dialect: Optional[str] = None,
    extra_meta: Optional[Dict[str, Any]] = None,
) -> BaseException:
    """Map known SQL driver constraint errors into `An5DatabaseError`, preserving original message and cause."""
    if isinstance(exc, (An5DatabaseError, An5NotFoundError)):
        return exc
    code, driver_code = _classify_sql_error(exc, dialect)
    if code is None:
        return exc

    meta: Dict[str, Any] = dict(extra_meta or {})
    if dialect:
        meta["dialect"] = dialect
    if driver_code is not None:
        meta["driverCode"] = driver_code
    diag = getattr(exc, "diag", None)
    if diag is not None:
        for attr, key in (
            ("constraint_name", "constraint"),
            ("table_name", "table"),
            ("column_name", "column"),
            ("message_detail", "detail"),
        ):
            val = getattr(diag, attr, None)
            if isinstance(val, str) and val:
                meta[key] = val

    return An5DatabaseError(
        str(exc) or f"Database error ({code})",
        code=code,
        driver_code=driver_code,
        dialect=dialect,
        meta=meta,
        cause=exc,
    )


def normalize_cursor_pagination(cursor: Any, skip: Any = 0, take: Any = None) -> Dict[str, Any]:
    """Validates cursor, skip, and integer take (including negative backward take with cursor)."""
    has_cursor = cursor is not None
    if isinstance(skip, bool) or (skip is not None and (not isinstance(skip, int) or skip < 0)):
        raise ValueError("skip must be a non-negative integer")
    parsed_skip = int(skip or 0)

    has_take = take is not None
    if has_take and (isinstance(take, bool) or not isinstance(take, int)):
        raise ValueError("take must be an integer")
    parsed_take = int(take) if has_take else 0

    return {
        "has_cursor": has_cursor,
        "skip": parsed_skip,
        "has_take": has_take,
        "take": parsed_take,
        "is_backward": has_take and parsed_take < 0,
        "abs_take": abs(parsed_take) if has_take else 0,
    }


# ─── Table name resolution ─────────────────────────────────────────────────────────

def _resolve_table(model_name: str) -> str:
    key = resolve_model_key(model_name)
    if key in model_to_table:
        return model_to_table[key]
    return model_name


def _split_qualified(t: str) -> List[str]:
    """Splits `schema.table` without cutting a dot that sits inside brackets.

    The generated metadata is always MSSQL-shaped: `[dbo].[users]`. A plain
    `split(".")` yields `['[dbo]', '[users]']` — right for MSSQL, but moving to
    PostgreSQL/SQLite means stripping the old brackets and re-quoting for the
    target dialect, otherwise `[dbo].[users]` stays as-is and the table name
    comes out wrong.
    """
    parts: List[str] = []
    buf: List[str] = []
    open_ch = ""
    close_ch = ""
    for ch in t:
        if open_ch:
            buf.append(ch)
            if ch == close_ch:
                open_ch = ""
                close_ch = ""
            continue
        if ch in ("[", '"', "`"):
            open_ch, close_ch = ch, ("]" if ch == "[" else ch)
            buf.append(ch)
            continue
        if ch == ".":
            parts.append("".join(buf))
            buf = []
            continue
        buf.append(ch)
    parts.append("".join(buf))
    return [p for p in parts if p]


def _quote_table(t: str, dialect: str) -> str:
    # Never return an already bracketed `[...]` name as-is: that quoting is only
    # correct on MSSQL. Other dialects have to strip it and re-quote, or the
    # previous dialect's brackets follow the name into the new dialect.
    parts = _split_qualified(str(t))
    if (
        dialect in (DIALECT_SQLITE, DIALECT_MYSQL)
        and len(parts) == 2
        and _strip_wrapping(_strip_wrapping(_strip_wrapping(parts[0], "[", "]"), '"', '"'), "`", "`").lower() == "dbo"
    ):
        parts = parts[1:]
    if not parts:
        parts = [str(t)]
    return ".".join(_quote(p, dialect) for p in parts)


# ─── Portable raw SQL placeholder translation ──────────────────────────────────────

_DOLLAR_PARAM_RE = re.compile(r"\$([1-9]\d*)(?!\w)")
_DOLLAR_TAG_RE = re.compile(r"\$([A-Za-z_][A-Za-z0-9_]*)?\$")
_QMARK_PARAM_RE = re.compile(r"(?<!\?)\?(?![?&|])")
_PERCENT_S_RE = re.compile(r"(%%)|(%s)")


def _scan_sql_chunks(query: str, allow_backslash_escape: bool = False) -> List[Tuple[str, str]]:
    """Split SQL into ('code' | 'literal', slice) segments outside literals, comments, identifiers, and $$ blocks."""
    chunks: List[Tuple[str, str]] = []
    n = len(query)
    i = 0
    code_start = 0

    def _flush_code(end: int) -> None:
        if end > code_start:
            chunks.append(("code", query[code_start:end]))

    while i < n:
        ch = query[i]

        # Single-line comment
        if ch == "-" and i + 1 < n and query[i + 1] == "-":
            _flush_code(i)
            end = query.find("\n", i + 2)
            end = n if end == -1 else end + 1
            chunks.append(("literal", query[i:end]))
            i = code_start = end
            continue

        # Block comment
        if ch == "/" and i + 1 < n and query[i + 1] == "*":
            _flush_code(i)
            end = query.find("*/", i + 2)
            end = n if end == -1 else end + 2
            chunks.append(("literal", query[i:end]))
            i = code_start = end
            continue

        # PostgreSQL dollar-quoted block ($$...$$ or $tag$...$tag$)
        if ch == "$":
            tag_match = _DOLLAR_TAG_RE.match(query, i)
            if tag_match:
                _flush_code(i)
                delim = tag_match.group(0)
                close = query.find(delim, i + len(delim))
                end = n if close == -1 else close + len(delim)
                chunks.append(("literal", query[i:end]))
                i = code_start = end
                continue

        # Single-quoted string literal (handle PostgreSQL E'...' and MySQL backslash escapes)
        if ch == "'":
            _flush_code(i)
            escapable = allow_backslash_escape or (
                i > 0
                and query[i - 1] in ("e", "E")
                and (i == 1 or not (query[i - 2].isalnum() or query[i - 2] == "_"))
            )
            j = i + 1
            while j < n:
                cur = query[j]
                if escapable and cur == "\\":
                    j += 2
                    continue
                if cur == "'":
                    if j + 1 < n and query[j + 1] == "'":
                        j += 2
                        continue
                    j += 1
                    break
                j += 1
            chunks.append(("literal", query[i:j]))
            i = code_start = j
            continue

        # Double-quoted or backtick identifier
        if ch in ('"', "`"):
            _flush_code(i)
            j = i + 1
            while j < n:
                if query[j] == ch:
                    if j + 1 < n and query[j + 1] == ch:
                        j += 2
                        continue
                    j += 1
                    break
                j += 1
            chunks.append(("literal", query[i:j]))
            i = code_start = j
            continue

        # Bracketed identifier ([...])
        if ch == "[":
            _flush_code(i)
            j = i + 1
            while j < n:
                if query[j] == "]":
                    if j + 1 < n and query[j + 1] == "]":
                        j += 2
                        continue
                    j += 1
                    break
                j += 1
            chunks.append(("literal", query[i:j]))
            i = code_start = j
            continue

        i += 1

    _flush_code(n)
    return chunks


def _escape_unpaired_percents(text: str) -> str:
    return re.sub(r"(%%)|%", lambda m: m.group(1) or "%%", text)


def _has_code_percent_s(chunks: List[Tuple[str, str]]) -> bool:
    for kind, text in chunks:
        if kind != "code":
            continue
        for match in _PERCENT_S_RE.finditer(text):
            if match.group(2) is not None:
                return True
    return False


def prepare_raw_query(query: str, values: List[Any], dialect: str) -> Tuple[str, List[Any]]:
    """Translate positional `$1`/`?` placeholders to the target Python driver style.

    Preserves string literals, comments, quoted identifiers, and PostgreSQL
    dollar-quoted blocks (`$$...$$`). Supports `$N` reuse/reordering and escapes
    literal `%` outside driver placeholders when rewriting into `%s` queries.
    """
    if not values:
        return query, []

    chunks = _scan_sql_chunks(query, allow_backslash_escape=(dialect == DIALECT_MYSQL))
    has_dollar = any(kind == "code" and _DOLLAR_PARAM_RE.search(text) for kind, text in chunks)
    has_qmark = any(kind == "code" and _QMARK_PARAM_RE.search(text) for kind, text in chunks)
    has_percent_s = _has_code_percent_s(chunks)
    use_percent_s = dialect in (DIALECT_POSTGRES, DIALECT_MYSQL)
    target = "%s" if use_percent_s else "?"

    if has_dollar and not (has_percent_s if use_percent_s else has_qmark):
        bound: List[Any] = []
        rewritten: List[str] = []
        for kind, text in chunks:
            if kind != "code":
                rewritten.append(_escape_unpaired_percents(text) if use_percent_s else text)
                continue

            out_parts: List[str] = []
            last = 0
            for match in _DOLLAR_PARAM_RE.finditer(text):
                pos = int(match.group(1)) - 1
                if pos < 0 or pos >= len(values):
                    continue
                seg = text[last:match.start()]
                out_parts.append(_escape_unpaired_percents(seg) if use_percent_s else seg)
                out_parts.append(target)
                bound.append(values[pos])
                last = match.end()
            tail = text[last:]
            out_parts.append(_escape_unpaired_percents(tail) if use_percent_s else tail)
            rewritten.append("".join(out_parts))

        if bound:
            return "".join(rewritten), bound
        return query, list(values)

    if use_percent_s and has_qmark and not has_percent_s:
        bound = []
        rewritten = []
        idx = 0
        for kind, text in chunks:
            if kind != "code":
                rewritten.append(_escape_unpaired_percents(text))
                continue

            out_parts = []
            last = 0
            for match in _QMARK_PARAM_RE.finditer(text):
                if idx >= len(values):
                    break
                seg = text[last:match.start()]
                out_parts.append(_escape_unpaired_percents(seg))
                out_parts.append("%s")
                bound.append(values[idx])
                idx += 1
                last = match.end()
            tail = text[last:]
            out_parts.append(_escape_unpaired_percents(tail))
            rewritten.append("".join(out_parts))

        if bound:
            return "".join(rewritten), bound
        return query, list(values)

    if not use_percent_s and has_percent_s and not has_qmark:
        idx = 0
        rewritten = []
        changed = False
        for kind, text in chunks:
            if kind != "code":
                rewritten.append(text)
                continue
            out_parts = []
            last = 0
            for match in _PERCENT_S_RE.finditer(text):
                if match.group(2) is None or idx >= len(values):
                    continue
                out_parts.append(text[last:match.start()])
                out_parts.append("?")
                idx += 1
                changed = True
                last = match.end()
            out_parts.append(text[last:])
            rewritten.append("".join(out_parts))
        if changed:
            return "".join(rewritten), list(values)

    return query, list(values)


_ISOLATION_LEVEL_MAP: Dict[str, Tuple[str, str]] = {
    "readuncommitted": ("ReadUncommitted", "READ UNCOMMITTED"),
    "readcommitted": ("ReadCommitted", "READ COMMITTED"),
    "repeatableread": ("RepeatableRead", "REPEATABLE READ"),
    "serializable": ("Serializable", "SERIALIZABLE"),
    "snapshot": ("Snapshot", "SNAPSHOT"),
}


def normalize_transaction_options(
    isolation_level: Optional[str] = None,
    timeout: Optional[float] = None,
    dialect: Optional[str] = None,
) -> Tuple[Optional[str], Optional[str], Optional[float], Optional[int]]:
    """Validate transaction isolation_level and timeout (seconds) per dialect."""
    canonical_level: Optional[str] = None
    sql_level: Optional[str] = None

    if isolation_level is not None:
        if not isinstance(isolation_level, str) or not isolation_level.strip():
            raise ValueError("Transaction isolation_level must be a non-empty string")
        key = re.sub(r"[\s_-]+", "", isolation_level.strip().lower())
        mapped = _ISOLATION_LEVEL_MAP.get(key)
        if mapped is None:
            raise ValueError(
                f'Unsupported transaction isolation_level: "{isolation_level}". '
                "Expected one of ReadUncommitted, ReadCommitted, RepeatableRead, Serializable, or Snapshot."
            )
        canonical_level, sql_level = mapped
        if dialect in (DIALECT_POSTGRES, DIALECT_MYSQL) and canonical_level == "Snapshot":
            raise ValueError(f"{dialect} transactions do not support Snapshot isolation_level")
        if dialect == DIALECT_SQLITE and canonical_level not in ("Serializable", "ReadUncommitted"):
            raise ValueError(
                "SQLite only supports Serializable and ReadUncommitted transaction isolation levels; "
                f'received "{canonical_level}"'
            )

    timeout_sec: Optional[float] = None
    timeout_ms: Optional[int] = None
    if timeout is not None:
        if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or timeout <= 0:
            raise ValueError("Transaction timeout must be a positive finite number of seconds")
        timeout_sec = float(timeout)
        timeout_ms = max(1, int(math.ceil(timeout_sec * 1000.0)))

    return canonical_level, sql_level, timeout_sec, timeout_ms


def run_middleware_chain(
    middlewares: List[Any],
    model: Optional[str],
    action: str,
    initial_args: Any,
    terminal,
) -> Any:
    """Execute registered adapter middlewares in order with non-reentrant terminal dispatch."""
    if not middlewares:
        return terminal(initial_args)
    state = {"idx": 0}
    sentinel = object()

    def _step(current_args: Any) -> Any:
        if state["idx"] >= len(middlewares):
            return terminal(current_args)
        mw = middlewares[state["idx"]]
        state["idx"] += 1
        return mw(
            {
                "model": model,
                "action": action,
                "args": current_args,
                "run": lambda next_args=sentinel: _step(current_args if next_args is sentinel else next_args),
            }
        )

    return _step(initial_args)

