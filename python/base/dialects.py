import re

DIALECT_MSSQL = "mssql"
DIALECT_POSTGRES = "postgres"
DIALECT_MYSQL = "mysql"
DIALECT_SQLITE = "sqlite"

_SQLITE_SUFFIXES = (".db", ".sqlite", ".sqlite3")
_SQLITE_ADO_RE = re.compile(
    r"(?:^|;)\s*(?:data\s*source|datasource)\s*=\s*(?::memory:|[^;]*\.(?:sqlite|sqlite3|db))(?:\s*(?:;|$))",
    re.IGNORECASE,
)
_MYSQL_ADO_RE = re.compile(
    r"(?:^|;)\s*(?:port\s*=\s*3306\b|(?:allowpublickeyretrieval|allowuservariables)\s*=)",
    re.IGNORECASE,
)
_PG_PORT_RE = re.compile(r"(?:^|;|\s)port\s*=\s*5432\b", re.IGNORECASE)
_PG_HOST_RE = re.compile(r"(?:^|;|\s)host\s*=", re.IGNORECASE)
_PG_HINT_RE = re.compile(
    r"(?:^|;|\s)(?:dbname|sslmode|ssl\s*mode|username|database|user|user\s*id|uid|password|pwd)\s*=",
    re.IGNORECASE,
)


def detect_dialect(connection_string: str) -> str:
    raw = (connection_string or "").strip()
    cs = raw.lower()
    if not cs:
        return DIALECT_MSSQL
    if cs.startswith(("postgres://", "postgresql://")):
        return DIALECT_POSTGRES
    if cs.startswith(("mysql://", "mysql2://", "mariadb://")):
        return DIALECT_MYSQL
    if cs.startswith(("mssql://", "sqlserver://")):
        return DIALECT_MSSQL

    base_path = cs.split("?", 1)[0]
    if (
        cs == ":memory:"
        or cs.startswith("sqlite:")
        or cs.startswith("file:")
        or base_path.endswith(_SQLITE_SUFFIXES)
        or _SQLITE_ADO_RE.search(raw)
    ):
        return DIALECT_SQLITE
    if _MYSQL_ADO_RE.search(raw):
        return DIALECT_MYSQL
    if _PG_PORT_RE.search(raw) or (_PG_HOST_RE.search(raw) and _PG_HINT_RE.search(raw)):
        return DIALECT_POSTGRES
    return DIALECT_MSSQL
