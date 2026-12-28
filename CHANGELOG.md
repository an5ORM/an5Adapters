# Changelog

## [Unreleased]

### Added
- **Expanded Tier 1 live PostgreSQL integration tests (`test/live-db.integration.test.js`, `test/python/live_db.py`)**: Added live PostgreSQL checks for `updateMany` / `update_many` clearing columns to `NULL`, `skipDuplicates` / `skip_duplicates` (ignoring `23505` unique violations while propagating `23502` `NOT NULL` errors), and concurrent pooled transactions (`Promise.all`) in TypeScript.
- **npm provenance attestation in release workflow (`.github/workflows/ci-release.yml`)**: Enabled `permissions: { contents: read, id-token: write }` and `npm publish --provenance --access public` on the `publish-npm` job for supply-chain verification on future npm releases.
- **Tier 1 live PostgreSQL edge-case integration tests (`test/live-db.integration.test.js`, `test/python/live_db.py`)**: Added live PostgreSQL checks for `NUMERIC(18, 4)` decimal precision round-trips, `TIMESTAMPTZ` UTC instant preservation from non-UTC offsets (`+07:00`), `NULL` filtering (`equals: null` / `not: null`) and update-to-null, and foreign-key violation rejection with transaction rollback verification in both TypeScript and Python adapter suites.
- **Runtime metadata `contractVersion` / `contract_version` compatibility checks (`typescript/src/base/metadata.ts`, `typescript/src/an5Adapter.ts`, `python/base/metadata.py`)**: Exported `SUPPORTED_CONTRACT_MAJOR = 1` and `assertCompatibleContractVersion()` / `assert_compatible_contract_version()`, validating generated metadata inside `setAdapterMetadata()` / `tryAutoLoadMetadata()` and `set_adapter_metadata()`. Legacy metadata without a version field remains accepted; malformed or mismatched major versions fail fast with an explicit upgrade/regenerate error. Verified in `test/contract-version.test.js` and `test/python/metadata_contract.py` (wired into `scripts/python-tests.js`).
- **Unified `listVectorCollections` / `ListVectorCollections` discovery across Python, Go, .NET, Rust, Java, Kotlin, and Swift (`python/`, `golang/`, `dotnet/`, `rust/`, `java/`, `kotlin/`, `swift/`)**: Added `list_vector_collections` (Python, Rust), `ListVectorCollections` / `ListVectorCollectionsAsync` (Go `CollectionLister` & .NET `HttpVectorStoreClient`), and `listVectorCollections` (Java `VectorStoreProvider`, Kotlin `VectorProviders`/`An5`, Swift `HttpVectorStoreClient`/`An5Adapter`) across all 6 external vector store providers (`NBase`, `Qdrant`, `Chroma`, `Pinecone`, `Weaviate`, `Milvus`) plus `An5Adapter` with configured collection/namespace fallback while preserving existing raw NBase `listCollections` methods; verified across offline mock HTTP wire tests in `vector_providers.py`, `vector_test.go`, `Program.cs`, `rust/src/vector/mod.rs`, `An5AdaptersSmoke.java`, `An5Smoke.kt`, and `RuntimeSmokeTests.swift`.
- **Unified `listCollections()` & `An5Adapter.$listVectorCollections()` discovery across all 6 TypeScript vector store providers (`typescript/src/vector/{types,qdrant,chroma,pinecone,weaviate,milvus,index}.ts`, `typescript/src/an5Adapter.ts`)**: Added optional `listCollections(): Promise<string[]>` on `VectorStoreProvider` and implemented live collection/namespace discovery across `QdrantVectorClient` (`GET /collections`), `ChromaVectorClient` (`GET .../collections`), `PineconeVectorClient` (`POST /describe_index_stats` non-empty namespaces), `WeaviateVectorClient` (`GET /v1/schema` classes), `MilvusVectorClient` (`POST /v2/vectordb/collections/list`), and `NBaseVectorStoreAdapter` (`NBaseVectorClient.listCollections()`), plus `An5Adapter.$listVectorCollections()` with configured collection/namespace fallback; verified across all 6 providers in `test/vector-providers.test.js`.
- **Cross-language `TableClient` NBase BM25/hybrid `vectorSearch` & `textField` `indexVectors` parity across Python, Go, .NET, Rust, Java, Kotlin, and Swift (`python/`, `golang/`, `dotnet/`, `rust/`, `java/`, `kotlin/`, `swift/`)**: Forwarded NBase BM25 text search (`text`), dense + text hybrid RRF search (`alpha`, `rrfK`, `rerank`, `includeText`), and indexed row text extraction (`textField` in `indexVectors` / `index_vectors` / `index_vectors_with_text`) through `TableClient` and `ViewClient` across all 7 non-TypeScript adapter runtimes while keeping all existing dense `vectorSearch` / `indexVectors` call sites and struct literals backwards-compatible, added `set_vector_store()` on Python `An5Adapter`, guarded non-NBase or vectorless calls against silently ignoring `text`, and hydrated relational SQL rows in hit-rank order on sidecar adapters; verified across offline sidecar/NBase wire tests in `vector_providers.py`, `table_client_test.go`, `Program.cs`, `sqlite_vector.rs`, `An5AdaptersSmoke.java`, `An5Smoke.kt`, and `RuntimeSmokeTests.swift`.
- **Cross-language NBase collection management & BM25/hybrid search parity across Python, Go, .NET, Rust, Java, Kotlin, and Swift (`python/nbase/`, `golang/vector/`, `dotnet/NBase/`, `rust/src/vector/`, `java/.../nbase/`, `kotlin/.../VectorProviders.kt`, `swift/.../NBase.swift`)**: Added NBase v1.26+ collection lifecycle methods (`listCollections` / `list_collections`, `getCollection` / `get_collection`, `createCollection` / `create_collection` with `dim` 1..65536 / metric / non-negative `cacheSize` validation, `deleteCollection` / `delete_collection` guarding `"default"`, `collectionExists` / `collection_exists`, and `ensureCollection` / `ensure_collection` over HTTP 404 fallback) plus BM25 text search (`searchText` / `search_text`) and dense + text hybrid search (`searchHybrid` / `search_hybrid` with `alpha`, `rrfK`, `rerank`, `includeText`, and per-call collection overrides) across all 7 non-TypeScript adapter runtimes; verified across offline HTTP wire tests in `vector_providers.py`, `nbase_test.go`, `Program.cs`, `sqlite_vector.rs`, `An5AdaptersSmoke.java`, `An5Smoke.kt`, and `RuntimeSmokeTests.swift`.
- **Direct GitHub channel sync for `@n2flowjs/nbase` SDK (`scripts/sync-nbase-sdk.js`, `typescript/src/nbase/vendor/`, `typescript/src/nbase/upstream.json`, `typescript/src/nbase/client.ts`)**: Added `npm run sync:nbase -w an5Adapters` and `npm run check:nbase -w an5Adapters` (`--check`, `--offline`, `--ref <branch|tag|sha>`) to fetch and SHA-256-verify `sdk/nodejs/{src/index.js,types/index.d.ts,package.json}` directly from `https://github.com/N2FlowJS/nbase` (pinned to commit `f05dfb7`) without relying on the npm registry, preserving zero runtime dependencies and CommonJS + browser compatibility. Synced upstream collection parity from `N2FlowJS/nbase@acd1c80` into `NBaseVectorClient`: `collectionExists()`, `ensureCollection()`, `add()`, non-negative integer `cacheSize` validation in `createCollection()`, and default-collection deletion guard in `deleteCollection()`; verified in `test/nbase.test.js`.
- **Full `@n2flowjs/nbase` SDK parity in TypeScript `NBaseVectorClient` & `AdapterTableClient` (`typescript/src/nbase/client.ts`, `index.ts`, `ids.ts`, `an5Adapter.ts`)**: Expanded `NBaseVectorClient` (zero runtime dependencies, CommonJS + browser compatible) with multi-collection management & scoped routing (`listCollections`, `getCollection`, `createCollection`, `deleteCollection`, `collection(name)`, plus `?collection=`/`?namespace=` parsing), full batch CRUD/patch (`addMany`, `upsert`, `patch`, `patchMany`, `getMany`, `existsMany`, `deleteMany`, `deleteByFilter`, `count`), metadata and searchable-text helpers (single + batch), full search suite (`searchBatch`, `searchMetadata`, `searchSimilar`, `searchRadius`, `searchRadiusBatch`, `searchText`, `searchTextBatch`, `searchHybrid`, `searchHybridBatch`, `searchRelationships`, `searchCommunities`, `distance`, `rerank`), administration & cache controls (`save`, `checkpoint`, `compact`, `rebuild`, `configureCache`, `setCacheCapacity`, `clearCache`), NDJSON export/import (`exportNdjson`, `exportVectors`, `importNdjson`, `importVectors`), agent memory & MCP helpers (`remember`, `recall`, `listMemories`, `forget`, `mcpConfig`), `redirect: 'error'` token protection, reserved metadata key rejection, and `uint64` precision preservation for `src`/`dst` relationship IDs; wired `AdapterTableClient.vectorSearch()` (hybrid text, collection scoping, rerank/alpha/rrfK/efSearch/maxDistance) and `indexVectorsInNBase()` / `indexVectors()` (`textField`, `collection`, `upsert`); verified in `test/nbase.test.js`.

