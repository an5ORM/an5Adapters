r"""SQLite smoke test for the Python adapter.

Run: python test/python/sqlite_smoke.py     (from the an5Adapters root)

Why it lives outside `python/`: the adapter has to stay independent, so that
directory may not reference artifacts produced by an5-generator (a test enforces
this: unit.test.js "adapters do not depend on generated an5-client artifacts"). The
metadata here is a deliberate copy that mirrors the exact shape the generator
produces — schema-prefixed table names and the `isId` flag — so that bugs around
placeholders, schema and transactions are caught.

The script adds `python/` to sys.path, so it runs from a checkout with nothing
installed. Once the package is installed (CI installs a wheel, say), the imports
resolve from the installation instead — running it both ways also checks the
packaging: a wheel missing the `sqlite` subpackage is only hidden by `PYTHONPATH`,
and CI therefore has to run once without `PYTHONPATH` to catch exactly that.

The `label` values below are deliberately non-ASCII so the round trip through
SQLite is exercised, not just ASCII text. an5:allow-non-english-file
"""

import json
import os
import sys
import tempfile

# `python/` is the package root (pyproject sets package-dir = {"" = "python"}), so
# this is the directory holding `an5_adapter.py` — adding `an5Adapters/` would not
# import.
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "python"))

from an5_adapter import create_an5_adapter  # noqa: E402
from base import DIALECT_MSSQL, DIALECT_MYSQL, DIALECT_POSTGRES, DIALECT_SQLITE, detect_dialect, set_adapter_metadata  # noqa: E402
from base.sql import _quote_table  # noqa: E402
from sqlite.provider import is_memory, parse_connection_string  # noqa: E402
from mssql.provider import parse_connection_string as parse_mssql_connection_string  # noqa: E402
from mysql.provider import normalize_connection_string as normalize_mysql_connection_string, parse_connection_string as parse_mysql_connection_string  # noqa: E402
from postgres.provider import normalize_connection_string as normalize_postgres_connection_string  # noqa: E402

DDL = [
    'CREATE TABLE "CatalogType" ('
    ' "id" TEXT PRIMARY KEY, "key" TEXT NOT NULL UNIQUE, "nameVi" TEXT NOT NULL,'
    ' "nameEn" TEXT, "source" TEXT NOT NULL DEFAULT \'shared\', "updatedAt" TEXT NOT NULL)',
    'CREATE TABLE "Catalog" ('
    ' "id" TEXT PRIMARY KEY,'
    ' "catalogTypeId" TEXT NOT NULL REFERENCES "CatalogType"("id") ON DELETE CASCADE,'
    ' "key" TEXT NOT NULL, "label" TEXT NOT NULL, "position" INTEGER NOT NULL DEFAULT 0,'
    ' "enabled" INTEGER NOT NULL DEFAULT 1, "payload" TEXT, "updatedAt" TEXT NOT NULL,'
    ' UNIQUE ("catalogTypeId","key"))',
]

METADATA = {
    "model_to_table": {"catalogType": "[main].[CatalogType]", "catalog": "[main].[Catalog]"},
    "model_fields": {
        "catalogType": [
            {"name": "id", "sql": "TEXT", "isOptional": False, "hasDefault": True, "isId": True},
            {"name": "key", "sql": "TEXT", "isOptional": False, "hasDefault": False, "isId": False},
            {"name": "nameVi", "sql": "TEXT", "isOptional": False, "hasDefault": False, "isId": False},
            {"name": "nameEn", "sql": "TEXT", "isOptional": True, "hasDefault": False, "isId": False},
            {"name": "source", "sql": "TEXT", "isOptional": False, "hasDefault": True, "isId": False},
            {"name": "updatedAt", "sql": "TEXT", "isOptional": False, "hasDefault": True, "isId": False},
        ],
        "catalog": [
            {"name": "id", "sql": "TEXT", "isOptional": False, "hasDefault": True, "isId": True},
            {"name": "catalogTypeId", "sql": "TEXT", "isOptional": False, "hasDefault": False, "isId": False},
            {"name": "key", "sql": "TEXT", "isOptional": False, "hasDefault": False, "isId": False},
            {"name": "label", "sql": "TEXT", "isOptional": False, "hasDefault": False, "isId": False},
            {"name": "position", "sql": "INTEGER", "isOptional": False, "hasDefault": True, "isId": False},
            {"name": "enabled", "sql": "INTEGER", "isOptional": False, "hasDefault": True, "isId": False},
            {"name": "payload", "sql": "TEXT", "isOptional": True, "hasDefault": False, "isId": False},
            {"name": "updatedAt", "sql": "TEXT", "isOptional": False, "hasDefault": True, "isId": False},
        ],
    },
    "relation_map": {
        "catalog": {"type": {"modelName": "catalogType", "foreignKey": "catalogTypeId", "localKey": "id"}},
    },
}

failures = []


def check(label, got, want):
    if got != want:
        failures.append(f"{label}: got {got!r}, want {want!r}")
        print(f"  FAIL {label}: got {got!r}, want {want!r}")
    else:
        print(f"  ok   {label} = {got!r}")


