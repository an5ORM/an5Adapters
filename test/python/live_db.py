"""Live PostgreSQL (and optional ODBC SQL Server) integration suite for an5Adapters Python."""
import os
import sys
import uuid
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "python"))

from an5_adapter import create_an5_adapter  # noqa: E402
from base import DIALECT_MSSQL, DIALECT_MYSQL, DIALECT_POSTGRES, set_adapter_metadata  # noqa: E402
from base.sql import _quote  # noqa: E402


def _relational_metadata(users_tbl: str, posts_tbl: str, profiles_tbl: str):
    return {
        "model_to_table": {
            "User": users_tbl,
            "Post": posts_tbl,
            "Profile": profiles_tbl,
        },
        "model_fields": {
            "User": [
                {"name": "id", "isId": True},
                {"name": "name"},
                {"name": "score"},
            ],
            "Post": [
                {"name": "id", "isId": True},
                {"name": "title"},
                {"name": "published"},
                {"name": "authorId"},
            ],
            "Profile": [
                {"name": "id", "isId": True},
                {"name": "bio"},
                {"name": "userId"},
            ],
        },
        "relation_map": {
            "User": {
                "posts": {"modelName": "Post", "relationType": "many", "foreignKey": "authorId", "localKey": "id"},
                "profile": {"modelName": "Profile", "relationType": "one", "foreignKey": "userId", "localKey": "id"},
            },
            "Post": {
                "author": {"modelName": "User", "relationType": "one", "foreignKey": "authorId", "localKey": "id"},
            },
            "Profile": {
                "user": {"modelName": "User", "relationType": "one", "foreignKey": "userId", "localKey": "id"},
            },
        },
    }


def _assert_names(label: str, rows, key: str, expected):
    got = sorted(str(r[key]) for r in rows if r.get(key) is not None)
    want = sorted(expected)
    if got != want:
        raise AssertionError(f"{label}: got {got!r}, want {want!r}")


