//! Live PostgreSQL integration test suite for the Rust adapter.
//!
//! Runs against `POSTGRES_DATABASE_URL` when set (or fails when `REQUIRE_LIVE_DB=1`
//! without a connection string). Exercises real PostgreSQL 16 SQL execution across
//! CRUD, multi-param UPDATE/UPSERT, mode="insensitive", aggregates/AVG casting,
//! group_by + having, correlated EXISTS relation filters, eager includes, views,
//! and transactions.

use an5_adapters::{
    normalize_connection_string, AdapterMetadata, AggregateArgs, An5Adapter, CountArgs,
    DeleteManyArgs, Dialect, FindManyArgs, GroupByArgs, RelationDef, UpdateArgs, UpdateManyArgs,
    UpsertArgs,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Once;
use std::time::{SystemTime, UNIX_EPOCH};

static DRIVER: Once = Once::new();
static METADATA_GUARD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn ensure_drivers() {
    DRIVER.call_once(|| {
        sqlx::any::install_default_drivers();
    });
}

fn live_postgres_url() -> Option<String> {
    let url = std::env::var("POSTGRES_DATABASE_URL").unwrap_or_default();
    let trimmed = url.trim().to_string();
    if trimmed.is_empty() {
        if std::env::var("REQUIRE_LIVE_DB").as_deref() == Ok("1") {
            panic!("REQUIRE_LIVE_DB=1 requires POSTGRES_DATABASE_URL to be set");
        }
        return None;
    }
    Some(trimmed)
}

#[tokio::test]
async fn live_postgres_adapter_integration() {
    let Some(pg_url) = live_postgres_url() else {
        eprintln!("live_db(rust): skipping (POSTGRES_DATABASE_URL not set)");
        return;
    };
    ensure_drivers();
    let _guard = METADATA_GUARD.lock().await;

    let adapter = An5Adapter::connect(&pg_url)
        .await
        .expect("connect to live PostgreSQL");
    assert_eq!(adapter.dialect(), Dialect::Postgres);
    adapter.connect_check().await.expect("connect_check");

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let suffix = format!("{}_{}", std::process::id(), nanos % 1_000_000_000);
    let users_tbl = format!("an5_rust_users_{suffix}");
    let profiles_tbl = format!("an5_rust_profiles_{suffix}");
    let posts_tbl = format!("an5_rust_posts_{suffix}");
    let orders_tbl = format!("an5_rust_orders_{suffix}");
    let published_view = format!("an5_rust_published_{suffix}");

    adapter
        .execute_raw(
            &format!("CREATE TABLE \"{users_tbl}\" (\"id\" TEXT PRIMARY KEY, \"email\" TEXT NOT NULL UNIQUE, \"name\" TEXT, \"age\" INTEGER NOT NULL DEFAULT 0)"),
            &[],
        )
        .await
        .expect("create users");
    adapter
        .execute_raw(
            &format!("CREATE TABLE \"{profiles_tbl}\" (\"id\" TEXT PRIMARY KEY, \"userId\" TEXT NOT NULL UNIQUE, \"bio\" TEXT)"),
            &[],
        )
        .await
        .expect("create profiles");
    adapter
        .execute_raw(
            &format!("CREATE TABLE \"{posts_tbl}\" (\"id\" TEXT PRIMARY KEY, \"authorId\" TEXT NOT NULL, \"title\" TEXT NOT NULL, \"published\" BOOLEAN NOT NULL DEFAULT FALSE, \"likes\" INTEGER NOT NULL DEFAULT 0)"),
            &[],
        )
        .await
        .expect("create posts");
    adapter
        .execute_raw(
            &format!("CREATE TABLE \"{orders_tbl}\" (\"id\" TEXT PRIMARY KEY, \"userId\" TEXT NOT NULL, \"total\" INTEGER NOT NULL, \"createdAt\" TEXT)"),
            &[],
        )
        .await
        .expect("create orders");
    adapter
        .execute_raw(
            &format!("CREATE VIEW \"{published_view}\" AS SELECT \"id\", \"title\", \"authorId\" FROM \"{posts_tbl}\" WHERE \"published\" = TRUE"),
            &[],
        )
        .await
        .expect("create view");

    adapter.set_metadata(AdapterMetadata {
        model_to_table: HashMap::from([
            ("User".to_string(), users_tbl.clone()),
            ("Profile".to_string(), profiles_tbl.clone()),
            ("Post".to_string(), posts_tbl.clone()),
            ("Order".to_string(), orders_tbl.clone()),
            ("PublishedPost".to_string(), published_view.clone()),
        ]),
        model_fields: HashMap::from([
            (
                "User".to_string(),
                json!({
                    "id": { "ts": "string", "isId": true },
                    "email": { "ts": "string" },
                    "name": { "ts": "string" },
                    "age": { "ts": "number" }
                }),
            ),
            (
                "Profile".to_string(),
                json!({
                    "id": { "ts": "string", "isId": true },
                    "userId": { "ts": "string" },
                    "bio": { "ts": "string" }
                }),
            ),
            (
                "Post".to_string(),
                json!({
                    "id": { "ts": "string", "isId": true },
                    "authorId": { "ts": "string" },
                    "title": { "ts": "string" },
                    "published": { "ts": "boolean" },
                    "likes": { "ts": "number" }
                }),
            ),
            (
                "Order".to_string(),
                json!({
                    "id": { "ts": "string", "isId": true },
                    "userId": { "ts": "string" },
                    "total": { "ts": "number" },
                    "createdAt": { "ts": "string" }
                }),
            ),
        ]),
        relation_map: HashMap::from([
            (
                "User".to_string(),
                HashMap::from([
                    (
                        "posts".to_string(),
                        RelationDef {
                            model_name: "Post".to_string(),
                            relation_type: "many".to_string(),
                            foreign_key: "authorId".to_string(),
                            local_key: "id".to_string(),
                        },
                    ),
                    (
                        "profile".to_string(),
                        RelationDef {
                            model_name: "Profile".to_string(),
                            relation_type: "one".to_string(),
                            foreign_key: "userId".to_string(),
                            local_key: "id".to_string(),
                        },
                    ),
                ]),
            ),
            (
                "Post".to_string(),
                HashMap::from([(
                    "author".to_string(),
                    RelationDef {
                        model_name: "User".to_string(),
                        relation_type: "one".to_string(),
                        foreign_key: "authorId".to_string(),
                        local_key: "id".to_string(),
                    },
                )]),
            ),
        ]),
    });

    let users = adapter.table("User");
    let profiles = adapter.table("Profile");
    let posts = adapter.table("Post");
    let orders = adapter.table("Order");

    let created = users
        .create(
            json!({ "id": "u1", "email": "Alice@Example.com", "name": "Alice", "age": 30 })
                .as_object()
                .unwrap(),
        )
        .await
        .expect("create u1");
    assert_eq!(created.get("id").and_then(Value::as_str), Some("u1"));

    users
        .create_many(&[
            json!({ "id": "u2", "email": "Bob@Example.com", "name": "Bob", "age": 25 })
                .as_object()
                .unwrap()
                .clone(),
            json!({ "id": "u3", "email": "Charlie@Example.com", "name": "Charlie", "age": 22 })
                .as_object()
                .unwrap()
                .clone(),
        ])
        .await
        .expect("create_many users");

    // Verify ADO-style PostgreSQL normalization + connection reuse
    let normalized_uri = normalize_connection_string(&pg_url);
    assert!(normalized_uri.starts_with("postgres://"));
    let ado_example = "Host=db.internal;Port=5432;Database=app;Username=alice;Password=s@cret;SSL Mode=Require";
    assert_eq!(
        normalize_connection_string(ado_example),
        "postgres://alice:s%40cret@db.internal:5432/app?sslmode=require"
    );

    // Multi-parameter UPDATE + update_many + increment check (catches SET/WHERE placeholder collisions and bracket quoting)
    let updated_count = users
        .update(&UpdateArgs {
            r#where: Some(json!({ "id": "u1" })),
            data: json!({ "name": "Alice Updated", "age": { "increment": 2 } }),
        })
        .await
        .expect("update u1");
    assert_eq!(updated_count, 1);
    let updated_many = users
        .update_many(&UpdateManyArgs {
            r#where: Some(json!({ "id": "u2" })),
            data: json!({ "age": { "increment": 1 } }),
        })
        .await
        .expect("update_many u2");
    assert_eq!(updated_many, 1);
    assert_eq!(
        users
            .find_unique(&FindManyArgs {
                r#where: Some(json!({ "id": "u2" })),
                ..Default::default()
            })
            .await
            .expect("find u2")
            .expect("u2 exists")
            .get("age")
            .and_then(Value::as_i64),
        Some(26)
    );
    let u1_after = users
        .find_unique(&FindManyArgs {
            r#where: Some(json!({ "id": "u1" })),
            ..Default::default()
        })
        .await
        .expect("find u1")
        .expect("u1 exists");
    assert_eq!(
        u1_after.get("name").and_then(Value::as_str),
        Some("Alice Updated")
    );
    assert_eq!(u1_after.get("age").and_then(Value::as_i64), Some(32));

    // Upsert update + create branches
    let upserted_update = users
        .upsert(&UpsertArgs {
            r#where: Some(json!({ "id": "u1" })),
            create: json!({ "id": "u1", "email": "ignored@example.com", "name": "X", "age": 1 })
                .as_object()
                .unwrap()
                .clone(),
            update: json!({ "name": "Alice" }),
        })
        .await
        .expect("upsert update");
    assert_eq!(
        upserted_update.get("name").and_then(Value::as_str),
        Some("Alice")
    );

    let upserted_create = users
        .upsert(&UpsertArgs {
            r#where: Some(json!({ "id": "u4" })),
            create: json!({ "id": "u4", "email": "diana@example.com", "name": "Diana", "age": 28 })
                .as_object()
                .unwrap()
                .clone(),
            update: json!({ "name": "Should Not Run" }),
        })
        .await
        .expect("upsert create");
    assert_eq!(
        upserted_create.get("email").and_then(Value::as_str),
        Some("diana@example.com")
    );
    assert_eq!(
        users
            .delete_many(&DeleteManyArgs {
                r#where: Some(json!({ "id": "u4" })),
            })
            .await
            .expect("delete u4"),
        1
    );

    // Mode insensitive + skip-only pagination
    let ci_rows = users
        .find_many(&FindManyArgs {
            r#where: Some(json!({ "email": { "contains": "ALICE@", "mode": "insensitive" } })),
            ..Default::default()
        })
        .await
        .expect("insensitive ILIKE");
    assert_eq!(ci_rows.len(), 1);
    let skipped = users
        .find_many(&FindManyArgs {
            order_by: Some(json!({ "id": "asc" })),
            skip: 1,
            ..Default::default()
        })
        .await
        .expect("skip-only find_many");
    assert_eq!(skipped.len(), 2);
    assert_eq!(skipped[0].get("id").and_then(Value::as_str), Some("u2"));

    // Profiles + Posts for relation filters & includes
    profiles
        .create(
            json!({ "id": "pr1", "userId": "u1", "bio": "Author bio" })
                .as_object()
                .unwrap(),
        )
        .await
        .expect("create profile");
    posts
        .create_many(&[
            json!({ "id": "p1", "authorId": "u1", "title": "Draft", "published": false, "likes": 1 })
                .as_object()
                .unwrap()
                .clone(),
            json!({ "id": "p2", "authorId": "u1", "title": "Live 1", "published": true, "likes": 10 })
                .as_object()
                .unwrap()
                .clone(),
            json!({ "id": "p3", "authorId": "u1", "title": "Live 2", "published": true, "likes": 20 })
                .as_object()
                .unwrap()
                .clone(),
            json!({ "id": "p4", "authorId": "u2", "title": "Bob Live", "published": true, "likes": 5 })
                .as_object()
                .unwrap()
                .clone(),
        ])
        .await
        .expect("create_many posts");

    let with_published = users
        .find_many(&FindManyArgs {
            r#where: Some(json!({ "posts": { "some": { "published": true } } })),
            order_by: Some(json!({ "id": "asc" })),
            ..Default::default()
        })
        .await
        .expect("relation some filter");
    assert_eq!(with_published.len(), 2);

    let all_published = users
        .find_many(&FindManyArgs {
            r#where: Some(json!({ "posts": { "every": { "published": true } } })),
            order_by: Some(json!({ "id": "asc" })),
            ..Default::default()
        })
        .await
        .expect("relation every filter");
    // Bob (all true) and Charlie (vacuously true with 0 posts) match `every`; Alice has Draft (false).
    assert_eq!(all_published.len(), 2);

    let no_posts = users
        .find_many(&FindManyArgs {
            r#where: Some(json!({ "posts": { "none": {} } })),
            ..Default::default()
        })
        .await
        .expect("relation none filter");
    assert_eq!(no_posts.len(), 1);
    assert_eq!(no_posts[0].get("id").and_then(Value::as_str), Some("u3"));

    let alice_posts = posts
        .find_many(&FindManyArgs {
            r#where: Some(json!({ "author": { "is": { "name": "Alice" } } })),
            include: Some(json!({ "author": true })),
            order_by: Some(json!({ "id": "asc" })),
            ..Default::default()
        })
        .await
        .expect("to-one author.is + include");
    assert_eq!(alice_posts.len(), 3);
    assert_eq!(
        alice_posts[0]["author"]["name"].as_str(),
        Some("Alice")
    );

    // Eager include with nested where, orderBy, skip/take, select preservation, and filtered _count
    let included = users
        .find_many(&FindManyArgs {
            r#where: Some(json!({ "id": "u1" })),
            select: Some(json!({ "email": true })),
            include: Some(json!({
                "profile": true,
                "posts": {
                    "where": { "published": true },
                    "orderBy": { "likes": "desc" },
                    "skip": 1,
                    "take": 1
                },
                "_count": {
                    "select": {
                        "posts": { "where": { "published": true } }
                    }
                }
            })),
            ..Default::default()
        })
        .await
        .expect("complex include");
    assert_eq!(included.len(), 1);
    assert_eq!(included[0]["profile"]["bio"].as_str(), Some("Author bio"));
    assert_eq!(included[0]["posts"].as_array().map(|a| a.len()), Some(1));
    assert_eq!(included[0]["posts"][0]["id"].as_str(), Some("p2"));
    assert_eq!(included[0]["_count"]["posts"].as_i64(), Some(2));

    // Orders for aggregate (including AVG cast to float8) & group_by + having + per-field _count
    orders
        .create_many(&[
            json!({ "id": "o1", "userId": "u1", "total": 60, "createdAt": "2026-01-01" })
                .as_object()
                .unwrap()
                .clone(),
            json!({ "id": "o2", "userId": "u1", "total": 90, "createdAt": null })
                .as_object()
                .unwrap()
                .clone(),
            json!({ "id": "o3", "userId": "u2", "total": 40, "createdAt": "2026-01-02" })
                .as_object()
                .unwrap()
                .clone(),
            json!({ "id": "o4", "userId": "u3", "total": 200, "createdAt": "2026-01-03" })
                .as_object()
                .unwrap()
                .clone(),
        ])
        .await
        .expect("create_many orders");

    let agg = orders
        .aggregate(&AggregateArgs {
            count: Some(json!({ "createdAt": true })),
            sum: Some(json!(["total"])),
            avg: Some(json!(["total"])),
            min: Some(json!(["total"])),
            max: Some(json!(["total"])),
            ..Default::default()
        })
        .await
        .expect("aggregate orders");
    assert_eq!(agg["_count"].as_i64(), Some(4));
    assert_eq!(agg["_count_createdAt"].as_i64(), Some(3));
    assert_eq!(agg["_sum_total"].as_i64(), Some(390));
    assert!((agg["_avg_total"].as_f64().unwrap() - 97.5).abs() < 1e-6);
    assert_eq!(agg["_min_total"].as_i64(), Some(40));
    assert_eq!(agg["_max_total"].as_i64(), Some(200));

    let grouped = orders
        .group_by(&GroupByArgs {
            by: Some(json!(["userId"])),
            having: Some(json!({
                "OR": [
                    { "_count": { "_all": { "gte": 2 } }, "_sum": { "total": { "gte": 150 } } },
                    { "userId": { "equals": "u3" } }
                ]
            })),
            order_by: Some(json!({ "userId": "asc" })),
            count: Some(json!({ "_all": true, "createdAt": true })),
            sum: Some(json!(["total"])),
            avg: Some(json!(["total"])),
            ..Default::default()
        })
        .await
        .expect("group_by having orders");
    assert_eq!(grouped.len(), 2);
    assert_eq!(grouped[0]["userId"].as_str(), Some("u1"));
    assert_eq!(grouped[0]["_count"].as_i64(), Some(2));
    assert_eq!(grouped[0]["_count_createdAt"].as_i64(), Some(1));
    assert_eq!(grouped[0]["sum_total"].as_i64(), Some(150));
    assert!((grouped[0]["avg_total"].as_f64().unwrap() - 75.0).abs() < 1e-6);
    assert_eq!(grouped[1]["userId"].as_str(), Some("u3"));

    // ViewClient read check
    let view_rows = adapter
        .view("PublishedPost")
        .find_many(&FindManyArgs::default())
        .await
        .expect("view find_many");
    assert_eq!(view_rows.len(), 3);
    assert_eq!(
        adapter
            .view("PublishedPost")
            .count(&CountArgs::default())
            .await
            .expect("view count"),
        3
    );

    // Transaction rollback + commit
    let users_tbl_rb = users_tbl.clone();
    let rb_res: Result<(), Box<dyn std::error::Error + Send + Sync>> = adapter
        .transaction(move |conn| {
            let tbl = users_tbl_rb.clone();
            Box::pin(async move {
                sqlx::query(&format!(
                    "INSERT INTO \"{tbl}\" (\"id\", \"email\", \"name\", \"age\") VALUES ('u-rb', 'rb@example.com', 'Rollback', 1)"
                ))
                .execute(&mut *conn)
                .await?;
                Err("intentional rollback".into())
            })
        })
        .await;
    assert!(rb_res.is_err());
    assert_eq!(
        users
            .count(&CountArgs {
                r#where: Some(json!({ "id": "u-rb" })),
            })
            .await
            .expect("count after rollback"),
        0
    );

    let users_tbl_ok = users_tbl.clone();
    adapter
        .transaction(move |conn| {
            let tbl = users_tbl_ok.clone();
            Box::pin(async move {
                sqlx::query(&format!(
                    "INSERT INTO \"{tbl}\" (\"id\", \"email\", \"name\", \"age\") VALUES ('u-tx', 'tx@example.com', 'Committed', 99)"
                ))
                .execute(&mut *conn)
                .await?;
                Ok(())
            })
        })
        .await
        .expect("transaction commit");
    assert_eq!(
        users
            .count(&CountArgs {
                r#where: Some(json!({ "id": "u-tx" })),
            })
            .await
            .expect("count after commit"),
        1
    );

    // Clean up temporary database objects
    let _ = adapter
        .execute_raw(&format!("DROP VIEW IF EXISTS \"{published_view}\""), &[])
        .await;
    for tbl in [&orders_tbl, &posts_tbl, &profiles_tbl, &users_tbl] {
        let _ = adapter
            .execute_raw(&format!("DROP TABLE IF EXISTS \"{tbl}\""), &[])
            .await;
    }
    let _ = adapter.disconnect().await;
    eprintln!("live_db(rust): live PostgreSQL adapter checks passed");
}
