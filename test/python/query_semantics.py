"""Execute the shared query contract against SQLite through the SQL builder."""
from dataclasses import dataclass, field
import json
from pathlib import Path
import sqlite3
import sys
from typing import Any, Dict, List, Optional, Union
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python"))
from an5_adapter import An5NotFoundError, create_an5_adapter  # noqa: E402
from base.dialects import DIALECT_MSSQL, DIALECT_MYSQL, DIALECT_POSTGRES  # noqa: E402
from base.metadata import set_adapter_metadata  # noqa: E402
from base.sql import _parse_where, _build_having  # noqa: E402

FIXTURES = json.loads((Path(__file__).resolve().parents[1] / "fixtures/query-semantics.json").read_text())


@dataclass
class StringFilter:
    equals: Optional[str] = None
    not_: Optional[str] = None
    contains: Optional[str] = None
    starts_with: Optional[str] = None
    ends_with: Optional[str] = None
    in_: Optional[List[str]] = None
    not_in: Optional[List[str]] = None
    gt: Optional[str] = None
    gte: Optional[str] = None
    lt: Optional[str] = None
    lte: Optional[str] = None
    mode: Optional[str] = None


@dataclass
class IntFilter:
    equals: Optional[int] = None
    not_: Optional[int] = None
    in_: Optional[List[int]] = None
    not_in: Optional[List[int]] = None
    gt: Optional[int] = None
    gte: Optional[int] = None
    lt: Optional[int] = None
    lte: Optional[int] = None


@dataclass
class BoolFilter:
    equals: Optional[bool] = None
    not_: Optional[bool] = None


@dataclass
class DateTimeFilter:
    equals: Optional[str] = None
    not_: Optional[str] = None
    in_: Optional[List[str]] = None
    not_in: Optional[List[str]] = None
    gt: Optional[str] = None
    gte: Optional[str] = None
    lt: Optional[str] = None
    lte: Optional[str] = None


@dataclass
class UserWhereInput:
    AND: Optional[List["UserWhereInput"]] = None
    OR: Optional[List["UserWhereInput"]] = None
    NOT: Optional[Any] = None
    id: Optional[Any] = None
    email: Optional[Any] = None
    is_active: Optional[Any] = None
    score: Optional[Any] = None
    created_at: Optional[Any] = None
    orders: Optional[Any] = None


@dataclass
class UserOrderByInput:
    id: Optional[str] = None
    email: Optional[str] = None
    is_active: Optional[str] = None
    score: Optional[str] = None
    created_at: Optional[str] = None


@dataclass
class UserCreateInput:
    email: str
    id: Optional[str] = None
    is_active: Optional[bool] = None
    score: Optional[int] = None
    created_at: Optional[str] = None


@dataclass
class UserUpdateInput:
    email: Optional[str] = None
    is_active: Optional[bool] = None
    score: Optional[int] = None
    created_at: Optional[str] = None


@dataclass
class UserOmit:
    id: Optional[bool] = None
    email: Optional[bool] = None
    is_active: Optional[bool] = None
    score: Optional[bool] = None
    created_at: Optional[bool] = None


@dataclass
class UserFindManyArgs:
    where: Optional[UserWhereInput] = None
    order_by: Optional[UserOrderByInput] = None
    cursor: Optional[UserWhereInput] = None
    take: Optional[int] = None
    skip: int = 0
    distinct: Optional[Any] = None
    select: Optional[Any] = None
    omit: Optional[Union[UserOmit, Dict[str, Any]]] = None
    include: Optional[Any] = None


@dataclass
class UserFindFirstArgs:
    where: Optional[UserWhereInput] = None
    order_by: Optional[UserOrderByInput] = None
    cursor: Optional[UserWhereInput] = None
    skip: int = 0
    distinct: Optional[Any] = None
    select: Optional[Any] = None
    omit: Optional[Union[UserOmit, Dict[str, Any]]] = None
    include: Optional[Any] = None


@dataclass
class UserFindUniqueArgs:
    where: Optional[UserWhereInput] = None
    select: Optional[Any] = None
    include: Optional[Any] = None


@dataclass
class UserCreateManyAndReturnArgs:
    data: List[Any] = field(default_factory=list)
    skip_duplicates: bool = False
    select: Optional[Any] = None
    omit: Optional[Union[UserOmit, Dict[str, Any]]] = None
    include: Optional[Any] = None


@dataclass
class UserUpdateManyAndReturnArgs:
    where: Optional[UserWhereInput] = None
    data: Optional[Any] = None
    select: Optional[Any] = None
    omit: Optional[Union[UserOmit, Dict[str, Any]]] = None
    include: Optional[Any] = None


@dataclass
class OrderFindManyArgs:
    where: Optional[Any] = None
    order_by: Optional[Any] = None
    take: Optional[int] = None
    skip: int = 0
    select: Optional[Any] = None
    include: Optional[Any] = None


@dataclass
class OrderInclude:
    _an5_include = True
    user: Optional[Any] = None


@dataclass
class UserInclude:
    _an5_include = True
    orders: Optional[Any] = None
    _count: Optional[Any] = None


TEST_METADATA = {
    "model_to_table": {"User": "users", "user": "users", "Order": "orders", "order": "orders"},
    "model_fields": {
        "user": [
            {"name": "id", "type": "string", "sql": "TEXT", "isOptional": False, "hasDefault": True, "isId": True},
            {"name": "email", "type": "string", "sql": "TEXT", "isOptional": False, "hasDefault": False, "isId": False},
            {"name": "isActive", "type": "boolean", "sql": "INTEGER", "isOptional": False, "hasDefault": True, "isId": False},
            {"name": "score", "type": "number", "sql": "INTEGER", "isOptional": False, "hasDefault": True, "isId": False},
            {"name": "createdAt", "type": "Date", "sql": "TEXT", "isOptional": False, "hasDefault": True, "isId": False},
        ],
        "order": [
            {"name": "id", "type": "string", "sql": "TEXT", "isOptional": False, "hasDefault": True, "isId": True},
            {"name": "userId", "type": "string", "sql": "TEXT", "isOptional": False, "hasDefault": False, "isId": False},
            {"name": "totalAmount", "type": "number", "sql": "INTEGER", "isOptional": False, "hasDefault": True, "isId": False},
            {"name": "createdAt", "type": "Date", "sql": "TEXT", "isOptional": False, "hasDefault": True, "isId": False},
        ],
    },
    "relation_map": {
        "user": {
            "orders": {
                "modelName": "order",
                "relationType": "many",
                "foreignKey": "userId",
                "localKey": "id",
            }
        },
        "order": {
            "user": {
                "modelName": "user",
                "relationType": "one",
                "foreignKey": "userId",
                "localKey": "id",
            }
        },
    },
}


