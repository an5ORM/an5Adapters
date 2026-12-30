"""Standalone Python runtime adapter for AN5 ORM."""

from datetime import datetime, timezone
import threading
import time
from typing import Dict, List, Optional, Any

try:
    from .base import (
        An5DatabaseError,
        An5NotFoundError,
        DIALECT_MSSQL,
        DIALECT_MYSQL,
        DIALECT_POSTGRES,
        DIALECT_SQLITE,
        detect_dialect,
        normalize_database_error,
        normalize_transaction_options,
        prepare_raw_query,
        set_adapter_metadata,
    )
    from .base.sql import run_middleware_chain
    from .base.vectors import decode_vector, encode_vector, vector_distance
    from .base.vector_providers import (
        VectorProviderError,
        VectorStoreProvider,
        create_vector_store,
        is_vector_connection_string,
    )
    from .mssql import connect as connect_mssql
    from .mysql import connect as connect_mysql, normalize_connection_string as _normalize_mysql_connection_string
    from .postgres import (
        connect as connect_postgres,
        create_pool as create_postgres_pool,
        normalize_connection_string as _normalize_postgres_connection_string,
    )
    from .sqlite import connect as connect_sqlite, is_memory as is_sqlite_memory, register_vector_functions as register_sqlite_vector_functions
    from .table_client import AdapterTableClient, ViewClient
