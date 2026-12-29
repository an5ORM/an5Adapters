"""Offline unit tests for Python PostgreSQL connection string normalization."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "python"))

from postgres.provider import normalize_connection_string  # noqa: E402


class PostgresDsnNormalizationTest(unittest.TestCase):
    def test_uri_normalizes_postgresql_scheme_and_preserves_encoded_creds_and_ipv6(self):
        uri = "postgresql://user%40org:p%3Ass%2F1@[::1]:5433/app_db?sslmode=verify-full"
        self.assertEqual(
            normalize_connection_string(uri),
            "postgres://user%40org:p%3Ass%2F1@[::1]:5433/app_db?sslmode=verify-full",
        )
        postgres_uri = "postgres://app:secret@localhost:5432/demo?sslmode=require"
        self.assertEqual(normalize_connection_string(postgres_uri), postgres_uri)

    def test_ado_encodes_special_credentials_and_database_name(self):
        dsn = "Host=db.example.com;Port=5432;Database=my/db;Username=user@org;Password=p@ss:w/rd?1;"
        self.assertEqual(
            normalize_connection_string(dsn),
            "postgres://user%40org:p%40ss%3Aw%2Frd%3F1@db.example.com:5432/my%2Fdb",
        )

    def test_ado_handles_ipv6_hosts_with_and_without_ports(self):
        self.assertEqual(
            normalize_connection_string("Host=::1;Port=5432;Database=app;Username=pg;Password=pw;"),
            "postgres://pg:pw@[::1]:5432/app",
        )
        self.assertEqual(
            normalize_connection_string("Host=[::1]:5433;Database=app;Username=pg;Password=pw;"),
            "postgres://pg:pw@[::1]:5433/app",
        )
        self.assertEqual(
            normalize_connection_string("Host=2001:db8::1;Database=app;"),
            "postgres://[2001:db8::1]/app",
        )
        self.assertEqual(
            normalize_connection_string("Host=::1,5434;Database=app;"),
            "postgres://[::1]:5434/app",
        )

    def test_ado_normalizes_sslmode_variants(self):
        for raw_mode, expected in [
            ("verify-full", "verify-full"),
            ("Verify Full", "verify-full"),
            ("verify_full", "verify-full"),
            ("VerifyFull", "verify-full"),
            ("Verify CA", "verify-ca"),
            ("Require", "require"),
        ]:
            dsn = f"Host=localhost;Database=app;SSL Mode={raw_mode};"
            self.assertEqual(
                normalize_connection_string(dsn),
                f"postgres://localhost/app?sslmode={expected}",
                raw_mode,
            )

    def test_libpq_keyword_strings_and_ado_dbname_alias(self):
        self.assertEqual(
            normalize_connection_string("Host=pg.internal;Port=5432;DbName=app_db;User=alice;Password=\"p;s\";"),
            "postgres://alice:p%3Bs@pg.internal:5432/app_db",
        )
        self.assertEqual(
            normalize_connection_string("host=db.internal port=5433 dbname=an5_app user=alice password='p w;1' sslmode=verify-full connect_timeout=7"),
            "postgres://alice:p%20w%3B1@db.internal:5433/an5_app?sslmode=verify-full&connect_timeout=7",
        )
        self.assertEqual(normalize_connection_string(""), "")


if __name__ == "__main__":
    unittest.main()
