"""Standalone Python runtime adapter for AN5 ORM."""

from typing import Dict, List, Optional, Any

try:
    from .base import DIALECT_MSSQL, DIALECT_MYSQL, DIALECT_POSTGRES, DIALECT_SQLITE, detect_dialect, set_adapter_metadata
    from .base.vectors import decode_vector, encode_vector, vector_distance
    from .base.vector_providers import (
        VectorProviderError,
        VectorStoreProvider,
        create_vector_store,
        is_vector_connection_string,
    )
    from .mssql import connect as connect_mssql
    from .mysql import connect as connect_mysql, normalize_connection_string as _normalize_mysql_connection_string
    from .postgres import connect as connect_postgres, normalize_connection_string as _normalize_postgres_connection_string
    from .sqlite import connect as connect_sqlite, is_memory as is_sqlite_memory, register_vector_functions as register_sqlite_vector_functions
    from .table_client import AdapterTableClient, ViewClient
except ImportError:
    from base import DIALECT_MSSQL, DIALECT_MYSQL, DIALECT_POSTGRES, DIALECT_SQLITE, detect_dialect, set_adapter_metadata
    from base.vectors import decode_vector, encode_vector, vector_distance
    from base.vector_providers import (
        VectorProviderError,
        VectorStoreProvider,
        create_vector_store,
        is_vector_connection_string,
    )
    from mssql import connect as connect_mssql
    from mysql import connect as connect_mysql, normalize_connection_string as _normalize_mysql_connection_string
    from postgres import connect as connect_postgres, normalize_connection_string as _normalize_postgres_connection_string
    from sqlite import connect as connect_sqlite, is_memory as is_sqlite_memory, register_vector_functions as register_sqlite_vector_functions
    from table_client import AdapterTableClient, ViewClient

# Backward-compatible aliases used by tests and older imports.
_detect_dialect = detect_dialect
try:
    from .mssql import parse_connection_string as _parse_connection_string
except ImportError:
    from mssql import parse_connection_string as _parse_connection_string