def run_live_suite(label: str, conn_str: str, expected_dialect: str):
    print(f"\n[live Python adapter: {label}]")
    suffix = uuid.uuid4().hex[:12]
    users_tbl = f"an5_py_adap_users_{suffix}"
    posts_tbl = f"an5_py_adap_posts_{suffix}"
    profiles_tbl = f"an5_py_adap_profiles_{suffix}"
    active_view = f"an5_py_adap_active_{suffix}"

    set_adapter_metadata(_relational_metadata(users_tbl, posts_tbl, profiles_tbl))
    adapter = create_an5_adapter(conn_str)
    if adapter._dialect != expected_dialect:
        raise AssertionError(f"{label}: expected dialect {expected_dialect}, got {adapter._dialect}")

    q = lambda ident: _quote(ident, expected_dialect)
    q_users, q_posts, q_profiles, q_view = q(users_tbl), q(posts_tbl), q(profiles_tbl), q(active_view)
    str_col = "NVARCHAR(255)" if expected_dialect == DIALECT_MSSQL else ("VARCHAR(191)" if expected_dialect == DIALECT_MYSQL else "TEXT")

    try:
        adapter.execute_raw(f"CREATE TABLE {q_users} ({q('id')} {str_col} PRIMARY KEY, {q('name')} {str_col}, {q('score')} INT)")
        adapter.execute_raw(f"CREATE TABLE {q_posts} ({q('id')} {str_col} PRIMARY KEY, {q('title')} {str_col}, {q('published')} INT, {q('authorId')} {str_col})")
        adapter.execute_raw(f"CREATE TABLE {q_profiles} ({q('id')} {str_col} PRIMARY KEY, {q('bio')} {str_col}, {q('userId')} {str_col})")
        adapter.execute_raw(f"CREATE VIEW {q_view} AS SELECT {q('id')}, {q('name')}, {q('score')} FROM {q_users} WHERE {q('score')} >= 50")

        users = adapter.table("User")
        posts = adapter.table("Post")
        profiles = adapter.table("Profile")

        # Non-transactional writes must persist immediately (proves autocommit=True on PostgreSQL).
        users.create({"id": "u1", "name": "Alice", "score": 100})
        users.create({"id": "u2", "name": "Bob", "score": 50})
        users.create({"id": "uw1", "name": "Deal 50%_!off", "score": 1})
        users.create({"id": "uw2", "name": "Deal 500Xoff", "score": 2})
        wild_matches = users.find_many(where={"id": {"in": ["uw1", "uw2"]}, "name": {"contains": "50%_!off", "mode": "insensitive"}})
        _assert_names(f"{label}: literal LIKE wildcard escaping", wild_matches, "id", ["uw1"])
        users.delete_many(where={"id": {"in": ["uw1", "uw2"]}})
        users.create({"id": "u3", "name": "Charlie", "score": 10})
        profiles.create({"id": "pr1", "bio": "Systems engineer", "userId": "u1"})
        profiles.create({"id": "pr2", "bio": "Draft writer", "userId": "u2"})
        posts.create({"id": "p1", "title": "Published One", "published": 1, "authorId": "u1"})
        posts.create({"id": "p2", "title": "Draft One", "published": 0, "authorId": "u1"})
        posts.create({"id": "p3", "title": "All Published", "published": 1, "authorId": "u2"})
        posts.create({"id": "p4", "title": "Orphan Post", "published": 1})

        if users.count() != 3:
            raise AssertionError(f"{label}: expected 3 persisted users outside tx, got {users.count()}")

        # Skip-only pagination without take + take=0 edge case.
        skipped = users.find_many(order_by={"name": "asc"}, skip=1)
        if [r["name"] for r in skipped] != ["Bob", "Charlie"]:
            raise AssertionError(f"{label}: skip=1 without take got {skipped!r}")
        if users.find_many(take=0) != []:
            raise AssertionError(f"{label}: expected take=0 to return []")

        # 1. Relation EXISTS filters: some / every / none / is / is None / multi-hop.
        _assert_names(f"{label} some", users.find_many(where={"posts": {"some": {"published": 1}}}), "name", ["Alice", "Bob"])
        _assert_names(f"{label} every", users.find_many(where={"posts": {"every": {"published": 1}}}), "name", ["Bob", "Charlie"])
        _assert_names(f"{label} none", users.find_many(where={"posts": {"none": {"published": 0}}}), "name", ["Bob", "Charlie"])
        _assert_names(f"{label} to-one is", users.find_many(where={"profile": {"is": {"bio": "Systems engineer"}}}), "name", ["Alice"])
        _assert_names(f"{label} to-one is None", posts.find_many(where={"author": {"is": None}}), "title", ["Orphan Post"])
        _assert_names(
            f"{label} multi-hop",
            users.find_many(where={"posts": {"some": {"author": {"is": {"profile": {"is": {"bio": "Systems engineer"}}}}}}}),
            "name",
            ["Alice"],
        )

        # 2. Include pagination + filtered _count.
        included = users.find_many(
            where={"name": {"in": ["Alice", "Bob"]}},
            order_by={"name": "asc"},
            include={
                "posts": {"order_by": {"id": "asc"}, "skip": 1, "take": 1, "select": ["id", "title"]},
                "_count": {"select": {"posts": {"where": {"published": 1}}}},
            },
        )
        if len(included) != 2 or len(included[0]["posts"]) != 1 or included[0]["posts"][0]["id"] != "p2":
            raise AssertionError(f"{label}: unexpected include result {included!r}")
        if included[0]["_count"]["posts"] != 1:
            raise AssertionError(f"{label}: expected filtered _count.posts == 1, got {included[0]['_count']}")

        # 3. Case-insensitive StringFilter + nested NOT inheritance.
        _assert_names(f"{label} insensitive starts_with", users.find_many(where={"name": {"starts_with": "ali", "mode": "insensitive"}}), "name", ["Alice"])
        _assert_names(f"{label} insensitive not", users.find_many(where={"name": {"not": {"equals": "ALICE"}, "mode": "insensitive"}}), "name", ["Bob", "Charlie"])

        # 4. group_by + HAVING + view read.
        grouped = posts.group_by(
            by=["authorId"],
            where={"authorId": {"not": None}},
            _count=True,
            _sum=["published"],
            having={"_sum": {"published": {"gte": 1}}},
            order_by={"authorId": "asc"},
        )
        if len(grouped) != 2 or grouped[0]["authorId"] != "u1":
            raise AssertionError(f"{label}: unexpected group_by result {grouped!r}")

        grouped_by_count = posts.group_by(
            by=["authorId"],
            where={"authorId": {"not": None}},
            _count=True,
            order_by={"_count": {"_all": "desc"}},
        )
        if [(r["authorId"], r["_count"]) for r in grouped_by_count] != [("u1", 2), ("u2", 1)]:
            raise AssertionError(f"{label}: unexpected group_by order_by _count {grouped_by_count!r}")
        agg_str_count = posts.aggregate(_count="author_id")
        if agg_str_count.get("_count") != {"_all": 4, "authorId": 3}:
            raise AssertionError(f"{label}: unexpected aggregate string _count {agg_str_count!r}")
        grouped_zero = posts.group_by(by=["authorId"], _count="title", take=0)
        if grouped_zero != []:
            raise AssertionError(f"{label}: expected group_by take=0 to return [], got {grouped_zero!r}")

        view_rows = adapter.view(active_view).find_many(order_by={"name": "asc"})
        if [r["name"] for r in view_rows] != ["Alice", "Bob"]:
            raise AssertionError(f"{label}: unexpected view rows {view_rows!r}")

        nulls_first = posts.find_many(order_by=[{"authorId": {"sort": "asc", "nulls": "first"}}, {"id": "asc"}])
        if [r["id"] for r in nulls_first] != ["p4", "p1", "p2", "p3"]:
            raise AssertionError(f"{label}: unexpected nulls first order {[r['id'] for r in nulls_first]!r}")
        nulls_last = posts.find_many(order_by=[{"authorId": {"sort": "desc", "nulls": "last"}}, {"id": "asc"}])
        if [r["id"] for r in nulls_last] != ["p3", "p1", "p2", "p4"]:
            raise AssertionError(f"{label}: unexpected nulls last order {[r['id'] for r in nulls_last]!r}")

        in_with_null = posts.find_many(where={"authorId": {"in": ["u2", None]}}, order_by={"id": "asc"})
        if [r["id"] for r in in_with_null] != ["p3", "p4"]:
            raise AssertionError(f"{label}: unexpected in with None {[r['id'] for r in in_with_null]!r}")
        not_in_with_null = posts.find_many(where={"authorId": {"not_in": ["u2", None]}}, order_by={"id": "asc"})
        if [r["id"] for r in not_in_with_null] != ["p1", "p2"]:
            raise AssertionError(f"{label}: unexpected not_in with None {[r['id'] for r in not_in_with_null]!r}")

        distinct_posts = posts.find_many(distinct="authorId", where={"authorId": {"not": None}}, order_by={"published": "desc"})
        if sorted(r["authorId"] for r in distinct_posts) != ["u1", "u2"] or len(distinct_posts) != 2:
            raise AssertionError(f"{label}: unexpected distinct posts {distinct_posts!r}")
        if "__an5_rn" in distinct_posts[0]:
            raise AssertionError(f"{label}: internal __an5_rn leaked in distinct result")

        omitted_user = users.find_first(where={"id": "u1"}, omit={"score": True})
        if omitted_user is None or omitted_user.get("id") != "u1" or "score" in omitted_user:
            raise AssertionError(f"{label}: unexpected omit result {omitted_user!r}")

        found_user = users.find_unique_or_throw(where={"id": "u1"})
        if found_user.get("id") != "u1":
            raise AssertionError(f"{label}: unexpected find_unique_or_throw result {found_user!r}")
        try:
            users.find_first_or_throw(where={"id": "missing-live-user"})
            raise AssertionError(f"{label}: find_first_or_throw should fail on missing row")
        except LookupError as err:
            if getattr(err, "code", None) != "P2025":
                raise AssertionError(f"{label}: expected P2025 error code, got {err!r}")

        cursor_fwd = users.find_many(where={"score": {"gte": 10}}, order_by={"id": "asc"}, cursor={"id": "u1"}, skip=1, take=2)
        if [r["id"] for r in cursor_fwd] != ["u2", "u3"]:
            raise AssertionError(f"{label}: unexpected forward cursor rows {cursor_fwd!r}")
        cursor_bwd = users.find_many(order_by={"id": "asc"}, cursor={"id": "u3"}, skip=1, take=-1)
        if [r["id"] for r in cursor_bwd] != ["u2"]:
            raise AssertionError(f"{label}: unexpected backward cursor rows {cursor_bwd!r}")

        created_ret = users.create_many_and_return(
            data=[
                {"id": "u1", "name": "Dup", "score": 0},
                {"id": "u_ret1", "name": "Ret1", "score": 15},
                {"id": "u_ret2", "name": "Ret2", "score": 25},
            ],
            skip_duplicates=True,
            omit={"score": True},
        )
        if sorted(r["id"] for r in created_ret) != ["u_ret1", "u_ret2"] or "score" in created_ret[0]:
            raise AssertionError(f"{label}: unexpected create_many_and_return {created_ret!r}")
        updated_ret = users.update_many_and_return(
            where={"id": {"in": ["u_ret1", "u_ret2"]}},
            data={"score": 88},
            select=["id", "score"],
        )
        if sorted((r["id"], int(r["score"])) for r in updated_ret) != [("u_ret1", 88), ("u_ret2", 88)]:
            raise AssertionError(f"{label}: unexpected update_many_and_return {updated_ret!r}")
        users.delete_many(where={"id": {"in": ["u_ret1", "u_ret2"]}})

        post_via_connect = posts.create(
            data={
                "id": "p_rel_connect",
                "title": "Connected Author",
                "published": 1,
                "author": {"connect": {"id": "u2"}},
            }
        )
        if post_via_connect.get("authorId") != "u2":
            raise AssertionError(f"{label}: expected nested author connect to set authorId='u2', got {post_via_connect!r}")
        posts.delete(where={"id": "p_rel_connect"})

        reassigned = posts.update(where={"author_id": "u2", "id": "p3"}, data={"author_id": "u1"})
        if reassigned is None or reassigned.get("authorId") != "u1":
            raise AssertionError(f"{label}: snake_case overlap update failed: {reassigned!r}")
        posts.update(where={"author_id": "u1", "id": "p3"}, data={"author_id": "u2"})

        # 4b. Portable raw SQL placeholders across live SQLite, PostgreSQL, MySQL, and MSSQL.
        raw_q = adapter.query_raw(
            f"SELECT {q('id')}, {q('name')} FROM {q_users} WHERE {q('score')} >= ? AND {q('name')} LIKE '%i%' ORDER BY {q('name')} ASC",
            50,
        )
        if [r["id"] for r in raw_q] != ["u1"]:
            raise AssertionError(f"{label}: portable '?' raw query failed: {raw_q!r}")
        if expected_dialect == DIALECT_POSTGRES:
            pg_dollar = adapter.query_raw(
                f"SELECT {q('id')} FROM {q_users} WHERE ({q('score')} >= $2 AND {q('name')} = $1) OR ({q('score')} > $2 AND $1 = 'Alice') ORDER BY {q('id')} ASC",
                "Alice",
                90,
            )
            if [r["id"] for r in pg_dollar] != ["u1"]:
                raise AssertionError(f"{label}: PostgreSQL '$N' reused raw query failed: {pg_dollar!r}")
            pg_native = adapter.query_raw(f"SELECT {q('id')} FROM {q_users} WHERE {q('score')} = %s", 100)
            if [r["id"] for r in pg_native] != ["u1"]:
                raise AssertionError(f"{label}: PostgreSQL native '%s' raw query failed: {pg_native!r}")

        # 5. Transaction commit & rollback.
        adapter.transaction(lambda tx: tx.table("User").create({"id": "u_tx_ok", "name": "Committed", "score": 5}))
        if users.count() != 4:
            raise AssertionError(f"{label}: expected count 4 after tx commit, got {users.count()}")

        def _failing_tx(tx):
            tx.table("User").create({"id": "u_tx_rb", "name": "RolledBack", "score": 9})
            raise RuntimeError("force rollback")

        try:
            adapter.transaction(_failing_tx)
            raise AssertionError(f"{label}: transaction should have re-raised")
        except RuntimeError:
            pass
        if users.count() != 4:
            raise AssertionError(f"{label}: expected count 4 after tx rollback, got {users.count()}")

        # 6. Auto-increment Create(), nested create FK binding, and empty DEFAULT VALUES.
        auto_suffix = uuid.uuid4().hex[:12]
        auto_users_tbl = f"an5_py_autoinc_users_{auto_suffix}"
        auto_orders_tbl = f"an5_py_autoinc_orders_{auto_suffix}"
        q_auto_users, q_auto_orders = q(auto_users_tbl), q(auto_orders_tbl)
        try:
            if expected_dialect == DIALECT_POSTGRES:
                adapter.execute_raw(f"CREATE TABLE {q_auto_users} ({q('id')} SERIAL PRIMARY KEY, {q('name')} TEXT NOT NULL DEFAULT 'anon')")
                adapter.execute_raw(f"CREATE TABLE {q_auto_orders} ({q('id')} SERIAL PRIMARY KEY, {q('userId')} INT NOT NULL, {q('label')} TEXT NOT NULL)")
            elif expected_dialect == DIALECT_MSSQL:
                adapter.execute_raw(f"CREATE TABLE {q_auto_users} ({q('id')} INT IDENTITY(1,1) PRIMARY KEY, {q('name')} NVARCHAR(255) NOT NULL DEFAULT 'anon')")
                adapter.execute_raw(f"CREATE TABLE {q_auto_orders} ({q('id')} INT IDENTITY(1,1) PRIMARY KEY, {q('userId')} INT NOT NULL, {q('label')} NVARCHAR(255) NOT NULL)")
            else:
                adapter.execute_raw(f"CREATE TABLE {q_auto_users} ({q('id')} INT AUTO_INCREMENT PRIMARY KEY, {q('name')} VARCHAR(191) NOT NULL DEFAULT 'anon')")
                adapter.execute_raw(f"CREATE TABLE {q_auto_orders} ({q('id')} INT AUTO_INCREMENT PRIMARY KEY, {q('userId')} INT NOT NULL, {q('label')} VARCHAR(191) NOT NULL)")

            set_adapter_metadata(
                {
                    "model_to_table": {"AutoUser": auto_users_tbl, "AutoOrder": auto_orders_tbl},
                    "model_fields": {
                        "AutoUser": [{"name": "id", "type": "number", "isId": True}, {"name": "name", "type": "string"}],
                        "AutoOrder": [
                            {"name": "id", "type": "number", "isId": True},
                            {"name": "userId", "type": "number"},
                            {"name": "label", "type": "string"},
                        ],
                    },
                    "relation_map": {
                        "AutoUser": {
                            "orders": {"modelName": "AutoOrder", "relationType": "many", "foreignKey": "userId", "localKey": "id"}
                        }
                    },
                }
            )
            auto_users = adapter.table("AutoUser")
            first_auto = auto_users.create({"name": "Repeat"})
            if int(first_auto["id"]) != 1 or first_auto["name"] != "Repeat":
                raise AssertionError(f"{label}: expected id=1 Repeat, got {first_auto!r}")

            second_auto = auto_users.create(
                {"name": "Repeat", "orders": {"create": [{"label": "second-user-order"}]}},
                include={"orders": True},
            )
            if int(second_auto["id"]) != 2:
                raise AssertionError(f"{label}: expected second auto id=2, got {second_auto!r}")
            if len(second_auto.get("orders") or []) != 1 or int(second_auto["orders"][0]["userId"]) != 2:
                raise AssertionError(f"{label}: expected nested order attached to userId=2, got {second_auto!r}")

            default_auto = auto_users.create({})
            if int(default_auto["id"]) != 3 or default_auto["name"] != "anon":
                raise AssertionError(f"{label}: expected default auto id=3 name='anon', got {default_auto!r}")
        finally:
            for drop_auto in (
                f"IF OBJECT_ID('{auto_orders_tbl}', 'U') IS NOT NULL DROP TABLE {q_auto_orders}" if expected_dialect == DIALECT_MSSQL else f"DROP TABLE IF EXISTS {q_auto_orders}",
                f"IF OBJECT_ID('{auto_users_tbl}', 'U') IS NOT NULL DROP TABLE {q_auto_users}" if expected_dialect == DIALECT_MSSQL else f"DROP TABLE IF EXISTS {q_auto_users}",
            ):
                try:
                    adapter.execute_raw(drop_auto)
                except Exception:
                    pass

        # 7. PostgreSQL Tier 1 edge cases: NUMERIC(18,4), TIMESTAMPTZ UTC preservation, NULL filters, FK rollback.
        if expected_dialect == DIALECT_POSTGRES:
            from datetime import datetime, timezone
            from decimal import Decimal

            t1_suffix = uuid.uuid4().hex[:12]
            t1_parent_tbl = f"an5_py_pg_t1_parent_{t1_suffix}"
            t1_child_tbl = f"an5_py_pg_t1_child_{t1_suffix}"
            q_t1_parent, q_t1_child = q(t1_parent_tbl), q(t1_child_tbl)
            try:
                adapter.execute_raw(
                    f"CREATE TABLE {q_t1_parent} ("
                    f"{q('id')} TEXT PRIMARY KEY, "
                    f"{q('amount')} NUMERIC(18, 4) NOT NULL, "
                    f"{q('occurred_at')} TIMESTAMPTZ NOT NULL, "
                    f"{q('note')} TEXT NULL, "
                    f"{q('embedding')} TEXT NULL, "
                    f"{q('meta')} JSONB NULL, "
                    f"{q('groupTag')} TEXT NULL, "
                    f"{q('totalAmount')} INT NOT NULL DEFAULT 0)"
                )
                adapter.execute_raw(
                    f"CREATE TABLE {q_t1_child} ("
                    f"{q('id')} TEXT PRIMARY KEY, "
                    f"{q('parent_id')} TEXT NOT NULL REFERENCES {q_t1_parent}({q('id')}))"
                )
                set_adapter_metadata(
                    {
                        "model_to_table": {"PgParent": t1_parent_tbl, "PgChild": t1_child_tbl},
                        "model_fields": {
                            "PgParent": [
                                {"name": "id", "isId": True},
                                {"name": "amount"},
                                {"name": "occurred_at"},
                                {"name": "note"},
                                {"name": "embedding"},
                                {"name": "meta", "sql": "JSONB"},
                                {"name": "groupTag"},
                                {"name": "totalAmount"},
                            ],
                            "PgChild": [
                                {"name": "id", "isId": True},
                                {"name": "parent_id"},
                            ],
                        },
                    }
                )
                pg_parents = adapter.table("PgParent")
                pg_children = adapter.table("PgChild")

                expected_amount = Decimal("1234567890.1234")
                expected_utc = datetime(2026, 6, 15, 7, 30, 0, tzinfo=timezone.utc)

                pg_parents.create(
                    {
                        "id": "p1",
                        "amount": expected_amount,
                        "occurred_at": "2026-06-15T14:30:00+07:00",
                        "note": "initial",
                        "meta": {"role": "admin", "flags": [1, 2]},
                        "groupTag": "alpha",
                        "totalAmount": 40,
                    }
                )
                pg_parents.create(
                    {
                        "id": "p2",
                        "amount": Decimal("0.0001"),
                        "occurred_at": expected_utc,
                        "note": None,
                        "meta": ["pg", "tier1"],
                        "groupTag": "alpha",
                        "totalAmount": 60,
                    }
                )

                p1 = pg_parents.find_unique(where={"id": "p1"})
                got_amount = Decimal(str(p1["amount"]))
                if got_amount != expected_amount:
                    raise AssertionError(f"{label}: NUMERIC(18,4) round-trip got {got_amount!r}, want {expected_amount!r}")
                if p1.get("meta") != {"role": "admin", "flags": [1, 2]}:
                    raise AssertionError(f"{label}: JSONB dict round-trip got {p1.get('meta')!r}")
                p2 = pg_parents.find_unique(where={"id": "p2"})
                if not p2 or p2.get("meta") != ["pg", "tier1"]:
                    raise AssertionError(f"{label}: JSONB list round-trip got {p2!r}")
                pg_parents.update(where={"id": "p2"}, data={"meta": {"set": True}})
                p2_bool = pg_parents.find_unique(where={"id": "p2"})
                if not p2_bool or p2_bool.get("meta") is not True:
                    raise AssertionError(f"{label}: JSONB set scalar round-trip got {p2_bool!r}")

                camel_agg = pg_parents.aggregate(
                    where={"groupTag": "alpha"},
                    _count={"_all": True, "note": True},
                    _sum={"totalAmount": True},
                    _avg={"totalAmount": True},
                    _min={"totalAmount": True},
                    _max={"totalAmount": True},
                )
                if (
                    camel_agg.get("_count") != {"_all": 2, "note": 1}
                    or camel_agg.get("_sum") != {"totalAmount": 100.0}
                    or camel_agg.get("_avg") != {"totalAmount": 50.0}
                    or camel_agg.get("_min") != {"totalAmount": 40}
                    or camel_agg.get("_max") != {"totalAmount": 60}
                ):
                    raise AssertionError(f"{label}: camelCase aggregate mismatch got {camel_agg!r}")

                camel_grouped = pg_parents.group_by(
                    by=["groupTag"],
                    where={"groupTag": "alpha"},
                    _count={"_all": True, "note": True},
                    _sum={"totalAmount": True},
                    _avg={"totalAmount": True},
                    having={"_sum": {"totalAmount": {"gte": 100}}},
                )
                if (
                    len(camel_grouped) != 1
                    or camel_grouped[0].get("groupTag") != "alpha"
                    or camel_grouped[0].get("_count") != {"_all": 2, "note": 1}
                    or camel_grouped[0].get("_sum") != {"totalAmount": 100.0}
                    or camel_grouped[0].get("_avg") != {"totalAmount": 50.0}
                ):
                    raise AssertionError(f"{label}: camelCase group_by mismatch got {camel_grouped!r}")

                got_ts = p1["occurred_at"]
                if isinstance(got_ts, str):
                    got_ts = datetime.fromisoformat(got_ts.replace("Z", "+00:00"))
                if got_ts.astimezone(timezone.utc) != expected_utc:
                    raise AssertionError(f"{label}: TIMESTAMPTZ UTC mismatch got {got_ts!r}, want {expected_utc!r}")

                null_rows = pg_parents.find_many(where={"note": None})
                if [r["id"] for r in null_rows] != ["p2"]:
                    raise AssertionError(f"{label}: where note is None got {null_rows!r}")

                non_null_rows = pg_parents.find_many(where={"note": {"not": None}})
                if [r["id"] for r in non_null_rows] != ["p1"]:
                    raise AssertionError(f"{label}: where note not None got {non_null_rows!r}")

                pg_parents.update(where={"id": "p1"}, data={"note": None})
                p1_cleared = pg_parents.find_unique(where={"id": "p1"})
                if p1_cleared["note"] is not None:
                    raise AssertionError(f"{label}: update-to-None got {p1_cleared!r}")

                pg_children.create({"id": "c1", "parent_id": "p1"})

                def _fk_fail_tx(tx):
                    tx.table("PgParent").create(
                        {
                            "id": "p_rollback",
                            "amount": Decimal("99.9900"),
                            "occurred_at": expected_utc,
                            "note": "should rollback",
                        }
                    )
                    tx.table("PgChild").create({"id": "c_bad_fk", "parent_id": "does_not_exist"})

                fk_failed = False
                try:
                    adapter.transaction(_fk_fail_tx)
                except Exception as exc:
                    msg = str(exc).lower()
                    if getattr(exc, "code", None) == "P2003" and ("foreign key" in msg or "23503" in msg):
                        fk_failed = True
                    else:
                        raise
                if not fk_failed:
                    raise AssertionError(f"{label}: expected FK violation inside transaction")

                if pg_parents.find_unique(where={"id": "p_rollback"}) is not None:
                    raise AssertionError(f"{label}: FK failure did not roll back earlier insert")
                child_ids = [r["id"] for r in pg_children.find_many()]
                if child_ids != ["c1"]:
                    raise AssertionError(f"{label}: FK failure altered existing children: {child_ids!r}")

                # update_many to None
                pg_parents.update(where={"id": "p1"}, data={"note": "restore"})
                cleared_many = pg_parents.update_many(where={"id": "p1"}, data={"note": None})
                if cleared_many.get("count") != 1:
                    raise AssertionError(f"{label}: update_many to None count got {cleared_many!r}")
                if pg_parents.find_unique(where={"id": "p1"})["note"] is not None:
                    raise AssertionError(f"{label}: update_many did not clear note to None")

                # skip_duplicates: skips unique violation (23505), propagates NOT NULL (23502)
                dedup = pg_parents.create_many(
                    [
                        {"id": "p1", "amount": Decimal("1.0000"), "occurred_at": expected_utc, "note": "dup"},
                        {"id": "p3", "amount": Decimal("3.5000"), "occurred_at": expected_utc, "note": "new"},
                    ],
                    skip_duplicates=True,
                )
                if dedup.get("count") != 1:
                    raise AssertionError(f"{label}: skip_duplicates got {dedup!r}, want count=1")

                not_null_raised = False
                try:
                    pg_parents.create_many(
                        [{"id": "p_bad_null", "amount": None, "occurred_at": expected_utc, "note": "bad"}],
                        skip_duplicates=True,
                    )
                except Exception as exc:
                    msg = str(exc).lower()
                    if getattr(exc, "code", None) == "P2011" and ("not-null" in msg or "null value" in msg or "23502" in msg):
                        not_null_raised = True
                    else:
                        raise
                if not not_null_raised:
                    raise AssertionError(f"{label}: skip_duplicates swallowed NOT NULL violation")

                updated_filtered = pg_parents.update(
                    where={"note": "new", "groupTag": None},
                    data={"note": "moved-note", "groupTag": "beta"},
                )
                if (
                    not updated_filtered
                    or updated_filtered.get("id") != "p3"
                    or updated_filtered.get("note") != "moved-note"
                    or updated_filtered.get("groupTag") != "beta"
                ):
                    raise AssertionError(f"{label}: update modifying where-filtered columns got {updated_filtered!r}")

                # skip_duplicates + vector_search fallback inside active PostgreSQL transactions must not trigger 25P02
                def _tx_skip_dup(tx_adapter):
                    tx_table = tx_adapter.table("PgParent")
                    tx_dedup = tx_table.create_many(
                        [
                            {"id": "p1", "amount": Decimal("1.0000"), "occurred_at": expected_utc, "note": "dup-in-tx"},
                            {"id": "p4", "amount": Decimal("4.5000"), "occurred_at": expected_utc, "note": "ok-in-tx"},
                        ],
                        skip_duplicates=True,
                    )
                    if tx_dedup.get("count") != 1:
                        raise AssertionError(f"{label}: tx skip_duplicates got {tx_dedup!r}, want count=1")
                    tx_mixed_dedup = tx_table.create_many(
                        [
                            {"id": "p1", "amount": Decimal("1.0000"), "occurred_at": expected_utc, "note": "dup-mixed"},
                            {"id": "p5", "amount": Decimal("5.5000"), "occurred_at": expected_utc, "embedding": "[1, 0, 0]"},
                        ],
                        skip_duplicates=True,
                    )
                    if tx_mixed_dedup.get("count") != 1:
                        raise AssertionError(f"{label}: tx mixed skip_duplicates got {tx_mixed_dedup!r}, want count=1")
                    inserted_in_tx = tx_table.find_unique(where={"id": "p5"})
                    if not inserted_in_tx or inserted_in_tx.get("note") is not None:
                        raise AssertionError(f"{label}: post-skip_duplicates query failed inside tx: {inserted_in_tx!r}")
                    vec_hits = tx_table.vector_search(vector=[1.0, 0.0, 0.0], take=1, vector_field="embedding")
                    if [r["id"] for r in vec_hits] != ["p5"]:
                        raise AssertionError(f"{label}: tx vector_search fallback got {vec_hits!r}, want ['p5']")
                    close_hits = tx_table.vector_search(vector=[1.0, 0.0, 0.0], take=5, vector_field="embedding", max_distance=0.05)
                    if [r["id"] for r in close_hits] != ["p5"]:
                        raise AssertionError(f"{label}: tx vector_search max_distance got {close_hits!r}, want ['p5']")
                    empty_hits = tx_table.vector_search(vector=[1.0, 0.0, 0.0], take=5, vector_field="embedding", distance_metric="dot", max_distance=-1.5)
                    if empty_hits != []:
                        raise AssertionError(f"{label}: tx vector_search impossible max_distance got {empty_hits!r}, want []")

                adapter.transaction(_tx_skip_dup)

                # Concurrent pooled reads & isolated transactions across threads on PostgreSQL.
                def _pooled_tx(idx: int):
                    def _inner(tx_adapter):
                        pid_rows = tx_adapter.query_raw("SELECT pg_backend_pid() AS pid")
                        tx_adapter.table("PgParent").create(
                            {
                                "id": f"pool_{idx}",
                                "amount": Decimal("2.5000"),
                                "occurred_at": expected_utc,
                                "note": f"pooled-{idx}",
                            }
                        )
                        return pid_rows[0]["pid"] if pid_rows else None

                    return adapter.transaction(_inner)

                with ThreadPoolExecutor(max_workers=4) as executor:
                    pids = list(executor.map(_pooled_tx, range(4)))
                if any(p is None for p in pids):
                    raise AssertionError(f"{label}: missing pg_backend_pid in pooled transactions: {pids!r}")
                pooled_rows = pg_parents.find_many(where={"id": {"in": [f"pool_{i}" for i in range(4)]}})
                if len(pooled_rows) != 4:
                    raise AssertionError(f"{label}: expected 4 concurrent pooled tx rows, got {len(pooled_rows)}")

                def _iso_tx(tx_adapter):
                    iso = tx_adapter.query_raw("SHOW transaction_isolation")[0]["transaction_isolation"]
                    stmt_to = tx_adapter.query_raw("SHOW statement_timeout")[0]["statement_timeout"]
                    return iso, stmt_to

                iso_val, stmt_to_val = adapter.transaction(_iso_tx, isolation_level="Serializable", timeout=5)
                if iso_val != "serializable" or stmt_to_val != "5s":
                    raise AssertionError(f"{label}: expected serializable + 5s timeout, got {(iso_val, stmt_to_val)!r}")
                default_iso = adapter.query_raw("SHOW transaction_isolation")[0]["transaction_isolation"]
                if default_iso != "read committed":
                    raise AssertionError(f"{label}: expected pool connection to remain read committed, got {default_iso!r}")

                if conn_str.lower().startswith(("postgres://", "postgresql://")):
                    from urllib.parse import parse_qs, unquote, urlparse

                    parsed_pg = urlparse(conn_str)
                    def _q_libpq(v: str) -> str:
                        escaped = v.replace("\\", "\\\\").replace("'", "\\'")
                        return f"'{escaped}'"

                    libpq_parts = [
                        f"host={_q_libpq(parsed_pg.hostname or 'localhost')}",
                        f"port={parsed_pg.port or 5432}",
                        f"dbname={_q_libpq(unquote(parsed_pg.path.lstrip('/')) or 'postgres')}",
                    ]
                    if parsed_pg.username is not None:
                        libpq_parts.append(f"user={_q_libpq(unquote(parsed_pg.username))}")
                    if parsed_pg.password is not None:
                        libpq_parts.append(f"password={_q_libpq(unquote(parsed_pg.password))}")
                    qs_pg = parse_qs(parsed_pg.query, keep_blank_values=False)
                    if "sslmode" in qs_pg and qs_pg["sslmode"]:
                        libpq_parts.append(f"sslmode={_q_libpq(qs_pg['sslmode'][0])}")
                    with create_an5_adapter(" ".join(libpq_parts)) as libpq_db:
                        ping_rows = libpq_db.query_raw("SELECT 1 AS ok")
                        if not ping_rows or int(ping_rows[0].get("ok", 0)) != 1:
                            raise AssertionError(f"{label}: libpq DSN ping failed: {ping_rows!r}")
            finally:
                for drop_t1 in (f"DROP TABLE IF EXISTS {q_t1_child}", f"DROP TABLE IF EXISTS {q_t1_parent}"):
                    try:
                        adapter.execute_raw(drop_t1)
                    except Exception:
                        pass

        print(f"  ok   live {label} adapter checks passed")
    finally:
        for drop_sql in (
            f"IF OBJECT_ID('{active_view}', 'V') IS NOT NULL DROP VIEW {q_view}" if expected_dialect == DIALECT_MSSQL else f"DROP VIEW IF EXISTS {q_view}",
            f"IF OBJECT_ID('{posts_tbl}', 'U') IS NOT NULL DROP TABLE {q_posts}" if expected_dialect == DIALECT_MSSQL else f"DROP TABLE IF EXISTS {q_posts}",
            f"IF OBJECT_ID('{profiles_tbl}', 'U') IS NOT NULL DROP TABLE {q_profiles}" if expected_dialect == DIALECT_MSSQL else f"DROP TABLE IF EXISTS {q_profiles}",
            f"IF OBJECT_ID('{users_tbl}', 'U') IS NOT NULL DROP TABLE {q_users}" if expected_dialect == DIALECT_MSSQL else f"DROP TABLE IF EXISTS {q_users}",
        ):
            try:
                adapter.execute_raw(drop_sql)
            except Exception:
                pass
        adapter.close()
        set_adapter_metadata({})


