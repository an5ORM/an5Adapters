"""Regression tests for An5Adapter.transaction() error preservation and cleanup."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "python"))

from an5_adapter import An5Adapter, create_an5_adapter  # noqa: E402
from base import DIALECT_POSTGRES, set_adapter_metadata  # noqa: E402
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


if __name__ == "__main__":
    unittest.main()