class QuerySemantics(unittest.TestCase):
    def setUp(self):
        set_adapter_metadata({})

    def tearDown(self):
        set_adapter_metadata({})

    def test_shared_contract(self):
        with sqlite3.connect(":memory:") as db:
            db.execute("CREATE TABLE users (id INTEGER, score INTEGER)")
            db.executemany("INSERT INTO users VALUES (?, ?)", [(r["id"], r["score"]) for r in FIXTURES["rows"]])
            for case in FIXTURES["cases"]:
                with self.subTest(case=case["name"]):
                    params = {}
                    clause = _parse_where("User", case["where"], params, "sqlite")
                    query = "SELECT id FROM users" + (" WHERE " + clause if clause else "") + " ORDER BY id"
                    ids = [r[0] for r in db.execute(query, list(params.values()))]
                    self.assertEqual(ids, case["ids"])

    def test_relation_filters_and_to_one_generated_shape(self):
        set_adapter_metadata(TEST_METADATA)
        db = create_an5_adapter("sqlite:///:memory:")
        try:
            db.execute("CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, isActive INTEGER, score INTEGER, createdAt TEXT)")
            db.execute("CREATE TABLE orders (id TEXT PRIMARY KEY, userId TEXT, totalAmount INTEGER, createdAt TEXT)")
            db.user.create({"id": "u1", "email": "alice@example.com", "isActive": 1, "score": 100, "createdAt": "2026-01-01"})
            db.user.create({"id": "u2", "email": "bob@example.com", "isActive": 0, "score": 200, "createdAt": "2026-01-02"})
            db.user.create({"id": "u3", "email": "carol@example.com", "isActive": 1, "score": 300, "createdAt": "2026-01-03"})
            db.order.create({"id": "o1", "userId": "u1", "totalAmount": 100, "createdAt": "2026-01-01"})
            db.order.create({"id": "o2", "userId": "u1", "totalAmount": 250, "createdAt": "2026-01-02"})
            db.order.create({"id": "o3", "userId": "u2", "totalAmount": 50, "createdAt": "2026-01-03"})
            db.order.create({"id": "o4", "userId": "", "totalAmount": 75, "createdAt": "2026-01-04"})

            # to-many: some / none / every and nested not inside relation filter
            self.assertEqual(
                [u["id"] for u in db.user.find_many(where={"orders": {"some": {"total_amount": {"gte": 200}}}}, order_by={"id": "asc"})],
                ["u1"],
            )
            self.assertEqual(
                [u["id"] for u in db.user.find_many(where={"orders": {"none": {"total_amount": {"gte": 200}}}}, order_by={"id": "asc"})],
                ["u2", "u3"],
            )
            self.assertEqual(
                [u["id"] for u in db.user.find_many(where={"orders": {"some": {"total_amount": {"not": {"lt": 200}}}}}, order_by={"id": "asc"})],
                ["u1"],
            )

            # to-one using generated RELATION_MAP shape (foreignKey="userId", localKey="id")
            self.assertEqual(
                [o["id"] for o in db.order.find_many(where={"user": {"is": {"email": "alice@example.com"}}}, order_by={"id": "asc"})],
                ["o1", "o2"],
            )
            self.assertEqual(
                [o["id"] for o in db.order.find_many(where={"user": {"is_not": {"email": "alice@example.com"}}}, order_by={"id": "asc"})],
                ["o3", "o4"],
            )
            self.assertEqual(
                [o["id"] for o in db.order.find_many(where={"user": {"is": None}}, order_by={"id": "asc"})],
                ["o4"],
            )
            self.assertEqual(
                [o["id"] for o in db.order.find_many(where={"user": {"isNot": None}}, order_by={"id": "asc"})],
                ["o1", "o2", "o3"],
            )
        finally:
            db.close()

    def test_snake_case_keys_and_typed_dataclasses(self):
        set_adapter_metadata(TEST_METADATA)
        db = create_an5_adapter("sqlite:///:memory:")
        try:
            db.execute("CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, isActive INTEGER, score INTEGER, createdAt TEXT)")
            db.execute("CREATE TABLE orders (id TEXT PRIMARY KEY, userId TEXT, totalAmount INTEGER, createdAt TEXT)")

            # Create / update / update_many using dataclasses and snake_case keys
            db.user.create(UserCreateInput(id="u1", email="alice@example.com", is_active=True, score=10, created_at="2026-01-01"))
            db.user.create({"id": "u2", "email": "bob@example.com", "is_active": False, "score": 20, "created_at": "2026-01-02"})
            db.user.create({"id": "u3", "email": "amy@other.com", "is_active": True, "score": 30, "created_at": "2026-01-03"})

            db.user.update(where={"id": "u2"}, data=UserUpdateInput(is_active=True, score=25))
            self.assertEqual(db.user.find_first(where={"id": "u2"})["score"], 25)

            res = db.user.update_many(where={"is_active": True}, data={"created_at": "2026-02-01"})
            self.assertEqual(res["count"], 3)

            # Snake-case dict keys in where, order_by, select
            rows = db.user.find_many(
                where={"is_active": True, "created_at": "2026-02-01"},
                order_by={"created_at": "asc", "score": "desc"},
                select=["id", "created_at"],
            )
            self.assertEqual([r["id"] for r in rows], ["u3", "u2", "u1"])
            self.assertEqual(set(rows[0].keys()), {"id", "createdAt"})

            # Typed dataclasses: StringFilter, IntFilter, BoolFilter, DateTimeFilter, AND/OR/NOT, empty default filter
            found = db.user.find_many(
                UserFindManyArgs(
                    where=UserWhereInput(
                        AND=[
                            UserWhereInput(email=StringFilter(starts_with="a", ends_with="example.com", not_="other")),
                            UserWhereInput(score=IntFilter(in_=[10, 25, 30], not_in=[30])),
                        ],
                        OR=[
                            UserWhereInput(is_active=BoolFilter(equals=True)),
                            UserWhereInput(created_at=DateTimeFilter(equals="2026-02-01")),
                        ],
                        NOT=[UserWhereInput(email=StringFilter(contains="other"))],
                        created_at=DateTimeFilter(),  # empty default filter must be ignored
                    ),
                    order_by=UserOrderByInput(score="desc"),
                    take=5,
                    skip=0,
                    select={"id": True, "is_active": True},
                )
            )
            self.assertEqual(found, [{"id": "u1", "isActive": 1}])

            first = db.user.find_first(
                UserFindFirstArgs(
                    where=UserWhereInput(email=StringFilter(contains="example.com")),
                    order_by=UserOrderByInput(score="desc"),
                )
            )
            self.assertEqual(first["id"], "u2")

            # aggregate / group_by with snake_case field keys
            db.order.create({"id": "o1", "user_id": "u1", "total_amount": 40, "created_at": "2026-01-01"})
            db.order.create({"id": "o2", "user_id": "u1", "total_amount": 60, "created_at": "2026-01-02"})
            agg = db.order.aggregate(where={"user_id": "u1"}, _sum={"total_amount": True}, _count={"_all": True, "created_at": True})
            self.assertEqual(agg["_sum"]["totalAmount"], 100.0)
            self.assertEqual(agg["_count"]["_all"], 2)
            self.assertEqual(agg["_count"]["createdAt"], 2)

            grouped = db.order.group_by(by="user_id", _sum={"total_amount": True}, order_by={"user_id": "asc"})
            self.assertEqual(grouped[0]["userId"], "u1")
            self.assertEqual(grouped[0]["_sum"]["totalAmount"], 100.0)
        finally:
            db.close()

    def test_rejects_unknown_fields_and_operators(self):
        set_adapter_metadata(TEST_METADATA)
        with self.assertRaises(ValueError):
            _parse_where("user", {"unknown_column": "x"}, {}, "sqlite")
        with self.assertRaises(ValueError):
            _parse_where("user", {"email": {"badOp": "x"}}, {}, "sqlite")
        with self.assertRaises(ValueError):
            _parse_where("user", {"orders": {"is": {"totalAmount": 10}}}, {}, "sqlite")
        with self.assertRaises(ValueError):
            _parse_where("order", {"user": {"some": {"email": "a@b.com"}}}, {}, "sqlite")
        with self.assertRaises(ValueError):
            _parse_where("user", {"orders": {"bogus": {}}}, {}, "sqlite")

        # Unregistered relation filter when relation_map is cleared must be rejected when model_fields exist
        set_adapter_metadata({"model_to_table": TEST_METADATA["model_to_table"], "model_fields": TEST_METADATA["model_fields"], "relation_map": {}})
        with self.assertRaises(ValueError):
            _parse_where("user", {"orders": {"some": {"totalAmount": {"gte": 10}}}}, {}, "sqlite")

    def test_mode_insensitive_and_dialect_sql(self):
        set_adapter_metadata(TEST_METADATA)
        pg_params = {}
        pg_sql = _parse_where("user", {"email": {"contains": "Alice", "mode": "insensitive"}}, pg_params, "postgres")
        self.assertEqual(pg_sql, '"email" ILIKE %s')
        self.assertEqual(list(pg_params.values()), ["%Alice%"])

        sqlite_params = {}
        sqlite_sql = _parse_where("user", {"email": StringFilter(in_=["ALICE@EXAMPLE.COM", "BOB@EXAMPLE.COM"], mode="insensitive")}, sqlite_params, "sqlite")
        self.assertIn('LOWER("email") IN (LOWER(?), LOWER(?))', sqlite_sql)
        self.assertEqual(list(sqlite_params.values()), ["ALICE@EXAMPLE.COM", "BOB@EXAMPLE.COM"])

        mssql_params = {}
        mssql_sql = _parse_where("user", {"email": {"contains": "Alice", "mode": "insensitive"}}, mssql_params, "mssql")
        self.assertEqual(mssql_sql, "LOWER([email]) LIKE LOWER(?)")
        self.assertEqual(list(mssql_params.values()), ["%Alice%"])

        nested_pg_params = {}
        nested_pg_sql = _parse_where("user", {"email": {"not": {"startsWith": "alice"}, "mode": "insensitive"}}, nested_pg_params, "postgres")
        self.assertEqual(nested_pg_sql, 'NOT ("email" ILIKE %s)')
        self.assertEqual(list(nested_pg_params.values()), ["alice%"])

        override_params = {}
        override_sql = _parse_where("user", {"email": {"not": {"equals": "Alice@Example.com", "mode": "default"}, "mode": "insensitive"}}, override_params, "sqlite")
        self.assertEqual(override_sql, 'NOT ("email" = ?)')
        self.assertEqual(list(override_params.values()), ["Alice@Example.com"])

        db = create_an5_adapter("sqlite::memory:")
        try:
            db.execute_raw("CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL, isActive INTEGER, score INTEGER, createdAt TEXT)")
            db.user.create({"id": "u1", "email": "Alice@Example.com", "isActive": True, "score": 10, "createdAt": "2026-01-01"})
            db.user.create({"id": "u2", "email": "bob@example.com", "isActive": True, "score": 20, "createdAt": "2026-01-02"})

            rows = db.user.find_many(where=UserWhereInput(email=StringFilter(contains="alice", mode="insensitive")))
            self.assertEqual([r["id"] for r in rows], ["u1"])

            rows_not = db.user.find_many(where={"email": {"not": "ALICE@EXAMPLE.COM", "mode": "insensitive"}})
            self.assertEqual([r["id"] for r in rows_not], ["u2"])

            rows_nested_not = db.user.find_many(where={"email": {"not": {"startsWith": "ALICE"}, "mode": "insensitive"}})
            self.assertEqual([r["id"] for r in rows_nested_not], ["u2"])

            rows_double_not = db.user.find_many(where={"email": {"not": {"not": {"in": ["alice@example.com"]}}, "mode": "insensitive"}})
            self.assertEqual([r["id"] for r in rows_double_not], ["u1"])

            rows_default_override = db.user.find_many(where={"email": {"not": {"equals": "ALICE@EXAMPLE.COM", "mode": "default"}, "mode": "insensitive"}})
            self.assertEqual([r["id"] for r in rows_default_override], ["u1", "u2"])

            having_not_groups = db.user.group_by(
                by="email",
                having={"email": {"not": {"startsWith": "ALICE"}, "mode": "insensitive"}},
            )
            self.assertEqual([g["email"] for g in having_not_groups], ["bob@example.com"])
        finally:
            db.close()

    def test_group_by_having_per_field_count_and_offset_pagination(self):
        set_adapter_metadata(TEST_METADATA)
        db = create_an5_adapter("sqlite::memory:")
        try:
            db.execute_raw("CREATE TABLE orders (id TEXT PRIMARY KEY, userId TEXT NOT NULL, totalAmount INTEGER, createdAt TEXT)")
            db.order.create({"id": "o1", "user_id": "u1", "total_amount": 40, "created_at": "2026-01-01"})
            db.order.create({"id": "o2", "user_id": "u1", "total_amount": 60, "created_at": None})
            db.order.create({"id": "o3", "user_id": "u2", "total_amount": 25, "created_at": "2026-01-03"})
            db.order.create({"id": "o4", "user_id": "u3", "total_amount": 200, "created_at": "2026-01-04"})

            agg = db.order.aggregate(where={"user_id": "u1"}, _count={"_all": True, "created_at": True}, _sum={"total_amount": True})
            self.assertEqual(agg["_count"], {"_all": 2, "createdAt": 1})

            grouped = db.order.group_by(
                by="user_id",
                where={"total_amount": {"gte": 20}},
                having={
                    "OR": [
                        {"_count": {"_all": {"gte": 2}}, "_sum": {"total_amount": {"gte": 100}}},
                        {"user_id": {"in": ["u3"]}},
                    ]
                },
                order_by={"user_id": "asc"},
                _count={"_all": True, "created_at": True},
                _sum={"total_amount": True},
            )
            self.assertEqual([g["userId"] for g in grouped], ["u1", "u3"])
            self.assertEqual(grouped[0]["_count"], {"_all": 2, "createdAt": 1})
            self.assertEqual(grouped[0]["_sum"]["totalAmount"], 100.0)

            paged = db.order.group_by(
                by="user_id",
                having={"_sum": {"total_amount": {"gte": 25}}},
                order_by={"user_id": "asc"},
                skip=1,
            )
            self.assertEqual([g["userId"] for g in paged], ["u2", "u3"])
        finally:
            db.close()

    def test_having_and_operand_validation(self):
        set_adapter_metadata(TEST_METADATA)
        with self.assertRaises(ValueError):
            _parse_where("user", {"email": {"contains": "a", "mode": "fuzzy"}}, {}, "sqlite")
        with self.assertRaises(ValueError):
            _parse_where("user", {"email": ["a", "b"]}, {}, "sqlite")
        with self.assertRaises(ValueError):
            _parse_where("user", {"email": {"contains": 123}}, {}, "sqlite")
        with self.assertRaises(ValueError):
            _parse_where("user", {"score": {"gt": None}}, {}, "sqlite")
        with self.assertRaises(ValueError):
            _parse_where("user", {"email": {"not": ["a"]}}, {}, "sqlite")
        with self.assertRaises(ValueError):
            _parse_where("user", {"email": {"in": "abc"}}, {}, "sqlite")
        with self.assertRaises(ValueError):
            _parse_where("user", {"OR": "not-a-list"}, {}, "sqlite")
        with self.assertRaises(ValueError):
            _build_having({"total_amount": {"gt": 10}}, {}, "sqlite", by_fields=["userId"], model_name="order")
        with self.assertRaises(ValueError):
            _build_having({"_sum": {"_all": {"gt": 10}}}, {}, "sqlite", by_fields=["userId"], model_name="order")
        with self.assertRaises(ValueError):
            _build_having({"_unknown": {"total_amount": {"gt": 1}}}, {}, "sqlite", by_fields=["userId"], model_name="order")
        with self.assertRaises(ValueError):
            _build_having({"_sum": {"missing_field": {"gt": 1}}}, {}, "sqlite", by_fields=["userId"], model_name="order")

    def test_include_pagination_and_filtered_count(self):
        set_adapter_metadata(TEST_METADATA)
        db = create_an5_adapter("sqlite:///:memory:")
        try:
            db.execute("CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, isActive INTEGER, score INTEGER, createdAt TEXT)")
            db.execute("CREATE TABLE orders (id TEXT PRIMARY KEY, userId TEXT, totalAmount INTEGER, createdAt TEXT)")
            db.user.create({"id": "u1", "email": "alice@example.com", "isActive": 1, "score": 100, "createdAt": "2026-01-01"})
            db.user.create({"id": "u2", "email": "bob@example.com", "isActive": 1, "score": 200, "createdAt": "2026-01-02"})
            db.user.create({"id": "u3", "email": "carol@example.com", "isActive": 0, "score": 300, "createdAt": "2026-01-03"})
            db.order.create({"id": "o1", "userId": "u1", "totalAmount": 50, "createdAt": "2026-01-01"})
            db.order.create({"id": "o2", "userId": "u1", "totalAmount": 120, "createdAt": "2026-01-02"})
            db.order.create({"id": "o3", "userId": "u1", "totalAmount": 220, "createdAt": "2026-01-03"})
            db.order.create({"id": "o4", "userId": "u2", "totalAmount": 80, "createdAt": "2026-01-04"})
            db.order.create({"id": "o5", "userId": "u2", "totalAmount": 190, "createdAt": "2026-01-05"})

            # Per-parent skip/take, nested where filtering on join key (AND composition), select+include preservation, and filtered _count
            users = db.user.find_many(
                order_by={"id": "asc"},
                select={"email": True},
                include={
                    "orders": {
                        "where": {"user_id": {"in": ["u1", "u2"]}},
                        "order_by": {"id": "asc"},
                        "skip": 1,
                        "take": 1,
                        "select": {"totalAmount": True},
                        "include": {"user": {"select": {"email": True}}},
                    },
                    "_count": {"select": {"orders": {"where": {"total_amount": {"gte": 100}}}}},
                },
            )
            self.assertEqual([u["email"] for u in users], ["alice@example.com", "bob@example.com", "carol@example.com"])
            self.assertNotIn("id", users[0])
            self.assertEqual(users[0]["_count"], {"orders": 2})
            self.assertEqual(len(users[0]["orders"]), 1)
            self.assertEqual(users[0]["orders"][0]["totalAmount"], 120)
            self.assertNotIn("id", users[0]["orders"][0])
            self.assertEqual(users[0]["orders"][0]["user"], {"email": "alice@example.com"})
            self.assertEqual(users[1]["_count"], {"orders": 1})
            self.assertEqual([o["totalAmount"] for o in users[1]["orders"]], [190])
            self.assertEqual(users[2]["_count"], {"orders": 0})
            self.assertEqual(users[2]["orders"], [])

            # take=0 yields empty lists per parent
            zero_take = db.user.find_many(order_by={"id": "asc"}, include={"orders": {"take": 0}})
            self.assertEqual([u["orders"] for u in zero_take], [[], [], []])

            # Strict validation on negative take and unknown _count relation
            with self.assertRaises(ValueError):
                db.user.find_many(include={"orders": {"take": -1}})
            with self.assertRaises(ValueError):
                db.user.find_many(include={"_count": {"select": {"nonexistent": True}}})

            # Typed Include and FindUniqueArgs dataclasses (nested FindManyArgs + shorthand Include)
            typed_paged = db.user.find_many(
                UserFindManyArgs(
                    order_by=UserOrderByInput(id="asc"),
                    select={"email": True},
                    include=UserInclude(
                        orders=OrderFindManyArgs(
                            order_by={"id": "asc"},
                            skip=1,
                            take=1,
                            select={"totalAmount": True},
                            include=OrderInclude(user={"select": {"email": True}}),
                        ),
                        _count={"select": {"orders": {"where": {"total_amount": IntFilter(gte=100)}}}},
                    ),
                )
            )
            self.assertEqual(typed_paged[0]["orders"][0]["totalAmount"], 120)
            self.assertEqual(typed_paged[0]["orders"][0]["user"], {"email": "alice@example.com"})
            self.assertEqual(typed_paged[0]["_count"], {"orders": 2})

            uniq = db.user.find_unique(
                UserFindUniqueArgs(
                    where=UserWhereInput(id=StringFilter(equals="u2")),
                    include=UserInclude(orders=OrderInclude(user=True), _count=True),
                )
            )
            self.assertEqual(len(uniq["orders"]), 2)
            self.assertEqual(uniq["orders"][0]["user"]["email"], "bob@example.com")
            self.assertEqual(uniq["_count"], {"orders": 2})
        finally:
            db.close()

    def test_auto_increment_create_sqlite_and_dialect_contracts(self):
        from table_client import AdapterTableClient  # noqa: E402
        from base import DIALECT_MSSQL, DIALECT_MYSQL, DIALECT_POSTGRES, DIALECT_SQLITE  # noqa: E402

        set_adapter_metadata(
            {
                "model_to_table": {"User": "users", "Order": "orders"},
                "model_fields": {
                    "User": [
                        {"name": "id", "type": "number", "isId": True},
                        {"name": "name", "type": "string"},
                    ],
                    "Order": [
                        {"name": "id", "type": "number", "isId": True},
                        {"name": "userId", "type": "number"},
                        {"name": "label", "type": "string"},
                    ],
                },
                "relation_map": {
                    "User": {
                        "orders": {
                            "modelName": "Order",
                            "relationType": "many",
                            "foreignKey": "userId",
                            "localKey": "id",
                        }
                    }
                },
            }
        )
        try:
            db = create_an5_adapter(":memory:")
            try:
                db.execute('CREATE TABLE "users" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "name" TEXT NOT NULL DEFAULT \'anon\')')
                db.execute('CREATE TABLE "orders" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "userId" INTEGER NOT NULL, "label" TEXT NOT NULL)')

                defaulted = db.table("User").create({})
                self.assertEqual(defaulted["id"], 1)
                self.assertEqual(defaulted["name"], "anon")

                first_dup = db.table("User").create({"name": "Repeat"})
                self.assertEqual(first_dup["id"], 2)

                second_dup = db.table("User").create(
                    {"name": "Repeat", "orders": {"create": [{"label": "second-order"}]}},
                    include={"orders": True},
                )
                self.assertEqual(second_dup["id"], 3)
                self.assertEqual(len(second_dup["orders"]), 1)
                self.assertEqual(second_dup["orders"][0]["userId"], 3)

                explicit = db.table("User").create({"id": 99, "name": "Explicit"})
                self.assertEqual(explicit["id"], 99)
            finally:
                db.close()

            class FakeAdapter:
                def __init__(self, dialect, exec_fn=None, execute_fn=None, insert_fn=None):
                    self._dialect = dialect
                    self.queries = []
                    self.executes = []
                    self._exec_fn = exec_fn
                    self._execute_fn = execute_fn
                    self._insert_fn = insert_fn

                def exec(self, query, params=None):
                    self.queries.append((query, list(params or [])))
                    if self._exec_fn:
                        return self._exec_fn(query, params or [])
                    return []

                def execute(self, query, params=None):
                    self.executes.append((query, list(params or [])))
                    if self._execute_fn:
                        return self._execute_fn(query, params or [])
                    return 1

                def _execute_insert(self, query, params=None):
                    self.executes.append((query, list(params or [])))
                    if self._insert_fn:
                        return self._insert_fn(query, params or [])
                    return None

                def table(self, model_name):
                    return AdapterTableClient(self, model_name)

            pg = FakeAdapter(
                DIALECT_POSTGRES,
                exec_fn=lambda q, p: [{"id": 7, "name": p[0] if p else "anon"}],
            )
            pg_created = pg.table("User").create({"name": "Ada"})
            self.assertEqual(pg_created["id"], 7)
            self.assertEqual(pg.queries[0][0], 'INSERT INTO "users" ("name") VALUES (%s) RETURNING *')
            pg.table("User").create({})
            self.assertEqual(pg.queries[1][0], 'INSERT INTO "users" DEFAULT VALUES RETURNING *')

            def mssql_trigger_exec(q, _p):
                if "OUTPUT INSERTED.*" in q:
                    raise RuntimeError(
                        "The target table 'users' of the DML statement cannot have any enabled triggers "
                        "if the statement contains an OUTPUT clause without an INTO clause."
                    )
                if q.startswith("SELECT"):
                    return [{"id": 15, "name": "Triggered"}]
                return []

            ms_ok = FakeAdapter(
                DIALECT_MSSQL,
                exec_fn=lambda q, _p: [{"id": 12, "name": "Grace"}],
            )
            self.assertEqual(ms_ok.table("User").create({"name": "Grace"})["id"], 12)
            self.assertEqual(ms_ok.queries[0][0], "INSERT INTO [users] ([name]) OUTPUT INSERTED.* VALUES (?)")
            ms_ok.table("User").create({})
            self.assertEqual(ms_ok.queries[1][0], "INSERT INTO [users] OUTPUT INSERTED.* DEFAULT VALUES")

            ms_trig = FakeAdapter(DIALECT_MSSQL, exec_fn=mssql_trigger_exec)
            self.assertEqual(ms_trig.table("User").create({"name": "Triggered"})["id"], 15)
            self.assertEqual(ms_trig.executes[0][0], "INSERT INTO [users] ([name]) VALUES (?)")
            self.assertIn("ORDER BY [id] DESC", ms_trig.queries[1][0])

            mysql = FakeAdapter(
                DIALECT_MYSQL,
                insert_fn=lambda q, _p: 6 if "() VALUES ()" in q else 5,
                exec_fn=lambda _q, p: [{"id": p[0], "name": "Linus"}],
            )
            self.assertEqual(mysql.table("User").create({"name": "Linus"})["id"], 5)
            self.assertEqual(mysql.executes[0][0], "INSERT INTO `users` (`name`) VALUES (%s)")
            self.assertEqual(mysql.table("User").create({})["id"], 6)
            self.assertEqual(mysql.executes[1][0], "INSERT INTO `users` () VALUES ()")

            stub = FakeAdapter(
                DIALECT_SQLITE,
                exec_fn=lambda q, _p: [{"id": 2, "name": "Dup"}] if q.startswith("SELECT") else [],
            )
            self.assertEqual(stub.table("User").create({"name": "Dup"})["id"], 2)
            self.assertIn('ORDER BY "id" DESC', stub.queries[1][0])
        finally:
            set_adapter_metadata({})

    def test_python_sqlite_upsert_delete_projections_skip_duplicates_and_no_match_update(self):
        from an5_adapter import create_an5_adapter

        set_adapter_metadata({
            "model_to_table": {"Author": "authors", "Book": "books"},
            "model_fields": {
                "Author": [
                    {"name": "id", "sql": "NVARCHAR(64)", "isId": True},
                    {"name": "name", "sql": "TEXT"},
                ],
                "Book": [
                    {"name": "id", "type": "Optional[str]", "isId": True},
                    {"name": "title", "sql": "TEXT"},
                    {"name": "authorId", "sql": "NVARCHAR(64)"},
                ],
            },
            "relation_map": {
                "Author": {"books": {"modelName": "Book", "relationType": "many", "foreignKey": "authorId", "localKey": "id"}},
                "Book": {"author": {"modelName": "Author", "relationType": "one", "foreignKey": "authorId", "localKey": "id"}},
            },
        })
        db = create_an5_adapter("sqlite::memory:")
        try:
            db.execute_raw("CREATE TABLE authors (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL UNIQUE)")
            db.execute_raw("CREATE TABLE books (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, authorId TEXT)")

            authors = db.table("Author")
            books = db.table("Book")

            ada = authors.create(data={"name": "Ada"})
            self.assertEqual(len(ada["id"]), 36)

            res = books.create_many(
                [
                    {"id": "b1", "title": "Notes", "authorId": ada["id"]},
                    {"id": "b1", "title": "Duplicate", "authorId": ada["id"]},
                    {"title": "Engines", "authorId": ada["id"]},
                ],
                skip_duplicates=True,
            )
            self.assertEqual(res, {"count": 2})

            # Non-duplicate constraint errors (NOT NULL on name) must propagate even with skip_duplicates=True.
            with self.assertRaises(Exception):
                authors.create_many([{"id": "bad-author"}], skip_duplicates=True)

            upserted_new = authors.upsert(
                where={"id": "grace-id"},
                create={"id": "grace-id", "name": "Grace"},
                update={"name": "Grace Updated"},
                select={"name": True},
            )
            self.assertEqual(upserted_new, {"name": "Grace"})

            upserted_existing = authors.upsert(
                where={"id": "grace-id"},
                create={"id": "grace-id", "name": "Ignored"},
                update={"name": "Grace Updated"},
                include={"books": True},
            )
            self.assertEqual(upserted_existing["name"], "Grace Updated")
            self.assertEqual(upserted_existing["books"], [])

            # No-match update must return None without inserting orphan nested children.
            missing = authors.update(
                where={"id": "no-such-author"},
                data={"name": "Ghost", "books": {"create": {"title": "Orphan"}}},
                include={"books": True},
                select={"id": True},
            )
            self.assertIsNone(missing)
            self.assertEqual(books.count(where={"title": "Orphan"}), 0)

            # Updating a column referenced in `where` must still return the updated row and run nested writes.
            renamed_grace = authors.update(
                where={"AND": [{"name": "Grace Updated"}]},
                data={
                    "name": "Grace Hopper",
                    "books": {"create": {"title": "Compilers"}},
                },
                include={"books": True},
            )
            self.assertIsNotNone(renamed_grace)
            self.assertEqual(renamed_grace["id"], "grace-id")
            self.assertEqual(renamed_grace["name"], "Grace Hopper")
            self.assertEqual([b["title"] for b in renamed_grace["books"]], ["Compilers"])

            missing_filtered = authors.update(
                where={"name": "Nonexistent Author"},
                data={"name": "Never Applied"},
            )
            self.assertIsNone(missing_filtered)

            deleted = authors.delete(
                where={"id": ada["id"]},
                include={"books": {"order_by": {"title": "asc"}}},
            )
            self.assertEqual(deleted["name"], "Ada")
            self.assertEqual([b["title"] for b in deleted["books"]], ["Engines", "Notes"])
            self.assertIsNone(authors.find_first(where={"id": ada["id"]}))

            with self.assertRaises(ValueError):
                authors.delete(where={})

            # Distinct queries (snake_case alias, List[str], ordering + pagination, strict unknown rejection)
            set_adapter_metadata(TEST_METADATA)
            db.execute("CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, isActive INTEGER, score INTEGER, createdAt TEXT)")
            db.user.create({"id": "u1", "email": "dup@example.com", "is_active": True, "score": 10, "created_at": "2026-01-01"})
            db.user.create({"id": "u2", "email": "dup@example.com", "is_active": True, "score": 40, "created_at": "2026-01-02"})
            db.user.create({"id": "u3", "email": "solo@example.com", "is_active": True, "score": 25, "created_at": "2026-01-03"})
            top_per_active = db.user.find_many(
                UserFindManyArgs(distinct=["is_active", "email"], order_by=UserOrderByInput(score="desc"))
            )
            self.assertEqual([r["id"] for r in top_per_active], ["u2", "u3"])
            self.assertNotIn("__an5_rn", top_per_active[0])
            distinct_first = db.user.find_first(distinct="is_active", order_by={"score": "desc"})
            self.assertEqual(distinct_first["id"], "u2")
            paginated_distinct = db.user.find_many(distinct="email", order_by={"score": "desc"}, skip=1, take=1)
            self.assertEqual([r["id"] for r in paginated_distinct], ["u3"])
            with self.assertRaises(ValueError):
                db.user.find_many(distinct="does_not_exist")

            # Omit queries (dataclass, snake_case, SQL column pruning, writes, validation)
            omitted_users = db.user.find_many(
                UserFindManyArgs(
                    order_by=UserOrderByInput(id="asc"),
                    omit=UserOmit(is_active=True, created_at=True),
                )
            )
            self.assertEqual(
                omitted_users,
                [
                    {"id": "u1", "email": "dup@example.com", "score": 10},
                    {"id": "u2", "email": "dup@example.com", "score": 40},
                    {"id": "u3", "email": "solo@example.com", "score": 25},
                ],
            )
            created_omitted = db.user.create(
                {"id": "u4", "email": "new@example.com", "is_active": False, "score": 99},
                omit={"is_active": True, "score": True},
            )
            self.assertEqual(created_omitted, {"id": "u4", "email": "new@example.com", "createdAt": None})
            with self.assertRaises(ValueError):
                db.user.find_many(select={"id": True}, omit={"email": True})
            with self.assertRaises(ValueError):
                db.user.find_many(omit={"does_not_exist": True})
            with self.assertRaises(TypeError):
                db.user.find_many(omit={"email": "yes"})

            # find_first_or_throw / find_unique_or_throw + An5NotFoundError (P2025)
            from an5_adapter import An5NotFoundError

            found_u2 = db.user.find_unique_or_throw(where={"id": "u2"}, omit={"is_active": True})
            self.assertEqual(found_u2["email"], "dup@example.com")
            self.assertNotIn("isActive", found_u2)
            found_view_u3 = db.view("user").find_first_or_throw(where={"id": "u3"})
            self.assertEqual(found_view_u3["id"], "u3")
            with self.assertRaises(An5NotFoundError) as missing_ctx:
                db.user.find_unique_or_throw(where={"id": "missing"})
            self.assertEqual(missing_ctx.exception.code, "P2025")
            self.assertEqual(missing_ctx.exception.model_name, "user")
            with self.assertRaises(An5NotFoundError):
                db.view("user").find_first_or_throw(where={"id": "missing"})

            # cursor pagination (forward, backward negative take, missing cursor, and validation)
            cursor_fwd = db.user.find_many(
                UserFindManyArgs(
                    order_by=UserOrderByInput(score="asc"),
                    cursor=UserWhereInput(id="u1"),
                    skip=1,
                    take=2,
                    omit=UserOmit(is_active=True),
                )
            )
            self.assertEqual([r["id"] for r in cursor_fwd], ["u3", "u2"])
            self.assertNotIn("isActive", cursor_fwd[0])

            cursor_bwd = db.user.find_many(
                order_by={"score": "asc"},
                cursor={"id": "u4"},
                skip=1,
                take=-2,
            )
            self.assertEqual([r["id"] for r in cursor_bwd], ["u3", "u2"])
            self.assertEqual(db.user.find_many(cursor={"id": "no-such-user"}, take=2), [])
            self.assertEqual(db.user.find_many(cursor={"id": "u1"}, take=0), [])
            with self.assertRaises(ValueError):
                db.user.find_many(cursor={})
            with self.assertRaises(ValueError):
                db.user.find_many(cursor={"bogus_col": "x"})
            with self.assertRaises(ValueError):
                db.user.find_many(cursor={"id": "u1"}, skip=-1)

            # create_many_and_return & update_many_and_return (dataclass, skip_duplicates, omit/select, view guard)
            created_many = db.user.create_many_and_return(
                UserCreateManyAndReturnArgs(
                    data=[
                        {"id": "u1", "email": "dup@example.com", "is_active": True, "score": 10},
                        UserCreateInput(id="u5", email="eve@example.com", is_active=False, score=55, created_at="2026-01-05"),
                        UserCreateInput(id="u6", email="frank@example.com", is_active=False, score=65, created_at="2026-01-06"),
                    ],
                    skip_duplicates=True,
                    omit=UserOmit(is_active=True),
                )
            )
            self.assertEqual([r["id"] for r in created_many], ["u5", "u6"])
            self.assertNotIn("isActive", created_many[0])

            updated_many = db.user.update_many_and_return(
                UserUpdateManyAndReturnArgs(
                    where=UserWhereInput(is_active=False),
                    data=UserUpdateInput(is_active=True, score=77),
                    select=["id", "is_active", "score"],
                )
            )
            self.assertEqual(
                sorted(updated_many, key=lambda r: r["id"]),
                [
                    {"id": "u4", "isActive": True, "score": 77},
                    {"id": "u5", "isActive": True, "score": 77},
                    {"id": "u6", "isActive": True, "score": 77},
                ],
            )
            self.assertEqual(db.user.create_many_and_return([]), [])
            self.assertEqual(db.user.update_many_and_return(where={"id": "missing"}, data={"score": 1}), [])
            with self.assertRaises(PermissionError):
                db.view("user").create_many_and_return([])
            with self.assertRaises(PermissionError):
                db.view("user").update_many_and_return(data={"score": 1})
            with self.assertRaises(ValueError):
                db.user.update_many_and_return(data={"orders": {"create": {"id": "o_bad"}}})
            with self.assertRaises(ValueError):
                db.user.create_many_and_return([{"id": "u7"}], select=["id"], omit={"email": True})

            # Bidirectional nested relation writes: connect, connect_or_create, set, update[], upsert, disconnect, delete
            db.execute("CREATE TABLE orders (id TEXT PRIMARY KEY, userId TEXT REFERENCES users(id), totalAmount INTEGER, createdAt TEXT)")
            db.order.create({"id": "o_orphan", "userId": None, "totalAmount": 300, "createdAt": "2026-01-10"})
            user_with_rel = db.user.create(
                {
                    "id": "u_rel",
                    "email": "rel@example.com",
                    "is_active": True,
                    "score": 80,
                    "orders": {
                        "connect": {"id": "o_orphan"},
                        "connect_or_create": {
                            "where": {"id": "o_coc"},
                            "create": {"id": "o_coc", "totalAmount": 450, "createdAt": "2026-01-11"},
                        },
                    },
                },
                include={"orders": {"order_by": {"id": "asc"}}},
            )
            self.assertEqual([o["id"] for o in user_with_rel["orders"]], ["o_coc", "o_orphan"])

            fk_order = db.order.create(
                {
                    "id": "o_fk",
                    "totalAmount": 500,
                    "user": {"connect_or_create": {"where": {"id": "u_fk_new"}, "create": {"id": "u_fk_new", "email": "fk@example.com"}}},
                },
                include={"user": True},
            )
            self.assertEqual(fk_order["userId"], "u_fk_new")
            self.assertEqual(fk_order["user"]["email"], "fk@example.com")

            with self.assertRaises(An5NotFoundError):
                db.order.create({"id": "o_missing_fk", "totalAmount": 10, "user": {"connect": {"id": "no-such-user"}}})

            updated_rel = db.user.update(
                where={"id": "u_rel"},
                data={
                    "orders": {
                        "set": [{"id": "o_orphan"}],
                        "update": [{"where": {"id": "o_orphan"}, "data": {"totalAmount": 350}}],
                        "upsert": {"where": {"id": "o_up"}, "create": {"id": "o_up", "totalAmount": 600}, "update": {"totalAmount": 650}},
                        "delete": {"id": "o_orphan"},
                    }
                },
                include={"orders": {"order_by": {"id": "asc"}}},
            )
            self.assertEqual([(o["id"], o["totalAmount"]) for o in updated_rel["orders"]], [("o_up", 600)])
            self.assertIsNone(db.order.find_unique(where={"id": "o_coc"})["userId"])
            self.assertIsNone(db.order.find_unique(where={"id": "o_orphan"}))

            detached_fk = db.order.update(
                where={"id": "o_fk"},
                data={"user": {"delete": True}},
            )
            self.assertIsNone(detached_fk["userId"])
            self.assertIsNone(db.user.find_unique(where={"id": "u_fk_new"}))
        finally:
            db.close()
            set_adapter_metadata({})

    def test_like_wildcard_escaping_across_dialects_and_sqlite(self):
        pg_params = {}
        pg_sql = _parse_where("Promo", {"code": {"contains": "50%_!off", "mode": "insensitive"}}, pg_params, DIALECT_POSTGRES)
        self.assertEqual(pg_sql, '"code" ILIKE %s ESCAPE \'!\'')
        self.assertEqual(list(pg_params.values()), ["%50!%!_!!off%"])

        mssql_params = {}
        mssql_sql = _parse_where("Promo", {"code": {"startsWith": "v[1]_"}}, mssql_params, DIALECT_MSSQL)
        self.assertEqual(mssql_sql, "[code] LIKE ? ESCAPE '!'")
        self.assertEqual(list(mssql_params.values()), ["v![1]!_%"])

        mysql_params = {}
        mysql_sql = _parse_where("Promo", {"path": {"endsWith": "\\bin"}}, mysql_params, DIALECT_MYSQL)
        self.assertEqual(mysql_sql, "`path` LIKE %s ESCAPE '!'")
        self.assertEqual(list(mysql_params.values()), ["%\\bin"])

        set_adapter_metadata({
            "model_to_table": {"Promo": "promos"},
            "model_fields": {"Promo": [{"name": "id", "isId": True}, {"name": "code"}]},
        })
        db = create_an5_adapter("sqlite::memory:")
        try:
            db.execute_raw("CREATE TABLE promos (id TEXT PRIMARY KEY, code TEXT NOT NULL)")
            db.table("Promo").create_many([
                {"id": "p1", "code": "Save 50% now"},
                {"id": "p2", "code": "Save 500 now"},
                {"id": "p3", "code": "admin_root"},
                {"id": "p4", "code": "adminXroot"},
                {"id": "p5", "code": "bang!alert"},
            ])
            pct = db.table("Promo").find_many(where={"code": {"contains": "50%"}})
            self.assertEqual([r["id"] for r in pct], ["p1"])
            pct_ins = db.table("Promo").find_many(where={"code": {"contains": "SAVE 50%", "mode": "insensitive"}})
            self.assertEqual([r["id"] for r in pct_ins], ["p1"])
            sw = db.table("Promo").find_many(where={"code": {"starts_with": "admin_"}})
            self.assertEqual([r["id"] for r in sw], ["p3"])
            ew = db.table("Promo").find_many(where={"code": {"ends_with": "!alert"}})
            self.assertEqual([r["id"] for r in ew], ["p5"])
        finally:
            db.close()
            set_adapter_metadata({})

    def test_sort_order_nulls_across_dialects_and_sqlite(self):
        from dataclasses import dataclass
        from base.sql import _build_order_by

        @dataclass
        class SortOrderInput:
            sort: str = "asc"
            nulls: Optional[str] = None

        @dataclass
        class ItemOrderByInput:
            score: Optional[Union[str, SortOrderInput, Dict[str, Any]]] = None
            id: Optional[str] = None

        self.assertEqual(
            _build_order_by([{"score": {"sort": "asc", "nulls": "first"}}, {"id": "asc"}], DIALECT_POSTGRES),
            'ORDER BY "score" ASC NULLS FIRST, "id" ASC',
        )
        self.assertEqual(
            _build_order_by({"score": {"sort": "desc", "nulls": "last"}}, DIALECT_MYSQL),
            "ORDER BY CASE WHEN `score` IS NULL THEN 1 ELSE 0 END ASC, `score` DESC",
        )
        self.assertEqual(
            _build_order_by({"score": {"sort": "asc", "nulls": "first"}}, DIALECT_MSSQL),
            "ORDER BY CASE WHEN [score] IS NULL THEN 0 ELSE 1 END ASC, [score] ASC",
        )
        with self.assertRaises(ValueError):
            _build_order_by({"score": "sideways"}, DIALECT_POSTGRES)
        with self.assertRaises(ValueError):
            _build_order_by({"score": {"sort": "asc", "nulls": "center"}}, DIALECT_POSTGRES)
        with self.assertRaises(ValueError):
            _build_order_by({"score": {"sort": "asc", "bogus": 1}}, DIALECT_POSTGRES)

        set_adapter_metadata({
            "model_to_table": {"Item": "items"},
            "model_fields": {
                "Item": [
                    {"name": "id", "isId": True},
                    {"name": "group"},
                    {"name": "score"},
                ]
            },
        })
        db = create_an5_adapter("sqlite::memory:")
        try:
            db.execute_raw('CREATE TABLE items (id TEXT PRIMARY KEY, "group" TEXT, score INTEGER)')
            db.table("Item").create_many([
                {"id": "i1", "group": "a", "score": 10},
                {"id": "i2", "group": "b", "score": None},
                {"id": "i3", "group": None, "score": 30},
                {"id": "i4", "group": "a", "score": 20},
            ])

            asc_first = db.table("Item").find_many(
                order_by=[ItemOrderByInput(score=SortOrderInput(sort="asc", nulls="first")), {"id": "asc"}]
            )
            self.assertEqual([r["id"] for r in asc_first], ["i2", "i1", "i4", "i3"])

            desc_last = db.table("Item").find_many(
                order_by=[{"score": {"sort": "desc", "nulls": "last"}}, {"id": "asc"}]
            )
            self.assertEqual([r["id"] for r in desc_last], ["i3", "i4", "i1", "i2"])

            cursor_rows = db.table("Item").find_many(
                order_by=[{"score": {"sort": "asc", "nulls": "first"}}, {"id": "asc"}],
                cursor={"id": "i2"},
                skip=1,
                take=2,
            )
            self.assertEqual([r["id"] for r in cursor_rows], ["i1", "i4"])

            grouped = db.table("Item").group_by(
                by="group",
                _count=True,
                order_by={"group": {"sort": "asc", "nulls": "last"}},
            )
            self.assertEqual([r["group"] for r in grouped], ["a", "b", None])
        finally:
            db.close()
            set_adapter_metadata({})

    def test_group_by_aggregate_order_by_and_nulls(self):
        from base.sql import _build_group_order_by

        self.assertEqual(
            _build_group_order_by([{"_sum": {"total": "desc"}}, {"status": "asc"}], DIALECT_POSTGRES, ["status"]),
            'ORDER BY SUM("total") DESC, "status" ASC',
        )
        self.assertEqual(
            _build_group_order_by({"_count": {"sort": "desc", "nulls": "last"}}, DIALECT_POSTGRES, ["status"]),
            "ORDER BY COUNT(*) DESC NULLS LAST",
        )
        self.assertEqual(
            _build_group_order_by({"_avg": {"total": {"sort": "desc", "nulls": "first"}}}, DIALECT_MYSQL, ["status"]),
            "ORDER BY CASE WHEN AVG(`total`) IS NULL THEN 0 ELSE 1 END ASC, AVG(`total`) DESC",
        )
        with self.assertRaises(ValueError):
            _build_group_order_by({"total": "desc"}, DIALECT_POSTGRES, ["status"])
        with self.assertRaises(ValueError):
            _build_group_order_by({"_bogus": {"total": "desc"}}, DIALECT_POSTGRES, ["status"])

        set_adapter_metadata({
            "model_to_table": {"Order": "orders"},
            "model_fields": {
                "Order": [
                    {"name": "id", "isId": True},
                    {"name": "status"},
                    {"name": "total"},
                    {"name": "note"},
                ]
            },
        })
        db = create_an5_adapter("sqlite::memory:")
        try:
            db.execute_raw("CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT, total INTEGER, note TEXT)")
            db.table("Order").create_many([
                {"id": "o1", "status": "paid", "total": 100, "note": "vip"},
                {"id": "o2", "status": "paid", "total": 200, "note": None},
                {"id": "o3", "status": "open", "total": 50, "note": None},
                {"id": "o4", "status": "open", "total": 60, "note": None},
                {"id": "o5", "status": "open", "total": 40, "note": "hold"},
                {"id": "o6", "status": "void", "total": None, "note": None},
            ])

            by_sum = db.table("Order").group_by(
                by="status",
                _sum={"total": True},
                order_by={"_sum": {"total": {"sort": "desc", "nulls": "last"}}},
            )
            self.assertEqual([r["status"] for r in by_sum], ["paid", "open", "void"])

            by_count = db.table("Order").group_by(
                by="status",
                _count=True,
                order_by=[{"_count": "desc"}, {"status": "asc"}],
            )
            self.assertEqual([(r["status"], r["_count"]) for r in by_count], [("open", 3), ("paid", 2), ("void", 1)])
        finally:
            db.close()
            set_adapter_metadata({})

    def test_in_and_not_in_null_membership_safety(self):
        p_in = {}
        self.assertEqual(
            _parse_where("Item", {"tag": {"in": ["a", None]}}, p_in, DIALECT_POSTGRES),
            '("tag" IN (%s) OR "tag" IS NULL)',
        )
        self.assertEqual(list(p_in.values()), ["a"])

        p_not_in = {}
        self.assertEqual(
            _parse_where("Item", {"tag": {"not_in": ["a", None], "mode": "insensitive"}}, p_not_in, DIALECT_MYSQL),
            "(LOWER(`tag`) NOT IN (LOWER(%s)) AND `tag` IS NOT NULL)",
        )
        self.assertEqual(list(p_not_in.values()), ["a"])

        p_only_null = {}
        self.assertEqual(_parse_where("Item", {"tag": {"in": [None]}}, p_only_null, DIALECT_POSTGRES), '"tag" IS NULL')
        self.assertEqual(_parse_where("Item", {"tag": {"not_in": [None]}}, p_only_null, DIALECT_POSTGRES), '"tag" IS NOT NULL')

        set_adapter_metadata({
            "model_to_table": {"Item": "items"},
            "model_fields": {"Item": [{"name": "id", "isId": True}, {"name": "tag"}]},
        })
        db = create_an5_adapter("sqlite::memory:")
        try:
            db.execute_raw("CREATE TABLE items (id TEXT PRIMARY KEY, tag TEXT)")
            db.table("Item").create_many([
                {"id": "1", "tag": "alpha"},
                {"id": "2", "tag": "beta"},
                {"id": "3", "tag": None},
            ])
            in_rows = db.table("Item").find_many(
                where={"tag": {"in": ["ALPHA", None], "mode": "insensitive"}},
                order_by={"id": "asc"},
            )
            self.assertEqual([r["id"] for r in in_rows], ["1", "3"])

            not_in_rows = db.table("Item").find_many(
                where={"tag": {"not_in": ["alpha", None]}},
                order_by={"id": "asc"},
            )
            self.assertEqual([r["id"] for r in not_in_rows], ["2"])
        finally:
            db.close()
            set_adapter_metadata({})

    def test_update_refetch_compound_unique_snake_case_and_none(self):
        set_adapter_metadata({
            "model_to_table": {"Membership": "memberships"},
            "model_fields": {
                "Membership": [
                    {"name": "tenantId"},
                    {"name": "email"},
                    {"name": "isActive"},
                    {"name": "bio"},
                ]
            },
        })
        db = create_an5_adapter("sqlite::memory:")
        try:
            db.execute_raw(
                'CREATE TABLE memberships ("tenantId" TEXT NOT NULL, email TEXT NOT NULL, "isActive" INTEGER NOT NULL, bio TEXT, UNIQUE ("tenantId", email))'
            )
            members = db.table("Membership")
            members.create({"tenant_id": "t1", "email": "old@example.com", "is_active": 1, "bio": "initial"})

            # Compound unique snake_case selector where one component field changes
            updated_compound = members.update(
                where={"tenant_id_email": {"tenant_id": "t1", "email": "old@example.com"}},
                data={"email": "new@example.com"},
            )
            self.assertIsNotNone(updated_compound)
            self.assertEqual(updated_compound["email"], "new@example.com")

            # snake_case scalar filter updated via snake_case field
            updated_snake = members.update(
                where={"is_active": 1},
                data={"is_active": 0},
            )
            self.assertIsNotNone(updated_snake)
            self.assertEqual(updated_snake["isActive"], 0)

            # Explicit None in dict sets filtered column to NULL and re-fetches cleanly
            updated_null = members.update(
                where={"bio": "initial"},
                data={"bio": None},
            )
            self.assertIsNotNone(updated_null)
            self.assertIsNone(updated_null["bio"])
        finally:
            db.close()
            set_adapter_metadata({})

    def test_string_count_field_selector_and_mssql_group_by_take_zero(self):
        set_adapter_metadata({
            "model_to_table": {"Order": "orders"},
            "model_fields": {
                "Order": [
                    {"name": "id", "isId": True},
                    {"name": "status"},
                    {"name": "optionalNote"},
                ]
            },
        })
        db = create_an5_adapter("sqlite::memory:")
        try:
            db.execute_raw('CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT NOT NULL, "optionalNote" TEXT)')
            orders = db.table("Order")
            orders.create_many([
                {"id": "o1", "status": "paid", "optionalNote": "vip"},
                {"id": "o2", "status": "paid", "optionalNote": None},
                {"id": "o3", "status": "open", "optionalNote": None},
            ])

            # String _count selector (with snake_case alias) returns both _all and non-null field count
            agg_str = orders.aggregate(_count="optional_note")
            self.assertEqual(agg_str["_count"], {"_all": 3, "optionalNote": 1})

            agg_all = orders.aggregate(_count="_all")
            self.assertEqual(agg_all["_count"], {"_all": 3})

            grouped_str = orders.group_by(by="status", _count="optional_note", order_by={"status": "asc"})
            self.assertEqual(
                [(r["status"], r["_count"]) for r in grouped_str],
                [("open", {"_all": 1, "optionalNote": 0}), ("paid", {"_all": 2, "optionalNote": 1})],
            )
            self.assertEqual(orders.group_by(by="status", _count="_all", order_by={"status": "asc"})[1]["_count"], 2)
        finally:
            db.close()
            set_adapter_metadata({})

        class _NoExecMssqlAdapter:
            _dialect = DIALECT_MSSQL

            def exec(self, *_args, **_kwargs):
                raise AssertionError("group_by(take=0) must not execute SQL on MSSQL")

        from table_client import AdapterTableClient

        mssql_orders = AdapterTableClient(_NoExecMssqlAdapter(), "Order")
        set_adapter_metadata({"model_to_table": {"Order": "orders"}, "model_fields": {"Order": [{"name": "status"}]}})
        try:
            self.assertEqual(mssql_orders.group_by(by="status", _count=True, take=0), [])
            with self.assertRaises(ValueError):
                mssql_orders.group_by(by="status", order_by={"_bogus": {"status": "asc"}}, take=0)
        finally:
            set_adapter_metadata({})


if __name__ == "__main__":
    unittest.main()
