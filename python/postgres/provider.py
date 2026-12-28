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


def normalize_connection_string(url: str) -> str:
    """Normalize PostgreSQL URIs or ADO-style key-value strings for psycopg2."""
    trimmed = (url or "").strip()
    lower = trimmed.lower()
    if lower.startswith("postgres://") or lower.startswith("postgresql://"):
        parsed = urlparse(trimmed)
        if parsed.scheme.lower() == "postgresql":
            return urlunparse(("postgres", parsed.netloc, parsed.path, parsed.params, parsed.query, parsed.fragment))
        return trimmed

    # ADO/keyword-value format (Host=...;Port=5432;Database=...;Username=...;Password=...;SSL Mode=Require)
    host = "localhost"
    port = ""
    database = ""
    user = ""
    password = ""
    extra: Dict[str, str] = {}
    for raw_part in trimmed.split(";"):
        part = raw_part.strip()
        if not part or "=" not in part:
            continue
        raw_key, _, raw_val = part.partition("=")
        key = raw_key.strip().lower()
        val = raw_val.strip()
        if key in ("host", "server", "data source"):
            parsed_host, parsed_port = _split_host_and_port(val)
            if parsed_host:
                host = parsed_host
            if parsed_port:
                port = parsed_port
        elif key == "port":
            port = val
        elif key in ("database", "initial catalog"):
            database = val
        elif key in ("username", "user", "user id", "uid"):
            user = val
        elif key in ("password", "pwd"):
            password = val
        elif key in ("sslmode", "ssl mode"):
            if val:
                extra["sslmode"] = _normalize_sslmode(val)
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