class An5Adapter:
    def __init__(
        self,
        connection_string: str,
        sqlite_vec: Optional[str] = None,
        vector_strategy: Optional[str] = None,
    ):
        self._conn_str = connection_string
        self._vector_store: Optional[VectorStoreProvider] = None
        self._vector_store_only: bool = False
        if is_vector_connection_string(connection_string):
            self._vector_store = create_vector_store(connection_string)
            self._vector_store_only = True
            self._dialect = DIALECT_SQLITE
        else:
            self._dialect = detect_dialect(connection_string)
        # SQLite only. `sqlite_vec` names the extension binary to load;
        # `vector_strategy` pins one of "sqlite-vec" | "udf" | "sql" | "memory"
        # instead of probing for the fastest one available.
        self._sqlite_vec = sqlite_vec
        self.vector_strategy = vector_strategy
        self._vector_supports: Dict[int, Any] = {}
        # The open connection of `transaction()`, when there is one. Every
        # statement in the callback has to use this very connection, otherwise a
        # rollback returns to a different, already committed connection — that
        # is "the error was raised but the data is still there".
        self._txn_conn = None
        # Long-lived connection for in-memory databases, because `:memory:` is
        # gone as soon as every connection is closed.
        self._conn = None

    def vector_store(self) -> Optional[VectorStoreProvider]:
        """Returns the configured external vector store provider, if any."""
        return self._vector_store

    def set_vector_store(self, store: Optional[VectorStoreProvider]) -> None:
        """Attaches an external vector store provider to this adapter."""
        self._vector_store = store

    @property
    def vector_store_only(self) -> bool:
        """True when configured with a vector-only connection string."""
        return self._vector_store_only

    def vector_health(self) -> Dict[str, Any]:
        """Health check for the configured external vector store."""
        if self._vector_store is None:
            return {"ok": False, "error": "No vector store configured."}
        return self._vector_store.health()

    def list_vector_collections(self) -> List[str]:
        """Discovers live collections/namespaces across external vector providers with configured fallback."""
        if self._vector_store is None:
            return []
        names = self._vector_store.list_vector_collections()
        if names:
            return names
        candidate = (
            getattr(self._vector_store, "collection", None)
            or getattr(self._vector_store, "class_name", None)
            or getattr(self._vector_store, "namespace", None)
        )
        return [candidate.strip()] if isinstance(candidate, str) and candidate.strip() else []

    def _connect(self):
        if self._vector_store_only:
            raise RuntimeError("Adapter is configured in vector-only mode and has no relational database connection.")
        if self._dialect == DIALECT_POSTGRES:
            return connect_postgres(self._conn_str)
        if self._dialect == DIALECT_MYSQL:
            return connect_mysql(self._conn_str)
        if self._dialect == DIALECT_SQLITE:
            conn = connect_sqlite(self._conn_str)
            support = register_sqlite_vector_functions(conn, self._sqlite_vec)
            support.capabilities()
            self._sqlite_vector_support = support
            return conn
        return connect_mssql(self._conn_str)

    def vector_support(self):
        """The SQLite vector hooks of the current connection, or None.

        They register the distance functions SQLite ranks with and load the
        sqlite-vec extension. A connection with none still searches, by falling
        back to `json_each` or to Python.
        """
        if self._dialect != DIALECT_SQLITE:
            return None
        conn, owned = self._acquire()
        try:
            return self._sqlite_vector_support
        finally:
            if owned:
                conn.close()

    def _acquire(self):
        """Returns (connection, whether we opened it and must close it)."""
        if self._txn_conn is not None:
            return self._txn_conn, False
        if self._dialect == DIALECT_SQLITE and is_sqlite_memory(self._conn_str):
            if self._conn is None:
                self._conn = self._connect()
            return self._conn, False
        return self._connect(), True

    def close(self):
        """Closes the long-lived connection (in-memory databases only)."""
        if self._conn is not None:
            try:
                self._conn.close()
            finally:
                self._conn = None

    def __enter__(self) -> "An5Adapter":
        return self

    def __exit__(self, exc_type, exc_val, exc_tb) -> None:
        self.close()

    def _to_dicts(self, cursor, query: str) -> List[Dict]:
        if cursor.description:
            cols = [col[0] for col in cursor.description]
            rows = cursor.fetchall() if cursor.description else []
            return [dict(zip(cols, row)) for row in rows]
        return []

    def exec(self, query: str, params: Optional[List] = None) -> List[Dict]:
        conn, owned = self._acquire()
        cursor = None
        try:
            cursor = conn.cursor()
            cursor.execute(query, params or [])
            return self._to_dicts(cursor, query)
        finally:
            if cursor is not None:
                try:
                    cursor.close()
                except Exception:
                    pass
            if owned:
                conn.close()

    def execute(self, query: str, params: Optional[List] = None) -> int:
        conn, owned = self._acquire()
        cursor = None
        try:
            cursor = conn.cursor()
            cursor.execute(query, params or [])
            return cursor.rowcount
        finally:
            if cursor is not None:
                try:
                    cursor.close()
                except Exception:
                    pass
            if owned:
                conn.close()

    def _execute_insert(self, query: str, params: Optional[List] = None) -> Any:
        conn, owned = self._acquire()
        cursor = None
        try:
            cursor = conn.cursor()
            cursor.execute(query, params or [])
            return getattr(cursor, "lastrowid", None)
        finally:
            if cursor is not None:
                try:
                    cursor.close()
                except Exception:
                    pass
            if owned:
                conn.close()

    def query_raw(self, query: str, *values) -> List[Dict]:
        return self.exec(query, list(values))

    def execute_raw(self, query: str, *values) -> int:
        return self.execute(query, list(values))

    def table(self, model_name: str) -> AdapterTableClient[Any]:
        return AdapterTableClient(self, model_name)

    def view(self, view_name: str) -> ViewClient:
        return ViewClient(self, view_name)

    def query_proc(self, proc_name: str, params: Optional[List] = None) -> List[Dict]:
        if self._dialect == DIALECT_SQLITE:
            # SQLite has no stored procedures. This used to fall through to the
            # MSSQL branch and generate `EXEC ...`, which is not valid SQL, and
            # the error only surfaced at the call. Saying so beats sending wrong
            # SQL.
            raise NotImplementedError(
                "SQLite has no stored procedures. Use the generated table client "
                "(db.<model>.*) or db.exec() with a parameterised query."
            )
        if self._dialect in (DIALECT_POSTGRES, DIALECT_MYSQL):
            placeholders = ", ".join(["%s"] * len(params or []))
            sql = f"CALL {proc_name}({placeholders})" if placeholders else f"CALL {proc_name}()"
        else:
            placeholders = ", ".join(["?"] * len(params or []))
            sql = f"EXEC {proc_name} {placeholders}" if placeholders else f"EXEC {proc_name}"
        return self.exec(sql, params or [])

    def execute_proc(self, proc_name: str, params: Optional[List] = None) -> int:
        if self._dialect == DIALECT_SQLITE:
            raise NotImplementedError(
                "SQLite has no stored procedures. Use the generated table client "
                "(db.<model>.*) or db.execute() with a parameterised query."
            )
        if self._dialect in (DIALECT_POSTGRES, DIALECT_MYSQL):
            placeholders = ", ".join(["%s"] * len(params or []))
            sql = f"CALL {proc_name}({placeholders})" if placeholders else f"CALL {proc_name}()"
        else:
            placeholders = ", ".join(["?"] * len(params or []))
            sql = f"EXEC {proc_name} {placeholders}" if placeholders else f"EXEC {proc_name}"
        return self.execute(sql, params or [])

    def __getattr__(self, model_name: str) -> AdapterTableClient:
        return self.table(model_name)

    def transaction(self, fn):
        if self._txn_conn is not None:
            raise RuntimeError("Nested transaction() is not supported")
        # In-memory database: the connection holding the data has to be reused.
        # Opening a new one here points at a different, empty database — the
        # table just created disappears and every statement in the transaction
        # fails.
        conn = self._conn if self._conn is not None else self._connect()
        owned = self._conn is None
        if self._dialect == DIALECT_SQLITE:
            # `sqlite3.Connection` has no `autocommit` attribute; transactions
            # are driven by `isolation_level`. The provider opens at `None`
            # (autocommit), so to get a transaction it has to be set back to `""`
            # and sqlite3 opens an implicit BEGIN before each DML statement —
            # only then do `commit()`/`rollback()` do anything.
            conn.isolation_level = ""
        else:
            _set_autocommit(conn, False)
        self._txn_conn = conn
        try:
            result = fn(self)
            conn.commit()
            return result
        except Exception:
            try:
                conn.rollback()
            except Exception:
                # Preserve the original exception if the connection broke before rollback.
                pass
            raise
        finally:
            self._txn_conn = None
            try:
                if self._dialect == DIALECT_SQLITE:
                    conn.isolation_level = None
                else:
                    _set_autocommit(conn, True)
            except Exception:
                pass
            if owned:
                conn.close()

def _set_autocommit(conn, enabled: bool) -> None:
    attr = getattr(conn, "autocommit", None)
    if callable(attr):
        attr(enabled)
    else:
        conn.autocommit = enabled

def create_an5_adapter(connection_string: str, sqlite_vec: Optional[str] = None, vector_strategy: Optional[str] = None) -> An5Adapter:
    return An5Adapter(connection_string, sqlite_vec=sqlite_vec, vector_strategy=vector_strategy)

__all__ = [
    "An5Adapter",
    "encode_vector",
    "decode_vector",
    "vector_distance",
    "AdapterTableClient",
    "ViewClient",
    "create_an5_adapter",
    "DIALECT_MSSQL",
    "DIALECT_POSTGRES",
    "DIALECT_MYSQL",
    "DIALECT_SQLITE",
    "_detect_dialect",
    "_parse_connection_string",
    "_normalize_postgres_connection_string",
    "_normalize_mysql_connection_string",
    "set_adapter_metadata",
]