def test_parsing():
    print("\n[connection string]")
    check("sqlite path", parse_connection_string("sqlite:///C:/db/catalog.db"), ("C:/db/catalog.db", False))
    check("bare path", parse_connection_string("catalog.db"), ("catalog.db", False))
    check("memory", parse_connection_string("sqlite:///:memory:"), (":memory:", False))
    check("file uri kept", parse_connection_string("sqlite:file::memory:?cache=shared"),
          ("file::memory:?cache=shared", True))
    check("is_memory(:memory:)", is_memory("sqlite:///:memory:"), True)
    check("is_memory(file mem)", is_memory("sqlite:file::memory:?cache=shared"), True)
    check("is_memory(file)", is_memory("sqlite:///C:/db/catalog.db"), False)
    check(
        "postgres ado uri",
        normalize_postgres_connection_string("Host=db.internal,5432;Database=app;Username=alice;Password=s@cret;SSL Mode=Require"),
        "postgres://alice:s%40cret@db.internal:5432/app?sslmode=require",
    )
    check(
        "postgres scheme normalize",
        normalize_postgres_connection_string("postgresql://postgres:pw@localhost:5432/an5_ci"),
        "postgres://postgres:pw@localhost:5432/an5_ci",
    )
    check(
        "mssql semicolon uri",
        parse_mssql_connection_string(
            "sqlserver://localhost:1433;database=tempdb;user=sa;password=Str0ng!Pass;encrypt=false;trustServerCertificate=true",
            driver="ODBC Driver 17 for SQL Server",
        ),
        "DRIVER={ODBC Driver 17 for SQL Server};SERVER=localhost,1433;DATABASE=tempdb;UID=sa;PWD=Str0ng!Pass;Encrypt=no;TrustServerCertificate=yes;",
    )
    check(
        "mssql rfc uri",
        parse_mssql_connection_string(
            "mssql://sa:p%40ss@sql.internal:1435/app?encrypt=false",
            driver="ODBC Driver 18 for SQL Server",
        ),
        "DRIVER={ODBC Driver 18 for SQL Server};SERVER=sql.internal,1435;DATABASE=app;UID=sa;PWD=p@ss;Encrypt=no;TrustServerCertificate=yes;",
    )
    from sqlite.provider import is_memory as is_sqlite_memory, parse_connection_string as parse_sqlite_connection_string  # noqa: E402
    check("mysql dialect detect", detect_dialect("mysql://root:pw@localhost:3306/app"), DIALECT_MYSQL)
    check("mariadb dialect detect", detect_dialect("mariadb://root:pw@localhost:3307/app"), DIALECT_MYSQL)
    check("mysql ado flag detect", detect_dialect("Server=localhost;AllowPublicKeyRetrieval=True;Database=app"), DIALECT_MYSQL)
    check("postgres ado detect", detect_dialect("Host=db.internal;Port=5432;Database=app;Username=alice;SSL Mode=Require"), DIALECT_POSTGRES)
    check("postgres ado host+user detect", detect_dialect("Host=db.internal;Database=app;Username=alice;Password=sec"), DIALECT_POSTGRES)
    check("sqlite ado detect", detect_dialect("Data Source=./app.db;Mode=ReadWrite"), DIALECT_SQLITE)
    check("sqlite ado memory detect", detect_dialect("Data Source=:memory:"), DIALECT_SQLITE)
    check("mssql ado Data Source detect", detect_dialect("Data Source=sqlhost,1433;Initial Catalog=app"), DIALECT_MSSQL)
    check("sqlite ado parse", parse_sqlite_connection_string("Data Source=./app.db;Mode=ReadWrite"), ("./app.db", False))
    check("sqlite ado memory", is_sqlite_memory("Data Source=:memory:"), True)
    check(
        "mysql uri parse",
        parse_mysql_connection_string("mysql://alice:s%40cret@db.internal:3307/app?charset=utf8mb4"),
        {
            "host": "db.internal",
            "port": 3307,
            "charset": "utf8mb4",
            "connect_timeout": 10,
            "autocommit": True,
            "user": "alice",
            "password": "s@cret",
            "database": "app",
        },
    )
    check(
        "mysql ado normalize",
        normalize_mysql_connection_string("Server=db.internal;Port=3306;Database=app;Uid=root;Pwd=p@ss;"),
        "mysql://root:p%40ss@db.internal:3306/app",
    )


def test_quoting():
    print("\n[quoting: MSSQL khong doi, Postgres/SQLite/MySQL boc lai]")
    check("mssql qualified", _quote_table("[main].[Catalog]", DIALECT_MSSQL), "[main].[Catalog]")
    check("mssql plain", _quote_table("Catalog", DIALECT_MSSQL), "[Catalog]")
    check("sqlite qualified", _quote_table("[main].[Catalog]", DIALECT_SQLITE), '"main"."Catalog"')
    check("sqlite plain", _quote_table("Catalog", DIALECT_SQLITE), '"Catalog"')
    check("postgres qualified", _quote_table("[main].[Catalog]", DIALECT_POSTGRES), '"main"."Catalog"')
    check("mysql dbo stripped", _quote_table("[dbo].[users]", DIALECT_MYSQL), "`users`")
    check("mysql escaped backtick", _quote_table("weird`tbl", DIALECT_MYSQL), "`weird``tbl`")
    check("dotted literal kept", _quote_table("[odd].[na.me]", DIALECT_SQLITE), '"odd"."na.me"')


