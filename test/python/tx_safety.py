"""Regression tests for An5Adapter.transaction() error preservation and cleanup."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "python"))

from an5_adapter import An5Adapter  # noqa: E402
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


if __name__ == "__main__":
    unittest.main()
