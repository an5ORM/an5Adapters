import re
from typing import Dict, Optional
from urllib.parse import parse_qs, unquote, urlparse

try:
    import pyodbc
    PYODBC_AVAILABLE = True
except ImportError:
    pyodbc = None
    PYODBC_AVAILABLE = False


def _resolve_odbc_driver() -> str:
    if PYODBC_AVAILABLE and pyodbc is not None:
        try:
            installed = pyodbc.drivers()
            for candidate in (
                "ODBC Driver 18 for SQL Server",
                "ODBC Driver 17 for SQL Server",
                "ODBC Driver 13 for SQL Server",
                "FreeTDS",
            ):
                if candidate in installed:
                    return candidate
        except Exception:
            pass
    return "ODBC Driver 17 for SQL Server"


def _is_leading_uri_authority(part: str) -> bool:
    eq = part.find("=")
    if eq < 0:
        return True
    for sep in ("?", "/", "@"):
        idx = part.find(sep)
        if 0 <= idx < eq:
            return True
    return False


def _split_host_port(raw: str, default_port: str = "1433"):
    trimmed = raw.strip()
    if not trimmed:
        return "", default_port
    if trimmed.startswith("["):
        match = re.match(r"^\[([^\]]+)\](?:[:,]\s*(\d+))?$", trimmed)
        if match:
            return match.group(1).strip(), match.group(2) or default_port
        return trimmed.strip("[]").strip(), default_port
    comma = trimmed.rfind(",")
    if comma > 0:
        maybe_port = trimmed[comma + 1 :].strip()
        if maybe_port.isdigit():
            return trimmed[:comma].strip(), maybe_port
    first_colon = trimmed.find(":")
    last_colon = trimmed.rfind(":")
    if last_colon > 0 and first_colon == last_colon:
        maybe_port = trimmed[last_colon + 1 :].strip()
        if maybe_port.isdigit():
            return trimmed[:last_colon].strip(), maybe_port
    return trimmed, default_port


def parse_connection_string(url: str, driver: Optional[str] = None) -> str:
    """Convert sqlserver://, mssql://, RFC URIs, or ADO strings into a pyodbc connection string."""
    trimmed = (url or "").strip()
    lower = trimmed.lower()
    work = trimmed
    has_uri_scheme = False
    if lower.startswith("sqlserver://"):
        work = trimmed[len("sqlserver://") :]
        has_uri_scheme = True
    elif lower.startswith("mssql://"):
        work = trimmed[len("mssql://") :]
        has_uri_scheme = True

    parts = work.split(";")
    config: Dict[str, str] = {"server": "", "port": "1433"}
    kv_start = 0

    if has_uri_scheme and parts and _is_leading_uri_authority(parts[0]):
        leading = parts[0].strip()
        kv_start = 1
        if leading:
            parsed = urlparse("sqlserver://" + leading)
            if parsed.hostname:
                config["server"] = parsed.hostname
                if parsed.port:
                    config["port"] = str(parsed.port)
                if parsed.username is not None:
                    config["user"] = unquote(parsed.username)
                if parsed.password is not None:
                    config["password"] = unquote(parsed.password)
                db_path = (parsed.path or "").lstrip("/")
                if db_path:
                    config["database"] = unquote(db_path)
                for qk, qvals in parse_qs(parsed.query, keep_blank_values=True).items():
                    if not qvals:
                        continue
                    qkl = qk.lower()
                    qv = qvals[0]
                    if qkl in ("database", "databasename"):
                        config["database"] = qv
                    elif qkl in ("user", "user id", "uid"):
                        config["user"] = qv
                    elif qkl in ("password", "pwd"):
                        config["password"] = qv
                    elif qkl == "encrypt":
                        config["encrypt"] = "yes" if qv.lower() in ("true", "yes", "1") else "no"
                    elif qkl == "trustservercertificate":
                        config["trust"] = "yes" if qv.lower() in ("true", "yes", "1") else "no"
                    elif qkl == "driver":
                        config["driver"] = qv
            else:
                host, port = _split_host_port(leading)
                config["server"] = host
                config["port"] = port

    for part in parts[kv_start:]:
        if "=" not in part:
            continue
        k, _, v = part.partition("=")
        k = k.strip().lower()
        v = v.strip()
        if k in ("server", "data source", "host", "address"):
            host, port = _split_host_port(v, config.get("port", "1433"))
            config["server"] = host
            config["port"] = port
        elif k == "port" and v:
            config["port"] = v
        elif k in ("database", "databasename", "initial catalog"):
            config["database"] = v
        elif k in ("user", "user id", "uid"):
            config["user"] = v
        elif k in ("password", "pwd"):
            config["password"] = v
        elif k == "encrypt":
            config["encrypt"] = "yes" if v.lower() in ("true", "yes", "1") else "no"
        elif k == "trustservercertificate":
            config["trust"] = "yes" if v.lower() in ("true", "yes", "1") else "no"
        elif k == "driver" and v:
            config["driver"] = v.strip("{}")

    selected_driver = driver or config.get("driver") or _resolve_odbc_driver()
    encrypt = config.get("encrypt", "yes")
    trust = config.get("trust", "yes")
    if "user" in config:
        return (
            f"DRIVER={{{selected_driver}}};"
            f"SERVER={config['server']},{config['port']};"
            f"DATABASE={config.get('database', '')};"
            f"UID={config['user']};"
            f"PWD={config.get('password', '')};"
            f"Encrypt={encrypt};TrustServerCertificate={trust};"
        )
    # Windows integrated authentication
    return (
        f"DRIVER={{{selected_driver}}};"
        f"SERVER={config['server']},{config['port']};"
        f"DATABASE={config.get('database', '')};"
        f"Trusted_Connection=yes;"
        f"Encrypt={encrypt};TrustServerCertificate={trust};"
    )


def connect(connection_string: str):
    if not PYODBC_AVAILABLE:
        raise ImportError("pyodbc is required: pip install pyodbc")
    return pyodbc.connect(parse_connection_string(connection_string), autocommit=True)


def placeholder() -> str:
    return "?"
