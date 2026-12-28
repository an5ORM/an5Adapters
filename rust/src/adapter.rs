//! Runtime database adapter for AN5 (Rust).
//!
//! `An5Adapter` owns the connection pool; `TableClient` provides the ORM CRUD
//! surface. Rows are `serde_json::Value` maps, matching the Go and TypeScript
//! adapters, so the same query code works across languages.

use serde_json::{Map, Value};
use sqlx::any::AnyArguments;
use sqlx::{Any, AnyConnection, AnyPool, Row};
use std::collections::HashMap;
use std::sync::Arc;

use crate::base::{
    build_order_by, decode_vector, encode_vector, get_fields_for_model, get_relations_for_model,
    is_vector_field, needs_vector_encoding, normalize_connection_string,
    resolve_relation_for_model, resolve_relation_keys, resolve_table, set_adapter_metadata,
    try_build_having_with_model, try_build_where_with_model, vector_distance, AdapterMetadata,
    Dialect, Where,
};
use crate::base::vectors::{
    distance_function, normalize_metric, plan_vector_strategies, STRATEGY_SQLITE_VEC, STRATEGY_UDF,
};
use crate::vector::{
    is_vector_connection_string, HttpVectorClient, VectorProviderError, VectorRecord,
    VectorSearchOptions, VectorStoreProvider,
};

/// A database row as a plain JSON object.
pub type RowMap = Map<String, Value>;

/// Generates an RFC 4122 version 4 UUID from the system entropy source.
///
/// Used to fill string primary keys that the schema marks as `@default(uuid())`
/// so `create` works on engines without a server-side UUID default. Matches the
/// TypeScript adapter's `generateUUID`.
fn generate_uuid() -> String {
    use std::io::Read;

    let mut bytes = [0u8; 16];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        if f.read_exact(&mut bytes).is_err() {
            // Fall through to the time-seeded fallback below.
            bytes = [0u8; 16];
        }
    } else {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        bytes[..16].copy_from_slice(&nanos.to_le_bytes()[..16]);
    }

    // Version 4, variant 1.
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;

    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