def main() -> int:
    require_live = os.getenv("REQUIRE_LIVE_DB") == "1"
    pg_url = (os.getenv("POSTGRES_DATABASE_URL") or "").strip()
    mysql_url = (os.getenv("MYSQL_DATABASE_URL") or "").strip()
    mssql_url = (os.getenv("MSSQL_DATABASE_URL") or "").strip()

    if not pg_url and not mysql_url and not mssql_url:
        if require_live:
            print("FAIL POSTGRES_DATABASE_URL / MYSQL_DATABASE_URL is required when REQUIRE_LIVE_DB=1", file=sys.stderr)
            return 1
        print("python live_db: no live database URLs set, skipping")
        return 0

    if pg_url:
        run_live_suite("PostgreSQL", pg_url, DIALECT_POSTGRES)
    elif require_live:
        print("FAIL POSTGRES_DATABASE_URL is required when REQUIRE_LIVE_DB=1", file=sys.stderr)
        return 1

    if mysql_url:
        run_live_suite("MySQL", mysql_url, DIALECT_MYSQL)
    elif require_live:
        print("FAIL MYSQL_DATABASE_URL is required when REQUIRE_LIVE_DB=1", file=sys.stderr)
        return 1

    if mssql_url:
        try:
            import pyodbc  # type: ignore

            has_driver = any("SQL Server" in d or "FreeTDS" in d for d in pyodbc.drivers())
        except Exception:
            has_driver = False
        if has_driver or os.getenv("REQUIRE_LIVE_PYTHON_MSSQL") == "1":
            run_live_suite("SQL Server", mssql_url, DIALECT_MSSQL)
        else:
            print("python live_db: skipping MSSQL (pyodbc + SQL Server ODBC driver not installed)")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