except ImportError:
    from base import (
        An5DatabaseError,
        An5NotFoundError,
        DIALECT_MSSQL,
        DIALECT_MYSQL,
        DIALECT_POSTGRES,
        DIALECT_SQLITE,
        detect_dialect,
        normalize_database_error,
        normalize_transaction_options,
        prepare_raw_query,
        set_adapter_metadata,
    )
    from base.sql import run_middleware_chain
    from base.vectors import decode_vector, encode_vector, vector_distance
    from base.vector_providers import (
        VectorProviderError,
        VectorStoreProvider,
        create_vector_store,
        is_vector_connection_string,
    )
    from mssql import connect as connect_mssql
    from mysql import connect as connect_mysql, normalize_connection_string as _normalize_mysql_connection_string
    from postgres import (
        connect as connect_postgres,
        create_pool as create_postgres_pool,
        normalize_connection_string as _normalize_postgres_connection_string,
    )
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
        pool_min: int = 1,
        pool_max: int = 10,
        connection_timeout: Optional[int] = None,
    ):
        if pool_min < 0:
            raise ValueError("pool_min must be non-negative")
        if pool_max > 0 and pool_min > pool_max:
            raise ValueError("pool_max must be >= pool_min when pooling is enabled")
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
        self._pool_min = pool_min
        self._pool_max = pool_max
        self._connection_timeout = connection_timeout
        self._pg_pool = None
        self._pool_lock = threading.Lock()
        # Thread-local active transaction connection so concurrent worker threads
        # on a shared pooled adapter run isolated transactions without colliding.
        self._txn_local = threading.local()
        # Legacy single-thread fallback field checked when `_txn_local` is absent.
        self._txn_conn = None
        # Long-lived connection for in-memory databases, because `:memory:` is
        # gone as soon as every connection is closed.
        self._conn = None
        self._listeners: Dict[str, List[Any]] = {}
        self._middlewares: List[Any] = []

    def on(self, event: str, callback) -> "An5Adapter":
        listeners = self.__dict__.get("_listeners")
        if listeners is None:
            listeners = {}
            self._listeners = listeners
        listeners.setdefault(event, []).append(callback)
        return self

    def off(self, event: str, callback) -> "An5Adapter":
        listeners = self.__dict__.get("_listeners")
        if listeners and event in listeners:
            listeners[event] = [cb for cb in listeners[event] if cb != callback]
        return self

    def emit(self, event: str, *args) -> None:
        listeners = self.__dict__.get("_listeners") or {}
        for cb in list(listeners.get(event, ())):
            try:
                cb(*args)
            except Exception:
                pass

    def use(self, middleware) -> "An5Adapter":
        middlewares = self.__dict__.get("_middlewares")
        if middlewares is None:
            middlewares = []
            self._middlewares = middlewares
        middlewares.append(middleware)
        return self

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
        if getattr(self, "_vector_store_only", False):
            raise RuntimeError("Adapter is configured in vector-only mode and has no relational database connection.")
        if self._dialect == DIALECT_POSTGRES:
            return connect_postgres(self._conn_str, connect_timeout=getattr(self, "_connection_timeout", None))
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

    def _get_txn_conn(self):
        local = getattr(self, "_txn_local", None)
        if local is not None:
            conn = getattr(local, "conn", None)
            if conn is not None:
                return conn
        return getattr(self, "_txn_conn", None)

    def _set_txn_conn(self, conn) -> None:
        local = getattr(self, "_txn_local", None)
        if local is not None:
            local.conn = conn
        else:
            self._txn_conn = conn

    def _get_or_create_pg_pool(self):
        if getattr(self, "_vector_store_only", False) or self._dialect != DIALECT_POSTGRES or "_connect" in self.__dict__:
            return None
        pool = getattr(self, "_pg_pool", None)
        if pool is not None:
            return pool
        pool_max = getattr(self, "_pool_max", 0)
        if pool_max <= 0:
            return None
        lock = getattr(self, "_pool_lock", None)
        if lock is None:
            lock = threading.Lock()
            self._pool_lock = lock
        with lock:
            pool = getattr(self, "_pg_pool", None)
            if pool is None:
                pool = create_postgres_pool(
                    self._conn_str,
                    minconn=getattr(self, "_pool_min", 1),
                    maxconn=pool_max,
                    connect_timeout=getattr(self, "_connection_timeout", None),
                )
                self._pg_pool = pool
            return pool

    def _acquire_connection(self):
        """Returns (connection, owned, pg_pool) for the current thread/operation."""
        txn_conn = self._get_txn_conn()
        if txn_conn is not None:
            return txn_conn, False, None
        if self._dialect == DIALECT_SQLITE and is_sqlite_memory(self._conn_str):
            if self._conn is None:
                self._conn = self._connect()
            return self._conn, False, None
        pool = self._get_or_create_pg_pool()
        if pool is not None:
            max_attempts = max(1, int(getattr(self, "_pool_max", 1))) + 1
            for attempt in range(max_attempts):
                conn = pool.getconn()
                if getattr(conn, "closed", 0):
                    try:
                        pool.putconn(conn, close=True)
                    except Exception:
                        pass
                    if attempt + 1 < max_attempts:
                        continue
                    return self._connect(), True, None
                try:
                    _set_autocommit(conn, True)
                    return conn, True, pool
                except Exception:
                    try:
                        pool.putconn(conn, close=True)
                    except Exception:
                        pass
                    if attempt + 1 >= max_attempts:
                        raise
        return self._connect(), True, None

    def _release_connection(self, conn, owned: bool, pool=None, broken: bool = False) -> None:
        if not owned or conn is None:
            return
        is_closed = bool(getattr(conn, "closed", 0))
        if pool is not None:
            try:
                pool.putconn(conn, close=(broken or is_closed))
                return
            except Exception:
                pass
        try:
            conn.close()
        except Exception:
            pass

    def _acquire(self):
        """Returns (connection, whether we opened it and must close it)."""
        conn, owned, _pool = self._acquire_connection()
        return conn, owned

    def close(self):
        """Closes long-lived connections and any active PostgreSQL connection pool."""
        if getattr(self, "_conn", None) is not None:
            try:
                self._conn.close()
            finally:
                self._conn = None
        lock = getattr(self, "_pool_lock", None)
        if lock is not None:
            with lock:
                pool = getattr(self, "_pg_pool", None)
                if pool is not None:
                    try:
                        pool.closeall()
                    finally:
                        self._pg_pool = None
        else:
            pool = getattr(self, "_pg_pool", None)
            if pool is not None:
                try:
                    pool.closeall()
                finally:
                    self._pg_pool = None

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

    def _run_cursor(self, query: str, params: Optional[List], reader):
        listeners = self.__dict__.get("_listeners") or {}
        track_query = bool(listeners.get("query"))
        track_error = bool(listeners.get("error"))
        started_at = time.monotonic() if (track_query or track_error) else 0.0
        conn, owned, pool = self._acquire_connection()
        cursor = None
        broken = False
        try:
            cursor = conn.cursor()
            cursor.execute(query, params or [])
            result = reader(cursor)
            if track_query:
                self.emit(
                    "query",
                    {
                        "timestamp": datetime.now(timezone.utc),
                        "query": query,
                        "params": params or [],
                        "duration": (time.monotonic() - started_at) * 1000.0,
                        "dialect": self._dialect,
                    },
                )
            return result
        except Exception as exc:
            broken = bool(getattr(conn, "closed", 0)) or _is_connection_error(exc)
            normalized = normalize_database_error(exc, self._dialect)
            if track_error:
                self.emit(
                    "error",
                    {
                        "timestamp": datetime.now(timezone.utc),
                        "query": query,
                        "params": params or [],
                        "duration": (time.monotonic() - started_at) * 1000.0,
                        "dialect": self._dialect,
                        "error": normalized,
                        "message": str(normalized),
                    },
                )
            if normalized is not exc:
                raise normalized from exc
            raise
        finally:
            if cursor is not None:
                try:
                    cursor.close()
                except Exception:
                    pass
            self._release_connection(conn, owned, pool, broken=broken)

    def exec(self, query: str, params: Optional[List] = None) -> List[Dict]:
        return self._run_cursor(query, params, lambda cur: self._to_dicts(cur, query))

    def execute(self, query: str, params: Optional[List] = None) -> int:
        return self._run_cursor(query, params, lambda cur: cur.rowcount)

    def _execute_insert(self, query: str, params: Optional[List] = None) -> Any:
        return self._run_cursor(query, params, lambda cur: getattr(cur, "lastrowid", None))

    def query_raw(self, query: str, *values) -> List[Dict]:
        middlewares = self.__dict__.get("_middlewares") or []
        if not middlewares:
            prepared_sql, prepared_params = prepare_raw_query(query, list(values), self._dialect)
            return self.exec(prepared_sql, prepared_params)

        def _exec_raw(next_args):
            q = next_args.get("query", query)
            vals = list(next_args.get("values", values))
            prepared_sql, prepared_params = prepare_raw_query(q, vals, self._dialect)
            return self.exec(prepared_sql, prepared_params)

        return run_middleware_chain(
            middlewares,
            None,
            "query_raw",
            {"query": query, "values": list(values)},
            _exec_raw,
        )

    def execute_raw(self, query: str, *values) -> int:
        middlewares = self.__dict__.get("_middlewares") or []
        if not middlewares:
            prepared_sql, prepared_params = prepare_raw_query(query, list(values), self._dialect)
            return self.execute(prepared_sql, prepared_params)

        def _exec_raw(next_args):
            q = next_args.get("query", query)
            vals = list(next_args.get("values", values))
            prepared_sql, prepared_params = prepare_raw_query(q, vals, self._dialect)
            return self.execute(prepared_sql, prepared_params)

        return run_middleware_chain(
            middlewares,
            None,
            "execute_raw",
            {"query": query, "values": list(values)},
            _exec_raw,
        )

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

    def transaction(
        self,
        fn,
        isolation_level: Optional[str] = None,
        timeout: Optional[float] = None,
    ):
        if self._get_txn_conn() is not None:
            raise RuntimeError("Nested transaction() is not supported")
        canonical_level, isolation_sql, timeout_sec, timeout_ms = normalize_transaction_options(
            isolation_level=isolation_level,
            timeout=timeout,
            dialect=self._dialect,
        )
        # In-memory database: the connection holding the data has to be reused.
        # Opening a new one here points at a different, empty database — the
        # table just created disappears and every statement in the transaction
        # fails.
        mem_conn = getattr(self, "_conn", None)
        if mem_conn is not None:
            conn, owned, pool = mem_conn, False, None
        else:
            conn, owned, pool = self._acquire_connection()
        broken = False
        prev_sqlite_read_uncommitted: Optional[int] = None
        try:
            if self._dialect == DIALECT_SQLITE:
                if canonical_level is not None:
                    cur = conn.cursor()
                    try:
                        cur.execute("PRAGMA read_uncommitted")
                        row = cur.fetchone()
                        prev_sqlite_read_uncommitted = int(row[0]) if row else 0
                        target_val = 1 if canonical_level == "ReadUncommitted" else 0
                        cur.execute(f"PRAGMA read_uncommitted = {target_val}")
                    finally:
                        cur.close()
                # `sqlite3.Connection` has no `autocommit` attribute; transactions
                # are driven by `isolation_level`. The provider opens at `None`
                # (autocommit), so to get a transaction it has to be set back to `""`
                # and sqlite3 opens an implicit BEGIN before each DML statement —
                # only then do `commit()`/`rollback()` do anything.
                conn.isolation_level = ""
            elif self._dialect == DIALECT_MYSQL:
                if isolation_sql is not None:
                    cur = conn.cursor()
                    try:
                        # SET TRANSACTION ISOLATION LEVEL applies only to the next
                        # transaction when issued before START TRANSACTION / DML.
                        cur.execute(f"SET TRANSACTION ISOLATION LEVEL {isolation_sql}")
                    finally:
                        cur.close()
                _set_autocommit(conn, False)
            else:
                _set_autocommit(conn, False)
                if self._dialect == DIALECT_POSTGRES:
                    if isolation_sql is not None or timeout_ms is not None:
                        cur = conn.cursor()
                        try:
                            if isolation_sql is not None:
                                cur.execute(f"SET TRANSACTION ISOLATION LEVEL {isolation_sql}")
                            if timeout_ms is not None:
                                cur.execute(f"SET LOCAL statement_timeout = {timeout_ms}")
                        finally:
                            cur.close()
                elif self._dialect == DIALECT_MSSQL and isolation_sql is not None:
                    cur = conn.cursor()
                    try:
                        cur.execute(f"SET TRANSACTION ISOLATION LEVEL {isolation_sql}")
                    finally:
                        cur.close()
        except Exception:
            if prev_sqlite_read_uncommitted is not None:
                try:
                    cur = conn.cursor()
                    try:
                        cur.execute(f"PRAGMA read_uncommitted = {prev_sqlite_read_uncommitted}")
                    finally:
                        cur.close()
                except Exception:
                    pass
            self._release_connection(conn, owned, pool, broken=True)
            raise
        self._set_txn_conn(conn)
        started_at = time.monotonic() if timeout_sec is not None else 0.0
        try:
            result = fn(self)
            if timeout_sec is not None and (time.monotonic() - started_at) > timeout_sec:
                raise TimeoutError(f"Transaction timed out after {timeout_sec}s")
            conn.commit()
            return result
        except Exception:
            try:
                conn.rollback()
            except Exception:
                # Preserve the original exception if rollback fails and evict broken pooled connections.
                broken = True
            raise
        finally:
            self._set_txn_conn(None)
            try:
                if self._dialect == DIALECT_SQLITE:
                    conn.isolation_level = None
                    if prev_sqlite_read_uncommitted is not None:
                        cur = conn.cursor()
                        try:
                            cur.execute(f"PRAGMA read_uncommitted = {prev_sqlite_read_uncommitted}")
                        finally:
                            cur.close()
                else:
                    _set_autocommit(conn, True)
            except Exception:
                broken = True
            self._release_connection(conn, owned, pool, broken=broken)