fn extract_declared_type(def: &Value) -> String {
    def.get("sql")
        .or_else(|| def.get("ts"))
        .or_else(|| def.get("type"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn is_string_declared_type(declared: &str) -> bool {
    let mut normalized = declared.trim().to_ascii_lowercase();
    for kw in ["not null", "null"] {
        if let Some(stripped) = normalized.strip_suffix(kw) {
            normalized = stripped.trim().to_string();
        }
    }
    normalized = normalized.trim_end_matches(['?', '*', ' ']).to_string();
    let base = normalized
        .split(['(', '['])
        .next()
        .unwrap_or("")
        .trim();
    matches!(
        base,
        "string"
            | "str"
            | "uuid"
            | "uniqueidentifier"
            | "nvarchar"
            | "varchar"
            | "char"
            | "nchar"
            | "text"
            | "ntext"
            | "citext"
    )
}

/// Returns `true` when an error represents a unique or primary-key constraint violation
/// across SQLite, PostgreSQL, MySQL, or SQL Server without matching NOT NULL / FK errors.
fn is_duplicate_key_error(err: &(dyn std::error::Error + 'static)) -> bool {
    let mut cur: Option<&(dyn std::error::Error + 'static)> = Some(err);
    while let Some(e) = cur {
        let msg = e.to_string().to_ascii_lowercase();
        if msg.contains("not null") || msg.contains("foreign key") || msg.contains("check constraint") {
            cur = e.source();
            continue;
        }
        if msg.contains("unique constraint failed")
            || msg.contains("primary key constraint failed")
            || msg.contains("is not unique")
            || msg.contains("duplicate key value violates unique constraint")
            || msg.contains("violation of primary key constraint")
            || msg.contains("violation of unique key constraint")
            || msg.contains("cannot insert duplicate key")
            || msg.contains("duplicate entry")
            || msg.contains("23505")
            || msg.contains("2067")
            || msg.contains("1555")
            || msg.contains("1062")
            || msg.contains("2627")
            || msg.contains("2601")
        {
            return true;
        }
        cur = e.source();
    }
    false
}

fn resolve_id_field_meta(model: &str) -> Option<(String, String)> {
    let fields = get_fields_for_model(model)?;
    match fields {
        Value::Object(map) => {
            for (name, def) in &map {
                if def.get("isId").and_then(|v| v.as_bool()).unwrap_or(false) {
                    return Some((name.clone(), extract_declared_type(&def)));
                }
            }
            if let Some(def) = map.get("id") {
                return Some(("id".to_string(), extract_declared_type(def)));
            }
            for (name, def) in &map {
                if name.eq_ignore_ascii_case("id") {
                    return Some((name.clone(), extract_declared_type(def)));
                }
            }
            for (name, def) in &map {
                if name.ends_with("_id") || name.ends_with("Id") {
                    return Some((name.clone(), extract_declared_type(def)));
                }
            }
            None
        }
        Value::Array(items) => {
            for item in &items {
                if let Some(name) = item.get("name").and_then(|v| v.as_str()) {
                    if item.get("isId").and_then(|v| v.as_bool()).unwrap_or(false) {
                        return Some((name.to_string(), extract_declared_type(item)));
                    }
                }
            }
            for item in &items {
                if let Some(name) = item.get("name").and_then(|v| v.as_str()) {
                    if name == "id" {
                        return Some((name.to_string(), extract_declared_type(item)));
                    }
                }
            }
            for item in &items {
                if let Some(name) = item.get("name").and_then(|v| v.as_str()) {
                    if name.eq_ignore_ascii_case("id") {
                        return Some((name.to_string(), extract_declared_type(item)));
                    }
                }
            }
            for item in &items {
                if let Some(name) = item.get("name").and_then(|v| v.as_str()) {
                    if name.ends_with("_id") || name.ends_with("Id") {
                        return Some((name.to_string(), extract_declared_type(item)));
                    }
                }
            }
            None
        }
        _ => None,
    }
}

/// Fills in a string primary key with a generated UUID when the caller omitted
/// it and the schema declares that column as a string.
fn apply_generated_primary_key(model: &str, data: &mut RowMap) {
    let Some((id_name, declared)) = resolve_id_field_meta(model) else {
        return;
    };
    let missing = data
        .get(&id_name)
        .map_or(true, |v| v.is_null() || v.as_str() == Some(""));
    if missing && is_string_declared_type(&declared) {
        data.insert(id_name, Value::String(generate_uuid()));
    }
}

/// Result alias for adapter operations.
pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

// ─── Args types (ORM-standard structured args) ───────────────────────────────

/// Configures `find_many` / `find_first` / `find_unique`.
#[derive(Debug, Default, Clone)]
pub struct FindManyArgs {
    /// ORM-style where object, e.g. `{"name": {"contains": "Jo"}}`.
    pub r#where: Option<Value>,
    pub order_by: Option<Value>,
    pub skip: i64,
    pub take: i64,
    /// `Vec<String>` of column names, or an object of column -> bool.
    pub select: Option<Value>,
    /// Relation keys to eager-load.
    pub include: Option<Value>,
}

impl FindManyArgs {
    pub fn new() -> Self {
        Self::default()
    }

    /// Sets the where clause from any serializable value.
    pub fn where_value(mut self, value: Value) -> Self {
        self.r#where = Some(value);
        self
    }
}

/// Configures `count`.
#[derive(Debug, Default, Clone)]
pub struct CountArgs {
    pub r#where: Option<Value>,
}

/// Configures single-row `delete` with optional `include`/`select` projections.
#[derive(Debug, Default, Clone)]
pub struct DeleteArgs {
    pub r#where: Option<Value>,
    pub include: Option<Value>,
    pub select: Option<Value>,
}

/// Configures `delete_many`.
#[derive(Debug, Default, Clone)]
pub struct DeleteManyArgs {
    pub r#where: Option<Value>,
}

/// Configures `create`.
#[derive(Debug, Default, Clone)]
pub struct CreateArgs {
    pub data: RowMap,
}

/// Configures `create_many`.
#[derive(Debug, Default, Clone)]
pub struct CreateManyArgs {
    pub data: Vec<RowMap>,
}

/// Configures `update`.
#[derive(Debug, Default, Clone)]
pub struct UpdateArgs {
    pub r#where: Option<Value>,
    /// Supports `{ "field": { "set"|"increment"|"decrement"|"multiply"|"divide": v } }`.
    pub data: Value,
}

/// Configures `update_many`.
#[derive(Debug, Default, Clone)]
pub struct UpdateManyArgs {
    pub r#where: Option<Value>,
    pub data: Value,
}

/// Configures `upsert`.
#[derive(Debug, Default, Clone)]
pub struct UpsertArgs {
    pub r#where: Option<Value>,
    pub create: RowMap,
    pub update: Value,
}

/// Configures `aggregate`.
#[derive(Debug, Default, Clone)]
pub struct AggregateArgs {
    pub r#where: Option<Value>,
    pub count: Option<Value>,
    pub sum: Option<Value>,
    pub avg: Option<Value>,
    pub min: Option<Value>,
    pub max: Option<Value>,
}

/// Configures `group_by`.
#[derive(Debug, Default, Clone)]
pub struct GroupByArgs {
    /// Column name or list of column names.
    pub by: Option<Value>,
    pub r#where: Option<Value>,
    pub having: Option<Value>,
    pub order_by: Option<Value>,
    pub skip: i64,
    pub take: i64,
    pub count: Option<Value>,
    pub sum: Option<Value>,
    pub avg: Option<Value>,
    pub min: Option<Value>,
    pub max: Option<Value>,
}

/// Configures `vector_search`.
#[derive(Debug, Default, Clone)]
pub struct VectorSearchArgs {
    pub vector: Vec<f64>,
    pub take: i64,
    pub r#where: Option<Value>,
    pub vector_field: String,
    /// `cosine` (default), `euclidean` or `dot`.
    pub distance_metric: String,
}

/// Configures `vector_search_hybrid` for NBase BM25 text and hybrid search.
#[derive(Debug, Default, Clone)]
pub struct HybridVectorSearchArgs {
    pub vector: Option<Vec<f64>>,
    pub text: Option<String>,
    pub take: i64,
    pub r#where: Option<Value>,
    pub vector_field: String,
    /// `cosine` (default), `euclidean` or `dot`.
    pub distance_metric: String,
    pub collection: Option<String>,
    pub namespace: Option<String>,
    pub alpha: Option<f64>,
    pub rrf_k: Option<usize>,
    pub rerank: Option<bool>,
    pub include_text: Option<bool>,
}

/// Configures `index_vectors`.
#[derive(Debug, Default, Clone)]
pub struct IndexVectorsArgs {
    pub r#where: Option<Value>,
    pub take: i64,
    pub vector_field: String,
    pub collection: Option<String>,
    pub namespace: Option<String>,
    pub batch_size: usize,
}

// ─── An5Adapter ─────────────────────────────────────────────────────────────

/// Manages runtime database execution.
#[derive(Clone)]
pub struct An5Adapter {
    pool: Option<AnyPool>,
    dialect: Dialect,
    connection_string: String,
    /// SQLite only: pins one of `sqlite-vec`, `udf`, `sql` or `memory` instead of
    /// probing for the fastest strategy available. Empty probes.
    pub vector_strategy: Option<String>,
    vector_store: Option<Arc<dyn VectorStoreProvider>>,
    vector_store_only: bool,
}

impl An5Adapter {
    /// Build an adapter from a connection string using the registered driver.
    ///
    /// Detects external vector database URIs (`nbase://`, `qdrant://`,
    /// `chroma://`, `pinecone://`, `weaviate://`, `milvus://`) and configures
    /// vector-only mode automatically. Otherwise normalizes PostgreSQL/MySQL
    /// URIs and ADO-style strings before connecting.
    pub async fn connect(connection_string: &str) -> Result<Self> {
        if is_vector_connection_string(connection_string) {
            return Self::connect_vector(connection_string);
        }
        let normalized = normalize_connection_string(connection_string);
        let dialect = Dialect::detect(&normalized);
        let pool = AnyPool::connect(&normalized).await?;
        Ok(Self {
            dialect,
            pool: Some(pool),
            connection_string: normalized,
            vector_strategy: None,
            vector_store: None,
            vector_store_only: false,
        })
    }

    /// Build a vector-only adapter from an external vector DB connection string.
    pub fn connect_vector(connection_string: &str) -> Result<Self> {
        let store = HttpVectorClient::from_connection_string(connection_string)
            .map_err(|e| -> Box<dyn std::error::Error + Send + Sync> { e.into() })?;
        Ok(Self::from_vector_store(Arc::new(store), connection_string))
    }

    /// Build a vector-only adapter from any [`VectorStoreProvider`] implementation.
    pub fn from_vector_store(store: Arc<dyn VectorStoreProvider>, connection_string: &str) -> Self {
        Self {
            pool: None,
            dialect: Dialect::Sqlite,
            connection_string: connection_string.to_string(),
            vector_strategy: None,
            vector_store: Some(store),
            vector_store_only: true,
        }
    }

    /// Build an adapter from an existing pool, detecting the dialect from
    /// `connection_string`.
    pub fn from_pool(pool: AnyPool, connection_string: &str) -> Self {
        Self {
            dialect: Dialect::detect(connection_string),
            pool: Some(pool),
            connection_string: connection_string.to_string(),
            vector_strategy: None,
            vector_store: None,
            vector_store_only: false,
        }
    }

    /// Attaches an external vector store provider for sidecar indexing and search.
    pub fn set_vector_store(&mut self, store: Arc<dyn VectorStoreProvider>) {
        self.vector_store = Some(store);
    }

    /// Builder variant of [`Self::set_vector_store`].
    pub fn with_vector_store(mut self, store: Arc<dyn VectorStoreProvider>) -> Self {
        self.vector_store = Some(store);
        self
    }

    /// Returns the attached external vector store, if any.
    pub fn vector_store(&self) -> Option<&Arc<dyn VectorStoreProvider>> {
        self.vector_store.as_ref()
    }

    /// True when the adapter was initialized with a vector-only connection string.
    pub fn is_vector_store_only(&self) -> bool {
        self.vector_store_only
    }

    /// True when a relational SQL pool is available for SQL queries.
    pub fn has_relational_engine(&self) -> bool {
        !self.vector_store_only && self.pool.is_some()
    }

    /// Checks health of the attached external vector store.
    pub async fn vector_health(&self) -> Result<Value> {
        let Some(ref store) = self.vector_store else {
            return Ok(serde_json::json!({
                "ok": false,
                "error": "no vector store configured",
            }));
        };
        Ok(store.health()?)
    }

    /// Discovers collections or namespaces across the attached external vector store,
    /// falling back to its configured collection/namespace when empty.
    pub async fn list_vector_collections(&self) -> Result<Vec<String>> {
        let Some(ref store) = self.vector_store else {
            return Ok(Vec::new());
        };
        let names = store.list_vector_collections()?;
        if !names.is_empty() {
            return Ok(names);
        }
        Ok(store
            .configured_collection()
            .map(|c| vec![c.to_string()])
            .unwrap_or_default())
    }

    fn require_pool(&self) -> Result<&AnyPool> {
        if self.vector_store_only {
            return Err("adapter is configured in vector-only mode and has no relational database connection".into());
        }
        self.pool
            .as_ref()
            .ok_or_else(|| "adapter is configured in vector-only mode and has no relational database connection".into())
    }

    /// Verify the connection is alive.
    pub async fn connect_check(&self) -> Result<()> {
        if self.vector_store_only || self.pool.is_none() {
            let store = self
                .vector_store
                .as_ref()
                .ok_or("no vector store or relational database configured")?;
            store.health()?;
            return Ok(());
        }
        let pool = self.require_pool()?;
        sqlx::query("SELECT 1").execute(pool).await?;
        Ok(())
    }

    /// Close the pool.
    pub async fn disconnect(&self) -> Result<()> {
        if let Some(ref pool) = self.pool {
            pool.close().await;
        }
        Ok(())
    }

    /// The detected dialect.
    pub fn dialect(&self) -> Dialect {
        self.dialect
    }

    /// The connection string this adapter was built with.
    pub fn connection_string(&self) -> &str {
        &self.connection_string
    }

    /// Underlying pool, if a relational database is configured.
    pub fn pool(&self) -> Option<&AnyPool> {
        self.pool.as_ref()
    }

    /// Register the metadata emitted by the generated client.
    pub fn set_metadata(&self, meta: AdapterMetadata) {
        set_adapter_metadata(meta);
    }

    /// Table-scoped CRUD client.
    pub fn table(&self, name: &str) -> TableClient {
        let resolved = resolve_table(name);
        TableClient {
            adapter: self.clone(),
            table_name: name.to_string(),
            physical_table: resolved,
        }
    }

    /// Point a model alias at a different physical table.
    ///
    /// Schema-less engines (SQLite) have no `[dbo]` prefix, so the generated
    /// mapping needs a per-model override.
    pub fn add_table_override(&self, model: &str, table: &str) {
        crate::base::add_table_override(model, table);
    }

    /// Read-only view client.
    pub fn view(&self, name: &str) -> ViewClient {
        ViewClient {
            table: self.table(name),
        }
    }

    /// Execute a SELECT and return rows as JSON maps.
    pub async fn query_raw(&self, sql: &str, args: &[Value]) -> Result<Vec<RowMap>> {
        let pool = self.require_pool()?;
        let mut q = sqlx::query(sql);
        for a in args {
            q = bind_value(q, a);
        }
        let rows = q.fetch_all(pool).await?;
        rows_to_maps(&rows)
    }

    /// What this SQLite connection can do for vector search, probed with cheap
    /// `SELECT`s.
    ///
    /// `sqlx` connects through a pooled `AnyPool` and exposes no way to register a
    /// SQL function or load an extension, so a stock adapter normally reports only
    /// JSON1. That is enough to rank with `json_each`; the sqlite-vec and UDF
    /// strategies need a driver built for them.
    pub async fn sqlite_capabilities(&self) -> HashMap<&'static str, bool> {
        let mut capabilities = HashMap::from([
            ("vec", self.probe("SELECT vec_version()").await),
            ("udf", self.probe("SELECT an5_vec_cosine(zeroblob(4), zeroblob(4))").await),
            ("json1", self.probe("SELECT json_valid('[1]')").await),
        ]);
        // The keys are static strings, so the map can be handed out directly.
        capabilities.shrink_to_fit();
        capabilities
    }

    /// A vector column's declared DDL type, which is what decides whether the
    /// `json_each` strategy can reach the rows in it.
    pub async fn sqlite_column_type(&self, table: &str, column: &str) -> Option<String> {
        let rows = self
            .query_raw(
                "SELECT type FROM pragma_table_info(?) WHERE name = ?",
                &[Value::from(table), Value::from(column)],
            )
            .await
            .ok()?;
        rows.first()
            .and_then(|row| row.get("type"))
            .and_then(Value::as_str)
            .map(str::to_string)
    }

    /// True when a probe statement ran, whatever it returned.
    async fn probe(&self, sql: &str) -> bool {
        self.query_raw(sql, &[]).await.is_ok()
    }

    /// Execute a non-SELECT statement and return the affected row count.
    pub async fn execute_raw(&self, sql: &str, args: &[Value]) -> Result<u64> {
        let pool = self.require_pool()?;
        let mut q = sqlx::query(sql);
        for a in args {
            q = bind_value(q, a);
        }
        Ok(q.execute(pool).await?.rows_affected())
    }

    /// Execute an INSERT statement and return the database-generated insert id if the driver reports one.
    async fn execute_insert(&self, sql: &str, args: &[Value]) -> Result<Option<i64>> {
        let pool = self.require_pool()?;
        let mut q = sqlx::query(sql);
        for a in args {
            q = bind_value(q, a);
        }
        Ok(q.execute(pool).await?.last_insert_id())
    }

    /// Run `f` inside a transaction, committing on success and rolling back on
    /// error.
    ///
    /// The closure receives a pooled connection that is already inside an
    /// explicit transaction, which keeps the signature free of lifetime
    /// gymnastics around `sqlx::Transaction`.
    pub async fn transaction<T, F>(&self, f: F) -> Result<T>
    where
        for<'c> F: FnOnce(
            &'c mut AnyConnection,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<T>> + Send + 'c>>,
    {
        let pool = self.require_pool()?;
        let mut conn = pool.acquire().await?;
        sqlx::raw_sql("BEGIN").execute(&mut *conn).await?;
        match f(&mut conn).await {
            Ok(v) => {
                sqlx::raw_sql("COMMIT").execute(&mut *conn).await?;
                Ok(v)
            }
            Err(e) => {
                let _ = sqlx::raw_sql("ROLLBACK").execute(&mut *conn).await;
                Err(e)
            }
        }
    }
}

fn bind_value<'q>(
    q: sqlx::query::Query<'q, Any, AnyArguments<'q>>,
    v: &Value,
) -> sqlx::query::Query<'q, Any, AnyArguments<'q>> {
    match v {
        Value::Null => q.bind(None::<String>),
        Value::Bool(b) => q.bind(*b),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                q.bind(i)
            } else if let Some(f) = n.as_f64() {
                q.bind(f)
            } else {
                q.bind(n.to_string())
            }
        }
        Value::String(s) => q.bind(s.clone()),
        // A vector is bound as the float32 BLOB a `VECTOR(n)` column stores; any
        // other structure has no SQLite representation.
        Value::Object(_) if blob_bytes(v).is_some() => q.bind(blob_bytes(v)),
        other => q.bind(other.to_string()),
    }
}

/// Decodes one column of an `Any` row into a JSON value.
///
/// The `Any` driver hands back a runtime-typed value and keeps its `AnyValueKind`
/// enum crate-private, so each column is probed against the supported Rust types
/// in order instead of switching on a discriminant.
fn column_to_value(row: &sqlx::any::AnyRow, idx: usize) -> Result<Value> {
    macro_rules! probe {
        ($t:ty, $wrap:expr) => {
            if let Ok(v) = row.try_get::<$t, _>(idx) {
                return Ok($wrap(v));
            }
        };
    }

    // bool before the numeric types, and integers before floats, so a bool
    // column never decodes as 0/1 and an int column keeps integer precision.
    probe!(bool, Value::from);
    probe!(i64, Value::from);
    probe!(f64, Value::from);
    probe!(String, Value::String);
    probe!(Vec<u8>, |b: Vec<u8>| bytes_to_value(&b));

    // An undecodable column (driver-specific type) becomes null rather than
    // failing the whole query.
    Ok(Value::Null)
}

/// The member name marking a value as raw bytes rather than text.
const BLOB_KEY: &str = "__an5Blob";

/// Prefix kept for rows written before the marker object, so they still read back.
const BLOB_PREFIX: &str = "\u{0}an5:blob:";

/// Carries bytes through the JSON row model.
///
/// SQLite has no vector type, so a `VECTOR(n)` column is a BLOB of float32 values,
/// and the row model is a JSON object with no byte type. A value from `blob_value`
/// is bound and read as raw bytes; text columns stay plain strings.
pub fn blob_value(bytes: &[u8]) -> Value {
    let mut map = RowMap::new();
    let mut hex = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        hex.push_str(&format!("{:02x}", byte));
    }
    map.insert(BLOB_KEY.to_string(), Value::String(hex));
    Value::Object(map)
}

/// Recovers the bytes behind a value from [`blob_value`].
pub fn blob_bytes(value: &Value) -> Option<Vec<u8>> {
    let hex = match value {
        Value::Object(map) => map.get(BLOB_KEY)?.as_str()?.to_string(),
        Value::String(text) => text.strip_prefix(BLOB_PREFIX)?.to_string(),
        _ => return None,
    };
    if hex.len() % 2 != 0 {
        return None;
    }
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).ok())
        .collect()
}

/// A text BLOB stays text; anything binary becomes a [`blob_value`].
fn bytes_to_value(bytes: &[u8]) -> Value {
    blob_value(bytes)
}

fn rows_to_maps(rows: &[sqlx::any::AnyRow]) -> Result<Vec<RowMap>> {
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let mut map = RowMap::new();
        for (idx, column) in row.columns.iter().enumerate() {
            map.insert(column.name.to_string(), column_to_value(row, idx)?);
        }
        out.push(map);
    }
    Ok(out)
}

// ─── TableClient ────────────────────────────────────────────────────────────

/// Table-scoped CRUD operations.
#[derive(Clone)]
pub struct TableClient {
    adapter: An5Adapter,
    /// Model name as written by the caller (`User`, `user`, `users`, ...).
    table_name: String,
    /// Resolved physical table, e.g. `[dbo].[Users]`.
    physical_table: String,
}

impl TableClient {
    /// The model name this client was opened with.
    pub fn model_name(&self) -> &str {
        &self.table_name
    }

    /// The resolved physical table name.
    pub fn table_name(&self) -> &str {
        &self.physical_table
    }

    fn quoted_table(&self) -> String {
        self.adapter.dialect.quote_table(&self.physical_table)
    }

