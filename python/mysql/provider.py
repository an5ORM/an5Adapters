"""MySQL / MariaDB connection parser and driver connector for the AN5 Python adapter."""

from typing import Any, Dict
from urllib.parse import parse_qs, quote, unquote, urlparse, urlunparse

try:
    import pymysql

    PYMYSQL_AVAILABLE = True
except ImportError:
    pymysql = None  # type: ignore
    PYMYSQL_AVAILABLE = False

try:
    import mysql.connector  # type: ignore

    MYSQL_CONNECTOR_AVAILABLE = True
except ImportError:
    mysql = None  # type: ignore
    MYSQL_CONNECTOR_AVAILABLE = False


def parse_connection_string(url: str) -> Dict[str, Any]:
    """Parse a MySQL/MariaDB URI or ADO keyword/value string into PyMySQL kwargs."""
    trimmed = (url or "").strip()
    lower = trimmed.lower()

    host = "localhost"
    port = 3306
    user = ""
    password = ""
    database = ""
    charset = "utf8mb4"
    connect_timeout = 10

    if lower.startswith(("mysql://", "mysql2://", "mariadb://")):
        rewritten = "mysql://" + trimmed[trimmed.index("://") + 3 :]
        parsed = urlparse(rewritten)
        if parsed.hostname:
            host = parsed.hostname
        if parsed.port:
            port = int(parsed.port)
        if parsed.username is not None:
            user = unquote(parsed.username)
        if parsed.password is not None:
            password = unquote(parsed.password)
        if parsed.path and parsed.path != "/":
            database = unquote(parsed.path.lstrip("/"))
        qs = parse_qs(parsed.query, keep_blank_values=False)
        if "charset" in qs and qs["charset"]:
            charset = qs["charset"][0]
        if "connect_timeout" in qs and qs["connect_timeout"]:
            try:
                connect_timeout = int(qs["connect_timeout"][0])
            except ValueError:
                pass
    else:
        for raw_part in trimmed.split(";"):
            part = raw_part.strip()
            if not part or "=" not in part:
                continue
            raw_key, _, raw_val = part.partition("=")
            key = raw_key.strip().lower()
            val = raw_val.strip()
            if key in ("host", "server", "data source", "address"):
                if "," in val or ":" in val:
                    sep = max(val.rfind(","), val.rfind(":"))
                    maybe_port = val[sep + 1 :].strip()
                    if maybe_port.isdigit():
                        host = val[:sep].strip() or host
                        port = int(maybe_port)
                        continue
                if val:
                    host = val
            elif key == "port" and val.isdigit():
                port = int(val)
            elif key in ("database", "initial catalog"):
                database = val
            elif key in ("username", "user", "user id", "uid"):
                user = val
            elif key in ("password", "pwd"):
                password = val
            elif key == "charset" and val:
                charset = val
            elif key in ("connect_timeout", "connect timeout") and val.isdigit():
                connect_timeout = int(val)

    kwargs: Dict[str, Any] = {
        "host": host,
        "port": port,
        "charset": charset,
        "connect_timeout": connect_timeout,
        "autocommit": True,
    }
    if user:
        kwargs["user"] = user
    if password:
        kwargs["password"] = password
    if database:
        kwargs["database"] = database
    return kwargs


def normalize_connection_string(url: str) -> str:
    """Normalize MySQL/MariaDB URIs or ADO strings into a canonical mysql:// URI."""
    trimmed = (url or "").strip()
    lower = trimmed.lower()
    if lower.startswith(("mysql2://", "mariadb://")):
        parsed = urlparse(trimmed)
        return urlunparse(("mysql", parsed.netloc, parsed.path, parsed.params, parsed.query, parsed.fragment))
    if lower.startswith("mysql://"):
        return trimmed
    params = parse_connection_string(trimmed)
    auth = ""
    if params.get("user"):
        auth = f"{quote(str(params['user']), safe='')}:{quote(str(params.get('password', '')), safe='')}@"
    db_part = f"/{quote(str(params['database']), safe='')}" if params.get("database") else ""
    return f"mysql://{auth}{params['host']}:{params['port']}{db_part}"


def connect(connection_string: str):
    kwargs = parse_connection_string(connection_string)
    if PYMYSQL_AVAILABLE:
        return pymysql.connect(**kwargs)
    if MYSQL_CONNECTOR_AVAILABLE:
        return mysql.connector.connect(**kwargs)  # type: ignore
    raise ImportError("pymysql is required for MySQL connections: pip install pymysql")


def placeholder() -> str:
    return "%s"