def _is_connection_error(exc: Exception) -> bool:
    if isinstance(exc, (ConnectionError, TimeoutError, EOFError)):
        return True
    module = type(exc).__module__ or ""
    name = type(exc).__name__
    if module.startswith("psycopg2") and name in ("OperationalError", "InterfaceError"):
        return True
    msg = str(exc).lower()
    return (
        "connection already closed" in msg
        or "closed the connection" in msg
        or "terminating connection" in msg
        or "server closed" in msg
    )

def _set_autocommit(conn, enabled: bool) -> None:
    attr = getattr(conn, "autocommit", None)
    if callable(attr):
        attr(enabled)
    else:
        conn.autocommit = enabled

def create_an5_adapter(
    connection_string: str,
    sqlite_vec: Optional[str] = None,
    vector_strategy: Optional[str] = None,
    pool_min: int = 1,
    pool_max: int = 10,
    connection_timeout: Optional[int] = None,
) -> An5Adapter:
    return An5Adapter(
        connection_string,
        sqlite_vec=sqlite_vec,
        vector_strategy=vector_strategy,
        pool_min=pool_min,
        pool_max=pool_max,
        connection_timeout=connection_timeout,
    )

__all__ = [
    "An5Adapter",
    "An5DatabaseError",
    "An5NotFoundError",
    "normalize_database_error",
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
