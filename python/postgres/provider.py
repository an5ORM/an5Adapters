import re
from typing import Dict, Optional, Tuple
from urllib.parse import quote, urlparse, urlunparse

try:
    import psycopg2
    import psycopg2.extras
    import psycopg2.pool
    PSYCOPG2_AVAILABLE = True
except ImportError:
    psycopg2 = None
    PSYCOPG2_AVAILABLE = False


def _split_host_and_port(raw_value: str) -> Tuple[str, str]:
    trimmed = raw_value.strip()
    if not trimmed:
        return "", ""
    if trimmed.startswith("["):
        match = re.match(r"^\[([^\]]+)\](?::(\d+))?$", trimmed)
        if match:
            return match.group(1), match.group(2) or ""
        return trimmed.strip("[]"), ""
    comma = trimmed.rfind(",")
    if comma != -1:
        maybe_port = trimmed[comma + 1 :].strip()
        if maybe_port.isdigit():
            return trimmed[:comma].strip(), maybe_port
    first_colon = trimmed.find(":")
    last_colon = trimmed.rfind(":")
    if last_colon != -1 and first_colon == last_colon:
        maybe_port = trimmed[last_colon + 1 :].strip()
        if maybe_port.isdigit():
            return trimmed[:last_colon].strip(), maybe_port
    return trimmed, ""


def _normalize_sslmode(raw_value: str) -> str:
    mode = re.sub(r"[\s_-]+", "-", raw_value.strip().lower())
    if mode == "verifyfull":
        return "verify-full"
    if mode == "verifyca":
        return "verify-ca"
    return mode


def _unquote_keyword_value(raw: str) -> str:
    trimmed = raw.strip()
    if len(trimmed) >= 2 and trimmed[0] in ("'", '"') and trimmed[-1] == trimmed[0]:
        q = trimmed[0]
        inner = re.sub(r"\\(.)", r"\1", trimmed[1:-1])
        return inner.replace(q + q, q)
    return trimmed


def _has_unquoted_semicolon(raw: str) -> bool:
    quote_char: Optional[str] = None
    i = 0
    while i < len(raw):
        ch = raw[i]
        if quote_char:
            if ch == "\\":
                i += 2
                continue
            if ch == quote_char:
                quote_char = None
        else:
            if ch in ("'", '"'):
                quote_char = ch
            elif ch == ";":
                return True
        i += 1
    return False


def _split_semicolon_entries(raw: str) -> list:
    parts = []
    start = 0
    quote_char: Optional[str] = None
    i = 0
    while i < len(raw):
        ch = raw[i]
        if quote_char:
            if ch == "\\":
                i += 2
                continue
            if ch == quote_char:
                quote_char = None
        else:
            if ch in ("'", '"'):
                quote_char = ch
            elif ch == ";":
                parts.append(raw[start:i])
                start = i + 1
        i += 1
    parts.append(raw[start:])
    return parts


def _parse_keyword_pairs(raw: str) -> list:
    """Parse semicolon-delimited ADO strings or whitespace-delimited libpq keyword strings."""
    pairs = []
    if _has_unquoted_semicolon(raw):
        for raw_part in _split_semicolon_entries(raw):
            part = raw_part.strip()
            if not part or "=" not in part:
                continue
            raw_key, _, raw_val = part.partition("=")
            key = raw_key.strip()
            val = _unquote_keyword_value(raw_val)
            if key and val:
                pairs.append((key, val))
        return pairs

    i = 0
    n = len(raw)
    while i < n:
        while i < n and raw[i].isspace():
            i += 1
        if i >= n:
            break
        eq_idx = raw.find("=", i)
        if eq_idx == -1:
            break
        key = raw[i:eq_idx].strip()
        i = eq_idx + 1
        if i >= n:
            break
        if raw[i] in ("'", '"'):
            quote_char = raw[i]
            i += 1
            buf = []
            while i < n:
                ch = raw[i]
                if ch == "\\" and i + 1 < n:
                    buf.append(raw[i + 1])
                    i += 2
                    continue
                if ch == quote_char:
                    if i + 1 < n and raw[i + 1] == quote_char:
                        buf.append(quote_char)
                        i += 2
                        continue
                    i += 1
                    break
                buf.append(ch)
                i += 1
            val = "".join(buf)
        else:
            start = i
            while i < n and not raw[i].isspace():
                i += 1
            val = raw[start:i]
        if key and val:
            pairs.append((key, val))
    return pairs