### Fixed
- **IPv6 host/port parsing & URI bracketing in Python MySQL/MSSQL providers (`python/mysql/provider.py`, `python/mssql/provider.py`)**: Added `_split_host_and_port()` and IPv6 URI bracketing in Python MySQL and updated `_split_host_port()` in Python MSSQL so bare and bracketed IPv6 literals (`::1`, `2001:db8::1`, `[::1]:3307`, `::1,1435`) parse without truncating hosts or leaving stray brackets. Verified in `test/python/mysql_mssql_dsn.py`.
- **Prototype-key parameter safety in `transformPostgresParams()` & IPv6 ADO parsing in PostgreSQL/MSSQL engines (`typescript/src/postgres/engine.ts`, `typescript/src/mssql/engine.ts`)**: Switched `transformPostgresParams()`'s parameter index cache from a plain object to `Map` so parameter names such as `@toString` or `@constructor` cannot resolve to `Object.prototype` functions, and updated PostgreSQL `splitHostAndPort()` and MSSQL `parseHostPort()` to preserve unbracketed IPv6 literals (`::1`, `2001:db8::1`) cleanly instead of splitting on the final `:`. Verified in `test/postgres-pool.test.js` and `test/tx-and-params.test.js`.
- **IPv6 host/port parsing & ADO `SSL Mode` normalization (`typescript/src/mysql/engine.ts`, `python/postgres/provider.py`)**: Added `splitMysqlHostAndPort()` for bracketed/unbracketed IPv6 MySQL ADO strings (`[::1]:3307`, `::1`, `::1,3309`) and added `_split_host_and_port()` + `_normalize_sslmode()` in Python PostgreSQL DSN normalization (`verify-full`, `verify-ca`, `require`, IPv6 bracketing). Verified in `test/mysql-params.test.js` and `test/python/postgres_dsn.py`.
- **MSSQL `MssqlEngine.beginTransaction()` cleanup & double-settlement guard (`typescript/src/mssql/engine.ts`)**: Added best-effort `tx.rollback()` cleanup when `tx.begin()` throws (re-throwing the original error) and a `settled` guard across `commit()`/`rollback()`. Added offline unit tests covering MSSQL transaction safety and `transformPostgresParams()` (`::jsonb`, dollar quotes, comments, literals, reused/missing params) in `test/tx-and-params.test.js`.
- **TypeScript `$transaction` / SQLite rollback safety & PostgreSQL `vectorSearch` guards (`typescript/src/an5Adapter.ts`, `typescript/src/sqlite/engine.ts`, `python/table_client.py`)**: Preserved the original application/commit error in `An5Adapter.$transaction()` when `rollback()` fails, ensured `SqliteEngine.beginTransaction().rollback()` marks `done = true` in `finally`, restricted PostgreSQL `vectorSearch()` with `${col} IS NOT NULL AND (...)` plus `take <= 0` short-circuiting, and replaced Python `vector_search()`'s blanket `except Exception` on native PostgreSQL/MSSQL queries with `_is_unsupported_native_vector_error()` so genuine database/connection errors propagate instead of triggering full-table `find_many()`. Verified in `test/postgres-pool.test.js` and `test/python/tx_safety.py`.
- **MySQL `MysqlEngine` transaction pool-leak prevention & Python `transaction()` error preservation (`typescript/src/mysql/engine.ts`, `python/an5_adapter.py`)**: Released or destroyed pooled `mysql2` connections in `finally` on failed `beginTransaction()`/`commit()`/`rollback()` with a double-release guard, and prevented failed `conn.rollback()` or `_set_autocommit(conn, True)` cleanup in Python `An5Adapter.transaction()` from masking the original business exception while always clearing `_txn_conn` and closing owned connections. Verified in `test/mysql-pool.test.js` and `test/python/tx_safety.py`.
- **PostgreSQL `PostgresEngine` transaction pool-leak prevention & URI `connectionTimeoutMillis` forwarding (`typescript/src/postgres/engine.ts`)**: Released pooled `pg` clients in `finally` on failed `BEGIN`/`COMMIT`/`ROLLBACK` (passing `ROLLBACK` errors to `client.release(err)` to discard broken sockets), added a double-release guard, and forwarded `connectionTimeout` as `connectionTimeoutMillis` for `postgres://` / `postgresql://` URIs. Verified in `test/postgres-pool.test.js`.
- **Python `AdapterTableClient.update()` / `update_many()` silently skipping explicit `None` values (`python/table_client.py`)**: Removed `if val is not None:` guards before `_append_update_set()` so explicit `None` entries in plain `dict` payloads (including `{"col": None}` and relation `disconnect`) emit SQL `SET col = NULL` instead of being dropped. Unset `None` fields on generated dataclasses continue to be omitted by `_normalize_dataclass_dict()`. Caught by the new Tier 1 live PostgreSQL integration test in `test/python/live_db.py`.
- **Swift adapter `An5Adapter` external `VectorStore` routing, `indexVectors`, `vectorHealth`, and vector-only driver guards (`swift/Sources/An5Adapters/`)**: Wired `An5Adapter` (auto-detecting vector URIs in `init(path:)`, `init(vectorConnectionString:transport:)`, `init(vectorStore:)`, `setVectorStore()`, `vectorHealth()`, `vectorStoreOnly`, `hasRelationalEngine`, and `requireDriver()` `An5Error.configuration` guards on `query`, `execute`, `queryColumnType`, and `transaction`), `HttpVectorStoreClient` (`idField`/`modelField` via `?idField=`/`?modelField=`, `withCollection()`, per-call `collection`/`namespace` overrides on `upsert`/`search`/`delete`, and custom-key `NBaseIds.resolve` in `nbaseSearch`), and `TableClient` / `ViewClient` (`indexVectors()` batched upserts and `vectorSearch(..., collection:namespace:)` returning vector-only metadata hits, hydrating relational rows in hit-rank order via `WHERE <pk> IN (...)` with decoded BLOB vectors, and falling back cleanly to SQLite/SQL/in-memory ranking on provider failure), completing external `VectorStore` parity across all 8 runtime adapters; verified in `RuntimeSmokeTests.swift`.
- **Java & Kotlin adapter `An5Adapter`/`An5` external `VectorStoreProvider` routing, `indexVectors`, `vectorHealth`, structured `search()`, and vector-only guards (`java/src/main/java/an5/adapters/`, `kotlin/src/main/kotlin/an5/adapters/`)**: Added `VectorStoreProvider.search()` (normalized `SearchHit` parsing across NBase, Qdrant, Chroma, Pinecone, Weaviate, and Milvus), `withCollection()`, `?idField=`/`?modelField=` parsing (`idField()`/`modelField()` + `NBaseVectorProvider.resolveNBaseId(...)` 4-arg overload), and per-call collection overrides on `upsert()`/`delete()`; wired `An5Adapter` (`createVector()`, `An5Adapter(store, connStr)`, `vectorStore()`, `setVectorStore()`, `isVectorStoreOnly()`, `hasRelationalEngine()`, `vectorHealth()`, and `requireRelationalDb()` `IllegalStateException` guards on SQL/transaction calls), `An5TableClient` / `An5ViewClient` (`indexVectors()`, 7-arg `vectorSearch(..., collection, namespace)` with vector-only metadata return, rank-preserving `WHERE <pk> IN (...)` SQL hydration with decoded vectors, and automatic fallback to SQL/in-memory ranking on `IOException`/`InterruptedException`), and matching Kotlin `An5` / `TableClient` / `ViewClient` wrappers (`indexVectors()`, `vectorHealth()`, `vectorStore`, `isVectorStoreOnly`, `setVectorStore()`, and `collection`/`namespace` `vectorSearch()` parameters); verified in `An5AdaptersSmoke.java` and `An5Smoke.kt`.
- **Rust adapter `An5Adapter` external `VectorStore` routing, `index_vectors`, `vector_health`, and vector-only nil-pool guards (`rust/src/adapter.rs`, `rust/src/lib.rs`, `rust/src/vector/mod.rs`, `rust/src/vector/nbase.rs`)**: Wired `An5Adapter` (`connect()` auto-detecting `is_vector_connection_string`, `connect_vector()`, `from_vector_store()`, `set_vector_store()`, `with_vector_store()`, `vector_store()`, `is_vector_store_only()`, `has_relational_engine()`, `vector_health()`) and `TableClient::vector_search()` / `vector_search_with_scope()` (and `ViewClient::vector_search_with_scope()`) to route queries through an attached `VectorStoreProvider` (`NBase`, `Qdrant`, `Chroma`, `Pinecone`, `Weaviate`, `Milvus`), return vector-only metadata + `distance` without a SQL pool, hydrate relational rows in hit-rank order via `WHERE <pk> IN (...)` with `decode_vector_rows()` and automatic fallback to native SQL/in-memory scoring on `VectorProviderError`, added `TableClient::index_vectors()` (`IndexVectorsArgs`) with batch chunking, added `id_field()`/`model_field()` (`?idField=`/`?modelField=`) + empty-collection filtering/NBase `namespace` fallback on `HttpVectorClient`, and added `require_pool()` guards on `query_raw()`, `execute_raw()`, `execute_insert()`, `transaction()`, and `connect_check()`; verified in `rust/src/vector/mod.rs` and `rust/tests/sqlite_vector.rs`.
- **`.NET` adapter `VectorStore` routing, NBase per-call collection overrides, `IndexVectors`, and vector-only nil-engine guards (`dotnet/An5Adapter.cs`, `dotnet/Vector/VectorProviders.cs`, `dotnet/NBase/NBaseVectorProvider.cs`)**: Wired `An5Adapter` (`CreateVector()`, `SetVectorStore()`, `VectorStore`, `VectorStoreOnly`, `VectorHealthAsync()`/`VectorHealth()`) and `AdapterTableClient<T>.VectorSearch()` (`Collection`/`Namespace` on `VectorSearchArgs`) to detect vector connection strings (`nbase://`, `qdrant://`, `chroma://`, `pinecone://`, `weaviate://`, `milvus://`), return metadata + `distance` directly in `VectorStoreOnly` mode (supporting both `Dictionary<string, object>` and POCO models), hydrate relational rows in vector rank order via `WHERE <pk> IN (...)` in sidecar mode with automatic fallback to SQL/in-memory ranking when the external vector store fails, and unwrap `JsonElement` values cleanly; added `IndexVectorsAsync()`/`IndexVectors()` (`IndexVectorsArgs`), `IdField`/`ModelField` on `IVectorStoreProvider`, per-call `collection` forwarding in `NBaseVectorProvider` (`NBasePath()`, `NBaseUpsertAsync()`, `NBaseSearchAsync()`, `NBaseDeleteAsync()`), and `InvalidOperationException` guards on relational methods in vector-only mode; verified in `test/dotnet/Program.cs`.
- **Go adapter `VectorStore` routing, sidecar row hydration, `IndexVectors`, and vector-only nil-DB guards (`golang/an5_adapter.go`, `golang/table_client.go`)**: Wired `TableClient.VectorSearch()` (plus `Collection`/`Namespace` fields on `VectorSearchArgs`) and `An5Adapter.VectorSearch()` to route queries through an attached `VectorStoreProvider` (returning metadata + `distance` directly in `VectorStoreOnly` mode, hydrating relational rows in rank order via `WHERE <pk> IN (...)` and decoding vectors in sidecar mode, and falling back to relational SQL/in-memory ranking on `*vector.VectorProviderError`), added `TableClient.IndexVectors()` (`IndexVectorsArgs`) for batched vector upserts from relational tables, and added explicit nil-DB guards in `Connect()`, `QueryRaw()`, `ExecuteRaw()`, and `Transaction()` so vector-only adapters never panic on `a.DB`; verified in `golang/table_client_test.go`.
- **NBase multi-collection scoping parity across Python, .NET, Go, Rust, Java, Kotlin, and Swift (`python/`, `dotnet/`, `golang/`, `rust/`, `java/`, `swift/`)**: Fixed NBase connection parsing and request routing so `?collection=` / `?namespace=` query parameters (and per-call `collection`/`namespace` overrides in Python, Go, and Rust, excluding empty or `"default"`) route `/api/vectors`, `/api/search`, and `/api/vectors/<id>` through `/api/collections/<name>/...` while keeping `/health` unscoped and validating collection names against `[A-Za-z0-9_-]{1,64}` (also ignoring non-collection URL path segments across `.NET`, Rust, Java, and Swift, and forwarding/returning `text` payloads in Python `NBaseVectorClient`); verified across offline HTTP wire round-trips in `vector_providers.py`, `Program.cs`, `vector_test.go`, `rust/src/vector/mod.rs`, `An5AdaptersSmoke.java`, `An5Smoke.kt`, and `RuntimeSmokeTests.swift`.
- **Java, Kotlin, and Swift `TableClient` CRUD safety, projections, duplicate-only `skipDuplicates`, and PK type normalization (`java/`, `kotlin/`, `swift/`)**: Added `delete` / `upsert` `include`/`select` projection forwarding (`An5Query` overloads in Java, `QueryBuilder` blocks in Kotlin, and defaulted `query: Query = Query()` parameters in Swift), rejected missing or empty `delete` filters before querying or mutating (returning `null`/`nil` when unmatched and resolving projections before deletion), restricted `createMany(..., skipDuplicates)` to ignore only dialect-specific unique/primary-key constraint violations (`23505`, `2627`, `2601`, `1062`, `2067`, `1555`, and matching messages while rethrowing `NOT NULL`/`FOREIGN KEY`/`CHECK` errors), and normalized trailing/leading type modifiers (`?`, `*`, `[...]`, `(...)`, `null`/`not null`) before exact string PK matching (`string`, `str`, `uuid`, `uniqueidentifier`, `nvarchar`, `varchar`, `char`, `nchar`, `text`, `ntext`, `citext`), completing CRUD safety & projection parity across all 8 adapter runtimes; verified in `An5AdaptersSmoke.java`, `An5Smoke.kt`, and `RuntimeSmokeTests.swift`.
- **Rust `TableClient` `delete()` with projections/empty-`where` guard, `create_with_projections()`, `upsert_with_projections()`, strict `create_many_skip_duplicates()`, and PK type normalization (`rust/src/adapter.rs`, `rust/src/lib.rs`)**: Added `DeleteArgs` and `TableClient::delete()` rejecting empty or missing `where` filters before querying or mutating, returning `Ok(None)` when unmatched, and resolving `include`/`select` before deletion; extracted shared `finalize_rows()` helper across `find_many()`, `create_with_projections()`, and `upsert_with_projections()`; added `is_duplicate_key_error()` + `create_many_skip_duplicates()` skipping only dialect-specific unique/primary-key constraint violations while rethrowing `NOT NULL`/other errors; and normalized trailing modifiers (`?`, `*`, `[...]`, `null`/`not null`) in `is_string_declared_type()` (`string`, `str`, `uuid`, `uniqueidentifier`, `nvarchar`, `varchar`, `char`, `nchar`, `text`, `ntext`, `citext`); verified in `rust/src/adapter.rs` and `rust/tests/sqlite_crud.rs`.
- **`.NET` `AdapterTableClient` `Delete`/`Upsert` projections, empty `Delete` guard, strict `SkipDuplicates`, and PK type normalization (`dotnet/An5Adapter.cs`)**: Added `Include` and `Select` properties to `DeleteArgs` and `UpsertArgs`, extracted shared `FinalizeRows()` / `FinalizeSingleRow()` projection helpers across `FindMany()`, `Create()`, and `Update()`, forwarded `Include` and `Select` through `Delete()` (evaluated before row removal so relations resolve safely) and both branches of `Upsert()`, rejected missing or empty `Delete()` filters with `ArgumentException` before executing SQL, restricted `CreateMany(..., SkipDuplicates = true)` via `IsDuplicateKeyError()` to ignore only dialect-specific unique/primary-key constraint violations while rethrowing `NOT NULL`/other SQL errors, and tightened `IsStringIdType()` to strip modifiers (`?`, `*`, `[...]`, `(...)`, `null`/`not null`) before exact matching; verified in `test/dotnet/Program.cs`.
- **Go `TableClient` `Delete`/`Upsert` projections, strict `SkipDuplicates`, and PK type normalization (`golang/table_client.go`)**: Added `Include` and `Select` fields to `DeleteArgs` and `UpsertArgs` and forwarded them in `TableClient.Delete()` and `TableClient.Upsert()`, rejected empty `Delete` filters (`"delete requires a non-empty where filter"`), added `isDuplicateKeyError()` so `CreateMany(..., SkipDuplicates: true)` skips only dialect-specific unique/primary-key violations instead of swallowing `NOT NULL`/connection errors, and updated `isStringIdType()` to normalize `*`/`?`/`(...)` modifiers before matching exact string ID types (`char`, `nchar`, `ntext`, `nvarchar`, `varchar`, `uuid`, `uniqueidentifier`, `text`, `string`); verified in `golang/table_client_test.go`.
- **Python `AdapterTableClient` `delete`/`upsert` projections, `skip_duplicates` filtering, and PK normalization (`python/table_client.py`)**: Added `include` and `select` support to `AdapterTableClient.delete()` and `AdapterTableClient.upsert()`, rejected empty `delete(where={})` filters (`ValueError`), guarded `update()` against `None` rows before executing nested relation writes or eager includes, restricted `create_many(..., skip_duplicates=True)` to catch only dialect-specific unique/primary-key constraint errors (`_is_duplicate_key_error`) instead of swallowing `NOT NULL`/connection errors, and normalized parameterized/nullable SQL/Python types in `_is_string_id_field()` (`Optional[str]`, `NVARCHAR(64)`, `CHAR(36)`); verified in `test/python/query_semantics.py`.
- **TypeScript adapter `delete`/`upsert` projections, parameterized PK UUID generation, and SQL-aware positional raw queries (`typescript/src/an5Adapter.ts`, `typescript/src/base/sql.ts`)**: Forwarded `include` and `select` options in `AdapterTableClient.delete()` and `AdapterTableClient.upsert()`, rejected empty `delete({ where: {} })` filters, and guarded `AdapterTableClient.update()` against `null` rows so `resolveIncludes` never runs on unmatched records; extracted shared `isAutoStringIdField()` normalization across `create()` and `createMany()` so parameterized/nullable SQL string `@id` fields (`NVARCHAR(64)`, `CHAR(36)`, `'VARCHAR(36)?'`) generate UUIDs; extracted literal/comment/dollar-quote-aware `preparePositionalRawQuery()` (sharing `transformSqlOutsideLiterals()` with `substituteNamedParameters()`) so PostgreSQL `$N` placeholders handle reuse/out-of-order bindings and SQLite/MySQL `?` placeholders translate cleanly without corrupting string literals; and added `$queryRawUnsafe`/`$executeRaw`/`$executeRawUnsafe` parity to `An5AdapterTx` for `$transaction` and `$begin` sessions; verified in `test/query-semantics.test.js`.
- **Google Sheets `SheetsTableClient` primary-key header creation, parameterized/numeric ID generation, and write `select` projection (`typescript/src/googlesheets/tableClient.ts`)**: Normalized SQL/TypeScript type names when resolving string primary keys (so parameterized types such as `NVARCHAR(64)` and nullable `'string?'` generate UUIDs cleanly), assigned sequential numeric primary keys for omitted integer `@id` columns on `create`/`createMany` (including empty `{}` creates), ran `assignIds()` before collecting `createMany()` header columns and merged schema columns via `mergeHeaderColumns()` so new sheets include generated IDs and schema fields on row 1, and added consistent `projectRow(..., select)` handling across `findUnique`, `create`, `update`, `delete`, and `upsert`; verified in `test/query-semantics.test.js`.
- **Swift adapter `TableClient.create()` DB-generated / auto-increment primary keys & empty default inserts (`swift/Sources/An5Adapters/TableClient.swift`)**: Stopped assigning UUID strings to non-string or untyped primary keys (resolving `isId` and common `id` naming fallbacks via `resolveIdField()` and checking SQL/declared types in `isStringIdField()`), added `DEFAULT VALUES` support for empty `create([:])` payloads, sorted insert columns deterministically, and retrieved DB-generated rows via `INSERT ... RETURNING *` (PostgreSQL/SQLite), `INSERT ... OUTPUT INSERTED.*` with trigger-table fallback (SQL Server), and a sorted `ORDER BY <id> DESC` fallback when drivers return no insert rows, completing DB-generated PK parity across all 8 runtime adapters.
- **Rust adapter `TableClient::create()` MySQL `last_insert_id()`, empty defaults, and array-metadata PK parity (`rust/src/adapter.rs`)**: Unified primary-key metadata resolution across both object and array `model_fields` shapes (`resolve_id_field_meta`, prioritizing `isId: true` markers and skipping null/unset numeric PKs), added empty `data` `DEFAULT VALUES` / `() VALUES ()` support, implemented `last_insert_id()` retrieval via `execute_insert()` on MySQL, prevented swallowing non-`RETURNING` SQL constraint errors before fallback, and added an `ORDER BY <id> DESC` fallback when insert metadata is absent.
- **`.NET` adapter `An5Metadata.ResolveIdField` & `AdapterTableClient<T>.Create()` DB-generated / auto-increment primary keys (`dotnet/Base/Core.cs`, `dotnet/An5Adapter.cs`, `dotnet/*/*Engine.cs`)**: Added `ResolveIdField` metadata lookup (prioritizing explicit `isId: true` markers), omitted unset `0` numeric primary keys on `Create(T entity)` and empty `Data` on `Create(CreateArgs)` (`DEFAULT VALUES` / `() VALUES ()`), retrieved DB-generated rows via `RETURNING *` (PostgreSQL/SQLite), `OUTPUT INSERTED.*` with trigger-table fallback (SQL Server), `LastInsertedId` via `ExecuteInsert` (MySQL), and `ORDER BY <id> DESC` fallback, plus unwrapped `Nullable<T>` in `SqliteEngine`/`PostgresEngine`/`MssqlEngine` `QueryRaw<T>`.
- **Java & Kotlin adapters `An5TableClient.create()` DB-generated / auto-increment primary keys & empty default inserts (`java/src/main/java/an5/adapters/An5Adapter.java`, `An5TableClient.java`)**: Stopped assigning UUID strings to non-string or untyped primary keys (preventing `INTEGER`/`SERIAL`/`IDENTITY`/`AUTO_INCREMENT` failures across Java and Kotlin), added `DEFAULT VALUES` / `() VALUES ()` support for empty `create(emptyMap)`, and retrieved DB-generated rows via `INSERT ... RETURNING *` (PostgreSQL/SQLite), `INSERT ... OUTPUT INSERTED.*` with trigger-table fallback (SQL Server), `PreparedStatement.getGeneratedKeys()` via `executeInsert()` (MySQL), and an `ORDER BY <id> DESC` fallback when drivers/stubs return no insert metadata.
- **Python adapter `AdapterTableClient.create()` DB-generated / auto-increment primary keys & empty default inserts (`python/an5_adapter.py`, `python/table_client.py`)**: Stopped assigning UUID strings to non-string or untyped primary keys (preventing `INTEGER`/`SERIAL`/`IDENTITY`/`AUTO_INCREMENT` type mismatches and silent collisions), added `DEFAULT VALUES` / `() VALUES ()` support for `create({})`, and aligned inserted-row retrieval across dialects using `INSERT ... RETURNING *` (PostgreSQL/SQLite), `INSERT ... OUTPUT INSERTED.*` with trigger-table fallback (SQL Server), `cursor.lastrowid` via `_execute_insert` (MySQL), and an `ORDER BY <id> DESC` fallback when drivers/stubs return no insert metadata.
- **Go adapter `ResolveIdField` & `TableClient.Create()` DB-generated / auto-increment primary keys (`golang/base/metadata.go`, `golang/table_client.go`)**: Aligned Go's `TableClient.Create()` with TypeScript for auto-increment/identity/default primary keys and empty `CreateArgs{Data: {}}` inserts (`DEFAULT VALUES` / `() VALUES ()`), adding `base.ResolveIdField()` across all `ModelFields` shapes (prioritizing explicit `isId: true` markers without mutating caller input maps or generating UUID strings for non-string/untyped PKs) and retrieving inserted rows via `RETURNING *` (PostgreSQL/SQLite), `OUTPUT INSERTED.*` with trigger-table fallback (SQL Server), `LastInsertId()` lookup (MySQL), and an `ORDER BY <id> DESC` fallback for drivers/stubs that return no insert metadata.
- **`AdapterTableClient.create()` DB-generated / auto-increment primary key retrieval & empty default inserts (`typescript/src/an5Adapter.ts`)**: When `create()` omits a non-string/auto-increment primary key (`@default(autoincrement())`, `SERIAL`, `IDENTITY`, `AUTO_INCREMENT`) or passes empty `data: {}`, it no longer queries `findFirst({ where: { id: undefined } })` (which dropped `undefined` and returned the first matching table row). It now uses `INSERT ... RETURNING *` on PostgreSQL/SQLite, `INSERT ... OUTPUT INSERTED.*` on SQL Server (with automatic fallback for trigger-enabled tables), `ResultSetHeader.insertId` lookup on MySQL, and a deterministic `ORDER BY <id> DESC` fallback when a stub/driver returns no insert metadata, preventing duplicate-row collisions and misattached nested `create` relation writes.
- **`.NET` & Swift dialect detection parity for SQL Server `Data Source=...`, PostgreSQL ADO, and SQLite query URIs (`dotnet/Base/Core.cs`, `swift/Sources/An5Adapters/SQLBuilder.swift`)** — replaced unconditional `Contains("data source=")` SQLite matching in `.NET` `DialectDetector.Detect()` with `IsSqliteDataSource()` (matching `:memory:` and `.sqlite`/`.sqlite3`/`.db` values) and checked URL schemes + PostgreSQL `port=5432` cleanly so SQL Server `Data Source=sqlhost,1433;Initial Catalog=app` strings are no longer routed to `SqliteEngine`; updated Swift `Dialect.detect()` to match `mssql://`/`sqlserver://`, SQLite `Data Source=`/query-string filenames, and PostgreSQL ADO/libpq strings (`port=5432`, `Host=` + hints); verified in `test/dotnet/Program.cs` and `RuntimeSmokeTests.swift`.
- **Cross-language ADO & `file:` connection detection and normalization parity (`python/`, `java/`, `golang/`, `rust/`)** — aligned `detect_dialect()` (`python/base/dialects.py`), `Dialect.detect()` (`java/.../Dialect.java`), `DetectDialect()` (`golang/base/base.go`), and `Dialect::detect()` (`rust/src/base/dialect.rs`) with the TypeScript runtime to recognize PostgreSQL ADO/libpq strings (`Port=5432`, `Host=...` + `Database`/`DBName`/`SSL Mode`/`Username`), MySQL ADO flags (`AllowPublicKeyRetrieval=`, `AllowUserVariables=`), and SQLite `Data Source=:memory:` / `*.sqlite`/`*.sqlite3`/`*.db` strings (with query parameters) without misclassifying SQL Server `Data Source=<host>` as SQLite; also added SQLite `Data Source=...` normalization in `python/sqlite/provider.py` (`parse_connection_string()`), `JdbcUrls.sqliteUrl()`/`isMemory()`, and `NormalizeSqliteDsn()`, plus PostgreSQL ADO -> `jdbc:postgresql://...` conversion in `JdbcUrls.postgresUrl()` (covering Java and Kotlin).
- **TypeScript dialect detection & ADO/URI pool parity (`typescript/src/an5Adapter.ts`, `postgres/engine.ts`, `mysql/engine.ts`, `sqlite/engine.ts`)** — extracted `detectSqlDialect()` in `An5Adapter` to classify PostgreSQL ADO/libpq (`Port=5432`, `Host=...` + `Database`/`DBName`/`SSL Mode`/`Username`), MySQL ADO (`Port=3306`, `AllowPublicKeyRetrieval=`, `AllowUserVariables=`), and SQLite (`file:...`, `Data Source=:memory:` / `*.sqlite`/`*.sqlite3`/`*.db`) consistently with Python/.NET/Go/Agent/VS Code instead of falling back to `mssql`; added `buildPostgresPoolConfig()` for `pg.Pool` ADO semicolon parsing, extended `buildMysqlPoolOptions()` with ADO `mysql2` pool support and loopback `allowPublicKeyRetrieval`, and added `resolveSqliteFilePath()` for `file:`/`Data Source=`/`sqlite:` normalization; verified in `test/unit.test.js`.
- **MSSQL connection string parity (`typescript/src/mssql/engine.ts`)** — updated `parseMssqlConnectionString()` to accept RFC `sqlserver://`/`mssql://` URIs (with credentials, IPv6 hosts, database path segments, and query options) and schemaless ADO/ODBC keyword strings (`Server=host,port;Database=...`) alongside native semicolon-delimited `sqlserver://` strings, with safe percent-decoding and boolean/timeout option normalization.
- **SQL-aware `@name` parameter substitution (`typescript/src/base/sql.ts`, `postgres/engine.ts`, `mysql/engine.ts`, `googlesheets/sqlExecutor.ts`)** — extracted `substituteNamedParameters()` in `base/sql.ts` and consolidated `PostgresEngine` (`transformPostgresParams`), `MysqlEngine` (`transformMysqlParams`), and `substParams()` (also eliminating duplicate `transform` closures inside `beginTransaction()`) so `@name` substitution skips single-quoted string literals (`'alice@example.com'`, including MySQL `\'` and SQL `''` escapes), PostgreSQL `$tag$...$tag$` dollar-quotes, quoted/bracketed identifiers, `--`/`/* */` SQL comments, `@@` system variables (`SELECT @@version`), and undeclared `@var` references instead of corrupting queries and pushing spurious `null` parameters; verified in `test/query-semantics.test.js` and `test/unit.test.js`.
- **TypeScript `quote` / `quoteTable` cross-dialect normalization & `dbo.` parity (`typescript/src/base/sql.ts`, `typescript/src/an5Adapter.ts`)** — extracted `unwrapIdentifier()` and quote-aware `splitQualifiedTableName()` so `quote()` and `quoteTable()` unwrap `[...]`/`"..."`/`` `...` `` delimiters with doubled-quote unescaping before re-quoting for the target dialect, preserve dots inside quoted segments (`[odd].[na.me]`), strip SQL Server's default `dbo.` schema prefix on `sqlite` and `mysql` (matching all 7 other AN5 adapter runtimes), and escape malformed pre-bracketed strings rather than returning them verbatim; deduplicated `AdapterTableClient.tableName` and `rawTableName` onto these shared helpers, with cross-dialect quoting and live SQLite `dbo.` relation tests added in `test/query-semantics.test.js`.
- **README dependency & JDBC driver parity (`README.md`)** — updated Maven/Gradle/Swift snippet version examples from `0.2.14` to `0.3.2` and added `com.mysql:mysql-connector-j` across Java JDBC driver guidance.
- **TypeScript `An5Adapter` `mysql2://` dialect detection parity (`typescript/src/an5Adapter.ts`)** — recognized `mysql2://` URIs alongside `mysql://` and `mariadb://` in `An5Adapter` dialect selection so `createAn5Adapter({ connectionString: 'mysql2://...' }).dialect` resolves to `'mysql'` consistently with `buildMysqlPoolOptions()`, `@an5/orm` `detectProvider()`, and all non-TypeScript adapters instead of falling back to `'mssql'`; verified in `test/unit.test.js`.
- **Kotlin `VectorProviders` ergonomic overloads and hardened 6-provider offline smoke tests (`kotlin/src/main/kotlin/an5/adapters/VectorProviders.kt`, `kotlin/src/test/kotlin/an5/adapters/An5Smoke.kt`)** — added `nbaseId(model, id)` and `record()` overloads on `VectorProviders`, expanded `An5Smoke.kt` `vectorProvidersOffline()` to verify percent-decoded URL paths (`qdrant://`, `chroma://`, `weaviate://`), blank query parameter filtering/fallback, `Pinecone` empty namespace omission, `NBase` unhealthy JSON health status and `clustered` -> `auto` mapping, `Weaviate` GraphQL error exceptions, and `Milvus` `dbName` search forwarding plus top-level non-zero `code` checks (with nested item `code` preservation), and updated `test/unit.test.js`.
- **Rust vector providers `Milvus`/`NBase`/`Weaviate` response validation and `timeoutMs` guard (`rust/src/vector/`)** — added `check_milvus_status()` across Milvus `health`, `upsert`, `search`, and `delete` to reject non-zero/non-200 JSON `"code"` responses with `VectorProviderError`, added non-`"ok"` `"status"` checks in `nbase::health()`, surfaced GraphQL `"errors"` arrays in `weaviate::search()`, ignored non-positive `timeoutMs=0` query values in `HttpVectorClient`, and expanded unit tests in `rust/src/vector/mod.rs` and `test/unit.test.js`.
- **TypeScript vector providers URL path decoding, blank query filtering, NBase `apiKey` parity, and Milvus hardening (`typescript/src/vector/`, `typescript/src/nbase/index.ts`)** — extracted shared connection-string parsing helpers (`decodePathSegment()`, `nonEmptyParam()`, `nonEmptyString()`, `parsePositiveTimeoutMs()`, `parseVectorConnection()`) in `vector/http.ts` across `Qdrant`, `Chroma`, `Pinecone`, `Weaviate`, and `Milvus` so percent-encoded path segments decode properly and blank/invalid query parameters do not shadow fallbacks, added `apiKey` fallback and invalid/blank param filtering in `parseNBaseConnectionString()`, moved `MilvusVectorClient.upsert()` metadata spreading before `id`/`vector` so metadata cannot overwrite primary fields, switched `MilvusVectorClient.delete()` filter quoting to `JSON.stringify(String(id))`, and expanded tests in `test/vector-providers.test.js`, `test/nbase.test.js`, and `test/unit.test.js`.
- **TypeScript MySQL loopback `allowPublicKeyRetrieval` compatibility with `mysql2` 3.27+ (`typescript/src/mysql/engine.ts`)** — added `buildMysqlPoolOptions()` to enable `allowPublicKeyRetrieval: true` on loopback MySQL URLs (`localhost`, `127.0.0.1`, `::1`, `[::1]`) when no `allowPublicKeyRetrieval`, `ssl`, or `serverPublicKey` query option is explicitly set so unencrypted local MySQL 8+ `caching_sha2_password` connections continue working without weakening remote host defaults.
- **Go vector providers URL path decoding, blank query filtering, and Milvus/Weaviate response error validation (`golang/vector/`)** — decoded connection-string path segments via `url.PathUnescape()` and filtered blank query parameters in `parseVectorConn()`, added `checkMilvusStatus()` validation across Milvus `Health`/`Upsert`/`Search`/`Delete` so non-zero `"code"` payloads return `VectorProviderError` instead of silent success, decoded and surfaced GraphQL `"errors"` arrays in `WeaviateClient.Search()`, and expanded `TestDetectAndCreateVectorStore` and `TestAllGoVectorClients` in `golang/vector/vector_test.go`.
- **Java vector providers URL decoding, blank query filtering, Milvus `dbName`/code validation, and NBase/Weaviate error checking (`java/src/main/java/an5/adapters/`, `An5AdaptersSmoke.java`)** — added `decPath()` percent-decoding for connection-string path segments and filtered blank query parameter values in `VectorStoreProvider.fromConnectionString()`, forwarded `dbName` in `MilvusVectorProvider.search()`, added brace-depth-aware top-level JSON validators (`checkMilvusCode()`, `checkNBaseHealth()`, `checkWeaviateResponse()`) rejecting non-zero Milvus `code`s, unhealthy NBase `status` payloads, and GraphQL `errors` arrays, and expanded offline `checkAllVectorProvidersProtocol()` tests across all 6 backends (`NBase`, `Qdrant`, `Chroma`, `Pinecone`, `Weaviate`, `Milvus`).
- **Swift vector providers URL decoding, blank query filtering, Milvus `dbName`/code validation, and NBase/Weaviate error checking (`swift/Sources/An5Adapters/Vector/`, `RuntimeSmokeTests.swift`)** — percent-decoded path parameters via `removingPercentEncoding` and filtered blank query values in `HttpVectorStoreClient.fromConnectionString()`, forwarded `dbName` in `milvusSearch()`, added `checkMilvusCode()` error-code validation across Milvus operations, checked non-`ok` JSON `"status"` in `nbaseHealth()`, checked GraphQL `"errors"` arrays in `weaviateSearch()`, and expanded offline `testAllVectorProvidersOffline` assertions in `RuntimeSmokeTests.swift`.
- **.NET vector providers URL decoding, blank query filtering, Pinecone null namespace omission, and Milvus/NBase hardening (`dotnet/Vector/`, `dotnet/Pinecone/`, `dotnet/Milvus/`, `dotnet/NBase/`, `test/dotnet/Program.cs`)** — percent-decoded path parameters via `Uri.UnescapeDataString()` and ignored blank query values inside `HttpVectorStoreClient.FromConnectionString()`, omitted `namespace` on `Pinecone` upsert/query/delete requests when unset, added `EnsureMilvusOk()` error-code validation, forwarded `DbName` in `MilvusHealthAsync()`, added `QuoteMilvusId()` filter escaping (`\`, `"`, control whitespace) in `MilvusDeleteAsync()`, checked non-`ok` JSON health status in `NBaseHealthAsync()`, and expanded offline `VectorProviders()` tests across all 6 backends (`NBase`, `Qdrant`, `Chroma`, `Pinecone`, `Weaviate`, `Milvus`).
- **Python vector providers NBase `apiKey` parity, URL path decoding, Milvus precedence/filter escaping, and null-safe search responses (`python/base/vector_providers.py`, `python/milvus/vector.py`, `python/nbase/vector.py`, `python/qdrant/vector.py`, `python/pinecone/vector.py`, `python/weaviate/vector.py`, `test/python/vector_providers.py`)** — passed `cfg.get("apiKey")` fallback to `NBaseVectorClient` inside `create_vector_store()`, percent-decoded path segments via `urllib.parse.unquote()` in `_parse_generic_conn()`, prevented `MilvusVectorClient.upsert()` metadata from overwriting `id`/`vector`, switched `MilvusVectorClient.delete()` filter quoting to `json.dumps(str(i))` (escaping backslashes, quotes, and booleans), guarded against `null` result lists across vector search parsers, and expanded offline `vector_providers.py` wire tests across all 6 backends (`NBase`, `Qdrant`, `Chroma`, `Pinecone`, `Weaviate`, `Milvus`).
- **Rust vector providers URL/filter escaping, empty query param filtering, and 6-provider wire tests (`rust/src/vector/`)** — added `url_encode_segment()` / `url_decode_component()` for path parameters and query values in `HttpVectorClient`, filtered blank query parameters (`apiKey`, `token`, `namespace`, `method`, `dbName`, `collection`, `tenant`, `database`) so empty credentials never emit blank auth headers, switched `milvus::delete` filter escaping to `serde_json::to_string(id)`, and expanded `RecordingTransport` and `executes_all_providers_with_stub_transport` in `rust/src/vector/mod.rs` to verify all 6 vector DB providers (`NBase`, `Qdrant`, `Chroma`, `Pinecone`, `Weaviate`, `Milvus`) including auth headers, metadata payloads, filter escaping, and `delete()`.
- **Go vector provider `apiKey`/`token` parity, Milvus metadata merge precedence, nil-safe hit ids, and offline `vector_test.go` coverage (`golang/vector/`)** — unified `pickToken()` fallback across `nbase`, `qdrant`, `chroma`, `pinecone`, `weaviate` (also accepting `collection` alongside `className`), and `milvus` inside `CreateVectorStore()`, prevented `MilvusClient.Upsert()` metadata from overwriting `id`/`vector`, replaced `fmt.Sprint(nil)` with nil-safe `sprintID()` in `Qdrant`, `Weaviate`, and `Milvus`, and expanded `TestDetectAndCreateVectorStore` and `TestAllGoVectorClients` in `golang/vector/vector_test.go` to verify `Health`, `Upsert`, `Search`, `Delete`, auth headers, and request payloads across all external vector DB clients.
- **Java vector providers metadata serialization, JSON escaping, NBase id resolution, and `delete()` parity (`java/src/main/java/an5/adapters/`, `An5AdaptersSmoke.java`)** — updated `QdrantVectorProvider`, `ChromaVectorProvider`, `PineconeVectorProvider`, `WeaviateVectorProvider`, and `MilvusVectorProvider` to preserve record metadata during `upsert()` (Qdrant `payload`, Chroma `metadatas` plus `["distances","metadatas"]` search includes, Pinecone `metadata`, Weaviate `properties`, and Milvus entity metadata fields without overwriting `id`/`vector`), added `delete(List<String>)` across `WireProvider`, `VectorStoreProvider`, and all 6 providers, added `VectorStoreProvider.resolveNBaseId()`, escaped control characters in `VectorStoreProvider.quote()`, decoded query params in `fromConnectionString()`, and added offline mock-`Transport` wire tests across all 6 providers in `An5AdaptersSmoke.java`.
- **.NET vector providers `#nullable enable` annotations, metadata hydration, and offline HTTP smoke tests (`dotnet/Vector/`, `dotnet/NBase/`, `dotnet/Qdrant/`, `dotnet/Chroma/`, `dotnet/Pinecone/`, `dotnet/Weaviate/`, `dotnet/Milvus/`, `test/dotnet/Program.cs`, `scripts/dotnet-sqlite-smoke.js`)** — wrapped all 7 `.NET` vector provider C# files in `#nullable enable` / `#nullable restore` (eliminating all 37 `CS8632` compiler warnings during `.NET` builds), extracted shared JSON/distance helpers (`ReadJsonId`, `DeserializeJsonObject`, `ReadJsonMetadata`, `SimilarityToDistance`) onto `HttpVectorStoreClient`, populated missing `VectorSearchHit.Metadata` in `QdrantVectorProvider` (`payload`) and `PineconeVectorProvider` (`metadata`), merged `VectorRecord.Metadata` into `MilvusUpsertAsync` rows while preserving `id`/`vector` and omitting null `dbName`, and added offline mock `HttpMessageHandler` wire tests across all 6 vector providers in `test/dotnet/Program.cs` (`VectorProviders()`).

### Added
- **Kotlin `VectorProviders` transport/resolve parity & Gradle 8/9 compatibility (`kotlin/src/main/kotlin/an5/adapters/VectorProviders.kt`, `kotlin/build.gradle.kts`, `An5Smoke.kt`)** — added `VectorProviders.connect(connectionString, transport)` and `VectorProviders.nbaseResolve(wireId, metadata?)` overloads over `VectorStoreProvider`, added offline transport wire tests covering all 6 vector providers (`NBase`, `Qdrant`, `Chroma`, `Pinecone`, `Weaviate`, `Milvus`) in `An5Smoke.kt`, and updated `kotlin/build.gradle.kts` `tasks.test` so `npm run test:gradle -w an5Adapters` passes cleanly on both Gradle 8.x and Gradle 9.7+.
- **Swift REST vector provider clients & `NBaseIds.resolve` (`swift/Sources/An5Adapters/Vector/`, `RuntimeSmokeTests.swift`)** — implemented full HTTP/JSON wire support (`health()`, `upsert(_:)`, `search(_:k:distanceMetric:)`, `delete(_:)`) via `URLSession` (`FoundationNetworking` + `DispatchSemaphore`) and injectable `VectorHttpTransport` across `NBase`, `Qdrant`, `Chroma`, `Pinecone`, `Weaviate`, and `Milvus`, extended `fromConnectionString(_:transport:)` (`tenant`, `database`, `dbName`, `timeoutMs`, `method`, percent-decoded params), added `VectorSearchHit.metadata` hydration and `NBaseIds.resolve(_:metadata:idField:modelField:)`, and added `testAllVectorProvidersOffline` covering all 6 vector providers in `RuntimeSmokeTests.swift`.
- **.NET MySQL 8.4 dialect support and live integration (`dotnet/Mysql/`, `test:integration:live:dotnet`)** — added `Dialect.Mysql` (`mysql://`, `mysql2://`, `mariadb://`, `Port=3306`, `AllowPublicKeyRetrieval=`, `AllowUserVariables=`), `MysqlEngine` (`dotnet/Mysql/MysqlEngine.cs`) backed by `MySqlConnector` (`2.6.2`), `DialectDetector.NormalizeMysql()` URI-to-ADO conversion (defaulting `AllowPublicKeyRetrieval=True` unless explicitly specified for MySQL 8.4 `caching_sha2_password` auth), backtick identifier/table quoting with `dbo.` prefix normalization (`SqlQuote`), `LIMIT 18446744073709551615 OFFSET` skip-only pagination in `FindMany` and `GroupBy`, `CALL` stored procedure dispatch (`QueryProc`/`ExecuteProc`), vector search fallback scoping on `Postgres`/`Mssql`, offline assertions in `test/dotnet/Program.cs`, and `MYSQL_DATABASE_URL` live MySQL 8.4 integration in CI alongside PostgreSQL and SQL Server.
- **Python MySQL 8.4 dialect support and live integration (`python/mysql/`, `test:integration:live:python`)** — added `DIALECT_MYSQL` (`mysql://`, `mysql2://`, `mariadb://`, `port=3306`), `python/mysql/` provider (`parse_connection_string`, `normalize_connection_string`, `connect` via `pymysql` or `mysql-connector-python`, packaged in `pyproject.toml`), backtick identifier/table quoting with `dbo.` normalization, `%s` parameter placeholders across `WHERE`/`HAVING`/`create`/`group_by`/`vectorSearch` hydration and `CALL` stored procedure dispatch, `LIMIT 18446744073709551615 OFFSET` skip-only pagination (`_pagination` and `group_by` including PostgreSQL `LIMIT ALL`), method/property `autocommit` normalization in `transaction()` for `pymysql`, fallback scoping for `vector_search`, offline smoke assertions in `test/python/sqlite_smoke.py`, and live MySQL 8.4 integration in `test/python/live_db.py` alongside PostgreSQL and SQL Server.
- **Java & Kotlin MySQL 8.4 dialect support and live integration (`java/`, `kotlin/`, `test:integration:live:java`, `test:integration:live:kotlin`)** — added `Dialect.MYSQL` (`mysql://`, `mysql2://`, `mariadb://`, `jdbc:mysql:`, `jdbc:mariadb:`, `port=3306`) with backtick identifier quoting, `LIMIT 18446744073709551615 OFFSET` skip-only pagination, `SqlBuilder.quoteTable` backtick & `dbo.` normalization, `JdbcUrls` `mysql://`/`mysql2://`/`mariadb://`/ADO conversion to `jdbc:mysql://` (defaulting `allowPublicKeyRetrieval=true` when TLS/public-key options are unset for MySQL 8+ `caching_sha2_password` auth), `CALL` stored procedure dispatch on MySQL, vector search fallback scoping on `POSTGRES`/`MSSQL`, and `mysql-connector-j` downloads in `scripts/java-sqlite-smoke.js` and `scripts/kotlin-compile-check.js` so `An5AdaptersSmoke` and `An5Smoke.kt` verify CRUD, relation `EXISTS` filters, eager `include`, `groupBy` `having`, views, and transactions against live MySQL 8.4 in CI alongside PostgreSQL and SQL Server.
- **Go MySQL dialect support and live MySQL 8.4 integration (`golang/`, `test/golang-live/`, `test:integration:live:go`)** — added `DialectMysql` (`mysql://`, `mysql2://`, `mariadb://`, `port=3306`, `@tcp(`, `@unix(`), `NormalizeMysqlDsn()` (with `parseTime=true` default for `time.Time` scans), backtick identifier/table quoting with `dbo.` prefix normalization, `LIMIT 18446744073709551615 OFFSET` skip-only pagination in `FindMany` and `GroupBy`, MySQL `CALL` stored procedure dispatch (`QueryProc` / `ExecuteProc`), zero-dependency unit tests in `golang/sqlite_test.go` and `golang/table_client_test.go`, and `github.com/go-sql-driver/mysql` in the isolated `test/golang-live/` module to verify CRUD, correlated `EXISTS` relation filters, eager `Include` pagination and filtered `_count`, `mode: "insensitive"`, `GroupBy` `Having`, views, and transactions against live MySQL 8.4 in CI alongside PostgreSQL and SQL Server.
- **Rust MySQL dialect support and live MySQL 8.4 integration (`rust/`, `test:integration:live:rust`)** — added `Dialect::Mysql` (`mysql://`, `mysql2://`, `mariadb://`, `port=3306`), `normalize_mysql_connection_string`, backtick identifier/table quoting with `dbo.` prefix normalization, `LIMIT 18446744073709551615 OFFSET` skip-only pagination, direct `INSERT` + primary-key re-fetch in `TableClient::create` (without `RETURNING *`), `CAST(... AS SIGNED)` projection + bool rehydration for MySQL `TINYINT(1)`/`BOOLEAN` columns, UTF-8 decoding for MySQL `TEXT` columns returned as `sqlx::any` blobs, `CAST(... AS DOUBLE)` for MySQL `AVG`/`SUM` aggregates with lossless integer `SUM` normalization, executed `BEGIN`/`COMMIT`/`ROLLBACK` in `transaction()` via unprepared `sqlx::raw_sql()` (avoiding MySQL error 1295 in prepared statements), enabled `mysql` in `rust/Cargo.toml` `[dev-dependencies]`, and extended `rust/tests/live_db.rs` and `scripts/rust-compile-check.js` to run the full live suite against both PostgreSQL and MySQL 8.4 in CI.
- **Kotlin live PostgreSQL & SQL Server integration (`test:integration:live:kotlin`)** — extended `kotlin/src/test/kotlin/an5/adapters/An5Smoke.kt` and `scripts/kotlin-compile-check.js` (`--live-only` + `POSTGRES_DATABASE_URL` / `MSSQL_DATABASE_URL` with `pgjdbc` / `mssql-jdbc`) to verify `An5` and `TableClient` URI normalization, CRUD (`create`, `createMany`, `update`, `upsert`, `delete`, `skip`), `mode: "insensitive"`, correlated `EXISTS` relation filters (`some`/`none`/`every`, `isRelated`), eager `include` pagination and filtered `_count`, `aggregate`/`groupBy` `having`, `ViewClient`, and `transaction {}` commit/rollback against live PostgreSQL and SQL Server in CI.
- **Rust PostgreSQL connection normalization & live PostgreSQL integration (`test:integration:live:rust`)** — added `normalize_postgres_connection_string` and `normalize_connection_string` in `rust/src/base/dialect.rs` (re-exported in `rust/src/lib.rs`) converting ADO-style PostgreSQL strings and `postgresql://` URIs into `postgres://` URIs before `AnyPool::connect`, added `postgres` to `sqlx` `[dev-dependencies]` in `rust/Cargo.toml`, and added `rust/tests/live_db.rs` (`scripts/rust-compile-check.js --live-only`) verifying `An5Adapter` / `TableClient` CRUD, multi-parameter `update`/`update_many`/`upsert`, `mode: "insensitive"`, `aggregate` (`_avg` float decoding), `group_by` `having`, correlated `EXISTS` relation filters, eager `include` pagination and filtered `_count`, `ViewClient` reads, and `transaction()` commit/rollback against live PostgreSQL in CI.
- **Python PostgreSQL/MSSQL URI normalization (`postgres.provider.normalize_connection_string`, `mssql.provider.parse_connection_string`) and live PostgreSQL integration (`test:integration:live:python`)** — normalized `postgresql://` and ADO keyword/value strings in `python/postgres/provider.py`, expanded `python/mssql/provider.py` to support `mssql://`, case-insensitive schemes, RFC `sqlserver://user:pass@host:port/db?...` URIs, and dynamic ODBC Driver 18/17 detection, and added `test/python/live_db.py` (`scripts/python-tests.js --live-only`) verifying correlated `EXISTS` relation filters, eager `include` pagination and filtered `_count`, `mode="insensitive"`, `group_by` `having`, read-only views, `skip`-only pagination, and `transaction()` commit/rollback against live PostgreSQL in CI.
- **Go URI/DSN normalization (`NormalizeDsn`, `NormalizePostgresDsn`, `NormalizeMssqlDsn`, `NormalizeSqliteDsn`) and live PostgreSQL & SQL Server integration (`test:integration:live:go`)** — added zero-dependency connection normalization helpers in `golang/base/base.go` (re-exported in `golang/an5_adapter.go`) converting semicolon `sqlserver://` URIs, RFC `mssql://`/`sqlserver://` URIs (mapping path `/db` to `?database=db`), ADO strings, PostgreSQL URIs/ADO strings, and SQLite prefixes into canonical `database/sql` DSNs; added unit tests in `golang/sqlite_test.go` and an isolated driver test module `test/golang-live/` (`pgx/v5` + `go-mssqldb`) verifying correlated `EXISTS` relation filters, eager `Include` pagination and filtered `_count`, `mode: "insensitive"`, `GroupBy` `Having`, read-only views, and `Transaction()` commit/rollback against live PostgreSQL and SQL Server in CI.

### Fixed
- **Rust adapter PostgreSQL `UPDATE` quoting, placeholder ordering, and `AVG` / alias handling (`rust/src/adapter.rs`)** — updated `build_set_clause` to quote identifiers via `Dialect::quote_identifier` instead of hardcoded `[col]` brackets, fixed `TableClient::update` (`build_update_sql`) to number `SET` parameters before `WHERE` parameters so PostgreSQL `$1..$N` placeholders no longer collide, cast PostgreSQL `AVG(...)` as `DOUBLE PRECISION` in `aggregate()`/`group_by()` so `sqlx::any` decodes `f64` cleanly instead of dropping `NUMERIC`, and quoted aggregate/count aliases to preserve casing on PostgreSQL.
- **Python PostgreSQL autocommit default & `skip`-only / zero `take` pagination (`python/postgres/provider.py`, `python/an5_adapter.py`, `python/table_client.py`)** — enabled `conn.autocommit = True` on PostgreSQL connections (matching SQLite and MSSQL so non-transactional `create`/`update`/`delete`/`execute` persist instead of rolling back on close), restored `autocommit = True` uniformly in `transaction()` cleanup for non-SQLite connections, and fixed `AdapterTableClient._pagination()` so `skip > 0` without `take` emits `LIMIT ALL OFFSET`/`LIMIT -1 OFFSET`/`OFFSET ... ROWS` instead of dropping `skip`, while `take=0` validates filters/relations and returns `[]` cleanly across SQLite, PostgreSQL, and SQL Server.
- **Go adapter SQL Server `@pN` positional placeholders (`golang/table_client.go`, `golang/an5_adapter.go`, `golang/mssql/mssql.go`)** — `placeholder()` and `BuildVectorSearchQuery()` now emit `@p1`, `@p2`, ... instead of `?` when `dialect == DialectMssql` so all CRUD, `EXISTS` relation filters, `GroupBy`, stored procedure calls, and native vector queries execute cleanly with `microsoft/go-mssqldb` (`sqlserver`).
- **Java live PostgreSQL & SQL Server integration (`test:integration:live:java`)** — extended `java/src/test/java/An5AdaptersSmoke.java` and `scripts/java-sqlite-smoke.js` (`--live-only` + `POSTGRES_DATABASE_URL` / `MSSQL_DATABASE_URL` with Maven Central JDBC drivers) to verify `An5Adapter` and `An5TableClient` URI normalization, correlated `EXISTS` relation filters (`some`/`none`/`every`, `is`, nested multi-hop), eager `include` (`skip`/`take`/`select`/filtered `_count`), `mode: "insensitive"`, `groupBy` `having`, read-only views, and `transaction()` commit/rollback against live PostgreSQL and SQL Server databases in CI.
- **.NET URI connection string normalization (`DialectDetector.NormalizePostgres` / `DialectDetector.NormalizeMssql`) and live PostgreSQL/SQL Server integration (`test:integration:live:dotnet`)** — normalized `postgres://`/`postgresql://` and `sqlserver://`/`mssql://` URIs in `dotnet/Base/Core.cs` (`PostgresEngine` and `MssqlEngine`) so `.NET` consumers can reuse a single `DATABASE_URL` across SQL Server, PostgreSQL, and SQLite; expanded `test/dotnet/Program.cs` with offline URI normalization checks plus a live PostgreSQL and SQL Server integration suite covering correlated `EXISTS` relation filters (`some`/`none`/`every`, `is`), eager `Include` (`Skip`/`Take`/filtered `_count`), `GroupBy` `Having`, `Mode = "insensitive"`, and transaction rollback.

### Fixed
- **Java/Kotlin JDBC URI authority & credential parsing (`JdbcUrls`)** — stripped URL userinfo from `postgres://`/`postgresql://` URLs (converting `-c search_path=` to `currentSchema`), added full support for both semicolon `sqlserver://host:port;database=...` strings and RFC `sqlserver://user:pass@host:port/db?...` URIs while respecting explicit `encrypt`/`trustServerCertificate` flags, and decoded `user:password@` / query credentials into `JdbcUrls.credentials()` so PostgreSQL and SQL Server URIs work directly with `pgjdbc` and `mssql-jdbc`.

## [0.3.2] - 2026-12-08

### Added
- **Multi-provider relation orientation and pagination integration coverage** — expanded `test/query-relations.integration.test.js` (`runGeneratedMetadataOrientationSuite`) to run across all configured SQL dialects (`sqlite`, `postgres`, `mssql`, and `mysql`) instead of SQLite-only, verifying FK-holding to-one filters, inverse 1-to-1 relation filters, `mode: 'insensitive'` nested filters, strict validation errors, per-parent `include` `skip`/`take` (`take: 0`), `select` + `include`, and filtered `_count` against live databases in CI.

### Changed
- **Java 25, Kotlin 2.4.0 and Gradle 9.7 build toolchain** — CI and the Kotlin module now build with Kotlin 2.4.0 on Gradle 9.7, the Java adapter is compiled on JDK 25 while retaining Java 8 bytecode for Android, and the Kotlin test task disables Gradle 9's failure when a test source set discovers no framework tests (`An5Smoke` still runs through the `smoke` task).

## [0.3.1] - 2026-12-08

### Fixed
- **Java vector-search metric injection** — `An5TableClient.vectorSearch` now normalizes the metric to `cosine`, `euclidean`, or `dot` before constructing SQL. Unsupported values default to `cosine`, so user-supplied metric text cannot alter native SQL queries.

## [0.3.0] - 2026-11-28

### Added
- **Typed relation filters in every runtime** — `some`, `none` and `every` for to-many relations and `is`/`isNot` (`is_not`) for to-one relations, compiled to `EXISTS` subqueries with relation-key resolution (`ResolveRelationKeys` / `resolveRelationKeys`) and per-operator aliases so several filters on the same relation do not collide. Available in TypeScript, Python, .NET, Go, Rust, Java, Kotlin and Swift.
- **Case-insensitive string matching** — `mode: 'insensitive'` on string filters, using `ILIKE` on PostgreSQL and `LOWER()` comparisons on the other dialects. Invalid modes are rejected.
- **`groupBy` HAVING** — filter aggregate results (`_count`, `_sum`, `_avg`, `_min`, `_max`) and grouped scalar fields with `AND`/`OR`/`NOT`, plus per-field `_count` and filtered relation counts (`_count: { select, where }`). Kotlin and Swift expose `relationCounts()`.
- **Strict query validation** — unknown filter fields and operators, unknown or duplicate relation operators, invalid `mode` values and malformed `_count`/`having` payloads throw instead of being ignored. Python resolves snake_case keys and accepts filter dataclasses; Go adds `BoolFilter.Not`; Swift compares `NSNull`.
- **SQLite offset pagination** for the Rust and Go runtimes, and Google Sheets `groupBy` parity.
- **NBase 1.23.0 protocol alignment in every runtime** — vector ids are mapped onto NBase's `uint64` space with the same 63-bit FNV-1a hash (`hash_nbase_id` / `toNBaseId` / `NBaseIds.id`), and the original `Model:id` value is kept in the vector metadata (`an5Id`/`an5Model`) so search hits hydrate back to relational rows. Upsert now always sends `{"vectors":[…]}`; search sends `query`/`metric`/`mode` and reads `distance`; `/health` reports a reachable-but-unhealthy server (HTTP 503) instead of treating it as unreachable. TypeScript additionally keeps ids above `Number.MAX_SAFE_INTEGER` as strings.

### Changed
- `include` pagination is applied per relation and `select` is preserved when combined with `include`; nested `_count` hydration now matches the parent rows.
- The optional `better-sqlite3` peer accepts both the 11.x and 12.x lines.
- Rust `upsert` returns the updated row.
- **One file/folder per vector provider** — the monolithic provider files were split while keeping the public entry points unchanged. TypeScript uses `typescript/src/vector/<provider>.ts`; Python clients moved into `python/<provider>/vector.py` with `base/vector_providers.py` re-exporting them; Go uses `golang/vector/<provider>.go`; Rust uses `rust/src/vector/<provider>.rs`; .NET clients live in `dotnet/<Provider>/`; Java clients live in `an5/adapters/<provider>/`; Swift clients live in `swift/Sources/An5Adapters/Vector/`.
- **Legacy vector fallbacks removed** — the pre-1.x `dist` search alias and the shared `/api/search` fallback previously used by Chroma, Weaviate and Milvus are gone. Each provider now speaks only its own current wire contract.

### Fixed
- Nested `not` filters inherit the outer `mode: 'insensitive'` and can override it.
- AND composition across relation and scalar filters no longer drops sibling conditions.
- Kotlin and Swift `ViewClient` accept the same `findUnique` and `groupBy` query types as the model clients.
- The Gradle build check rebuilds when cached outputs are stale.

## [0.2.18] - 2026-11-15

### Changed
- Removed the redundant `vectorStore` option from adapter configuration; vector database providers (`nbase`, `qdrant`, `chroma`, `pinecone`, `weaviate`, `milvus`) are configured directly via `connectionString`.
- Improved Java 8 and Android compatibility in the Java adapter using `URI.create().toURL()` cleanly without deprecation or `-Werror` issues.

## [0.2.17] - 2026-11-12

### Added
- **Multi-provider vector database support (`Qdrant`, `Chroma`, `Pinecone`, `Weaviate`, `Milvus`)** — added zero-dependency REST clients and connection-string parsers (`qdrant://`, `chroma://`, `pinecone://`, `weaviate://`, `milvus://`) alongside `nbase://` behind a unified `VectorStoreProvider` abstraction across TypeScript, Python, Go, Rust, Java, .NET, Kotlin, and Swift.
- **Per-provider subpath exports and Python subpackages** — exposed `@an5/adapters/qdrant`, `@an5/adapters/chroma`, `@an5/adapters/pinecone`, `@an5/adapters/weaviate`, `@an5/adapters/milvus`, and `@an5/adapters/vector` in `package.json`, with matching `python/<provider>/__init__.py` subpackages registered in `pyproject.toml`.
- **Unified `An5Adapter` vector integration** — added `vectorStore`, `vectorStore()`, `$vectorHealth()`, and `indexVectors()` (preserving `nbase`, `nbaseClient()`, `nbaseOnly`, `$nbaseHealth()`, and `indexVectorsInNBase()` for 100% backward compatibility), supporting vector-only mode, sidecar relational row hydration, and automatic fallback on `VectorProviderError`.
- **Tests** — added `test/vector-providers.test.js` (15 tests), `test/python/vector_providers.py` (5 tests), `golang/vector/vector_test.go`, and Rust unit tests in `rust/src/vector.rs`.

### Changed
- **Documentation** — updated `README.md` and `an5Adapters/README.md` with dedicated sections, connection string options, and import examples for NBase, Qdrant, Chroma, Pinecone, Weaviate, and Milvus.

## [0.2.16] - 2026-11-07

### Added
- **Query and relation parity across .NET, Python, and Go** — achieve complete query feature parity including nested relation filters, transactions, aggregation, and groupBy.
- **Reshaped aggregate and groupBy results** — Python and TypeScript `groupBy` and `aggregate` now structure `_sum`, `_avg`, `_min`, `_max`, and `_count` into nested dictionary/object properties matching Prisma and .NET specifications while preserving flat column access.
- **PyPI Release workflow updates** — support `PYPI_TOKEN` secret and skip-existing in twine publication.

## [0.2.15] - 2026-11-05

### Added
- **.NET vector codec and MSSQL engine support for `ReadOnlyMemory` and `SqlVector<T>`** — `SqliteVectors.ParseVector`, `DecodeVector`, and `MssqlEngine.BindableValue` now recognize `ReadOnlyMemory<float>`, `Memory<float>`, `ReadOnlyMemory<double>`, `Memory<double>`, as well as `Microsoft.Data.SqlTypes.SqlVector<float>` from `Microsoft.Data.SqlClient` 6.1.0+ via its `.Memory` property, eliminating type-mapping failures and enabling direct binary array extraction.
- **Extended vector error matching for SQL Server `float16`** — `AdapterTableClient.vectorSearch` in TypeScript now recognizes the SQL Server `limit of 3996` dimension boundary error for half-precision `float16` embeddings, cleanly falling back to client-side in-memory scoring.

### Changed
- Use standard ORM model delegate properties (`db.article.*` and `db.document.*`) instead of `db.table('...')` in the NBase and SQLite vector search documentation examples in `README.md` and `native/sqlite/README.md`.

## [0.2.14] - 2026-10-21

### Fixed
- **TypeScript `vectorSearch` per-query strategy, browser config, and transaction support** — `AdapterTableClient.vectorSearch` now honors a per-query `args.vectorStrategy` override ahead of the adapter-level `vectorStrategy` and falls back to `support.options.vectorStrategy` when opened through `createBrowserSqliteAdapter`. `An5AdapterTx` now forwards `sqliteVectorSupport()` and `vectorStrategy` from the parent adapter so `tx.<model>.vectorSearch(...)` inside `$transaction` or `$begin` continues to rank in-database through `udf`, `native` or `sqlite-vec` instead of falling back to in-memory scoring.
- **TypeScript and Python `hasBinaryRows` / `has_binary_rows` quoting and cache invalidation** — `runSqliteVectorSearch` and `run_sqlite_vector_search` now pass the quoted table and column identifiers to `hasBinaryRows` / `has_binary_rows` instead of the raw names, and check for `blob` rows per query rather than caching an initial `false` forever. Inserting a float32 `BLOB` row into a legacy `TEXT` column after an earlier `sql` (`json_each`) search now switches strategies instead of missing the new binary row.
- **.NET `VectorSearch(VectorSearchArgs)` `Where` filter** — `AdapterTableClient<T>.VectorSearch(VectorSearchArgs)` now parses `args.Where` with `SqlBuilder.ParseWhere` and forwards the resulting predicate and parameters instead of passing `null`.
- Remove an unused `dimension` local variable in Java `An5TableClient.vectorSearch`.
- Upgrade `org.sonatype.central:central-publishing-maven-plugin` from `0.8.0` to `0.12.0` in `java/pom.xml` so Maven 3.10+ strips `maven-metadata-local.xml` and `_remote.repositories` before bundling for the Central Publisher Portal.

## [0.2.13] - 2026-10-08

### Added
- ship the native vector extension and fix the Swift runtime compile (30ad5dd)
- Ship a portable C SQLite extension under `native/sqlite` for cosine, Euclidean
  and negative-dot-product distances over float32 BLOBs or legacy JSON text.
  It uses SSE2 on x86-64, double-precision accumulation and SQLite auxdata to cache
  the query vector. Build it with `build:sqlite:native`; the existing extension-path
  option loads it. TypeScript, Python, .NET and Swift preserve its native functions
  instead of replacing them with host-language callbacks. Add real-extension
  correctness tests, optional UBSan checks and a public-adapter benchmark.
- **Vector search on SQLite** in every runtime — TypeScript, Python, .NET, Go, Rust, Java,
  Kotlin and Swift. A `VECTOR(n)` column is stored as a BLOB of little-endian float32 and
  ranked inside the database rather than in the client, trying four strategies in a fixed
  order: the sqlite-vec extension, the runtime's own `an5_vec_cosine` / `an5_vec_l2` /
  `an5_vec_ip` functions, `json_each` in plain SQL, and the in-memory fallback. Only the
  matching rows are transferred, and a row that cannot be scored is dropped rather than
  returned with a null distance.
- `sqliteVec` (a sqlite-vec extension path) and `vectorStrategy`
  (`sqlite-vec` | `udf` | `sql` | `memory`) on the adapter config, spelled `sqlite_vec` /
  `vector_strategy` in Python, `SqliteVec` / `VectorStrategy` in .NET, `VectorSupport` in Go,
  `vector_strategy` in Rust, `SQLiteDriver.sqliteVecPath` / `An5Adapter.vectorStrategy` in
  Swift and `An5.vectorStrategy(…)` in Kotlin. Nothing is required: a plain SQLite connection
  ranks in-database through whichever of the first three it can reach.
- The vector codec is public per runtime, so a project that manages its own SQL can reuse it:
  `encodeVector` / `decodeVector` (TypeScript), `encode_vector` / `decode_vector` (Python and
  Rust), `SqliteVectors.EncodeVector` / `DecodeVector` (.NET), `EncodeVector` / `DecodeVector`
  (Go), `SqliteVectors.encodeVector` / `decodeVector` (Java, and Kotlin over the same JVM
  runtime) and `SqliteVectors.encode` / `decode` (Swift).
- Publish the Java and Kotlin adapters to Maven Central: a `publish-maven` job on `v*` tags
  (and through the workflow's dispatch input) builds both manifests first, then uploads the
  Java module with `-Prelease` — sources, javadoc, detached signatures, `central-publishing` —
  and the Kotlin module with `maven-publish` and in-memory signing. A tag that does not match
  the module versions fails before anything is uploaded.
- Build a checkout with Gradle: `build.gradle.kts` now declares `mavenLocal()`, so the Java
  sibling resolves from `~/.m2` after `mvn -f java/pom.xml install` instead of being looked
  up on a repository that does not have it yet.
- Run the Kotlin manifest through Gradle in CI (`test:gradle`), because `useJUnitPlatform()`
  without an engine and a broken repository block compile fine under `kotlinc` and fail on a
  Gradle consumer's machine.
- Extend the version sync test to `java/pom.xml` and `kotlin/build.gradle.kts`, which are
  maintained by hand and now publish: a stale one would ask Central for a version that
  already exists.
- **A shared query-semantics contract.** One 12-case fixture
  (`test/fixtures/query-semantics.json`) is now executed by the TypeScript SQL builder,
  the Google Sheets matcher, Python, Go, Rust and .NET — the first cross-language parity
  contract for query semantics rather than five separate interpretations.
- Real SQLite runtime tests for Python, Go, Rust and .NET. `test:python` ran
  `compileall` only and now executes the query-semantics and smoke suites; the Rust gate
  runs `cargo test` instead of `cargo check`; `golang/base/where_test.go` runs the shared
  fixture through `BuildWhere`, executing the SQL with Python's stdlib SQLite to stay
  driver-neutral. It therefore requires `python3` on `PATH`.
- `test/query-relations.integration.test.js` covers `some`+`none` combined, `every`, two
  relations to the same model, a nullable to-one, and transaction rollback — against
  SQLite, and against PostgreSQL, SQL Server and MySQL when their URLs are set.
- A `TEST_METADATA_LOCK` in the Rust unit tests, which mutate process-global metadata and
  were racing.

### Changed
- Update `dotnet/Mssql/MssqlEngine.cs`.
- Update `rust/src/adapter.rs`.
- Update `java/pom.xml`.
- Update `kotlin/build.gradle.kts`.
- Update `kotlin/src/main/kotlin/an5/adapters/Rows.kt`.
- Update `pyproject.toml`.
- Update `README.md`.
- Update `rust/tests/sqlite_vector.rs`.
- Update `swift/Sources/An5Adapters/Row+Accessors.swift`.
- skip the sql.js browser case when the workspace does not ship it (6083660)
- A `number[]` written to a `VECTOR(n)` column is encoded to the float32 BLOB, which is about
  a third of the JSON text it replaces, and read back as numbers. A column that already holds
  JSON text is still decoded, so an existing database needs no migration.
- `vectorSearch` on a row that cannot be scored leaves it out of the result. It was previously
  returned with a null distance on some providers.
- **`mysql2` is now a declared optional peer dependency.** Consumers of the MySQL engine
  must install it themselves; the engine already failed with a clear error. `googleapis`
  moves to 183.x.
- SQLite connection-string detection is consistent across TypeScript, Go, Rust and Python.

### Fixed
- A vector written and read through the Rust `create` came back in its stored form, so a
  generated model typed `Option<Vec<f32>>` failed to deserialize with `invalid type: map,
  expected a sequence`. The inserted row now goes through the same decoding a `find` applies.
- The Kotlin runtime had no accessor for a `VECTOR(n)` column, so a generated client read it
  as text. `Row.vectorOrNull` decodes a float32 BLOB or the older JSON text into a
  `DoubleArray`, using the same code the ranking query uses.
- The Swift runtime had no accessor either. `Row.vector` reads a float32 BLOB, a legacy JSON
  column or an array the driver already decoded, so a column is readable as the vector it is
  stored as.
- The SQL Server engine bound a `float[]` verbatim and the provider has no mapping for it,
  which failed with `No mapping exists from object type System.Single[]`. A vector is now bound
  as the JSON array SQL Server transmits over TDS, and a `VECTOR` column is decoded into
  `float[]` on read instead of being left null.
- Swift vector search no longer breaks the build. The registered distance callback called an
  instance method, which Swift rejects because a C function pointer cannot capture `Self`; it
  also read the metric from the callback context instead of the user-data pointer, and read
  arguments through a `sqlite3_value` type the importer does not provide. `update` and
  `updateMany` also skipped vector encoding, so a `VECTOR(n)` column stored Swift array
  syntax instead of float32 bytes. The Swift gate now runs on Linux CI instead of skipping,
  and asserts a loaded native extension is not replaced by the Swift callbacks.
- `test:gradle` looks for the Java runtime under the coordinates that are actually published,
  `io.github.an5orm:an5-adapters-java`, and checks the version the manifest asks for. The
  gate still probed the rejected `org.an5orm` group, so it reinstalled the artifact on every
  run and never skipped when it was already there.
- An `update`/`updateMany` whose value is a `Buffer` or `Uint8Array` no longer reads it as a
  Prisma-style `{ set: … }` operator. `TypedArray.prototype.set` is the copy method, so the
  value became an unbound parameter and SQLite rejected the statement.
- **Query composition behaved differently from what it said, identically in all five
  runtimes.** `OR: []` silently dropped the clause and returned every row; it now matches
  no rows. An empty branch inside an `OR` was dropped; it is a true disjunct and now
  matches every row. `NOT` over an array was built as `NOT (a AND b)`, matching only rows
  that fail *every* condition; it now excludes each branch, `NOT (a OR b)`. `NOT: {}` now
  matches no rows. A filter value of `undefined` is skipped instead of corrupting the
  clause. `AND` accepts a bare object, not only an array.
  **This changes results.** Queries relying on `OR: []` returning every row, or on the old
  `NOT`-over-an-array behaviour, will return different rows.
- **Relation filters overwrote each other's bound parameters** — every quantifier
  (`some`, `none`, `every`, `is`, `isNot`) now gets its own parameter prefix, so two
  relations pointing at the same model no longer clobber each other's values.
- **`is: null` and `isNot: null` were inverted for to-one relations** — `is: null` now
  means *no related row* (`NOT EXISTS`) and `isNot: null` means *a related row exists*
  (`EXISTS`).
- **A relation whose name contains an underscore was treated as a compound key** — the
  key was destructured into the parent clause. TypeScript now checks the relation map
  first, and the Google Sheets matcher uses the full operator list instead of a partial
  one, which also preserves falsy operands such as `{ total_score: { equals: 0 } }`.
- **Google Sheets string operators skipped empty cells** — `contains`, `startsWith` and
  `endsWith` no longer match a `null`/empty cell, `''` matches an empty cell, and nested
  `not`, bare-object `AND` and `notIn` are supported.
- **Rust and Python kept the SQL Server `dbo.` prefix under SQLite** — both strip it now.
  Rust additionally parses dots inside quoted identifiers instead of splitting on every
  dot, so `[dot.name]` survives.
- **`sqlite:` and `:memory:` connection strings were not detected as SQLite** in
  TypeScript; both are recognised now.

## [0.2.12] - 2026-10-07

### Changed
- Publish the Java and Kotlin adapters to Maven Central as `io.github.an5orm:an5-adapters-java` and `io.github.an5orm:an5-adapters-kotlin`.
  The first deployment used `org.an5orm`, which the Portal rejects unless the `an5orm.org`
  domain is proven; `io.github.an5orm` is granted from the GitHub identity that owns the
  repository. Both runtimes are live as `0.2.11` under the new coordinates — Java first,
  Kotlin beside it — so `0.2.12` is the next pair to ship, carrying the credentials fix
  below.

### Fixed
- Write the `central` server entry with `${env.…}` rather than letting `setup-java` copy the
  variable name into `settings.xml`. The publishing plugin sends the server username as a
  `userId` query parameter, so the Portal received `userId=MAVEN_CENTRAL_USERNAME`, read the
  deployment as belonging to an unknown organization and refused it with `Bundle has content
  that does NOT have a .pom file` — a complaint about the bundle while the bundle was fine.

## [0.2.11] - 2026-10-04

### Added
- Add the Java (JDBC), Kotlin and Swift runtimes: a dependency-free Java adapter, a Kotlin front door over it, and a Swift package that links the system SQLite. All three execute the shared query-semantics contract.
- Support desktop Google Sheets OAuth credentials with automatic refresh, shared concurrent refresh requests and one retry after an expired access token.
- Use explicit schema primary-key metadata when creating SQL or Google Sheets records, with legacy name inference retained.
- Run the Java runtime's SQLite smoke and the shared query-semantics fixture from `test:java`.
  Both were written for the Java adapter and no script invoked them, so the Java SQL builder
  was compile-checked but never executed against a database.
### Fixed
- Keep filter and update parameters distinct when column names normalize to the same parameter name.
- Generate valid skip-only pagination for SQLite and MySQL, including grouped queries; apply relation context in grouped filters.
- Handle mixed createMany column sets and generated IDs without replaying failed bulk inserts. skipDuplicates suppresses only unique/primary-key violations; Google Sheets append failures propagate.
- Reject desktop refresh tokens, client secrets and service-account credentials in browser connections; browser apps must provide a user access token.

## [0.2.10] - 2026-10-03

### Fixed
- **`better-sqlite3` was required but never declared** — the SQLite engine
  `require`s it, yet it appeared in no dependency list, so it was present only by
  accident of a workspace root. A consumer without it got a runtime error instead
  of an install instruction, and it is now a declared optional peer dependency and
  a dev dependency, matching how `mysql2` is handled.
- **A missing SQLite driver failed the whole release pipeline.** The publish jobs
  depend on the test job, so the relations contract failing on a runner without the
  driver skipped PyPI, npm and the GitHub Release without failing where anyone was
  looking: `v0.2.10` was tagged and never published. The contract now skips with
  the reason when the driver is absent.



- Align query composition across TypeScript, Python, .NET, Go and Rust.

## [0.2.9] - 2026-10-02

### Fixed
- **A `.sqlite3` file was sent to the SQL Server engine** — `@an5/orm` reads the
  database provider from the connection string to validate field types and write DDL,
  and it read the scheme from here. A `.sqlite3` path was not in this list, so the ORM
  produced SQLite DDL that this package then executed against SQL Server. Both accept
  `.sqlite`, `.sqlite3` and `.db` now.
- **A capitalised scheme selected the wrong database** — `MySQL://` fell through every
  check here and became SQL Server, in both packages. A URI scheme is case-insensitive,
  so the comparison now runs on a lower-cased copy of the connection string.

## [0.2.8] - 2026-10-02

### Added
- **SQLite in the Python adapter** — the adapter detected `DIALECT_SQLITE` but
  had no provider, so `_connect()` fell through to MSSQL and every statement
  carried `WITH (NOLOCK)` and `OFFSET ... FETCH NEXT`, which SQLite rejects.
  A stdlib `sqlite3` provider now handles it: no `NOLOCK` hint,
  `LIMIT`/`OFFSET` pagination, `query_proc`/`execute_proc` raising
  `NotImplementedError` instead of emitting invalid `EXEC`, one connection kept
  alive for `:memory:` targets, `file:` URIs, and `WAL` plus
  `PRAGMA foreign_keys`.

### Added
- **SQLite in the .NET adapter** — `SqliteEngine` on `Microsoft.Data.Sqlite`,
  with `sqlite:`/`Data Source=`/bare-path detection, `LIMIT`/`OFFSET` instead of
  `OFFSET`/`FETCH NEXT`, no `WITH (NOLOCK)`, no `SELECT TOP`, double-quoted
  identifiers, `WAL` plus `PRAGMA foreign_keys`. Stored procedures raise
  `NotSupportedException` rather than emitting `EXEC`, and vector search skips
  the native path for the in-memory fallback. Covered by
  `scripts/dotnet-sqlite-smoke.js`.

### Fixed
- **The PyPI version had drifted from the npm version** — `pyproject.toml` sat at
  0.2.6 while `package.json` reached 0.2.7, so the publish step built the old
  wheel and skipped it as already published. Both are at 0.2.7 now, and
  `test/version-sync.test.js` fails the build if they disagree again.

- **`skip` was discarded without `take`** in the .NET adapter's simple
  `FindMany`, on every dialect. `BuildPagination` returned empty unless `take`
  was set, so `skip: 2` alone returned every row.
- **`OFFSET n ROWS` reached Postgres and SQLite** — `ROWS` is MSSQL's
  `OFFSET`/`FETCH` spelling and a syntax error elsewhere.
- **`LIMIT` came after `OFFSET`** in the Postgres branch, which SQLite rejects
  outright even though Postgres tolerates it.
- **.NET transactions ran statements on the wrong connection** — `BeginTransaction`
  opened a connection while every statement opened another, so commit and
  rollback covered nothing. `MssqlEngine` already reused its transaction
  connection; `PostgresEngine` now does the same, and `SqliteEngine` follows.
  On SQLite this surfaced as `database is locked`.
- **Model metadata across naming styles** — the generated client registers table
  clients under the PascalCase name (`CatalogType`) while `MODEL_TO_TABLE` and
  `MODEL_FIELDS` are keyed camelCase, so field lookup found nothing. That
  silently included `isId`, so `create()` generated no primary key and returned
  `id: None`. One resolver (`metadata.resolve_model_key`) is now shared by
  table-name, field and relation lookup.
- **Two pre-existing bugs that hit every dialect** — `transaction()` opened its
  own connection while `exec()`/`execute()` opened another per statement, so
  commit and rollback ran on an idle connection.
- **The wheel now contains `sqlite`** — `[tool.setuptools] packages` lists
  subpackages explicitly, so `python/sqlite/` was present in a checkout and
  absent from the built distribution. Editable installs hid this because the
  path entry exposes the whole `python/` tree.

## [0.2.6] - 2026-08-19

- chore: update build

## [0.2.4] - 2026-07-31

- chore: update docs, build, misc

## [0.2.3] - 2026-07-31

- chore: update misc

## [0.1.1] - 2026-07-27

- some

## [0.1.0] - 2026-07-04

- Initial release
