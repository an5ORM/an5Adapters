"""Regression tests for An5Adapter.transaction() error preservation and cleanup."""
import os
import sys
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "python"))

from an5_adapter import An5Adapter, An5DatabaseError, create_an5_adapter, normalize_database_error  # noqa: E402
from base import (  # noqa: E402
    DIALECT_MSSQL,
    DIALECT_MYSQL,
    DIALECT_POSTGRES,
    DIALECT_SQLITE,
    normalize_transaction_options,
    set_adapter_metadata,
)
from table_client import _is_unsupported_native_vector_error  # noqa: E402


class _BrokenRollbackConn:
    def __init__(self):
        self.autocommit = True
        self.closed = False
        self.rollback_called = False
        self.autocommit_calls = []

    def commit(self):
        pass

    def rollback(self):
        self.rollback_called = True
        raise RuntimeError("socket closed during rollback")

    def close(self):
        self.closed = True

    def __setattr__(self, name, value):
        if name == "autocommit" and hasattr(self, "autocommit_calls") and value is True:
            self.autocommit_calls.append(value)
            raise RuntimeError("cannot reset autocommit on dead socket")
        super().__setattr__(name, value)


class PythonTransactionSafetyTest(unittest.TestCase):
    def test_preserves_original_error_when_rollback_and_cleanup_fail(self):
        conn = _BrokenRollbackConn()
        adapter = object.__new__(An5Adapter)
        adapter._dialect = DIALECT_POSTGRES
        adapter._conn = None
        adapter._txn_conn = None
        adapter._connect = lambda: conn

        def _boom(_tx):
            raise ValueError("original business error")

        with self.assertRaises(ValueError) as ctx:
            adapter.transaction(_boom)

        self.assertEqual(str(ctx.exception), "original business error")
        self.assertTrue(conn.rollback_called)
        self.assertIsNone(adapter._txn_conn)
        self.assertTrue(conn.closed)

    def test_postgres_vector_search_propagates_non_vector_errors_and_handles_zero_take(self):
        self.assertTrue(_is_unsupported_native_vector_error(RuntimeError('type "vector" does not exist'), DIALECT_POSTGRES))
        self.assertTrue(_is_unsupported_native_vector_error(RuntimeError('operator does not exist: text <=> vector'), DIALECT_POSTGRES))
        self.assertFalse(_is_unsupported_native_vector_error(RuntimeError('connection refused'), DIALECT_POSTGRES))

        set_adapter_metadata(
            {
                "model_to_table": {"PgVec": "pg_vecs"},
                "model_fields": {"PgVec": [{"name": "id", "isId": True}, {"name": "embedding"}]},
            }
        )
        try:
            adapter = object.__new__(An5Adapter)
            adapter._dialect = DIALECT_POSTGRES
            adapter._conn = None
            adapter._txn_conn = None
            adapter.nbase_client = lambda: None
            adapter.vector_store = lambda: None

            def _fail_exec(_sql, _params=None):
                raise RuntimeError("server closed the connection unexpectedly")

            adapter.exec = _fail_exec
            table = adapter.table("PgVec")
            self.assertEqual(table.vector_search(vector=[1.0, 0.0], take=0), [])

            with self.assertRaises(RuntimeError) as ctx:
                table.vector_search(vector=[1.0, 0.0], take=3)
            self.assertIn("server closed the connection unexpectedly", str(ctx.exception))
        finally:
            set_adapter_metadata({})

    def test_cursors_closed_across_statements_and_context_manager_closes_adapter(self):
        class _TrackingCursor:
            def __init__(self, tracker):
                self.tracker = tracker
                self.description = [("id",)]
                self.rowcount = 1
                self.lastrowid = 7

            def execute(self, _query, _params):
                if self.tracker.get("fail"):
                    raise RuntimeError("query error")

            def fetchall(self):
                return [("ok",)]

            def close(self):
                self.tracker["closed"] += 1

        class _TrackingConn:
            def __init__(self, tracker):
                self.tracker = tracker

            def cursor(self):
                self.tracker["opened"] += 1
                return _TrackingCursor(self.tracker)

            def close(self):
                self.tracker["conn_closed"] += 1

        tracker = {"opened": 0, "closed": 0, "conn_closed": 0, "fail": False}
        adapter = object.__new__(An5Adapter)
        adapter._dialect = DIALECT_POSTGRES
        adapter._txn_conn = _TrackingConn(tracker)
        adapter._conn = _TrackingConn(tracker)

        self.assertEqual(adapter.exec("SELECT 1"), [{"id": "ok"}])
        self.assertEqual(adapter.execute("UPDATE t SET x = 1"), 1)
        self.assertEqual(adapter._execute_insert("INSERT INTO t DEFAULT VALUES"), 7)
        tracker["fail"] = True
        with self.assertRaises(RuntimeError):
            adapter.exec("SELECT 1")
        self.assertEqual(tracker["opened"], 4)
        self.assertEqual(tracker["closed"], 4)

        with create_an5_adapter(":memory:") as mem_db:
            mem_db.execute("CREATE TABLE items (id INTEGER PRIMARY KEY)")
            self.assertIsNotNone(mem_db._conn)
        self.assertIsNone(mem_db._conn)

    def test_postgres_pgvector_crud_roundtrip_and_metric_normalization(self):
        from base.vectors import is_vector_field

        self.assertTrue(is_vector_field({"name": "embedding", "sql": "VECTOR(3)", "ts": "number[] | string"}))
        self.assertFalse(is_vector_field({"name": "tags", "sql": "TEXT[]", "ts": "string[]"}))

        recorded = []
        set_adapter_metadata(
            {
                "model_to_table": {"PgVectorDoc": "pg_vector_docs"},
                "model_fields": {
                    "PgVectorDoc": [
                        {"name": "id", "sql": "INTEGER", "isId": True},
                        {"name": "tags", "sql": "TEXT[]", "ts": "string[]"},
                        {"name": "embedding", "sql": "VECTOR(3)", "ts": "number[] | string"},
                    ]
                },
            }
        )
        try:
            adapter = object.__new__(An5Adapter)
            adapter._dialect = DIALECT_POSTGRES
            adapter._conn = None
            adapter._txn_conn = None
            adapter.nbase_client = lambda: None
            adapter.vector_store = lambda: None

            def _exec(sql, params=None):
                recorded.append(("exec", sql, params))
                return [{"id": 1, "tags": ["a", "b"], "embedding": "[0.25, -0.5, 3.0]", "distance": 0.05}]

            def _execute(sql, params=None):
                recorded.append(("execute", sql, params))
                return 1

            adapter.exec = _exec
            adapter.execute = _execute
            table = adapter.table("PgVectorDoc")

            created = table.create({"tags": ["a", "b"], "embedding": [0.25, -0.5, 3.0]})
            self.assertEqual(recorded[0][2], [["a", "b"], "[0.25, -0.5, 3.0]"])
            self.assertEqual(created["embedding"], [0.25, -0.5, 3.0])

            table.update(where={"id": 1}, data={"embedding": [1.0, 0.0, 0.0]})
            self.assertEqual(recorded[1][2][0], "[1.0, 0.0, 0.0]")

            hits = table.vector_search(vector=[1.0, 0.0, 0.0], take=2, distance_metric="unknown_metric")
            self.assertIn("<=> %s::vector", recorded[3][1])
            self.assertEqual(hits[0]["embedding"], [0.25, -0.5, 3.0])

            with self.assertRaises(ValueError):
                table.create({"embedding": [1.0, float("nan"), 0.0]})
            with self.assertRaises(ValueError):
                table.vector_search(vector=[1.0, float("inf"), 0.0], take=2)
        finally:
            set_adapter_metadata({})

    def test_postgres_create_many_skip_duplicates_batch_and_savepoint_in_transaction(self):
        set_adapter_metadata(
            {
                "model_to_table": {"PgDedup": "pg_dedups"},
                "model_fields": {
                    "PgDedup": [
                        {"name": "id", "sql": "VARCHAR(64)", "isId": True},
                        {"name": "note", "sql": "TEXT"},
                    ]
                },
            }
        )
        try:
            seen = []

            class _FakeDupError(Exception):
                pgcode = "23505"

            adapter = object.__new__(An5Adapter)
            adapter._dialect = DIALECT_POSTGRES
            adapter._conn = None
            adapter._txn_conn = object()

            def _execute(sql, params=None):
                seen.append((sql, params))
                if "ON CONFLICT DO NOTHING" in sql:
                    return 1
                if sql.startswith("INSERT INTO") and params and params[0] == "dup":
                    raise _FakeDupError("duplicate key value violates unique constraint")
                return 1

            def _exec(_sql, params=None):
                return [{"id": params[0] if params else "ok"}]

            adapter.execute = _execute
            adapter.exec = _exec
            table = adapter.table("PgDedup")

            batch_res = table.create_many(
                [{"id": "dup", "note": "a"}, {"id": "ok", "note": "b"}],
                skip_duplicates=True,
            )
            self.assertEqual(batch_res, {"count": 1})
            self.assertIn("ON CONFLICT DO NOTHING", seen[0][0])

            seen.clear()
            mixed_res = table.create_many(
                [{"id": "dup", "note": "a"}, {"id": "ok"}],
                skip_duplicates=True,
            )
            self.assertEqual(mixed_res, {"count": 1})
            savepoints = [sql for sql, _ in seen if "SAVEPOINT" in sql]
            self.assertEqual(
                savepoints,
                [
                    "SAVEPOINT an5_skip_dup",
                    "ROLLBACK TO SAVEPOINT an5_skip_dup",
                    "RELEASE SAVEPOINT an5_skip_dup",
                    "SAVEPOINT an5_skip_dup",
                    "RELEASE SAVEPOINT an5_skip_dup",
                ],
            )
        finally:
            set_adapter_metadata({})

    def test_postgres_pool_lifecycle_eviction_and_concurrent_transactions(self):
        import an5_adapter as adapter_mod
        from postgres import provider as pg_provider

        class _FakeCursor:
            def __init__(self, conn):
                self.conn = conn
                self.description = [("pid",)]
                self.rowcount = 1
                self.lastrowid = None

            def execute(self, sql, _params):
                if "DROP_SOCKET" in sql:
                    self.conn.closed = 1
                    raise ConnectionError("server closed the connection unexpectedly")
                if "SQL_CONSTRAINT" in sql:
                    raise ValueError("unique violation")

            def fetchall(self):
                return [(self.conn.pid,)]

            def close(self):
                pass

        class _FakePooledConn:
            def __init__(self, pid, closed=0):
                self.pid = pid
                self.closed = closed
                self.autocommit = False
                self.commits = 0
                self.rollbacks = 0
                self.raw_closed = False

            def cursor(self):
                return _FakeCursor(self)

            def commit(self):
                self.commits += 1

            def rollback(self):
                self.rollbacks += 1

            def close(self):
                self.closed = 1
                self.raw_closed = True

        class _FakePool:
            def __init__(self, conns):
                self.lock = threading.Lock()
                self.available = list(conns)
                self.put_calls = []
                self.closeall_calls = 0

            def getconn(self):
                with self.lock:
                    if not self.available:
                        raise RuntimeError("pool exhausted")
                    return self.available.pop(0)

            def putconn(self, conn, close=False):
                with self.lock:
                    self.put_calls.append((conn.pid, bool(close)))
                    if close:
                        conn.close()
                    else:
                        self.available.append(conn)

            def closeall(self):
                with self.lock:
                    self.closeall_calls += 1
                    for c in self.available:
                        c.close()
                    self.available.clear()

        stale = _FakePooledConn(101, closed=1)
        healthy_a = _FakePooledConn(201, closed=0)
        healthy_b = _FakePooledConn(202, closed=0)
        fake_pool = _FakePool([stale, healthy_a, healthy_b])

        original_factory = adapter_mod.create_postgres_pool
        created_args = []

        def _fake_factory(conn_str, minconn=1, maxconn=10, connect_timeout=None):
            created_args.append((conn_str, minconn, maxconn, connect_timeout))
            return fake_pool

        adapter_mod.create_postgres_pool = _fake_factory
        try:
            with self.assertRaises(ValueError):
                create_an5_adapter("postgres://localhost/app", pool_min=-1)
            with self.assertRaises(ValueError):
                create_an5_adapter("postgres://localhost/app", pool_min=5, pool_max=2)

            with create_an5_adapter(
                "postgres://localhost/app",
                pool_min=1,
                pool_max=3,
                connection_timeout=7,
            ) as adapter:
                # Pool creation stays lazy until the first query executes.
                self.assertEqual(created_args, [])
                rows = adapter.exec("SELECT 1")
                self.assertEqual(rows, [{"pid": 201}])
                self.assertEqual(created_args, [("postgres://localhost/app", 1, 3, 7)])
                # Stale closed connection 101 was discarded with close=True; 201 returned healthy.
                self.assertEqual(fake_pool.put_calls, [(101, True), (201, False)])

                # Non-connection SQL errors return healthy connections with close=False.
                with self.assertRaises(ValueError):
                    adapter.exec("SELECT SQL_CONSTRAINT")
                self.assertEqual(fake_pool.put_calls[-1][1], False)

                # Dead/connection errors evict the broken socket with close=True.
                with self.assertRaises(ConnectionError):
                    adapter.exec("SELECT DROP_SOCKET")
                evicted_pid, evicted_close = fake_pool.put_calls[-1]
                self.assertTrue(evicted_close)

                # Restore two healthy connections and run two concurrent isolated transactions.
                c1 = _FakePooledConn(301)
                c2 = _FakePooledConn(302)
                fake_pool.available[:] = [c1, c2]
                fake_pool.put_calls.clear()
                barrier = threading.Barrier(2)

                def _tx_worker(tag):
                    def _run(tx):
                        pid = tx.exec("SELECT pg_backend_pid()")[0]["pid"]
                        barrier.wait(timeout=2)
                        with self.assertRaisesRegex(RuntimeError, "Nested transaction\\(\\)"):
                            tx.transaction(lambda _inner: None)
                        return tag, pid
                    return adapter.transaction(_run)

                with ThreadPoolExecutor(max_workers=2) as pool_exec:
                    results = list(pool_exec.map(_tx_worker, ["t1", "t2"]))

                pids = {pid for _tag, pid in results}
                self.assertEqual(pids, {301, 302})
                self.assertEqual(c1.commits, 1)
                self.assertEqual(c2.commits, 1)
                self.assertTrue(c1.autocommit)
                self.assertTrue(c2.autocommit)
                self.assertEqual(sorted(fake_pool.put_calls), [(301, False), (302, False)])

            self.assertEqual(fake_pool.closeall_calls, 1)
            self.assertIsNone(adapter._pg_pool)

            # pool_max=0 opts out of pooling and uses direct connect/close.
            direct = create_an5_adapter("postgres://localhost/app", pool_max=0)
            self.assertIsNone(direct._get_or_create_pg_pool())

            with self.assertRaises(ValueError):
                pg_provider.create_pool("postgres://localhost/app", minconn=-1, maxconn=2)
            with self.assertRaises(ValueError):
                pg_provider.create_pool("postgres://localhost/app", minconn=3, maxconn=2)

            orig_pg = pg_provider.psycopg2
            orig_avail = pg_provider.PSYCOPG2_AVAILABLE
            pool_calls = []

            class _StubPoolModule:
                class ThreadedConnectionPool:
                    def __init__(self, minconn, maxconn, dsn, **kwargs):
                        pool_calls.append((minconn, maxconn, dsn, kwargs))

            class _StubPsycopg2:
                pool = _StubPoolModule()

            pg_provider.psycopg2 = _StubPsycopg2()
            pg_provider.PSYCOPG2_AVAILABLE = True
            try:
                pg_provider.create_pool("Host=localhost;Database=app;", minconn=2, maxconn=8, connect_timeout=5)
                self.assertEqual(pool_calls, [(2, 8, "postgres://localhost/app", {"connect_timeout": 5})])
            finally:
                pg_provider.psycopg2 = orig_pg
                pg_provider.PSYCOPG2_AVAILABLE = orig_avail
        finally:
            adapter_mod.create_postgres_pool = original_factory

    def test_prepare_raw_query_translates_positional_placeholders_safely(self):
        from base import DIALECT_MSSQL, DIALECT_MYSQL, DIALECT_SQLITE, prepare_raw_query

        # PostgreSQL $N with reuse, reordering, literal '%', comments, identifiers, and $$ blocks.
        pg_sql, pg_params = prepare_raw_query(
            "/* skip $1 ? */ SELECT '100% $2' AS pct, \"$1\" AS col, $$body $1 ?$$ AS blk "
            "FROM tbl WHERE b = $2 AND a = $1 AND b2 = $2 AND price % 10 = 0 -- $1",
            ["alpha", 42],
            DIALECT_POSTGRES,
        )
        self.assertEqual(
            pg_sql,
            "/* skip $1 ? */ SELECT '100%% $2' AS pct, \"$1\" AS col, $$body $1 ?$$ AS blk "
            "FROM tbl WHERE b = %s AND a = %s AND b2 = %s AND price %% 10 = 0 -- $1",
        )
        self.assertEqual(pg_params, [42, "alpha", 42])

        # PostgreSQL ? translation preserves LIKE '%' literals and leaves JSONB ?|/?& untouched.
        pg_q_sql, pg_q_params = prepare_raw_query(
            "SELECT * FROM items WHERE label LIKE '%foo%' AND tags ?| ARRAY['x'] AND status = ?",
            ["active"],
            DIALECT_POSTGRES,
        )
        self.assertEqual(
            pg_q_sql,
            "SELECT * FROM items WHERE label LIKE '%%foo%%' AND tags ?| ARRAY['x'] AND status = %s",
        )
        self.assertEqual(pg_q_params, ["active"])

        # Native %s on PostgreSQL/MySQL (even paired with JSONB ? operator) stays untouched.
        native_sql = "SELECT * FROM docs WHERE meta ? 'author' AND score >= %s"
        self.assertEqual(prepare_raw_query(native_sql, [10], DIALECT_POSTGRES), (native_sql, [10]))

        # MySQL ? translation with backslash-escaped quote inside literal.
        my_sql, my_params = prepare_raw_query(
            "SELECT 'it\\'s 50% ?' AS txt FROM t WHERE a = ? AND b = ?",
            ["x", 7],
            DIALECT_MYSQL,
        )
        self.assertEqual(my_sql, "SELECT 'it\\'s 50%% ?' AS txt FROM t WHERE a = %s AND b = %s")
        self.assertEqual(my_params, ["x", 7])

        # SQLite & MSSQL translate $N or %s while keeping native ? untouched.
        sqlite_sql, sqlite_params = prepare_raw_query(
            "SELECT * FROM users WHERE b = $2 AND a = $1 AND c = $2",
            ["u1", 99],
            DIALECT_SQLITE,
        )
        self.assertEqual(sqlite_sql, "SELECT * FROM users WHERE b = ? AND a = ? AND c = ?")
        self.assertEqual(sqlite_params, [99, "u1", 99])
        self.assertEqual(
            prepare_raw_query("SELECT * FROM users WHERE id = %s", [5], DIALECT_MSSQL),
            ("SELECT * FROM users WHERE id = ?", [5]),
        )

        # End-to-end execution against SQLite :memory: with $N placeholders.
        with create_an5_adapter(":memory:") as db:
            db.execute_raw("CREATE TABLE raw_items (id TEXT PRIMARY KEY, tag TEXT, rank INTEGER)")
            db.execute_raw("INSERT INTO raw_items (id, tag, rank) VALUES ($2, $1, $3)", "ml", "r1", 10)
            rows = db.query_raw(
                "SELECT id FROM raw_items WHERE rank >= $2 AND (tag = $1 OR id = $1)",
                "ml",
                5,
            )
            self.assertEqual(rows, [{"id": "r1"}])

    def test_update_and_upsert_require_non_empty_where_and_recover_from_pg_race(self):
        set_adapter_metadata(
            {
                "model_to_table": {"PgUpsert": "pg_upserts"},
                "model_fields": {
                    "PgUpsert": [
                        {"name": "id", "sql": "VARCHAR(64)", "isId": True},
                        {"name": "note", "sql": "TEXT"},
                    ]
                },
            }
        )
        try:
            class _FakeDupError(Exception):
                pgcode = "23505"

            state = {"note": None, "savepoints": []}
            adapter = object.__new__(An5Adapter)
            adapter._dialect = DIALECT_POSTGRES
            adapter._conn = None
            adapter._txn_conn = object()

            def _exec(sql, params=None):
                if sql.startswith("SELECT") and state["note"] is not None:
                    return [{"id": "u1", "note": state["note"]}]
                if sql.startswith("INSERT INTO"):
                    if state["note"] is None:
                        state["note"] = "raced-in"
                        raise _FakeDupError("duplicate key value violates unique constraint")
                    return [{"id": "u1", "note": params[1] if params else None}]
                return []

            def _execute(sql, params=None):
                if "SAVEPOINT an5_upsert" in sql:
                    state["savepoints"].append(sql)
                    return 0
                if sql.startswith("INSERT INTO") and state["note"] is None:
                    state["note"] = "raced-in"
                    raise _FakeDupError("duplicate key value violates unique constraint")
                if sql.startswith("UPDATE"):
                    state["note"] = params[0] if params else state["note"]
                    return 1
                return 0

            adapter.exec = _exec
            adapter.execute = _execute
            table = adapter.table("PgUpsert")

            with self.assertRaisesRegex(ValueError, "update requires a non-empty where filter"):
                table.update(where={}, data={"note": "x"})
            with self.assertRaisesRegex(ValueError, "upsert requires a non-empty where filter"):
                table.upsert(where={}, create={"id": "u1", "note": "a"}, update={"note": "b"})

            res = table.upsert(
                where={"id": "u1"},
                create={"id": "u1", "note": "created"},
                update={"note": "updated-after-race"},
            )
            self.assertEqual(res, {"id": "u1", "note": "updated-after-race"})
            self.assertEqual(
                state["savepoints"],
                ["SAVEPOINT an5_upsert", "ROLLBACK TO SAVEPOINT an5_upsert", "RELEASE SAVEPOINT an5_upsert"],
            )
        finally:
            set_adapter_metadata({})

    def test_postgres_thread_local_tx_savepoints_for_create_many_and_vector_fallback(self):
        import threading

        set_adapter_metadata(
            {
                "model_to_table": {"PgTxDoc": "pg_tx_docs"},
                "model_fields": {
                    "PgTxDoc": [
                        {"name": "id", "sql": "VARCHAR(64)", "isId": True},
                        {"name": "note", "sql": "TEXT"},
                        {"name": "embedding", "sql": "VECTOR(3)"},
                    ]
                },
            }
        )
        try:
            class _FakeDupError(Exception):
                pgcode = "23505"

            state = {"ops": [], "fail_non_vector": False}
            adapter = object.__new__(An5Adapter)
            adapter._dialect = DIALECT_POSTGRES
            adapter._conn = None
            adapter._txn_conn = None
            adapter._txn_local = threading.local()
            adapter._txn_local.conn = object()
            adapter.nbase_client = lambda: None
            adapter.vector_store = lambda: None

            def _execute(sql, params=None):
                state["ops"].append(("execute", sql, params))
                if sql.startswith("INSERT INTO") and params and params[0] == "dup":
                    raise _FakeDupError("duplicate key value violates unique constraint")
                return 1

            def _exec(sql, params=None):
                state["ops"].append(("exec", sql, params))
                if "<=>" in sql:
                    if state["fail_non_vector"]:
                        raise RuntimeError("permission denied for table pg_tx_docs")
                    raise RuntimeError('operator does not exist: text <=> vector')
                if sql.startswith("SELECT * FROM"):
                    return [
                        {"id": "d1", "note": "far", "embedding": "[0, 1, 0]"},
                        {"id": "d2", "note": "near", "embedding": "[1, 0, 0]"},
                    ]
                return [{"id": params[0] if params else "ok"}]

            adapter.execute = _execute
            adapter.exec = _exec
            table = adapter.table("PgTxDoc")

            # Thread-local _txn_local.conn (with _txn_conn kept None) must trigger SAVEPOINT an5_skip_dup.
            mixed = table.create_many(
                [{"id": "dup", "note": "a"}, {"id": "ok"}],
                skip_duplicates=True,
            )
            self.assertEqual(mixed, {"count": 1})
            skip_sps = [sql for _, sql, _ in state["ops"] if "SAVEPOINT an5_skip_dup" in sql]
            self.assertEqual(
                skip_sps,
                [
                    "SAVEPOINT an5_skip_dup",
                    "ROLLBACK TO SAVEPOINT an5_skip_dup",
                    "RELEASE SAVEPOINT an5_skip_dup",
                    "SAVEPOINT an5_skip_dup",
                    "RELEASE SAVEPOINT an5_skip_dup",
                ],
            )

            # Native pgvector failure inside transaction must rollback/release SAVEPOINT before in-memory fallback.
            state["ops"].clear()
            ranked = table.vector_search(vector=[1.0, 0.0, 0.0], take=1.8)
            self.assertEqual([r["id"] for r in ranked], ["d2"])
            vec_ops = [(kind, sql) for kind, sql, _ in state["ops"] if "SAVEPOINT" in sql or "<=>" in sql]
            self.assertEqual(
                vec_ops,
                [
                    ("execute", "SAVEPOINT an5_vector_search"),
                    ("exec", 'SELECT *, ("embedding" <=> %s::vector) AS distance FROM "pg_tx_docs" WHERE "embedding" IS NOT NULL ORDER BY distance ASC LIMIT 1'),
                    ("execute", "ROLLBACK TO SAVEPOINT an5_vector_search"),
                    ("execute", "RELEASE SAVEPOINT an5_vector_search"),
                ],
            )

            with self.assertRaisesRegex(ValueError, "integer"):
                table.vector_search(vector=[1.0, 0.0, 0.0], take=True)

            state["ops"].clear()
            state["fail_non_vector"] = True
            with self.assertRaisesRegex(RuntimeError, "permission denied"):
                table.vector_search(vector=[1.0, 0.0, 0.0], take=1)
            self.assertEqual(
                [sql for _, sql, _ in state["ops"] if "SAVEPOINT an5_vector_search" in sql],
                [
                    "SAVEPOINT an5_vector_search",
                    "ROLLBACK TO SAVEPOINT an5_vector_search",
                    "RELEASE SAVEPOINT an5_vector_search",
                ],
            )
        finally:
            set_adapter_metadata({})

    def test_json_jsonb_roundtrip_across_sqlite_and_postgres_stub(self):
        set_adapter_metadata(
            {
                "model_to_table": {"JsonDoc": "json_docs"},
                "model_fields": {
                    "JsonDoc": [
                        {"name": "id", "type": "TEXT", "sql": "TEXT", "isId": True},
                        {"name": "payload", "type": "JSONB", "sql": "JSONB", "isId": False},
                        {"name": "tags", "type": "JSON", "sql": "JSON", "isId": False},
                    ]
                },
            }
        )
        try:
            with create_an5_adapter(":memory:") as db:
                db.execute("CREATE TABLE json_docs (id TEXT PRIMARY KEY, payload JSON NOT NULL, tags JSON)")
                table = db.table("JsonDoc")
                created = table.create(
                    data={"id": "j1", "payload": {"role": "admin", "ok": True}, "tags": ["a", "b"]}
                )
                self.assertEqual(created["payload"], {"role": "admin", "ok": True})
                self.assertEqual(created["tags"], ["a", "b"])

                updated = table.update(
                    where={"id": "j1"},
                    data={"payload": {"set": ["x", 2]}, "tags": False},
                )
                self.assertEqual(updated["payload"], ["x", 2])
                self.assertIs(updated["tags"], False)

                many = table.create_many(
                    data=[
                        {"id": "j2", "payload": {"batch": 1}, "tags": ["c"]},
                        {"id": "j3", "payload": {"batch": 2}, "tags": None},
                    ]
                )
                self.assertEqual(many["count"], 2)
                fetched = table.find_first(where={"id": "j2"})
                self.assertEqual(fetched["payload"], {"batch": 1})
                self.assertEqual(fetched["tags"], ["c"])

            captured = []
            pg_adapter = An5Adapter("postgres://user:pw@localhost:5432/app")

            def fake_exec(query, values=None):
                captured.append(("exec", query, list(values or [])))
                if query.startswith("INSERT INTO"):
                    return [{"id": values[0], "payload": values[1], "tags": values[2]}]
                return [{"id": "pg1", "payload": {"role": "admin"}, "tags": ["pg", "jsonb"]}]

            def fake_execute(query, values=None):
                captured.append(("execute", query, list(values or [])))
                return 1

            pg_adapter.exec = fake_exec  # type: ignore[method-assign]
            pg_adapter.execute = fake_execute  # type: ignore[method-assign]
            pg_table = pg_adapter.table("JsonDoc")
            pg_created = pg_table.create(
                data={"id": "pg1", "payload": {"role": "admin"}, "tags": ["pg", "jsonb"]}
            )
            self.assertEqual(captured[0][2][1], '{"role": "admin"}')
            self.assertEqual(captured[0][2][2], '["pg", "jsonb"]')
            self.assertEqual(pg_created["payload"], {"role": "admin"})
            self.assertEqual(pg_created["tags"], ["pg", "jsonb"])

            pg_table.update_many(where={"id": "pg1"}, data={"tags": {"set": {"nested": [1, 2]}}})
            upd_many = [op for op in captured if op[0] == "execute" and op[1].startswith("UPDATE ")][0]
            self.assertEqual(upd_many[2][0], '{"nested": [1, 2]}')
        finally:
            set_adapter_metadata({})

    def test_postgres_camelcase_aggregate_and_group_by_quote_aliases(self):
        set_adapter_metadata(
            {
                "model_to_table": {"OrderLine": "order_lines"},
                "model_fields": {
                    "OrderLine": [
                        {"name": "id", "type": "TEXT", "sql": "TEXT", "isId": True},
                        {"name": "groupTag", "type": "TEXT", "sql": "TEXT"},
                        {"name": "totalAmount", "type": "INT", "sql": "INT"},
                        {"name": "optionalNote", "type": "TEXT", "sql": "TEXT"},
                    ]
                },
            }
        )
        try:
            queries = []
            pg_adapter = An5Adapter("postgres://user:pw@localhost:5432/app")

            def fake_pg_exec(query, _values=None):
                queries.append(query)
                if "GROUP BY" in query:
                    self.assertIn('COUNT("optionalNote") AS "_count_optionalNote"', query)
                    self.assertIn('SUM("totalAmount") AS "_sum_totalAmount"', query)
                    self.assertIn('AVG("totalAmount") AS "_avg_totalAmount"', query)
                    self.assertIn('MIN("totalAmount") AS "_min_totalAmount"', query)
                    self.assertIn('MAX("totalAmount") AS "_max_totalAmount"', query)
                    return [
                        {
                            "groupTag": "vip",
                            "_count": 2,
                            "_count_optionalNote": 1,
                            "_sum_totalAmount": 150,
                            "_avg_totalAmount": 75.0,
                            "_min_totalAmount": 50,
                            "_max_totalAmount": 100,
                        }
                    ]
                self.assertIn('COUNT(*) AS "_count"', query)
                self.assertIn('COUNT("optionalNote") AS "_count_optionalNote"', query)
                self.assertIn('SUM("totalAmount") AS "_sum_totalAmount"', query)
                self.assertIn('AVG("totalAmount") AS "_avg_totalAmount"', query)
                self.assertIn('MIN("totalAmount") AS "_min_totalAmount"', query)
                self.assertIn('MAX("totalAmount") AS "_max_totalAmount"', query)
                return [
                    {
                        "_count": 2,
                        "_count_optionalNote": 1,
                        "_sum_totalAmount": 150,
                        "_avg_totalAmount": 75.0,
                        "_min_totalAmount": 50,
                        "_max_totalAmount": 100,
                    }
                ]

            pg_adapter.exec = fake_pg_exec  # type: ignore[method-assign]
            orders = pg_adapter.table("OrderLine")
            agg = orders.aggregate(
                _count={"_all": True, "optionalNote": True},
                _sum={"totalAmount": True},
                _avg={"totalAmount": True},
                _min={"totalAmount": True},
                _max={"totalAmount": True},
            )
            self.assertEqual(agg["_count"], {"_all": 2, "optionalNote": 1})
            self.assertEqual(agg["_sum"], {"totalAmount": 150.0})
            self.assertEqual(agg["_avg"], {"totalAmount": 75.0})
            self.assertEqual(agg["_min"], {"totalAmount": 50})
            self.assertEqual(agg["_max"], {"totalAmount": 100})

            grouped = orders.group_by(
                by=["groupTag"],
                _count={"_all": True, "optionalNote": True},
                _sum={"totalAmount": True},
                _avg={"totalAmount": True},
                _min={"totalAmount": True},
                _max={"totalAmount": True},
                having={"_sum": {"totalAmount": {"gte": 100}}},
            )
            self.assertEqual(len(grouped), 1)
            self.assertEqual(grouped[0]["groupTag"], "vip")
            self.assertEqual(grouped[0]["_count"], {"_all": 2, "optionalNote": 1})
            self.assertEqual(grouped[0]["_sum"], {"totalAmount": 150.0})
            self.assertEqual(grouped[0]["_avg"], {"totalAmount": 75.0})
            self.assertEqual(grouped[0]["_min"], {"totalAmount": 50})
            self.assertEqual(grouped[0]["_max"], {"totalAmount": 100})
            self.assertEqual(len(queries), 2)
        finally:
            set_adapter_metadata({})

    def test_postgres_update_refetches_when_where_columns_or_pk_change(self):
        set_adapter_metadata(
            {
                "model_to_table": {"PgAccount": "pg_accounts"},
                "model_fields": {
                    "PgAccount": [
                        {"name": "id", "sql": "VARCHAR(64)", "isId": True},
                        {"name": "email", "sql": "TEXT"},
                        {"name": "version", "sql": "INT"},
                    ]
                },
            }
        )
        try:
            row = {"id": "acc-1", "email": "old@example.com", "version": 1}
            ops = []
            pg_adapter = object.__new__(An5Adapter)
            pg_adapter._dialect = DIALECT_POSTGRES
            pg_adapter._conn = None
            pg_adapter._txn_conn = None

            def fake_exec(sql, params=None):
                ops.append(("exec", sql, list(params or [])))
                val = params[0] if params else None
                if "WHERE \"email\" = %s" in sql and val == row["email"]:
                    return [dict(row)]
                if "WHERE \"id\" = %s" in sql and val == row["id"]:
                    return [dict(row)]
                return []

            def fake_execute(sql, params=None):
                ops.append(("execute", sql, list(params or [])))
                vals = list(params or [])
                if sql.startswith("UPDATE "):
                    if "SET \"email\" = %s, \"version\" = \"version\" + %s WHERE \"email\" = %s" in sql:
                        if vals[2] != row["email"]:
                            return 0
                        row["email"] = vals[0]
                        row["version"] += vals[1]
                        return 1
                    if "SET \"id\" = %s WHERE \"id\" = %s" in sql:
                        if vals[1] != row["id"]:
                            return 0
                        row["id"] = vals[0]
                        return 1
                    if "SET \"version\" = \"version\" + %s WHERE \"id\" = %s" in sql:
                        if vals[1] != row["id"]:
                            return 0
                        row["version"] += vals[0]
                        return 1
                return 0

            pg_adapter.exec = fake_exec  # type: ignore[method-assign]
            pg_adapter.execute = fake_execute  # type: ignore[method-assign]
            accounts = pg_adapter.table("PgAccount")

            updated_email = accounts.update(
                where={"email": "old@example.com"},
                data={"email": {"set": "new@example.com"}, "version": {"increment": 1}},
            )
            self.assertEqual(updated_email, {"id": "acc-1", "email": "new@example.com", "version": 2})

            updated_pk = accounts.update(
                where={"id": "acc-1"},
                data={"id": "acc-2"},
                select={"id": True, "email": True},
            )
            self.assertEqual(updated_pk, {"id": "acc-2", "email": "new@example.com"})

            before_fast = len(ops)
            fast_path = accounts.update(
                where={"id": "acc-2"},
                data={"version": {"increment": 1}},
            )
            self.assertEqual(fast_path, {"id": "acc-2", "email": "new@example.com", "version": 3})
            self.assertEqual(len(ops) - before_fast, 2)
        finally:
            set_adapter_metadata({})

    def test_vector_search_max_distance_across_postgres_mssql_and_stores(self):
        set_adapter_metadata(
            {
                "model_to_table": {"PgMaxVec": "pg_max_vec"},
                "model_fields": {
                    "PgMaxVec": [
                        {"name": "id", "sql": "VARCHAR(64)", "isId": True},
                        {"name": "embedding", "sql": "VECTOR(3)", "ts": "number[] | string"},
                    ]
                },
            }
        )
        try:
            pg = object.__new__(An5Adapter)
            pg._dialect = DIALECT_POSTGRES
            pg._conn = None
            pg._txn_conn = None
            pg._vector_store = None
            pg._vector_store_only = False
            pg_calls = []

            def pg_exec(sql, params=None):
                pg_calls.append((sql, list(params or [])))
                return [{"id": "v1", "embedding": "[1,0,0]", "distance": 0.0}]

            pg.exec = pg_exec  # type: ignore[method-assign]
            tbl = pg.table("PgMaxVec")
            res = tbl.vector_search(vector=[1.0, 0.0, 0.0], take=4, distance_metric="dot", max_distance=-0.5)
            self.assertEqual([r["id"] for r in res], ["v1"])
            self.assertIn('("embedding" <#> %s::vector) <= %s', pg_calls[0][0])
            self.assertEqual(pg_calls[0][1], ["[1.0, 0.0, 0.0]", "[1.0, 0.0, 0.0]", -0.5])

            ms = object.__new__(An5Adapter)
            ms._dialect = DIALECT_MSSQL
            ms._conn = None
            ms._txn_conn = None
            ms._vector_store = None
            ms._vector_store_only = False
            ms_calls = []

            def ms_exec(sql, params=None):
                ms_calls.append((sql, list(params or [])))
                return [{"id": "m1", "embedding": "[1,0,0]", "distance": 0.1}]

            ms.exec = ms_exec  # type: ignore[method-assign]
            ms_res = ms.table("PgMaxVec").vector_search(vector=[1.0, 0.0, 0.0], take=2, max_distance=0.25)
            self.assertEqual([r["id"] for r in ms_res], ["m1"])
            self.assertIn("WHERE distance IS NOT NULL AND distance <= ?", ms_calls[0][0])
            self.assertEqual(ms_calls[0][1], ["[1.0, 0.0, 0.0]", 0.25])

            class FakeNBase:
                provider = "nbase"
                id_field = "an5Id"
                model_field = "an5Model"
                seen = []

                def search(self, vec, **kwargs):
                    self.seen.append(kwargs)
                    return [
                        {"id": "PgMaxVec:v1", "distance": 0.05, "metadata": {"an5Id": "v1"}},
                        {"id": "PgMaxVec:v2", "distance": 0.5, "metadata": {"an5Id": "v2"}},
                    ]

            fake_store = FakeNBase()
            pg.set_vector_store(fake_store)
            pg._vector_store_only = True
            only_hits = tbl.vector_search(vector=[1.0, 0.0, 0.0], max_distance=0.2)
            self.assertEqual([h["id"] for h in only_hits], ["PgMaxVec:v1"])
            self.assertEqual(fake_store.seen[0]["max_distance"], 0.2)
        finally:
            set_adapter_metadata({})

    def test_transaction_isolation_level_and_timeout_enforcement(self):
        self.assertEqual(normalize_transaction_options(), (None, None, None, None))
        self.assertEqual(
            normalize_transaction_options(isolation_level="REPEATABLE_READ", timeout=1.5, dialect=DIALECT_POSTGRES),
            ("RepeatableRead", "REPEATABLE READ", 1.5, 1500),
        )
        with self.assertRaises(ValueError):
            normalize_transaction_options(isolation_level="UnknownLevel", dialect=DIALECT_POSTGRES)
        with self.assertRaises(ValueError):
            normalize_transaction_options(isolation_level="Snapshot", dialect=DIALECT_POSTGRES)
        with self.assertRaises(ValueError):
            normalize_transaction_options(isolation_level="Snapshot", dialect=DIALECT_MYSQL)
        with self.assertRaises(ValueError):
            normalize_transaction_options(isolation_level="ReadCommitted", dialect=DIALECT_SQLITE)
        with self.assertRaises(ValueError):
            normalize_transaction_options(timeout=0, dialect=DIALECT_POSTGRES)

        # Real SQLite in-memory PRAGMA read_uncommitted toggle & cleanup on commit/rollback
        with create_an5_adapter("sqlite::memory:") as sqlite_db:
            sqlite_db.execute_raw("CREATE TABLE tx_items (id TEXT PRIMARY KEY)")

            def _check_uncommitted(tx):
                row = tx.query_raw("PRAGMA read_uncommitted")[0]
                return next(iter(row.values()))

            self.assertEqual(sqlite_db.transaction(_check_uncommitted, isolation_level="ReadUncommitted"), 1)
            self.assertEqual(next(iter(sqlite_db.query_raw("PRAGMA read_uncommitted")[0].values())), 0)

            def _fail_uncommitted(tx):
                tx.execute_raw("INSERT INTO tx_items (id) VALUES (?)", "rb1")
                raise RuntimeError("abort")

            with self.assertRaises(RuntimeError):
                sqlite_db.transaction(_fail_uncommitted, isolation_level="ReadUncommitted")
            self.assertEqual(next(iter(sqlite_db.query_raw("PRAGMA read_uncommitted")[0].values())), 0)
            self.assertEqual(sqlite_db.query_raw("SELECT id FROM tx_items"), [])

            # Callback deadline timeout raises TimeoutError and rolls back instead of committing
            def _slow_tx(tx):
                tx.execute_raw("INSERT INTO tx_items (id) VALUES (?)", "slow1")
                time.sleep(0.05)

            with self.assertRaises(TimeoutError):
                sqlite_db.transaction(_slow_tx, timeout=0.01)
            self.assertEqual(sqlite_db.query_raw("SELECT id FROM tx_items"), [])

        # PostgreSQL and MySQL transaction setup SQL ordering
        pg_sql = []

        class _FakeCursor:
            def __init__(self, log):
                self.log = log
                self.description = None
                self.rowcount = 0

            def execute(self, sql_text, _params=None):
                self.log.append(sql_text)

            def close(self):
                pass

        class _FakeConn:
            def __init__(self, log):
                self.log = log
                self.autocommit = True
                self.closed = 0
                self.committed = False
                self.rolled_back = False

            def cursor(self):
                return _FakeCursor(self.log)

            def commit(self):
                self.committed = True

            def rollback(self):
                self.rolled_back = True

            def close(self):
                pass

        pg_conn = _FakeConn(pg_sql)
        pg = object.__new__(An5Adapter)
        pg._dialect = DIALECT_POSTGRES
        pg._conn = None
        pg._txn_conn = None
        pg._connect = lambda: pg_conn
        pg.transaction(lambda _tx: "ok", isolation_level="Serializable", timeout=2.25)
        self.assertEqual(
            pg_sql,
            ["SET TRANSACTION ISOLATION LEVEL SERIALIZABLE", "SET LOCAL statement_timeout = 2250"],
        )
        self.assertTrue(pg_conn.committed)

        my_events = []

        class _MysqlConn(_FakeConn):
            @property
            def autocommit(self):
                return self._auto

            @autocommit.setter
            def autocommit(self, val):
                self._auto = val
                self.log.append(("autocommit", val))

        my_conn = _MysqlConn(my_events)
        my_adapter = object.__new__(An5Adapter)
        my_adapter._dialect = DIALECT_MYSQL
        my_adapter._conn = None
        my_adapter._txn_conn = None
        my_adapter._connect = lambda: my_conn
        my_adapter.transaction(lambda _tx: "ok", isolation_level="RepeatableRead")
        self.assertEqual(
            my_events[:3],
            [
                ("autocommit", True),
                "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ",
                ("autocommit", False),
            ],
        )

    def test_database_error_normalization_across_dialects_and_sqlite(self):
        class _FakePgDiag:
            constraint_name = "users_email_key"
            table_name = "users"
            column_name = "email"
            message_detail = "Key (email)=(a@b) already exists."

        class _FakePgErr(Exception):
            pgcode = "23505"
            diag = _FakePgDiag()

        raw_pg = _FakePgErr("duplicate key value violates unique constraint")
        norm_pg = normalize_database_error(raw_pg, DIALECT_POSTGRES)
        self.assertIsInstance(norm_pg, An5DatabaseError)
        self.assertEqual(norm_pg.code, "P2002")
        self.assertEqual(norm_pg.driver_code, "23505")
        self.assertEqual(norm_pg.meta.get("constraint"), "users_email_key")
        self.assertIs(norm_pg.cause, raw_pg)

        class _FakeMyErr(Exception):
            errno = 1452

        self.assertEqual(normalize_database_error(_FakeMyErr("fk"), DIALECT_MYSQL).code, "P2003")

        class _FakeMsErr(Exception):
            pass

        self.assertEqual(normalize_database_error(_FakeMsErr("2627 duplicate key"), DIALECT_MSSQL).code, "P2002")
        self.assertEqual(normalize_database_error(_FakeMsErr("515 cannot insert the value NULL"), DIALECT_MSSQL).code, "P2011")

        plain = RuntimeError("network timeout")
        self.assertIs(normalize_database_error(plain, DIALECT_POSTGRES), plain)

        with create_an5_adapter("sqlite::memory:") as db:
            db.execute_raw("PRAGMA foreign_keys = ON")
            db.execute_raw("CREATE TABLE err_p (id TEXT PRIMARY KEY, name TEXT NOT NULL)")
            db.execute_raw("CREATE TABLE err_c (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES err_p(id))")
            db.execute_raw("INSERT INTO err_p (id, name) VALUES (?, ?)", "p1", "Ok")

            with self.assertRaises(An5DatabaseError) as dup_ctx:
                db.execute_raw("INSERT INTO err_p (id, name) VALUES (?, ?)", "p1", "Dup")
            self.assertEqual(dup_ctx.exception.code, "P2002")
            self.assertIsNotNone(dup_ctx.exception.cause)

            with self.assertRaises(An5DatabaseError) as fk_ctx:
                db.execute_raw("INSERT INTO err_c (id, parent_id) VALUES (?, ?)", "c1", "missing")
            self.assertEqual(fk_ctx.exception.code, "P2003")

            with self.assertRaises(An5DatabaseError) as nn_ctx:
                db.transaction(lambda tx: tx.execute_raw("INSERT INTO err_p (id, name) VALUES (?, ?)", "p2", None))
            self.assertEqual(nn_ctx.exception.code, "P2011")

    def test_python_middleware_and_query_error_events(self):
        set_adapter_metadata(
            {
                "model_to_table": {"PyMw": "py_mw"},
                "model_fields": {
                    "PyMw": [
                        {"name": "id", "sql": "TEXT", "isId": True},
                        {"name": "label", "sql": "TEXT"},
                        {"name": "score", "sql": "INTEGER"},
                    ]
                },
            }
        )
        mw_trace = []
        query_events = []
        error_events = []
        try:
            with create_an5_adapter("sqlite::memory:") as db:
                db.execute_raw("CREATE TABLE py_mw (id TEXT PRIMARY KEY, label TEXT NOT NULL UNIQUE, score INTEGER NOT NULL)")
                db.on("query", query_events.append)
                db.on("error", error_events.append)

                def _mw1(params):
                    mw_trace.append(f"mw1:{params['model'] or 'raw'}.{params['action']}")
                    if params["model"] == "PyMw" and params["action"] == "create":
                        data = dict(params["args"]["data"])
                        data["score"] = int(data["score"]) + 10
                        params["args"]["data"] = data
                    if params["model"] == "PyMw" and params["action"] == "find_many" and (params["args"].get("where") or {}).get("short_circuit"):
                        return [{"id": "cached", "label": "mw", "score": 99}]
                    return params["run"](params["args"])

                def _mw2(params):
                    mw_trace.append(f"mw2:{params['model'] or 'raw'}.{params['action']}")
                    res = params["run"](params["args"])
                    if params["model"] == "PyMw" and params["action"] == "find_first_or_throw" and isinstance(res, dict):
                        res = dict(res)
                        res["via_mw"] = True
                    return res

                db.use(_mw1).use(_mw2)

                created = db.table("PyMw").create({"id": "p1", "label": "one", "score": 5})
                self.assertEqual(created["score"], 15)
                self.assertEqual(mw_trace, ["mw1:PyMw.create", "mw2:PyMw.create"])

                mw_trace.clear()
                upserted = db.table("PyMw").upsert(
                    where={"id": "p1"},
                    create={"id": "p1", "label": "one", "score": 1},
                    update={"score": 25},
                )
                self.assertEqual(upserted["score"], 25)
                self.assertEqual(mw_trace, ["mw1:PyMw.upsert", "mw2:PyMw.upsert"])

                mw_trace.clear()
                found = db.table("PyMw").find_first_or_throw(where={"id": "p1"})
                self.assertTrue(found.get("via_mw"))
                self.assertEqual(mw_trace, ["mw1:PyMw.find_first_or_throw", "mw2:PyMw.find_first_or_throw"])

                mw_trace.clear()
                q_count_before = len(query_events)
                cached = db.table("PyMw").find_many(where={"short_circuit": True})
                self.assertEqual(cached, [{"id": "cached", "label": "mw", "score": 99}])
                self.assertEqual(len(query_events), q_count_before)
                self.assertEqual(mw_trace, ["mw1:PyMw.find_many"])

                mw_trace.clear()
                db.execute_raw("UPDATE py_mw SET score = score + 1 WHERE id = ?", "p1")
                self.assertEqual(mw_trace, ["mw1:raw.execute_raw", "mw2:raw.execute_raw"])
                self.assertTrue(any(evt["dialect"] == "sqlite" and evt["duration"] >= 0 for evt in query_events))

                with self.assertRaises(An5DatabaseError) as dup_ctx:
                    db.table("PyMw").create({"id": "p2", "label": "one", "score": 1})
                self.assertEqual(dup_ctx.exception.code, "P2002")
                self.assertEqual(len(error_events), 1)
                self.assertEqual(error_events[0]["error"].code, "P2002")

                db.off("query", query_events.append)
                before_off = len(query_events)
                db.table("PyMw").count()
                self.assertEqual(len(query_events), before_off)
        finally:
            set_adapter_metadata({})

    def test_python_close_idempotent_with_pool_lock(self):
        close_calls = 0

        class _FakePool:
            def closeall(self):
                nonlocal close_calls
                close_calls += 1
                if close_calls > 1:
                    raise RuntimeError("pool already closed")

        adapter = object.__new__(An5Adapter)
        adapter._dialect = DIALECT_POSTGRES
        adapter._conn = None
        adapter._pool_lock = threading.Lock()
        adapter._pg_pool = _FakePool()

        adapter.close()
        adapter.close()
        self.assertEqual(close_calls, 1)
        self.assertIsNone(adapter._pg_pool)


if __name__ == "__main__":
    unittest.main()