def normalize_connection_string(url: str) -> str:
    """Normalize PostgreSQL URIs, libpq keyword strings, or ADO/ODBC strings for psycopg2."""
    trimmed = (url or "").strip()
    if not trimmed:
        return trimmed
    lower = trimmed.lower()
    if lower.startswith("postgres://") or lower.startswith("postgresql://"):
        parsed = urlparse(trimmed)
        if parsed.scheme.lower() == "postgresql":
            return urlunparse(("postgres", parsed.netloc, parsed.path, parsed.params, parsed.query, parsed.fragment))
        return trimmed
    if "=" not in trimmed:
        return trimmed

    # ADO/ODBC or libpq keyword-value format (Host=...;Port=5432;DbName=...; or host=... dbname=...)
    host = "localhost"
    port = ""
    database = ""
    user = ""
    password = ""
    extra: Dict[str, str] = {}
    for raw_key, val in _parse_keyword_pairs(trimmed):
        key = raw_key.strip().lower()
        normalized_key = re.sub(r"[\s_-]+", "", key)
        if normalized_key in ("host", "server", "datasource", "hostaddr"):
            parsed_host, parsed_port = _split_host_and_port(val)
            if parsed_host:
                host = parsed_host
            if parsed_port:
                port = parsed_port
        elif normalized_key == "port":
            port = val
        elif normalized_key in ("database", "initialcatalog", "dbname"):
            database = val
        elif normalized_key in ("username", "user", "userid", "uid"):
            user = val
        elif normalized_key in ("password", "pwd"):
            password = val
        elif normalized_key == "sslmode":
            if val:
                extra["sslmode"] = _normalize_sslmode(val)
        elif normalized_key in ("connecttimeout", "connectiontimeout", "timeout"):
            if val.isdigit():
                extra["connect_timeout"] = val
        elif raw_key.strip() and val:
            extra[raw_key.strip()] = val

    auth = ""
    if user:
        auth = f"{quote(user, safe='')}:{quote(password, safe='')}@"
    formatted_host = f"[{host}]" if ":" in host and not (host.startswith("[") and host.endswith("]")) else host
    host_port = f"{formatted_host}:{port}" if port else formatted_host
    path = f"/{quote(database, safe='')}" if database else ""
    query = "&".join(f"{quote(k, safe='')}={quote(v, safe='')}" for k, v in extra.items())
    return f"postgres://{auth}{host_port}{path}" + (f"?{query}" if query else "")


def connect(connection_string: str, connect_timeout: Optional[int] = None):
    if not PSYCOPG2_AVAILABLE:
        raise ImportError("psycopg2 is required: pip install psycopg2-binary")
    kwargs: Dict[str, object] = {}
    if connect_timeout is not None and connect_timeout > 0:
        kwargs["connect_timeout"] = int(connect_timeout)
    conn = psycopg2.connect(normalize_connection_string(connection_string), **kwargs)
    # Default to autocommit=True so standalone writes outside adapter.transaction()
    # persist cleanly, matching sqlite and mssql providers.
    conn.autocommit = True
    return conn


def create_pool(
    connection_string: str,
    minconn: int = 1,
    maxconn: int = 10,
    connect_timeout: Optional[int] = None,
):
    """Create a thread-safe psycopg2 connection pool with normalized DSN and optional timeout."""
    if minconn < 0:
        raise ValueError("pool_min must be non-negative")
    if maxconn <= 0 or maxconn < minconn:
        raise ValueError("pool_max must be positive and >= pool_min")
    if not PSYCOPG2_AVAILABLE:
        raise ImportError("psycopg2 is required: pip install psycopg2-binary")
    kwargs: Dict[str, object] = {}
    if connect_timeout is not None and connect_timeout > 0:
        kwargs["connect_timeout"] = int(connect_timeout)
    return psycopg2.pool.ThreadedConnectionPool(
        minconn,
        maxconn,
        normalize_connection_string(connection_string),
        **kwargs,
    )


def placeholder() -> str:
    return "%s"