    fn nolock(&self) -> &'static str {
        self.adapter.dialect.nolock()
    }

    fn ph(&self, n: usize) -> String {
        self.adapter.dialect.placeholder(n)
    }

    fn build_where(&self, where_value: &Option<Value>) -> Result<Where> {
        self.build_where_with_offset(where_value, 0)
    }

    fn build_where_with_offset(&self, where_value: &Option<Value>, offset: usize) -> Result<Where> {
        match where_value {
            Some(v) => try_build_where_with_model(
                v,
                &self.table_name,
                self.adapter.dialect,
                &|n| self.ph(n + offset),
            )
            .map_err(|e| e.into()),
            None => Ok(Where::default()),
        }
    }

    /// Fetch rows matching the structured args.
    pub async fn find_many(&self, args: &FindManyArgs) -> Result<Vec<RowMap>> {
        if args.take < 0 {
            return Err(format!("take cannot be negative: {}", args.take).into());
        }
        if args.skip < 0 {
            return Err(format!("skip cannot be negative: {}", args.skip).into());
        }
        let w = self.build_where(&args.r#where)?;
        let order = args
            .order_by
            .as_ref()
            .map(|o| build_order_by(o, self.adapter.dialect))
            .unwrap_or_default();

        let (cols, has_rel_select) = selected_fields(&self.table_name, args.select.as_ref());
        let explicit_select = !cols.is_empty() && !has_rel_select && args.include.is_none();
        let d = self.adapter.dialect;
        let cols = build_select_projection(&self.table_name, d, &cols, !explicit_select);

        let mut sql;
        match (args.take > 0, args.skip > 0) {
            (true, false) if d.supports_limit_offset() => {
                sql = format!("SELECT {} FROM {}", cols, self.quoted_table());
                push_clauses(&mut sql, &w, &order, self.nolock());
                sql.push_str(&format!(" LIMIT {}", args.take));
            }
            (true, false) => {
                sql = format!(
                    "SELECT TOP ({}) {} FROM {}{}",
                    args.take,
                    cols,
                    self.quoted_table(),
                    self.nolock()
                );
                push_clauses(&mut sql, &w, &order, "");
            }
            (_, true) if d.supports_limit_offset() => {
                sql = format!("SELECT {} FROM {}", cols, self.quoted_table());
                push_clauses(&mut sql, &w, &order, "");
                if args.take > 0 {
                    sql.push_str(&format!(" LIMIT {}", args.take));
                } else {
                    sql.push_str(skip_only_limit_clause(d));
                }
                sql.push_str(&format!(" OFFSET {}", args.skip));
            }
            (_, true) => {
                sql = format!("SELECT {} FROM {}{}", cols, self.quoted_table(), self.nolock());
                push_clauses(&mut sql, &w, &order, "");
                if order.is_empty() {
                    sql.push_str(" ORDER BY (SELECT NULL)");
                }
                sql.push_str(&format!(" OFFSET {} ROWS", args.skip));
                if args.take > 0 {
                    sql.push_str(&format!(" FETCH NEXT {} ROWS ONLY", args.take));
                }
            }
            _ => {
                sql = format!("SELECT {} FROM {}{}", cols, self.quoted_table(), self.nolock());
                push_clauses(&mut sql, &w, &order, "");
            }
        }

        let mut rows = self.adapter.query_raw(&sql, &w.args).await?;
        if d == Dialect::Mysql {
            normalize_mysql_rows(&self.table_name, &mut rows);
        }

        self.finalize_rows(rows, args.include.as_ref(), args.select.as_ref(), has_rel_select)
            .await
    }

    async fn finalize_rows(
        &self,
        mut rows: Vec<RowMap>,
        include: Option<&Value>,
        select: Option<&Value>,
        has_rel_select: bool,
    ) -> Result<Vec<RowMap>> {
        if let Some(sel) = select {
            let need_rel = has_rel_select || selected_fields(&self.table_name, Some(sel)).1;
            if need_rel {
                self.resolve_select_relations(&mut rows, sel).await?;
            }
        }
        if let Some(inc) = include {
            self.resolve_includes(&mut rows, inc).await?;
        }
        if let Some(sel) = select {
            for row in rows.iter_mut() {
                project_fields(row, sel, include);
            }
        }
        Ok(self.decode_vector_rows(rows))
    }

    /// First row matching the args, or `None`.
    pub async fn find_first(&self, args: &FindManyArgs) -> Result<Option<RowMap>> {
        let mut copied = args.clone();
        copied.take = 1;
        Ok(self.find_many(&copied).await?.into_iter().next())
    }

    /// Single row matching unique criteria.
    pub async fn find_unique(&self, args: &FindManyArgs) -> Result<Option<RowMap>> {
        self.find_first(args).await
    }

    /// Total number of matching rows.
    pub async fn count(&self, args: &CountArgs) -> Result<i64> {
        let w = self.build_where(&args.r#where)?;
        let mut sql = format!(
            "SELECT COUNT(*) AS cnt FROM {}{}",
            self.quoted_table(),
            self.nolock()
        );
        if !w.is_empty() {
            sql.push_str(&format!(" WHERE {}", w.clause));
        }
        let rows = self.adapter.query_raw(&sql, &w.args).await?;
        Ok(rows
            .first()
            .and_then(|r| r.get("cnt"))
            .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)))
            .unwrap_or(0))
    }

    /// Insert one row and return it.
    /// Insert a single row and return the persisted record.
    ///
    /// Uses the dialect's returning mechanism (`OUTPUT INSERTED.*` on SQL Server,
    /// `RETURNING *` on PostgreSQL/SQLite, `last_insert_id()` on MySQL) so
    /// database-generated columns such as auto-increment primary keys and
    /// column defaults come back populated even when two rows share identical
    /// non-key values or `data` is empty.
    pub async fn create(&self, data: &RowMap) -> Result<RowMap> {
        let mut data = data.clone();
        apply_generated_primary_key(&self.table_name, &mut data);
        let id_field_name = resolve_id_field_meta(&self.table_name).map(|(name, _)| name);
        let data = &self.encode_vector_fields(&data);
        let (scalars, _relations) = split_relation_writes(&self.table_name, data);

        let mut cols: Vec<String> = Vec::new();
        let mut placeholders: Vec<String> = Vec::new();
        let mut args: Vec<Value> = Vec::new();
        for (k, v) in &scalars {
            if id_field_name.as_deref() == Some(k.as_str()) && v.is_null() {
                continue;
            }
            cols.push(self.adapter.dialect.quote_identifier(k));
            placeholders.push(self.ph(args.len() + 1));
            args.push(v.clone());
        }

        let has_explicit_or_generated_id = id_field_name
            .as_deref()
            .and_then(|k| scalars.get(k))
            .is_some_and(|v| !v.is_null());

        let base_insert_sql = if !cols.is_empty() {
            format!(
                "INSERT INTO {} ({}) VALUES ({})",
                self.quoted_table(),
                cols.join(", "),
                placeholders.join(", ")
            )
        } else if self.adapter.dialect == Dialect::Mysql {
            format!("INSERT INTO {} () VALUES ()", self.quoted_table())
        } else {
            format!("INSERT INTO {} DEFAULT VALUES", self.quoted_table())
        };

        if has_explicit_or_generated_id {
            self.adapter.execute_raw(&base_insert_sql, &args).await?;
            if let Some(pk_where) = primary_key_filter(&self.table_name, &scalars) {
                if let Ok(Some(row)) = self
                    .find_first(&FindManyArgs {
                        r#where: Some(pk_where),
                        take: 1,
                        ..Default::default()
                    })
                    .await
                {
                    return Ok(row);
                }
            }
            return Ok(scalars);
        }

        let mut created: Option<RowMap> = None;
        match self.adapter.dialect {
            Dialect::Postgres | Dialect::Sqlite => {
                let sql = format!("{base_insert_sql} RETURNING *");
                match self.adapter.query_raw(&sql, &args).await {
                    Ok(rows) if !rows.is_empty() => {
                        created = Some(
                            self.decode_vector_rows(vec![rows.into_iter().next().unwrap()])
                                .remove(0),
                        );
                    }
                    Ok(_) => {}
                    Err(err) => {
                        let msg = err.to_string().to_ascii_lowercase();
                        if !msg.contains("returning") {
                            return Err(err);
                        }
                        self.adapter.execute_raw(&base_insert_sql, &args).await?;
                    }
                }
            }
            Dialect::Mssql => {
                let mssql_sql = if !cols.is_empty() {
                    format!(
                        "INSERT INTO {} ({}) OUTPUT INSERTED.* VALUES ({})",
                        self.quoted_table(),
                        cols.join(", "),
                        placeholders.join(", ")
                    )
                } else {
                    format!("INSERT INTO {} OUTPUT INSERTED.* DEFAULT VALUES", self.quoted_table())
                };
                match self.adapter.query_raw(&mssql_sql, &args).await {
                    Ok(rows) if !rows.is_empty() => {
                        created = Some(rows.into_iter().next().unwrap());
                    }
                    Ok(_) => {}
                    Err(err) => {
                        let msg = err.to_string().to_ascii_lowercase();
                        if !msg.contains("output clause without an into clause") {
                            return Err(err);
                        }
                        self.adapter.execute_raw(&base_insert_sql, &args).await?;
                    }
                }
            }
            Dialect::Mysql => {
                if let Some(last_id) = self.adapter.execute_insert(&base_insert_sql, &args).await? {
                    if last_id != 0 {
                        if let Some(id_col) = id_field_name.as_deref() {
                            created = self
                                .find_first(&FindManyArgs {
                                    r#where: Some(serde_json::json!({ id_col: last_id })),
                                    take: 1,
                                    ..Default::default()
                                })
                                .await?;
                        }
                    }
                }
            }
        }

        if let Some(row) = created {
            return Ok(row);
        }

        let mut fallback_where = Map::new();
        for (k, v) in &scalars {
            if v.is_null() || v.is_object() {
                continue;
            }
            fallback_where.insert(k.clone(), v.clone());
        }
        let order_by = id_field_name
            .as_deref()
            .map(|id_col| serde_json::json!({ id_col: "desc" }));
        if let Some(row) = self
            .find_first(&FindManyArgs {
                r#where: if fallback_where.is_empty() {
                    None
                } else {
                    Some(Value::Object(fallback_where))
                },
                order_by,
                take: 1,
                ..Default::default()
            })
            .await?
        {
            return Ok(row);
        }
        Ok(scalars)
    }

    /// Insert one row and apply optional `include`/`select` projections.
    pub async fn create_with_projections(
        &self,
        data: &RowMap,
        include: Option<&Value>,
        select: Option<&Value>,
    ) -> Result<RowMap> {
        let created = self.create(data).await?;
        if include.is_none() && select.is_none() {
            return Ok(created);
        }
        Ok(self
            .finalize_rows(vec![created], include, select, false)
            .await?
            .into_iter()
            .next()
            .unwrap_or_default())
    }

    /// Insert many rows, returning the number inserted.
    pub async fn create_many(&self, data: &[RowMap]) -> Result<u64> {
        let mut count = 0;
        for row in data {
            self.create(row).await?;
            count += 1;
        }
        Ok(count)
    }

    /// Insert many rows, skipping only duplicate-key / unique-constraint errors.
    pub async fn create_many_skip_duplicates(&self, data: &[RowMap]) -> Result<u64> {
        let mut count = 0;
        for row in data {
            match self.create(row).await {
                Ok(_) => count += 1,
                Err(err) if is_duplicate_key_error(err.as_ref()) => {}
                Err(err) => return Err(err),
            }
        }
        Ok(count)
    }

    fn build_update_sql(&self, args: &UpdateArgs) -> Result<(String, Vec<Value>)> {
        let (sets, mut bind) =
            build_set_clause(self.adapter.dialect, &args.data, &|n| self.ph(n))?;
        if sets.is_empty() {
            return Ok((String::new(), Vec::new()));
        }
        let w = self.build_where_with_offset(&args.r#where, bind.len())?;
        let mut sql = format!("UPDATE {} SET {}", self.quoted_table(), sets);
        if !w.is_empty() {
            sql.push_str(&format!(" WHERE {}", w.clause));
        }
        bind.extend(w.args);
        Ok((sql, bind))
    }

    /// Update rows matching `where` with `data`.
    pub async fn update(&self, args: &UpdateArgs) -> Result<u64> {
        let (sql, bind) = self.build_update_sql(args)?;
        if sql.is_empty() {
            return Ok(0);
        }
        self.adapter.execute_raw(&sql, &bind).await
    }

    /// Alias of `update` kept for API parity with the other adapters.
    pub async fn update_many(&self, args: &UpdateManyArgs) -> Result<u64> {
        self.update(&UpdateArgs {
            r#where: args.r#where.clone(),
            data: args.data.clone(),
        })
        .await
    }

    /// Delete a single matching row with optional `include`/`select` projections.
    ///
    /// Rejects missing or empty `where` filters so a single-row delete never wipes a table.
    pub async fn delete(&self, args: &DeleteArgs) -> Result<Option<RowMap>> {
        let w = self.build_where(&args.r#where)?;
        if w.is_empty() || w.clause.trim().is_empty() {
            return Err("delete requires a non-empty where filter".into());
        }
        let existing = self
            .find_first(&FindManyArgs {
                r#where: args.r#where.clone(),
                include: args.include.clone(),
                select: args.select.clone(),
                take: 1,
                ..Default::default()
            })
            .await?;
        let Some(row) = existing else {
            return Ok(None);
        };
        let sql = format!("DELETE FROM {} WHERE {}", self.quoted_table(), w.clause);
        let affected = self.adapter.execute_raw(&sql, &w.args).await?;
        Ok(if affected > 0 { Some(row) } else { None })
    }

    /// Delete rows matching `where`.
    pub async fn delete_many(&self, args: &DeleteManyArgs) -> Result<u64> {
        let w = self.build_where(&args.r#where)?;
        let mut sql = format!("DELETE FROM {}", self.quoted_table());
        if !w.is_empty() {
            sql.push_str(&format!(" WHERE {}", w.clause));
        }
        self.adapter.execute_raw(&sql, &w.args).await
    }

    /// Update when a match exists, otherwise insert.
    pub async fn upsert(&self, args: &UpsertArgs) -> Result<RowMap> {
        self.upsert_with_projections(args, None, None).await
    }

    /// Update when a match exists, otherwise insert, and apply `include`/`select` projections.
    pub async fn upsert_with_projections(
        &self,
        args: &UpsertArgs,
        include: Option<&Value>,
        select: Option<&Value>,
    ) -> Result<RowMap> {
        let existing = self
            .find_first(&FindManyArgs {
                r#where: args.r#where.clone(),
                take: 1,
                ..Default::default()
            })
            .await?;
        if let Some(prev) = existing {
            self.update(&UpdateArgs {
                r#where: args.r#where.clone(),
                data: args.update.clone(),
            })
            .await?;
            if let Some(refetched) = self
                .find_first(&FindManyArgs {
                    r#where: args.r#where.clone(),
                    include: include.cloned(),
                    select: select.cloned(),
                    take: 1,
                    ..Default::default()
                })
                .await?
            {
                return Ok(refetched);
            }
            if let Some(id_val) = prev.get("id").filter(|v| !v.is_null()).cloned() {
                if let Some(refetched_by_id) = self
                    .find_first(&FindManyArgs {
                        r#where: Some(serde_json::json!({ "id": id_val })),
                        include: include.cloned(),
                        select: select.cloned(),
                        take: 1,
                        ..Default::default()
                    })
                    .await?
                {
                    return Ok(refetched_by_id);
                }
            }
            Ok(prev)
        } else {
            self.create_with_projections(&args.create, include, select).await
        }
    }

    fn build_having(
        &self,
        having_value: &Option<Value>,
        by_fields: &[String],
        offset: usize,
    ) -> Result<Where> {
        match having_value {
            Some(v) => try_build_having_with_model(
                v,
                by_fields,
                &self.table_name,
                self.adapter.dialect,
                &|n| self.ph(n + offset),
            )
            .map_err(|e| e.into()),
            None => Ok(Where::default()),
        }
    }

    /// Aggregations over matching rows.
    pub async fn aggregate(&self, args: &AggregateArgs) -> Result<RowMap> {
        let w = self.build_where(&args.r#where)?;
        let d = self.adapter.dialect;
        let mut select = format!("COUNT(*) AS {}", d.quote_identifier("_count"));
        for name in selected_aggregate_fields(&args.count) {
            if name != "_all" {
                select.push_str(&format!(
                    ", COUNT({}) AS {}",
                    d.quote_identifier(&name),
                    d.quote_identifier(&format!("_count_{}", name))
                ));
            }
        }
        for (agg, values) in [
            ("SUM", &args.sum),
            ("AVG", &args.avg),
            ("MIN", &args.min),
            ("MAX", &args.max),
        ] {
            for name in selected_aggregate_fields(values) {
                let agg_expr = format_aggregate_expr(d, agg, &name);
                select.push_str(&format!(
                    ", {} AS {}",
                    agg_expr,
                    d.quote_identifier(&format!("_{}_{}", agg.to_lowercase(), name))
                ));
            }
        }

        let mut sql = format!(
            "SELECT {} FROM {}{}",
            select,
            self.quoted_table(),
            self.nolock()
        );
        if !w.is_empty() {
            sql.push_str(&format!(" WHERE {}", w.clause));
        }
        let rows = self.adapter.query_raw(&sql, &w.args).await?;
        let mut row = rows.into_iter().next().unwrap_or_default();
        if d == Dialect::Mysql {
            let sum_fields = selected_aggregate_fields(&args.sum);
            normalize_mysql_sum_fields(&mut row, &sum_fields, "_sum_");
        }
        Ok(row)
    }

    /// Group rows by one or more columns.
    pub async fn group_by(&self, args: &GroupByArgs) -> Result<Vec<RowMap>> {
        let cols: Vec<String> = match &args.by {
            Some(Value::Array(items)) => items
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect(),
            Some(Value::String(s)) => vec![s.clone()],
            _ => Vec::new(),
        };
        if cols.is_empty() {
            return Err("group_by requires at least one column".into());
        }

        let d = self.adapter.dialect;
        let by_cols: Vec<String> = cols
            .iter()
            .map(|c| d.quote_identifier(c))
            .collect();
        let mut select: Vec<String> = cols
            .iter()
            .map(|c| format_select_expr(&self.table_name, d, c))
            .collect();
        select.push(format!("COUNT(*) AS {}", d.quote_identifier("_count")));
        for name in selected_aggregate_fields(&args.count) {
            if name != "_all" {
                select.push(format!(
                    "COUNT({}) AS {}",
                    d.quote_identifier(&name),
                    d.quote_identifier(&format!("_count_{}", name))
                ));
            }
        }
        for (agg, values) in [
            ("SUM", &args.sum),
            ("AVG", &args.avg),
            ("MIN", &args.min),
            ("MAX", &args.max),
        ] {
            for name in selected_aggregate_fields(values) {
                let agg_expr = format_aggregate_expr(d, agg, &name);
                select.push(format!(
                    "{} AS {}",
                    agg_expr,
                    d.quote_identifier(&format!("{}_{}", agg.to_lowercase(), name))
                ));
            }
        }

        let mut w = self.build_where(&args.r#where)?;
        let h = self.build_having(&args.having, &cols, w.args.len())?;
        let mut sql = format!(
            "SELECT {} FROM {}{}",
            select.join(", "),
            self.quoted_table(),
            self.nolock()
        );
        if !w.is_empty() {
            sql.push_str(&format!(" WHERE {}", w.clause));
        }
        sql.push_str(&format!(" GROUP BY {}", by_cols.join(", ")));
        if !h.is_empty() {
            sql.push_str(&format!(" HAVING {}", h.clause));
            w.args.extend(h.args);
        }

        let order = args
            .order_by
            .as_ref()
            .map(|ob| build_order_by(ob, self.adapter.dialect))
            .unwrap_or_default();
        if !order.is_empty() {
            sql.push(' ');
            sql.push_str(&order);
        } else if args.take > 0 || args.skip > 0 {
            sql.push_str(&format!(" ORDER BY {}", by_cols.join(", ")));
        }

        if args.take > 0 || args.skip > 0 {
            let skip = args.skip.max(0);
            let d = self.adapter.dialect;
            if d.supports_limit_offset() {
                if args.take > 0 {
                    sql.push_str(&format!(" LIMIT {}", args.take));
                } else if skip > 0 {
                    sql.push_str(skip_only_limit_clause(d));
                }
                if skip > 0 {
                    sql.push_str(&format!(" OFFSET {}", skip));
                }
            } else {
                sql.push_str(&format!(" OFFSET {} ROWS", skip));
                if args.take > 0 {
                    sql.push_str(&format!(" FETCH NEXT {} ROWS ONLY", args.take));
                }
            }
        }

        let mut rows = self.adapter.query_raw(&sql, &w.args).await?;
        if d == Dialect::Mysql {
            normalize_mysql_rows(&self.table_name, &mut rows);
        }
        if self.adapter.dialect == Dialect::Mysql {
            let sum_fields = selected_aggregate_fields(&args.sum);
            for row in &mut rows {
                normalize_mysql_sum_fields(row, &sum_fields, "sum_");
            }
            normalize_mysql_rows(&self.table_name, &mut rows);
        }
        Ok(rows)
    }

    /// The `VECTOR(n)` columns of this model, from the generated metadata.
    fn vector_fields(&self) -> Vec<String> {
        match get_fields_for_model(&self.table_name) {
            Some(Value::Object(fields)) => fields
                .iter()
                .filter(|(_, definition)| is_vector_field(definition))
                .map(|(name, _)| name.clone())
                .collect(),
            _ => Vec::new(),
        }
    }

    /// Encodes every `VECTOR(n)` value on its way into SQLite.
    ///
    /// The column holds a float32 BLOB, which is a third of the size of the JSON
    /// text it replaces. Values that already arrived as text or bytes are left
    /// alone, so rows written by an older version stay readable.
    fn encode_vector_fields(&self, data: &RowMap) -> RowMap {
        if self.adapter.dialect != Dialect::Sqlite {
            return data.clone();
        }
        let names = self.vector_fields();
        if names.is_empty() {
            return data.clone();
        }
        let mut out = data.clone();
        for name in names {
            if let Some(value) = out.get(&name) {
                if needs_vector_encoding(value) {
                    if let Some(values) = decode_vector(value) {
                        out.insert(name, blob_value(&encode_vector(&values)));
                    }
                }
            }
        }
        out
    }

    /// Decodes `VECTOR(n)` columns back into arrays of numbers after a read.
    fn decode_vector_rows(&self, rows: Vec<RowMap>) -> Vec<RowMap> {
        if self.adapter.dialect != Dialect::Sqlite || rows.is_empty() {
            return rows;
        }
        let names = self.vector_fields();
        if names.is_empty() {
            return rows;
        }
        let mut out = rows;
        for row in &mut out {
            for name in &names {
                if let Some(value) = row.get(name) {
                    if let Some(values) = decode_vector(value) {
                        row.insert(name.clone(), Value::from(values));
                    }
                }
            }
        }
        out
    }

    /// SQLite ranks a `VECTOR(n)` column inside the database.
    ///
    /// Returns `None` when the connection offers no strategy, so the caller falls
    /// back to scoring in Rust.
    async fn sqlite_vector_search(
        &self,
        args: &VectorSearchArgs,
        field: &str,
        metric: &str,
        take: i64,
        w: &Where,
    ) -> Result<Option<Vec<RowMap>>> {
        if args.vector.is_empty() {
            return Ok(Some(Vec::new()));
        }
        let metric = normalize_metric(metric);
        let column = self.adapter.dialect.quote_identifier(field);
        let table = self.quoted_table();

        let capabilities = self.adapter.sqlite_capabilities().await;
        let declared = self
            .adapter
            .sqlite_column_type(&self.physical_table, field)
            .await;
        let tail = if w.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", w.clause)
        };

        for strategy in plan_vector_strategies(
            &capabilities,
            declared.as_deref(),
            self.adapter.vector_strategy.as_deref(),
        ) {
            if strategy == crate::base::STRATEGY_SQL {
                let clause = if tail.is_empty() { " WHERE ".to_string() } else { format!("{tail} AND ") };
                let binary = self.adapter.query_raw(&format!("SELECT 1 FROM {table}{clause}typeof({column}) = 'blob' LIMIT 1"), &w.args).await?;
                if !binary.is_empty() { continue; }
            }
            let mut bind: Vec<Value> = Vec::new();
            let sql = match strategy {
                STRATEGY_SQLITE_VEC | STRATEGY_UDF => {
                    let Some(function) = distance_function(strategy, metric) else {
                        continue;
                    };
                    bind.push(blob_value(&encode_vector(&args.vector)));
                    let guard = match strategy {
                        // sqlite-vec only understands float32 BLOB operands, so rows
                        // stored any other way are excluded rather than aborting the
                        // query.
                        STRATEGY_SQLITE_VEC => format!("{column} IS NOT NULL"),
                        _ => String::new(),
                    };
                    let distance = if strategy == STRATEGY_SQLITE_VEC {
                        format!("CASE WHEN vec_length(vec_f32({column})) = {} THEN {function}(vec_f32({column}), ?) END", args.vector.len())
                    } else { format!("{function}({column}, ?)") };
                    // The guard and the caller's WHERE are one clause: appending the
                    // tail after it would produce a second WHERE.
                    let clause = match (guard.is_empty(), tail.is_empty()) {
                        (true, _) => tail.clone(),
                        (false, true) => format!(" WHERE {guard}"),
                        (false, false) => {
                            format!(" WHERE {guard} AND{}", tail.replacen(" WHERE ", " ", 1))
                        }
                    };
                    format!("SELECT *, {distance} AS distance FROM {table}{clause}")
                }
                _ => {
                    // json_each reads the query vector as JSON text.
                    bind.push(Value::from(
                        serde_json::to_string(&args.vector).unwrap_or_else(|_| "[]".to_string()),
                    ));
                    format!(
                        "WITH q AS (SELECT je.key AS k, CAST(je.value AS REAL) AS v FROM json_each(?) je) SELECT *, {} AS distance FROM {table}{tail}",
                        json_distance_expr(metric, &column)
                    )
                }
            };

            // A row whose stored vector cannot be scored yields a NULL distance;
            // those rows are dropped rather than handed to the caller.
            let sql = format!(
                "SELECT * FROM ({sql}) AS an5_ranked WHERE distance IS NOT NULL ORDER BY distance ASC LIMIT {take}"
            );
            bind.extend(w.args.clone());
            if let Ok(rows) = self.adapter.query_raw(&sql, &bind).await {
                return Ok(Some(self.decode_vector_rows(rows)));
            }
            // The connection advertised the capability but the query failed, e.g.
            // an extension that did not really load. The next strategy is cheaper
            // than reporting the failure.
        }
        Ok(None)
    }

    /// Ranks the vector column in Rust.
    ///
    /// The last resort for every provider, and the only option on a SQLite
    /// connection that offers no in-database strategy. The whole table is loaded,
    /// so it is only reasonable for a table small enough to fit in memory.
    async fn score_vectors_in_memory(
        &self,
        args: &VectorSearchArgs,
        field: &str,
        metric: &str,
        take: i64,
    ) -> Result<Vec<RowMap>> {
        let rows = self
            .find_many(&FindManyArgs {
                r#where: args.r#where.clone(),
                ..Default::default()
            })
            .await?;

        let mut scored: Vec<(RowMap, f64)> = Vec::new();
        for mut row in rows {
            let Some(row_vec) = row.get(field).and_then(decode_vector) else {
                continue;
            };
            if row_vec.len() != args.vector.len() {
                continue;
            }
            let distance = vector_distance(&args.vector, &row_vec, metric);
            row.insert("distance".to_string(), Value::from(distance));
            scored.push((row, distance));
        }
        scored.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
        scored.truncate(take.max(0) as usize);
        Ok(scored.into_iter().map(|(row, _)| row).collect())
    }

    /// Upserts vectors from matching relational rows into the attached external vector store.
    pub async fn index_vectors(&self, args: &IndexVectorsArgs) -> Result<usize> {
        self.index_vectors_with_text(args, None).await
    }

    /// Upserts vectors (and optional BM25 text field) from matching relational rows into the attached external vector store.
    pub async fn index_vectors_with_text(
        &self,
        args: &IndexVectorsArgs,
        text_field: Option<&str>,
    ) -> Result<usize> {
        let store = self
            .adapter
            .vector_store
            .as_ref()
            .ok_or("no vector store configured on this adapter")?;
        if !self.adapter.has_relational_engine() {
            return Err("index_vectors requires a relational database, but this adapter is vector-only".into());
        }
        let vector_field = if args.vector_field.trim().is_empty() {
            "embedding"
        } else {
            args.vector_field.trim()
        };
        let resolved_text_field = text_field.map(str::trim).filter(|s| !s.is_empty());
        let batch_size = if args.batch_size > 0 { args.batch_size } else { 200 };
        let pk = resolve_id_field_meta(&self.table_name)
            .map(|(n, _)| n)
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| "id".to_string());
        let col = args
            .collection
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| args.namespace.as_deref().map(str::trim).filter(|s| !s.is_empty()));

        let rows = self
            .find_many(&FindManyArgs {
                r#where: args.r#where.clone(),
                take: args.take,
                ..Default::default()
            })
            .await?;

        let mut indexed = 0usize;
        for chunk in rows.chunks(batch_size) {
            let mut records = Vec::with_capacity(chunk.len());
            let mut texts: Vec<Option<String>> = Vec::with_capacity(chunk.len());
            for row in chunk {
                let Some(vec) = row.get(vector_field).and_then(decode_vector) else {
                    continue;
                };
                if vec.is_empty() {
                    continue;
                }
                let Some(raw_id) = row.get(&pk).and_then(value_to_string_id) else {
                    continue;
                };
                let mut meta = Map::new();
                meta.insert(store.id_field().to_string(), Value::String(raw_id.clone()));
                meta.insert(
                    store.model_field().to_string(),
                    Value::String(self.table_name.clone()),
                );
                let row_text = resolved_text_field.and_then(|tf| {
                    row.get(tf).and_then(|v| match v {
                        Value::String(s) if !s.is_empty() => Some(s.clone()),
                        Value::Number(n) => Some(n.to_string()),
                        Value::Bool(b) => Some(b.to_string()),
                        _ => None,
                    })
                });
                records.push(VectorRecord {
                    id: format!("{}:{raw_id}", self.table_name),
                    vector: vec,
                    metadata: Some(meta),
                });
                texts.push(row_text);
            }
            if !records.is_empty() {
                if resolved_text_field.is_some() {
                    indexed += store.upsert_with_texts(&records, &texts, col)?;
                } else {
                    indexed += store.upsert(&records, col)?;
                }
            }
        }
        Ok(indexed)
    }

    async fn search_via_vector_store(
        &self,
        store: &dyn VectorStoreProvider,
        vector: Option<&[f64]>,
        text: Option<&str>,
        opts: &VectorSearchOptions,
        take: i64,
    ) -> Result<Vec<RowMap>> {
        let has_vec = vector.map(|v| !v.is_empty()).unwrap_or(false);
        let trimmed_text = text.map(str::trim).filter(|s| !s.is_empty());
        let hits = match (has_vec, trimmed_text) {
            (true, Some(t)) => store.search_hybrid(vector, Some(t), opts)?,
            (false, Some(t)) => store.search_text(t, opts)?,
            (true, None) => store.search(vector.unwrap_or(&[]), opts)?,
            (false, None) => return Err("vector_search requires a query vector or non-empty text".into()),
        };
        let mut ids = Vec::with_capacity(hits.len());
        let mut distances: HashMap<String, f64> = HashMap::with_capacity(hits.len());
        for hit in hits {
            let from_meta = hit
                .metadata
                .as_ref()
                .and_then(|m| m.get(store.id_field()))
                .and_then(value_to_string_id);
            let rid = from_meta.unwrap_or_else(|| {
                hit.id
                    .split_once(':')
                    .map(|(_, rest)| rest.to_string())
                    .unwrap_or_else(|| hit.id.clone())
            });
            if rid.is_empty() || distances.contains_key(&rid) {
                continue;
            }
            ids.push(rid.clone());
            distances.insert(rid, hit.distance);
        }
        if ids.is_empty() {
            return Ok(Vec::new());
        }

        let (pk, id_type) = resolve_id_field_meta(&self.table_name)
            .filter(|(n, _)| !n.is_empty())
            .unwrap_or_else(|| ("id".to_string(), String::new()));
        let parse_numeric = !id_type.is_empty() && !is_string_declared_type(&id_type);
        let mut phs = Vec::with_capacity(ids.len());
        let mut query_args = Vec::with_capacity(ids.len());
        for (i, rid) in ids.iter().enumerate() {
            phs.push(self.ph(i + 1));
            if parse_numeric {
                if let Ok(num_id) = rid.parse::<i64>() {
                    query_args.push(Value::from(num_id));
                    continue;
                }
            }
            query_args.push(Value::String(rid.clone()));
        }

        let sql = format!(
            "SELECT * FROM {}{} WHERE {} IN ({})",
            self.quoted_table(),
            self.nolock(),
            self.adapter.dialect.quote_identifier(&pk),
            phs.join(", ")
        );
        let mut rows = self.adapter.query_raw(&sql, &query_args).await?;
        if self.adapter.dialect == Dialect::Mysql {
            normalize_mysql_rows(&self.table_name, &mut rows);
        }
        let mut by_key: HashMap<String, RowMap> = HashMap::with_capacity(rows.len());
        for row in rows {
            if let Some(key) = row.get(&pk).and_then(value_to_string_id) {
                by_key.insert(key, row);
            }
        }

        let limit = take.max(0) as usize;
        let mut hydrated = Vec::with_capacity(ids.len().min(limit));
        for rid in ids {
            let Some(mut row) = by_key.remove(&rid) else {
                continue;
            };
            if let Some(d) = distances.get(&rid) {
                row.insert("distance".to_string(), Value::from(*d));
            }
            hydrated.push(row);
            if hydrated.len() >= limit {
                break;
            }
        }
        Ok(self.decode_vector_rows(hydrated))
    }

    /// Vector similarity search.
    ///
    /// Routes through an attached external [`VectorStoreProvider`] when present
    /// (returning vector-only metadata or hydrating relational rows in rank
    /// order and falling back to native SQL / in-memory scoring on provider
    /// errors), otherwise tries native distance SQL before in-memory scoring.
    pub async fn vector_search(&self, args: &VectorSearchArgs) -> Result<Vec<RowMap>> {
        self.vector_search_with_scope(args, None, None).await
    }

    /// Vector similarity search with optional per-call external `collection` and `namespace` overrides.
    pub async fn vector_search_with_scope(
        &self,
        args: &VectorSearchArgs,
        collection: Option<&str>,
        namespace: Option<&str>,
    ) -> Result<Vec<RowMap>> {
        let hybrid = HybridVectorSearchArgs {
            vector: if args.vector.is_empty() {
                None
            } else {
                Some(args.vector.clone())
            },
            text: None,
            take: args.take,
            r#where: args.r#where.clone(),
            vector_field: args.vector_field.clone(),
            distance_metric: args.distance_metric.clone(),
            collection: collection.map(str::to_string),
            namespace: namespace.map(str::to_string),
            ..Default::default()
        };
        self.vector_search_hybrid(&hybrid).await
    }

    /// Vector, BM25 text, or hybrid search with optional external NBase parameters (`text`, `alpha`, `rrf_k`, `rerank`, `include_text`).
    pub async fn vector_search_hybrid(&self, args: &HybridVectorSearchArgs) -> Result<Vec<RowMap>> {
        let take = if args.take > 0 { args.take } else { 10 };
        let field = if args.vector_field.is_empty() {
            "embedding"
        } else {
            &args.vector_field
        };
        let metric = if args.distance_metric.is_empty() {
            "cosine"
        } else {
            &args.distance_metric
        };
        let vec_slice: &[f64] = args.vector.as_deref().unwrap_or(&[]);
        let has_vec = !vec_slice.is_empty();
        let trimmed_text = args.text.as_deref().map(str::trim).filter(|s| !s.is_empty());
        if !has_vec && trimmed_text.is_none() {
            return Err("vector_search requires a query vector or non-empty text".into());
        }

        if let Some(ref store) = self.adapter.vector_store {
            let opts = VectorSearchOptions {
                k: Some(take as usize),
                distance_metric: Some(metric.to_string()),
                filter: None,
                include_metadata: Some(true),
                include_vectors: Some(false),
                include_text: args.include_text,
                collection: args.collection.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
                namespace: args.namespace.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
                alpha: args.alpha,
                rrf_k: args.rrf_k,
                rerank: args.rerank,
                reranking_method: None,
            };
            if !self.adapter.has_relational_engine() {
                let hits = match (has_vec, trimmed_text) {
                    (true, Some(t)) => store.search_hybrid(Some(vec_slice), Some(t), &opts)?,
                    (false, Some(t)) => store.search_text(t, &opts)?,
                    (true, None) => store.search(vec_slice, &opts)?,
                    (false, None) => return Err("vector_search requires a query vector or non-empty text".into()),
                };
                let out = hits
                    .into_iter()
                    .map(|h| {
                        let mut row = h.metadata.unwrap_or_default();
                        row.insert("id".to_string(), Value::String(h.id));
                        row.insert("distance".to_string(), Value::from(h.distance));
                        row
                    })
                    .collect();
                return Ok(out);
            }
            match self
                .search_via_vector_store(store.as_ref(), Some(vec_slice), trimmed_text, &opts, take)
                .await
            {
                Ok(rows) => return Ok(rows),
                Err(err) => {
                    if !err.is::<VectorProviderError>() || !has_vec || trimmed_text.is_some() {
                        return Err(err);
                    }
                }
            }
        } else if trimmed_text.is_some() {
            return Err("text or hybrid vector_search requires an NBase vector store".into());
        }
        if !has_vec {
            return Err("vector_search requires a query vector when NBase is unavailable".into());
        }
        self.adapter.require_pool()?;

        let fallback_args = VectorSearchArgs {
            vector: vec_slice.to_vec(),
            take,
            r#where: args.r#where.clone(),
            vector_field: field.to_string(),
            distance_metric: metric.to_string(),
        };
        let quoted_field = self.adapter.dialect.quote_identifier(field);
        let w = self.build_where(&fallback_args.r#where)?;

        // Native path: MSSQL VECTOR_DISTANCE / Postgres pgvector operators.
        let native_sql = match self.adapter.dialect {
            Dialect::Postgres => {
                let op = match metric.to_lowercase().as_str() {
                    "euclidean" => "<->",
                    "dot" => "<#>",
                    _ => "<=>",
                };
                Some(format!(
                    "SELECT *, ({quoted_field} {op} $1::vector) AS distance FROM {}{} WHERE {quoted_field} IS NOT NULL",
                    self.quoted_table(),
                    suffix_where(self.nolock(), &w)
                ))
            }
            Dialect::Mssql => {
                let dim = fallback_args.vector.len();
                Some(format!(
                    "SELECT TOP ({take}) *, VECTOR_DISTANCE('{metric}', CAST({quoted_field} AS VECTOR({dim}, float32)), CAST(? AS VECTOR({dim}, float32))) AS distance FROM {}{} WHERE {quoted_field} IS NOT NULL",
                    self.quoted_table(),
                    self.nolock()
                ))
            }
            Dialect::Sqlite | Dialect::Mysql => None,
        };

        // SQLite has no vector operator, so the ranking is built from the
        // strategies this connection supports: sqlite-vec, a registered distance
        // function, or json_each in plain SQL. `sqlx` reaches none of the first two
        // through an `AnyPool`, so json_each is normally the one that runs.
        if self.adapter.dialect == Dialect::Sqlite {
            if let Some(rows) = self
                .sqlite_vector_search(&fallback_args, field, metric, take, &w)
                .await?
            {
                return Ok(rows);
            }
            return self.score_vectors_in_memory(&fallback_args, field, metric, take).await;
        }

        if let Some(sql) = native_sql {
            let mut bind: Vec<Value> = Vec::new();
            if !w.is_empty() {
                bind.extend(w.args.clone());
            }
            match self.adapter.query_raw(&sql, &bind).await {
                Ok(mut rows) if !rows.is_empty() => {
                    let mut ordered = score_rows(&mut rows, &fallback_args.vector, metric);
                    ordered.truncate(take as usize);
                    return Ok(ordered);
                }
                Ok(_) => {}
                Err(e) => {
                    // Fall through to the in-memory path on driver errors.
                    let _ = e;
                }
            }
        }

        // Fallback: in-memory similarity over the filtered rows.
        let rows = self
            .find_many(&FindManyArgs {
                r#where: fallback_args.r#where.clone(),
                ..Default::default()
            })
            .await?;

        let mut scored: Vec<(RowMap, f64)> = Vec::new();
        for mut row in rows {
            let Some(rv) = row.get(field).and_then(decode_vector) else {
                continue;
            };
            if rv.len() == fallback_args.vector.len() {
                let d = vector_distance(&fallback_args.vector, &rv, metric);
                row.insert("distance".to_string(), Value::from(d));
                scored.push((row, d));
            }
        }
        scored.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
        scored.truncate(take as usize);
        Ok(scored.into_iter().map(|(r, _)| r).collect())
    }

    async fn resolve_includes(&self, rows: &mut [RowMap], include: &Value) -> Result<()> {
        self.resolve_relations_inner(rows, include, true).await
    }

    pub fn resolve_select_relations<'a>(
        &'a self,
        rows: &'a mut [RowMap],
        select: &'a Value,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<()>> + Send + 'a>> {
        self.resolve_relations_inner(rows, select, false)
    }

    /// Eager-loads the requested relations and `_count` summaries onto each row.
    ///
    /// Boxed because eager loading re-enters `find_many` on the related table,
    /// which would otherwise make this future infinitely sized.
    fn resolve_relations_inner<'a>(
        &'a self,
        rows: &'a mut [RowMap],
        spec: &'a Value,
        strict_relations: bool,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(async move {
            let requested: Vec<(String, Value)> = match spec {
                Value::Null => Vec::new(),
                Value::Array(items) => items
                    .iter()
                    .filter_map(|v| v.as_str().map(|s| (s.to_string(), Value::Bool(true))))
                    .collect(),
                Value::Object(m) => {
                    let mut pairs: Vec<(String, Value)> =
                        m.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
                    pairs.sort_by(|a, b| a.0.cmp(&b.0));
                    pairs
                }
                _ if strict_relations => {
                    return Err(format!(
                        "unsupported include payload for model '{}'",
                        self.table_name
                    )
                    .into());
                }
                _ => Vec::new(),
            };

            for (key, entry_spec) in requested {
                if key == "_count" {
                    let count_targets =
                        parse_count_targets(&self.table_name, &entry_spec, self.adapter.dialect)?;
                    if rows.is_empty() || count_targets.is_empty() {
                        continue;
                    }
                    for row in rows.iter_mut() {
                        let mut count_map = row
                            .get("_count")
                            .and_then(Value::as_object)
                            .cloned()
                            .unwrap_or_default();
                        for (rel_key, def, nested_where) in &count_targets {
                            let (child_key, parent_key) =
                                resolve_relation_keys(&self.table_name, def);
                            let Some(parent_value) =
                                row.get(&parent_key).filter(|v| !v.is_null()).cloned()
                            else {
                                count_map.insert(rel_key.clone(), Value::from(0));
                                continue;
                            };
                            let target = self.adapter.table(&def.model_name);
                            let mut eq_obj = Map::new();
                            eq_obj.insert(child_key, parent_value);
                            let where_val = match nested_where {
                                Some(nw) => serde_json::json!({ "AND": [Value::Object(eq_obj), nw] }),
                                None => Value::Object(eq_obj),
                            };
                            let cnt = target
                                .count(&CountArgs {
                                    r#where: Some(where_val),
                                })
                                .await?;
                            count_map.insert(rel_key.clone(), Value::from(cnt));
                        }
                        row.insert("_count".to_string(), Value::Object(count_map));
                    }
                    continue;
                }

                let def = match resolve_relation_for_model(&self.table_name, &key) {
                    Some((_, d)) => d,
                    None if !strict_relations => continue,
                    None => {
                        return Err(format!(
                            "unknown relation '{}' in include for model '{}'",
                            key, self.table_name
                        )
                        .into());
                    }
                };
                if matches!(entry_spec, Value::Bool(false) | Value::Null) {
                    continue;
                }
                let opts = match &entry_spec {
                    Value::Bool(true) => None,
                    Value::Object(o) => Some(o),
                    _ => {
                        return Err(format!(
                            "include option for relation '{}' on '{}' must be a bool or object",
                            key, self.table_name
                        )
                        .into());
                    }
                };
                if let Some(o) = opts {
                    for opt_key in o.keys() {
                        if !matches!(
                            opt_key.as_str(),
                            "where" | "orderBy" | "order_by" | "skip" | "take" | "select" | "include"
                        ) {
                            return Err(format!(
                                "unknown include option '{}' for relation '{}' on '{}'",
                                opt_key, key, self.table_name
                            )
                            .into());
                        }
                    }
                }

                let target = self.adapter.table(&def.model_name);
                let (child_key, parent_key) = resolve_relation_keys(&self.table_name, &def);

                let nested_where = match opts.and_then(|o| o.get("where")) {
                    None | Some(Value::Null) => None,
                    Some(v) if v.is_object() => {
                        try_build_where_with_model(
                            v,
                            &def.model_name,
                            self.adapter.dialect,
                            &|n| self.ph(n),
                        )?;
                        Some(v.clone())
                    }
                    Some(_) => {
                        return Err(format!(
                            "include.where for relation '{}' on '{}' must be an object",
                            key, self.table_name
                        )
                        .into());
                    }
                };
                let nested_order_by = opts
                    .and_then(|o| o.get("orderBy").or_else(|| o.get("order_by")))
                    .cloned();
                let nested_skip = opts
                    .map(|o| parse_include_bound(o, "skip", &key))
                    .transpose()?
                    .flatten();
                let nested_take = opts
                    .map(|o| parse_include_bound(o, "take", &key))
                    .transpose()?
                    .flatten();
                let nested_select = opts.and_then(|o| o.get("select")).cloned();
                let nested_include = opts.and_then(|o| o.get("include")).cloned();

                if let Some(ref ni) = nested_include {
                    if rows.is_empty() || (def.relation_type == "many" && nested_take == Some(0)) {
                        target.resolve_includes(&mut [], ni).await?;
                    }
                }

                if rows.is_empty() {
                    continue;
                }

                if def.relation_type == "many" && nested_take == Some(0) {
                    for row in rows.iter_mut() {
                        row.insert(key.clone(), Value::Array(Vec::new()));
                    }
                    continue;
                }

                for row in rows.iter_mut() {
                    let parent_value = match row.get(&parent_key) {
                        Some(v) if !v.is_null() => v.clone(),
                        _ => {
                            row.insert(
                                key.clone(),
                                if def.relation_type == "many" {
                                    Value::Array(Vec::new())
                                } else {
                                    Value::Null
                                },
                            );
                            continue;
                        }
                    };
                    let mut eq_obj = Map::new();
                    eq_obj.insert(child_key.clone(), parent_value);
                    let child_where = match &nested_where {
                        Some(nw) => serde_json::json!({ "AND": [Value::Object(eq_obj), nw] }),
                        None => Value::Object(eq_obj),
                    };
                    let child_rows = target
                        .find_many(&FindManyArgs {
                            r#where: Some(child_where),
                            order_by: nested_order_by.clone(),
                            skip: nested_skip.unwrap_or(0),
                            take: nested_take.unwrap_or(0),
                            select: nested_select.clone(),
                            include: nested_include.clone(),
                        })
                        .await?;
                    if def.relation_type == "many" {
                        row.insert(
                            key.clone(),
                            Value::Array(child_rows.into_iter().map(Value::Object).collect()),
                        );
                    } else {
                        row.insert(
                            key.clone(),
                            child_rows
                                .into_iter()
                                .next()
                                .map(Value::Object)
                                .unwrap_or(Value::Null),
                        );
                    }
                }
            }
            Ok(())
        })
    }
}

fn parse_include_bound(opts: &Map<String, Value>, field: &str, rel_key: &str) -> Result<Option<i64>> {
    let Some(raw) = opts.get(field) else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let Some(n) = raw.as_i64() else {
        return Err(format!(
            "include.{} for relation '{}' must be a non-negative integer",
            field, rel_key
        )
        .into());
    };
    if n < 0 {
        return Err(format!(
            "include.{} for relation '{}' cannot be negative: {}",
            field, rel_key, n
        )
        .into());
    }
    Ok(Some(n))
}

fn parse_count_targets(
    model_name: &str,
    spec: &Value,
    dialect: Dialect,
) -> Result<Vec<(String, crate::base::RelationDef, Option<Value>)>> {
    match spec {
        Value::Null | Value::Bool(false) => Ok(Vec::new()),
        Value::Bool(true) => {
            let all_relations = get_relations_for_model(model_name);
            let mut names: Vec<String> = all_relations
                .iter()
                .filter(|(_, d)| d.relation_type == "many")
                .map(|(k, _)| k.clone())
                .collect();
            names.sort();
            Ok(names
                .into_iter()
                .filter_map(|k| all_relations.get(&k).cloned().map(|d| (k, d, None)))
                .collect())
        }
        Value::Object(obj) => {
            let selection = if let Some(sel) = obj.get("select") {
                if obj.len() > 1 {
                    return Err(format!(
                        "unknown option alongside 'select' in _count for model '{}'",
                        model_name
                    )
                    .into());
                }
                match sel {
                    Value::Null => return Ok(Vec::new()),
                    Value::Object(m) => m,
                    _ => {
                        return Err(format!(
                            "_count.select for model '{}' must be an object",
                            model_name
                        )
                        .into());
                    }
                }
            } else {
                obj
            };
            let mut keys: Vec<&String> = selection.keys().collect();
            keys.sort();
            let mut targets = Vec::new();
            for rel_key in keys {
                let rel_spec = &selection[rel_key];
                let Some((canon_key, def)) = resolve_relation_for_model(model_name, rel_key) else {
                    return Err(format!(
                        "unknown relation '{}' in _count for model '{}'",
                        rel_key, model_name
                    )
                    .into());
                };
                if def.relation_type != "many" {
                    return Err(format!(
                        "relation '{}' on '{}' is to-one and cannot be counted in _count",
                        canon_key, model_name
                    )
                    .into());
                }
                match rel_spec {
                    Value::Null | Value::Bool(false) => continue,
                    Value::Bool(true) => targets.push((canon_key, def, None)),
                    Value::Object(rel_obj) => {
                        for ok in rel_obj.keys() {
                            if ok != "where" {
                                return Err(format!(
                                    "unknown option '{}' in _count.{} for model '{}'",
                                    ok, canon_key, model_name
                                )
                                .into());
                            }
                        }
                        let nested_where = match rel_obj.get("where") {
                            None | Some(Value::Null) => None,
                            Some(w) if w.is_object() => {
                                try_build_where_with_model(w, &def.model_name, dialect, &|n| {
                                    format!("?{}", n)
                                })?;
                                Some(w.clone())
                            }
                            Some(_) => {
                                return Err(format!(
                                    "_count.{}.where for model '{}' must be an object",
                                    canon_key, model_name
                                )
                                .into());
                            }
                        };
                        targets.push((canon_key, def, nested_where));
                    }
                    _ => {
                        return Err(format!(
                            "unsupported _count option for relation '{}' on '{}'",
                            canon_key, model_name
                        )
                        .into());
                    }
                }
            }
            Ok(targets)
        }
        _ => Err(format!("invalid _count payload for model '{}'", model_name).into()),
    }
}

// ─── ViewClient ─────────────────────────────────────────────────────────────

/// Read-only operations over a database view.
#[derive(Clone)]
pub struct ViewClient {
    table: TableClient,
}

impl ViewClient {
    pub async fn find_many(&self, args: &FindManyArgs) -> Result<Vec<RowMap>> {
        self.table.find_many(args).await
    }
    pub async fn find_first(&self, args: &FindManyArgs) -> Result<Option<RowMap>> {
        self.table.find_first(args).await
    }
    pub async fn find_unique(&self, args: &FindManyArgs) -> Result<Option<RowMap>> {
        self.table.find_unique(args).await
    }
    pub async fn count(&self, args: &CountArgs) -> Result<i64> {
        self.table.count(args).await
    }
    pub async fn aggregate(&self, args: &AggregateArgs) -> Result<RowMap> {
        self.table.aggregate(args).await
    }
    pub async fn group_by(&self, args: &GroupByArgs) -> Result<Vec<RowMap>> {
        self.table.group_by(args).await
    }
    pub async fn vector_search(&self, args: &VectorSearchArgs) -> Result<Vec<RowMap>> {
        self.table.vector_search(args).await
    }
    pub async fn vector_search_with_scope(
        &self,
        args: &VectorSearchArgs,
        collection: Option<&str>,
        namespace: Option<&str>,
    ) -> Result<Vec<RowMap>> {
        self.table
            .vector_search_with_scope(args, collection, namespace)
            .await
    }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

fn value_to_string_id(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn push_clauses(sql: &mut String, w: &Where, order: &str, extra: &str) {
    if !w.is_empty() {
        sql.push_str(&format!(" WHERE {}", w.clause));
    }
    if !order.is_empty() {
        sql.push(' ');
        sql.push_str(order);
    }
    if !extra.is_empty() {
        sql.push(' ');
        sql.push_str(extra);
    }
}

fn suffix_where(nolock: &str, w: &Where) -> String {
    let mut s = String::new();
    if !nolock.is_empty() {
        s.push(' ');
        s.push_str(nolock);
    }
    if !w.is_empty() {
        s.push_str(&format!(" AND {}", w.clause));
    }
    s
}

/// Extracts scalar column names from a select value, reporting whether any
/// relation key or `_count` was requested.
fn selected_fields(model: &str, select: Option<&Value>) -> (Vec<String>, bool) {
    match select {
        Some(Value::Array(items)) => {
            let mut cols = Vec::new();
            let mut has_rel = false;
            for item in items {
                let Some(k) = item.as_str() else {
                    continue;
                };
                if k == "_count" || resolve_relation_for_model(model, k).is_some() {
                    has_rel = true;
                } else {
                    cols.push(k.to_string());
                }
            }
            (cols, has_rel)
        }
        Some(Value::Object(m)) => {
            let mut cols = Vec::new();
            let mut has_rel = false;
            for (k, v) in m {
                if matches!(v, Value::Bool(false) | Value::Null) {
                    continue;
                }
                if k == "_count" || resolve_relation_for_model(model, k).is_some() {
                    has_rel = true;
                } else {
                    cols.push(k.clone());
                }
            }
            (cols, has_rel)
        }
        _ => (Vec::new(), false),
    }
}

fn collect_selected_keys(val: &Value) -> Vec<String> {
    match val {
        Value::Array(items) => items
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect(),
        Value::Object(m) => m
            .iter()
            .filter(|(_, v)| !matches!(v, Value::Bool(false) | Value::Null))
            .map(|(k, _)| k.clone())
            .collect(),
        _ => Vec::new(),
    }
}

/// Keeps only the selected keys (plus requested `include` keys) on a row.
fn project_fields(row: &mut RowMap, select: &Value, include: Option<&Value>) {
    let mut keys = collect_selected_keys(select);
    if keys.is_empty() && !matches!(select, Value::Object(_)) {
        return;
    }
    if let Some(inc) = include {
        for k in collect_selected_keys(inc) {
            if !keys.contains(&k) {
                keys.push(k);
            }
        }
    }
    let count = row.get("_count").cloned();
    let projected: RowMap = keys
        .iter()
        .filter_map(|k| row.get(k).map(|v| (k.clone(), v.clone())))
        .collect();
    *row = projected;
    if let Some(c) = count {
        row.insert("_count".to_string(), c);
    }
}

/// Extracts selected field names from an array, string, or truthy object map.
fn selected_aggregate_fields(value: &Option<Value>) -> Vec<String> {
    match value {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|v| v.as_str().filter(|s| !s.is_empty()).map(|s| s.to_string()))
            .collect(),
        Some(Value::String(s)) if !s.is_empty() => vec![s.clone()],
        Some(Value::Object(m)) => {
            let mut keys: Vec<String> = m
                .iter()
                .filter_map(|(k, v)| match v {
                    Value::Bool(true) => Some(k.clone()),
                    _ => None,
                })
                .collect();
            keys.sort();
            keys
        }
        _ => Vec::new(),
    }
}

/// Separates relation writes from scalar columns using the model metadata.
fn split_relation_writes(model: &str, data: &RowMap) -> (RowMap, RowMap) {
    let relations = crate::base::get_relations_for_model(model);
    let mut scalars = RowMap::new();
    let mut rels = RowMap::new();
    for (k, v) in data {
        if relations.contains_key(k) {
            rels.insert(k.clone(), v.clone());
        } else {
            scalars.insert(k.clone(), v.clone());
        }
    }
    (scalars, rels)
}

fn is_boolean_field_def(def: &Value) -> bool {
    let ts = def
        .get("ts")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .trim_end_matches('?')
        .to_ascii_lowercase();
    if matches!(ts.as_str(), "boolean" | "bool") {
        return true;
    }
    let sql = def
        .get("sql")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .split('(')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    matches!(sql.as_str(), "boolean" | "bool" | "bit" | "tinyint")
}

fn is_boolean_column(model: &str, column: &str) -> bool {
    let Some(Value::Object(fields)) = get_fields_for_model(model) else {
        return false;
    };
    fields
        .get(column)
        .map(is_boolean_field_def)
        .unwrap_or(false)
}

fn format_select_expr(model: &str, dialect: Dialect, column: &str) -> String {
    let quoted = dialect.quote_identifier(column);
    if dialect == Dialect::Mysql && is_boolean_column(model, column) {
        format!("CAST({} AS SIGNED) AS {}", quoted, quoted)
    } else {
        quoted
    }
}

fn build_select_projection(
    model: &str,
    dialect: Dialect,
    cols: &[String],
    keep_all: bool,
) -> String {
    if !cols.is_empty() && !keep_all {
        return cols
            .iter()
            .map(|c| format_select_expr(model, dialect, c))
            .collect::<Vec<_>>()
            .join(", ");
    }
    if dialect == Dialect::Mysql {
        if let Some(Value::Object(fields)) = get_fields_for_model(model) {
            if !fields.is_empty() && fields.values().any(is_boolean_field_def) {
                return fields
                    .keys()
                    .map(|c| format_select_expr(model, dialect, c))
                    .collect::<Vec<_>>()
                    .join(", ");
            }
        }
    }
    "*".to_string()
}

fn is_string_field_def(def: &Value) -> bool {
    let ts = def
        .get("ts")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .trim_end_matches('?')
        .to_ascii_lowercase();
    if ts == "string" {
        return true;
    }
    let sql = def
        .get("sql")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .split('(')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    matches!(
        sql.as_str(),
        "text" | "tinytext" | "mediumtext" | "longtext" | "varchar" | "nvarchar" | "char" | "nchar"
    )
}

fn normalize_mysql_rows(model: &str, rows: &mut [RowMap]) {
    if rows.is_empty() {
        return;
    }
    let Some(Value::Object(fields)) = get_fields_for_model(model) else {
        return;
    };
    let bool_cols: Vec<String> = fields
        .iter()
        .filter(|(_, def)| is_boolean_field_def(def))
        .map(|(name, _)| name.clone())
        .collect();
    let string_cols: Vec<String> = fields
        .iter()
        .filter(|(_, def)| is_string_field_def(def))
        .map(|(name, _)| name.clone())
        .collect();
    if bool_cols.is_empty() && string_cols.is_empty() {
        return;
    }
    for row in rows {
        for col in &bool_cols {
            if let Some(Value::Number(num)) = row.get(col) {
                if let Some(i) = num.as_i64() {
                    row.insert(col.clone(), Value::Bool(i != 0));
                }
            }
        }
        for col in &string_cols {
            if let Some(raw) = row.get(col) {
                if let Some(bytes) = blob_bytes(raw) {
                    if let Ok(text) = String::from_utf8(bytes) {
                        row.insert(col.clone(), Value::String(text));
                    }
                }
            }
        }
    }
}

fn skip_only_limit_clause(dialect: Dialect) -> &'static str {
    match dialect {
        Dialect::Sqlite => " LIMIT -1",
        Dialect::Mysql => " LIMIT 18446744073709551615",
        _ => " LIMIT ALL",
    }
}

fn primary_key_filter(model: &str, scalars: &RowMap) -> Option<Value> {
    if let Some((id_name, _)) = resolve_id_field_meta(model) {
        if let Some(v) = scalars.get(&id_name).filter(|v| !v.is_null()) {
            return Some(serde_json::json!({ id_name: v }));
        }
    }
    scalars
        .get("id")
        .filter(|v| !v.is_null())
        .map(|v| serde_json::json!({ "id": v }))
}

fn normalize_mysql_sum_fields(row: &mut RowMap, sum_fields: &[String], prefix: &str) {
    const MAX_SAFE_INT: f64 = 9_007_199_254_740_992.0;
    for field in sum_fields {
        let key = format!("{}{}", prefix, field);
        if let Some(Value::Number(num)) = row.get(&key) {
            if num.as_i64().is_none() {
                if let Some(f) = num.as_f64() {
                    if f.is_finite() && f.fract() == 0.0 && f.abs() <= MAX_SAFE_INT {
                        row.insert(key, Value::Number((f as i64).into()));
                    }
                }
            }
        }
    }
}

/// Format an aggregate projection, casting PostgreSQL `AVG` and MySQL `AVG`/`SUM`
/// from DECIMAL/NUMERIC to DOUBLE PRECISION / DOUBLE so `sqlx::any` decodes them cleanly.
fn format_aggregate_expr(dialect: Dialect, agg: &str, column: &str) -> String {
    let quoted = dialect.quote_identifier(column);
    if dialect == Dialect::Postgres && agg == "AVG" {
        format!("CAST(AVG({}) AS DOUBLE PRECISION)", quoted)
    } else if dialect == Dialect::Mysql && (agg == "AVG" || agg == "SUM") {
        format!("CAST({}({}) AS DOUBLE)", agg, quoted)
    } else {
        format!("{}({})", agg, quoted)
    }
}

/// Builds `col = ph` pairs, expanding field operations such as `increment`.
fn build_set_clause(
    dialect: Dialect,
    data: &Value,
    ph: &dyn Fn(usize) -> String,
) -> Result<(String, Vec<Value>)> {
    let obj = match data {
        Value::Object(m) => m,
        Value::Null => return Ok((String::new(), Vec::new())),
        _ => return Err("update data must be an object".into()),
    };

    let mut sets: Vec<String> = Vec::new();
    let mut args: Vec<Value> = Vec::new();

    for (col, val) in obj {
        let quoted = dialect.quote_identifier(col);
        match val {
            Value::Object(op) if op.contains_key("set") => {
                args.push(op["set"].clone());
                sets.push(format!("{} = {}", quoted, ph(args.len())));
            }
            Value::Object(op) if op.contains_key("increment") => {
                args.push(op["increment"].clone());
                sets.push(format!("{} = {} + {}", quoted, quoted, ph(args.len())));
            }
            Value::Object(op) if op.contains_key("decrement") => {
                args.push(op["decrement"].clone());
                sets.push(format!("{} = {} - {}", quoted, quoted, ph(args.len())));
            }
            Value::Object(op) if op.contains_key("multiply") => {
                args.push(op["multiply"].clone());
                sets.push(format!("{} = {} * {}", quoted, quoted, ph(args.len())));
            }
            Value::Object(op) if op.contains_key("divide") => {
                args.push(op["divide"].clone());
                sets.push(format!("{} = {} / {}", quoted, quoted, ph(args.len())));
            }
            other => {
                args.push(other.clone());
                sets.push(format!("{} = {}", quoted, ph(args.len())));
            }
        }
    }

    Ok((sets.join(", "), args))
}

/// Parses a JSON array string into a vector.
/// The distance expression for the `json_each` strategy.
///
/// `json_valid` fails on a float32 BLOB, so the column is guarded before it is
/// walked, and a row whose stored vector has another dimension yields NULL.
fn json_distance_expr(metric: &str, column: &str) -> String {
    let row = format!(
        "CASE WHEN json_valid({column}) THEN {column} ELSE '[]' END"
    );
    let same_length =
        format!("(SELECT COUNT(*) FROM json_each({row})) = (SELECT COUNT(*) FROM q)");
    let terms = match normalize_metric(metric) {
        "euclidean" => format!(
            "sqrt((SELECT SUM((je.value - q.v) * (je.value - q.v)) FROM json_each({row}) je JOIN q ON q.k = je.key))"
        ),
        "dot" => format!(
            "-(SELECT SUM(je.value * q.v) FROM json_each({row}) je JOIN q ON q.k = je.key)"
        ),
        _ => format!(
            "1.0 - (SELECT SUM(je.value * q.v) FROM json_each({row}) je JOIN q ON q.k = je.key) / NULLIF(sqrt((SELECT SUM(q.v * q.v) FROM q)) * sqrt((SELECT SUM(je.value * je.value) FROM json_each({row}) je)), 0)"
        ),
    };
    format!("CASE WHEN {same_length} THEN {terms} END")
}

fn parse_vector(raw: &str) -> Option<Vec<f64>> {
    let trimmed = raw.trim().trim_start_matches('[').trim_end_matches(']');
    if trimmed.trim().is_empty() {
        return Some(Vec::new());
    }
    let mut out = Vec::new();
    for part in trimmed.split(',') {
        match part.trim().parse::<f64>() {
            Ok(v) => out.push(v),
            Err(_) => return None,
        }
    }
    Some(out)
}

/// Sorts rows by their `distance` field, falling back to in-memory similarity.
fn score_rows(rows: &mut [RowMap], query: &[f64], metric: &str) -> Vec<RowMap> {
    for row in rows.iter_mut() {
        if let Some(d) = row.get("distance").and_then(|v| v.as_f64()) {
            row.insert("distance".to_string(), Value::from(d));
            continue;
        }
        if let Some(Value::String(s)) = row.get("embedding").cloned() {
            if let Some(v) = parse_vector(&s) {
                if v.len() == query.len() {
                    let d = vector_distance(query, &v, metric);
                    row.insert("distance".to_string(), Value::from(d));
                }
            }
        }
    }
    rows.sort_by(|a, b| {
        let av = a.get("distance").and_then(|v| v.as_f64()).unwrap_or(f64::MAX);
        let bv = b.get("distance").and_then(|v| v.as_f64()).unwrap_or(f64::MAX);
        av.partial_cmp(&bv).unwrap_or(std::cmp::Ordering::Equal)
    });
    rows.to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::base::RelationDef;
    use serde_json::json;

    async fn client() -> TableClient {
        // No queries are issued here: these tests only exercise SQL construction
        // helpers, but a pool still needs a Tokio runtime to be created.
        let pool = AnyPool::connect_lazy("sqlite::memory:").expect("lazy pool");
        An5Adapter::from_pool(pool, "sqlite::memory:").table("User")
    }

    #[tokio::test]
    async fn resolves_physical_table() {
        let _guard = crate::base::metadata::TEST_METADATA_LOCK.lock().unwrap();
        crate::base::set_adapter_metadata(AdapterMetadata {
            model_to_table: HashMap::from([("User".to_string(), "[dbo].[Users]".to_string())]),
            ..Default::default()
        });
        let c = client().await;
        assert_eq!(c.table_name(), "[dbo].[Users]");
    }

    #[test]
    fn build_set_clause_expands_operations() {
        // serde_json orders object keys, so the clause is deterministic
        // regardless of how the caller built the update payload.
        let (sets, args) = build_set_clause(
            Dialect::Mssql,
            &json!({ "total": { "increment": 5 }, "name": { "set": "x" } }),
            &|n| format!("?{}", n),
        )
        .expect("set clause");
        assert_eq!(sets, "[name] = ?1, [total] = [total] + ?2");
        assert_eq!(args, vec![json!("x"), json!(5)]);

        let (pg_sets, pg_args) = build_set_clause(
            Dialect::Postgres,
            &json!({ "total": { "increment": 5 }, "name": "Alice" }),
            &|n| format!("${}", n),
        )
        .expect("postgres set clause");
        assert_eq!(pg_sets, "\"name\" = $1, \"total\" = \"total\" + $2");
        assert_eq!(pg_args, vec![json!("Alice"), json!(5)]);
    }

    #[tokio::test]
    async fn postgres_update_numbers_where_after_set() {
        let _guard = crate::base::metadata::TEST_METADATA_LOCK.lock().unwrap();
        crate::base::set_adapter_metadata(AdapterMetadata::default());
        let pool = AnyPool::connect_lazy("postgres://postgres:pw@localhost:5432/app")
            .expect("lazy pg pool");
        let client = An5Adapter::from_pool(pool, "postgres://postgres:pw@localhost:5432/app").table("Widget");
        let (sql, bind) = client
            .build_update_sql(&UpdateArgs {
                data: json!({ "name": "Alice" }),
                r#where: Some(json!({ "id": "u1" })),
            })
            .expect("update sql");
        assert_eq!(sql, "UPDATE \"Widget\" SET \"name\" = $1 WHERE \"id\" = $2");
        assert_eq!(bind, vec![json!("Alice"), json!("u1")]);
    }

    #[tokio::test]
    async fn mysql_update_and_aggregate_sql() {
        let _guard = crate::base::metadata::TEST_METADATA_LOCK.lock().unwrap();
        crate::base::set_adapter_metadata(AdapterMetadata::default());
        let pool = AnyPool::connect_lazy("mysql://root:pw@localhost:3306/app")
            .expect("lazy mysql pool");
        let client = An5Adapter::from_pool(pool, "mysql://root:pw@localhost:3306/app").table("Widget");
        let (sql, bind) = client
            .build_update_sql(&UpdateArgs {
                data: json!({ "name": "Alice" }),
                r#where: Some(json!({ "id": "u1" })),
            })
            .expect("update sql");
        assert_eq!(sql, "UPDATE `Widget` SET `name` = ? WHERE `id` = ?");
        assert_eq!(bind, vec![json!("Alice"), json!("u1")]);
        assert_eq!(skip_only_limit_clause(Dialect::Mysql), " LIMIT 18446744073709551615");
        assert_eq!(
            format_aggregate_expr(Dialect::Mysql, "AVG", "total"),
            "CAST(AVG(`total`) AS DOUBLE)"
        );
        assert_eq!(
            format_aggregate_expr(Dialect::Mysql, "SUM", "total"),
            "CAST(SUM(`total`) AS DOUBLE)"
        );
        let mut agg_row = json!({ "_sum_total": 390.0, "_avg_total": 97.5 })
            .as_object()
            .unwrap()
            .clone();
        normalize_mysql_sum_fields(&mut agg_row, &["total".to_string()], "_sum_");
        assert_eq!(agg_row["_sum_total"].as_i64(), Some(390));
        assert!((agg_row["_avg_total"].as_f64().unwrap() - 97.5).abs() < 1e-6);

        crate::base::set_adapter_metadata(AdapterMetadata {
            model_fields: HashMap::from([(
                "Post".to_string(),
                json!({
                    "id": { "ts": "string", "isId": true },
                    "published": { "ts": "boolean" },
                    "title": { "ts": "string" }
                }),
            )]),
            ..Default::default()
        });
        assert_eq!(
            build_select_projection("Post", Dialect::Mysql, &[], true),
            "`id`, CAST(`published` AS SIGNED) AS `published`, `title`"
        );
        assert_eq!(
            build_select_projection("NoSuchModel", Dialect::Mysql, &[], true),
            "*"
        );
        let mut rows = vec![json!({ "id": "p1", "published": 1, "title": blob_value(b"Author bio") })
            .as_object()
            .unwrap()
            .clone()];
        normalize_mysql_rows("Post", &mut rows);
        assert_eq!(rows[0]["published"], Value::Bool(true));
        assert_eq!(rows[0]["title"], Value::String("Author bio".to_string()));
    }

    #[test]
    fn selected_fields_detects_relations() {
        let _guard = crate::base::metadata::TEST_METADATA_LOCK.lock().unwrap();
        crate::base::set_adapter_metadata(AdapterMetadata {
            relation_map: HashMap::from([(
                "User".to_string(),
                HashMap::from([(
                    "orders".to_string(),
                    RelationDef {
                        model_name: "Order".to_string(),
                        relation_type: "many".to_string(),
                        foreign_key: "user_id".to_string(),
                        local_key: "id".to_string(),
                    },
                )]),
            )]),
            ..Default::default()
        });

        let (scalar_cols, scalar_has_rel) =
            selected_fields("User", Some(&json!({ "id": true, "created_at": true })));
        assert!(!scalar_has_rel);
        assert!(scalar_cols.contains(&"created_at".to_string()));

        let (rel_cols, rel_has_rel) = selected_fields(
            "User",
            Some(&json!({ "id": true, "orders": { "take": 1 }, "_count": true })),
        );
        assert!(rel_has_rel);
        assert_eq!(rel_cols, vec!["id".to_string()]);
    }

    #[test]
    fn project_fields_keeps_selection() {
        let mut row = json!({ "id": 1, "name": "a", "email": "b", "orders": [1] })
            .as_object()
            .unwrap()
            .clone();
        project_fields(
            &mut row,
            &json!({ "id": true }),
            Some(&json!({ "orders": true })),
        );
        assert_eq!(row.len(), 2);
        assert!(row.contains_key("id"));
        assert!(row.contains_key("orders"));
    }

    #[test]
    fn parses_vector_strings() {
        assert_eq!(parse_vector("[1.0, 2.5]"), Some(vec![1.0, 2.5]));
        assert_eq!(parse_vector("[]"), Some(vec![]));
    }

    #[test]
    fn split_relations_uses_metadata() {
        let _guard = crate::base::metadata::TEST_METADATA_LOCK.lock().unwrap();
        crate::base::set_adapter_metadata(AdapterMetadata {
            relation_map: HashMap::from([(
                "Order".to_string(),
                HashMap::from([(
                    "user".to_string(),
                    RelationDef {
                        model_name: "User".to_string(),
                        relation_type: "one".to_string(),
                        foreign_key: "user_id".to_string(),
                        local_key: "id".to_string(),
                    },
                )]),
            )]),
            ..Default::default()
        });
        let (scalars, rels) = split_relation_writes(
            "Order",
            json!({ "total": 10, "user": { "connect": 1 } })
                .as_object()
                .unwrap(),
        );
        assert!(scalars.contains_key("total"));
        assert!(rels.contains_key("user"));
    }

    #[test]
    fn normalizes_string_declared_types() {
        assert!(is_string_declared_type("VARCHAR(64)?"));
        assert!(is_string_declared_type("CHAR(36) NOT NULL"));
        assert!(is_string_declared_type("nchar(16)"));
        assert!(is_string_declared_type("ntext"));
        assert!(is_string_declared_type("citext"));
        assert!(is_string_declared_type("str?"));
        assert!(!is_string_declared_type("INTEGER"));
        assert!(!is_string_declared_type("context_id"));
    }

    #[test]
    fn duplicate_key_error_filters_non_unique_constraints() {
        let dup: Box<dyn std::error::Error + Send + Sync> =
            "UNIQUE constraint failed: users.email".into();
        let not_null: Box<dyn std::error::Error + Send + Sync> =
            "NOT NULL constraint failed: users.name".into();
        assert!(is_duplicate_key_error(dup.as_ref()));
        assert!(!is_duplicate_key_error(not_null.as_ref()));
    }
}
