"""Offline unit tests for Python MySQL and MSSQL IPv6 connection string parsing and normalization."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "python"))

from mssql.provider import parse_connection_string as parse_mssql_connection_string  # noqa: E402
from mysql.provider import (  # noqa: E402
    normalize_connection_string as normalize_mysql_connection_string,
    parse_connection_string as parse_mysql_connection_string,
)


class MysqlMssqlDsnTest(unittest.TestCase):
    def test_mysql_ado_handles_ipv6_hosts_with_and_without_ports(self):
        cases = [
            ("Host=::1;Port=3306;Database=app;Username=root;Password=pw;", "::1", 3306, "mysql://root:pw@[::1]:3306/app"),
            ("Host=2001:db8::1;Database=app;Username=root;Password=pw;", "2001:db8::1", 3306, "mysql://root:pw@[2001:db8::1]:3306/app"),
            ("Host=[::1]:3307;Database=app;Username=root;Password=pw;", "::1", 3307, "mysql://root:pw@[::1]:3307/app"),
            ("Host=::1,3308;Database=app;Username=root;Password=pw;", "::1", 3308, "mysql://root:pw@[::1]:3308/app"),
            ("Host=[2001:db8::2],3309;Database=app;Username=root;Password=pw;", "2001:db8::2", 3309, "mysql://root:pw@[2001:db8::2]:3309/app"),
        ]
        for dsn, expected_host, expected_port, expected_uri in cases:
            with self.subTest(dsn=dsn):
                kwargs = parse_mysql_connection_string(dsn)
                self.assertEqual(kwargs["host"], expected_host)
                self.assertEqual(kwargs["port"], expected_port)
                self.assertEqual(normalize_mysql_connection_string(dsn), expected_uri)

    def test_mysql_uri_preserves_ipv6_and_normalizes_scheme(self):
        uri = "mariadb://user%40org:p%3Ass%2F1@[::1]:3307/app_db"
        self.assertEqual(
            normalize_mysql_connection_string(uri),
            "mysql://user%40org:p%3Ass%2F1@[::1]:3307/app_db",
        )
        kwargs = parse_mysql_connection_string(uri)
        self.assertEqual(kwargs["host"], "::1")
        self.assertEqual(kwargs["port"], 3307)
        self.assertEqual(kwargs["user"], "user@org")
        self.assertEqual(kwargs["password"], "p:ss/1")
        self.assertEqual(kwargs["database"], "app_db")

    def test_mssql_ado_handles_ipv6_hosts_with_and_without_ports(self):
        cases = [
            ("Server=::1;Port=1433;Database=app;UID=sa;PWD=pw;", "SERVER=::1,1433;"),
            ("Server=2001:db8::1;Database=app;UID=sa;PWD=pw;", "SERVER=2001:db8::1,1433;"),
            ("Server=[::1]:1435;Database=app;UID=sa;PWD=pw;", "SERVER=::1,1435;"),
            ("Server=::1,1436;Database=app;UID=sa;PWD=pw;", "SERVER=::1,1436;"),
            ("Server=[2001:db8::2],1437;Database=app;UID=sa;PWD=pw;", "SERVER=2001:db8::2,1437;"),
        ]
        for dsn, expected_server in cases:
            with self.subTest(dsn=dsn):
                odbc = parse_mssql_connection_string(dsn, driver="ODBC Driver 18 for SQL Server")
                self.assertIn(expected_server, odbc)

    def test_mssql_uri_and_ipv4_host_port_still_work(self):
        self.assertIn(
            "SERVER=::1,1434;",
            parse_mssql_connection_string("sqlserver://sa:pw@[::1]:1434/app", driver="ODBC Driver 18 for SQL Server"),
        )
        self.assertIn(
            "SERVER=db.example.com,1440;",
            parse_mssql_connection_string("Server=db.example.com:1440;Database=app;UID=sa;PWD=pw;", driver="ODBC Driver 18 for SQL Server"),
        )


if __name__ == "__main__":
    unittest.main()