def test_crud(url, label):
    print(f"\n[crud: {label}]")
    db = create_an5_adapter(url)
    check("dialect", db._dialect, "sqlite")
    for stmt in DDL:
        db.execute(stmt)
    print("  ok   DDL")

    db.catalogType.create(data={
        "id": "t1", "key": "dyeSystem", "nameVi": "Hệ thuống nhuộm", "nameEn": "Dye system",
        "source": "shared", "updatedAt": "2026-01-01T00:00:00"})
    db.catalog.create(data={
        "id": "c1", "catalogTypeId": "t1", "key": "XF", "label": "Hệ XF", "position": 3,
        "enabled": True, "payload": json.dumps(["XF2"]), "updatedAt": "2026-01-01T00:00:00"})
    db.catalog.create(data={
        "id": "c2", "catalogTypeId": "t1", "key": "ACE", "label": "Hệ ACE", "position": 1,
        "enabled": True, "payload": None, "updatedAt": "2026-01-01T00:00:00"})
    check("find_many order_by", [r["key"] for r in db.catalog.find_many(
        where={"catalogTypeId": "t1"}, order_by={"position": "asc"})], ["ACE", "XF"])
    check("find_first payload", json.loads(db.catalog.find_first(where={"key": "XF"})["payload"]), ["XF2"])
    check("count", db.catalog.count(where={"enabled": True}), 2)
    check("contains", [r["key"] for r in db.catalog.find_many(where={"label": {"contains": "Hệ"}})],
          ["XF", "ACE"])

    db.catalog.update({"id": "c1"}, {"label": "Hệ XF (đã sửa)"})
    check("update", db.catalog.find_first(where={"id": "c1"})["label"], "Hệ XF (đã sửa)")

    try:
        db.catalog.create(data={"id": "c3", "catalogTypeId": "t1", "key": "XF", "label": "trùng",
                                "position": 9, "enabled": True, "updatedAt": "x"})
        check("unique blocks a duplicate", "no error raised", "P2002")
    except Exception as exc:
        check("unique blocks a duplicate", getattr(exc, "code", None), "P2002")
        check("unique preserves IntegrityError cause", type(getattr(exc, "cause", None)).__name__, "IntegrityError")

    try:
        db.query_proc("some_proc")
        check("query_proc", "no error raised", "NotImplementedError")
    except NotImplementedError:
        check("query_proc", "NotImplementedError", "NotImplementedError")

    def boom(_db):
        db.catalog.create(data={"id": "c9", "catalogTypeId": "t1", "key": "RB", "label": "x",
                                "position": 0, "enabled": True, "updatedAt": "x"})
        raise RuntimeError("boom")

    try:
        db.transaction(boom)
    except RuntimeError:
        pass
    check("rollback hieu luc", db.catalog.count(where={"key": "RB"}), 0)

    db.transaction(lambda _d: db.catalog.update({"id": "c2"}, {"label": "commit OK"}))
    check("commit", db.catalog.find_first(where={"id": "c2"})["label"], "commit OK")

    try:
        db.transaction(lambda _d: db.transaction(lambda _d: None))
        check("nested transaction", "no error raised", "RuntimeError")
    except RuntimeError:
        check("nested transaction", "RuntimeError", "RuntimeError")

    db.close()


def test_mysql_sql():
    print("\n[mysql sql]")
    from base.sql import _parse_where

    params = {}
    clause = _parse_where("catalog", {"label": {"contains": "abc", "mode": "insensitive"}}, params, DIALECT_MYSQL)
    check("mysql where sql", clause, "LOWER(`label`) LIKE LOWER(%s)")
    check("mysql where params", list(params.values()), ["%abc%"])

    adapter = create_an5_adapter("mysql://root:pw@localhost:3306/app")
    check("mysql adapter dialect", adapter._dialect, DIALECT_MYSQL)
    check("mysql nolock", adapter.catalog._nolock, "")
    check("mysql skip-only pagination", adapter.catalog._pagination(None, 2, ""), " LIMIT 18446744073709551615 OFFSET 2")


def main():
    set_adapter_metadata(METADATA)
    test_parsing()
    test_quoting()
    test_mysql_sql()
    test_crud("sqlite:///:memory:", "bo nho")
    path = os.path.join(tempfile.gettempdir(), "an5_sqlite_smoke.db")
    for suffix in ("", "-wal", "-shm"):
        if os.path.exists(path + suffix):
            os.remove(path + suffix)
    try:
        test_crud(f"sqlite:///{path}", "file thuoc")
    finally:
        for suffix in ("", "-wal", "-shm"):
            if os.path.exists(path + suffix):
                os.remove(path + suffix)

    print()
    if failures:
        print(f"{len(failures)} CHECK FAIL:")
        for f in failures:
            print("  -", f)
        return 1
    print("TAT CA CHECK PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
