from typing import Dict
from urllib.parse import quote, urlparse, urlunparse

try:
    import psycopg2
    import psycopg2.extras
    PSYCOPG2_AVAILABLE = True
except ImportError:
    psycopg2 = None
    PSYCOPG2_AVAILABLE = False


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
            if "," in val or ":" in val:
                sep = max(val.rfind(","), val.rfind(":"))
                maybe_port = val[sep + 1 :].strip()
                if maybe_port.isdigit():
                    host = val[:sep].strip()
                    port = maybe_port
                    continue
            host = val
        elif key == "port":
            port = val
        elif key in ("database", "initial catalog"):
            database = val
        elif key in ("username", "user", "user id", "uid"):
            user = val
        elif key in ("password", "pwd"):
            password = val
        elif key in ("sslmode", "ssl mode"):
            extra["sslmode"] = val.lower()
        elif raw_key.strip() and val:
            extra[raw_key.strip()] = val

    auth = ""
    if user:
        auth = f"{quote(user, safe='')}:{quote(password, safe='')}@"
    host_port = f"{host}:{port}" if port else host
    path = f"/{quote(database, safe='')}" if database else ""
    query = "&".join(f"{quote(k, safe='')}={quote(v, safe='')}" for k, v in extra.items())
    return f"postgres://{auth}{host_port}{path}" + (f"?{query}" if query else "")


def connect(connection_string: str):
    if not PSYCOPG2_AVAILABLE:
        raise ImportError("psycopg2 is required: pip install psycopg2-binary")
    conn = psycopg2.connect(normalize_connection_string(connection_string))
    # Default to autocommit=True so standalone writes outside adapter.transaction()
    # persist cleanly, matching sqlite and mssql providers.
    conn.autocommit = True
    return conn


def placeholder() -> str:
    return "%s"
