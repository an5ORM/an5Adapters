// SQLite smoke test for the .NET adapter.
//
// Run through scripts/dotnet-sqlite-smoke.js: the npm package ships only the raw
// .cs files, so the test builds a temporary project from exactly those files — the
// same source the compile-check uses, not a copy.
//
// The NameVi values are deliberately non-ASCII so the round trip through SQLite is
// exercised, not just ASCII text. an5:allow-non-english-file

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using An5Adapters.Vector;
using An5Orm;

public class CatalogType
{
    public string Id { get; set; }
    public string Key { get; set; }
    public string NameVi { get; set; }
}

public class RelUser
{
    public int Id { get; set; }
    public string Email { get; set; }
    public string Created_At { get; set; }
    public Dictionary<string, object> Profile { get; set; }
    public List<Dictionary<string, object>> Orders { get; set; }
    public Dictionary<string, object> _count { get; set; }
}

public class RelOrder
{
    public int Id { get; set; }
    public int User_Id { get; set; }
    public int Total { get; set; }
    public string Status { get; set; }
}

public class GrpOrder
{
    public int Id { get; set; }
    public string Status { get; set; }
    public int Total { get; set; }
    public string Note { get; set; }
}

public class AutoUser
{
    public int Id { get; set; }
    public string Name { get; set; }
    public List<Dictionary<string, object>> Orders { get; set; }
}

public class AutoOrder
{
    public int Id { get; set; }
    public int UserId { get; set; }
    public string Label { get; set; }
}

internal static class Program
{
    private static int _failed;
    private static string _dbPath;

    private static void Check(string label, object got, object want)
    {
        var ok = Equals(got?.ToString(), want?.ToString());
        Console.WriteLine($"  {(ok ? "ok  " : "FAIL")} {label} = {got}");
        if (!ok)
        {
            Console.WriteLine($"       expected: {want}");
            _failed++;
        }
    }

    private static void CheckThrows<T>(string label, Action action) where T : Exception
    {
        try
        {
            action();
            Console.WriteLine($"  FAIL {label}: no exception");
            _failed++;
        }
        catch (T)
        {
            Console.WriteLine($"  ok   {label}");
        }
        catch (Exception ex)
        {
            Console.WriteLine($"  FAIL {label}: {ex.GetType().Name}");
            _failed++;
        }
    }

    private static void DialectDetection()
    {
        Console.WriteLine("\n[dialect detection]");
        Check("sqlite://app.db", DialectDetector.Detect("sqlite://app.db"), Dialect.Sqlite);
        Check("sqlite:app.db", DialectDetector.Detect("sqlite:app.db"), Dialect.Sqlite);
        Check("Data Source=app.db", DialectDetector.Detect("Data Source=app.db"), Dialect.Sqlite);
        Check("Data Source=:memory:", DialectDetector.Detect("Data Source=:memory:"), Dialect.Sqlite);
        Check("file:app.db?mode=rwc", DialectDetector.Detect("file:app.db?mode=rwc"), Dialect.Sqlite);
        Check("Data Source=sqlhost,1433;Initial Catalog=app", DialectDetector.Detect("Data Source=sqlhost,1433;Initial Catalog=app"), Dialect.Mssql);
        Check("app.db", DialectDetector.Detect("app.db"), Dialect.Sqlite);
        Check(":memory:", DialectDetector.Detect(":memory:"), Dialect.Sqlite);
        Check("postgres://u:p@h/db", DialectDetector.Detect("postgres://u:p@h/db"), Dialect.Postgres);
        Check("Host=h;Database=d", DialectDetector.Detect("Host=h;Database=d"), Dialect.Postgres);
        Check("Server=pg.internal;Port=5432;Database=d", DialectDetector.Detect("Server=pg.internal;Port=5432;Database=d"), Dialect.Postgres);
        Check("mysql://u:p@h/db", DialectDetector.Detect("mysql://u:p@h/db"), Dialect.Mysql);
        Check("mysql2://u:p@h/db", DialectDetector.Detect("mysql2://u:p@h/db"), Dialect.Mysql);
        Check("mariadb://u:p@h/db", DialectDetector.Detect("mariadb://u:p@h/db"), Dialect.Mysql);
        Check("Server=s;Port=3306;Database=d", DialectDetector.Detect("Server=s;Port=3306;Database=d"), Dialect.Mysql);
        Check("Server=s;AllowPublicKeyRetrieval=True;Database=d", DialectDetector.Detect("Server=s;AllowPublicKeyRetrieval=True;Database=d"), Dialect.Mysql);
        Check("Server=s;Database=d", DialectDetector.Detect("Server=s;Database=d"), Dialect.Mssql);
    }

    private static void Normalisation()
    {
        Console.WriteLine("\n[connection string]");
        Check("bare path", SqliteConnectionString.Normalize("app.db"), "Data Source=app.db");
        Check("sqlite:// prefix", SqliteConnectionString.Normalize("sqlite://app.db"), "Data Source=app.db");
        Check("sqlite: prefix", SqliteConnectionString.Normalize("sqlite:app.db"), "Data Source=app.db");
        Check("empty", SqliteConnectionString.Normalize(""), "Data Source=:memory:");
        Check(
            "already a data source",
            SqliteConnectionString.Normalize("Data Source=x.db;Cache=Shared"),
            "Data Source=x.db;Cache=Shared"
        );
        Check(
            "postgres uri",
            DialectDetector.NormalizePostgres("postgres://postgres:secret@db.local:5432/an5_ci?sslmode=require&options=-c%20search_path%3Dtenant_a"),
            "Host=db.local;Port=5432;Database=an5_ci;Username=postgres;Password=secret;SSL Mode=require;Search Path=tenant_a"
        );
        Check(
            "postgres ado passthrough",
            DialectDetector.NormalizePostgres("Host=localhost;Database=an5_ci"),
            "Host=localhost;Database=an5_ci"
        );
        Check(
            "mysql uri",
            DialectDetector.NormalizeMysql("mysql://root:p%40ss@db.local:3306/an5_ci?sslmode=disable"),
            "Server=db.local;Port=3306;Database=an5_ci;User Id=root;Password=p@ss;SslMode=None;AllowPublicKeyRetrieval=True"
        );
        Check(
            "mysql ado passthrough",
            DialectDetector.NormalizeMysql("Server=localhost;Port=3306;Database=an5_ci"),
            "Server=localhost;Port=3306;Database=an5_ci"
        );
        Check(
            "mssql semicolon uri",
            DialectDetector.NormalizeMssql("sqlserver://localhost:1433;database=tempdb;user=sa;password=Pass123!;encrypt=false;trustServerCertificate=true"),
            "Server=localhost,1433;Database=tempdb;User Id=sa;Password=Pass123!;Encrypt=false;TrustServerCertificate=true"
        );
        Check(
            "mssql rfc uri",
            DialectDetector.NormalizeMssql("sqlserver://sa:p%40ss@localhost:1433/app?encrypt=false"),
            "Server=localhost,1433;Database=app;User Id=sa;Password=p@ss;Encrypt=false"
        );
    }

    private static void Quoting()
    {
        Console.WriteLine("\n[quoting]");
        Check("sqlite column", SqlQuote.QuoteName("NameVi", Dialect.Sqlite), "\"NameVi\"");
        Check("sqlite embedded quote", SqlQuote.QuoteName("a\"b", Dialect.Sqlite), "\"a\"\"b\"");
        Check("mysql column", SqlQuote.QuoteName("NameVi", Dialect.Mysql), "`NameVi`");
        Check("mysql embedded backtick", SqlQuote.QuoteName("a`b", Dialect.Mysql), "`a``b`");
        Check("mysql strips dbo table", SqlQuote.QuoteTable("dbo.users", Dialect.Mysql), "`users`");
        Check("mssql unchanged", SqlQuote.QuoteName("NameVi", Dialect.Mssql), "[NameVi]");
    }

    private static void Crud(An5Adapter adapter)
    {
        var table = adapter.Table<CatalogType>("CatalogType");

        Check("dialect", adapter.Dialect, Dialect.Sqlite);

        adapter.ExecuteRaw(
            "CREATE TABLE \"CatalogType\" (\"Id\" TEXT PRIMARY KEY, \"Key\" TEXT NOT NULL UNIQUE, \"NameVi\" TEXT NOT NULL)");

        table.Create(new CatalogType { Id = "t1", Key = "XF", NameVi = "Xuân phát" });
        table.Create(new CatalogType { Id = "t2", Key = "ACE", NameVi = "Anh chính" });
        table.Create(new CatalogType { Id = "t3", Key = "DNT", NameVi = "Dịch vụ" });
        Console.WriteLine("  ok   DDL + insert");

        var ordered = table.FindMany(orderBy: "\"Key\" ASC");
        Check("order_by asc", string.Join(",", ordered.Select(r => r.Key)), "ACE,DNT,XF");
        Check("take", table.FindMany(take: 2).Count, 2);
        Check("skip", string.Join(",", table.FindMany(orderBy: "\"Key\" ASC", skip: 1, take: 1).Select(r => r.Key)), "DNT");
        Check("skip only", table.FindMany(skip: 2).Count, 1);
        Check("count", table.Count(), 3);
        Check("count where", table.Count(new CountArgs { Where = new Dictionary<string, object> { { "Key", "XF" } } }), 1);
        Check("where equals", table.FindFirst(new FindManyArgs { Where = new Dictionary<string, object> { { "Key", "ACE" } } })?.NameVi, "Anh chính");
        Check("where contains", table.FindMany(new FindManyArgs { Where = new Dictionary<string, object> { { "Key", new Dictionary<string, object> { { "contains", "N" } } } } }).Count, 1);
        Check("find_unique", table.FindUnique("t2", "Id")?.Key, "ACE");
        Check(
            "in filter",
            table.FindMany(new FindManyArgs { Where = new Dictionary<string, object> { { "Key", new Dictionary<string, object> { { "in", new List<object> { "XF", "ACE" } } } } } }).Count,
            2
        );

        table.Update(new CatalogType { Id = "t3", Key = "DNT", NameVi = "Dịch vụ (đã sửa)" });
        Check("update", table.FindUnique("t3", "Id")?.NameVi, "Dịch vụ (đã sửa)");

        Check(
            "delete_many",
            table.DeleteMany("\"Key\" = @key", new Dictionary<string, object> { { "key", "DNT" } }),
            1
        );
        Check("count after delete", table.Count(), 2);
        CrudProjectionsAndGuards(adapter);
        AutoIncrementCreate(adapter);
    }

    private static void CrudProjectionsAndGuards(An5Adapter adapter)
    {
        Console.WriteLine("\n[crud projections, delete guard & skipDuplicates]");
        var table = adapter.Table<CatalogType>("CatalogType");

        CheckThrows<ArgumentException>("delete rejects null args", () => table.Delete((DeleteArgs)null));
        CheckThrows<ArgumentException>("delete rejects null Where", () => table.Delete(new DeleteArgs { Where = null }));
        CheckThrows<ArgumentException>("delete rejects empty Where dict", () => table.Delete(new DeleteArgs { Where = new Dictionary<string, object>() }));
        Check("delete guard preserved existing rows", table.Count(), 2);

        Check(
            "delete unmatched returns null",
            table.Delete(new DeleteArgs { Where = new Dictionary<string, object> { { "Id", "missing-id" } } }),
            null
        );

        var createdViaUpsert = table.Upsert(new UpsertArgs
        {
            Where = new Dictionary<string, object> { { "Id", "u1" } },
            Create = new Dictionary<string, object>
            {
                { "Id", "u1" },
                { "Key", "UPS1" },
                { "NameVi", "Created Name" },
            },
            Update = new Dictionary<string, object>
            {
                { "NameVi", "Should Not Happen" },
            },
            Select = new Dictionary<string, object> { { "Id", true }, { "Key", true } },
        });
        Check("upsert create returns Id", createdViaUpsert?.Id, "u1");
        Check("upsert create returns selected Key", createdViaUpsert?.Key, "UPS1");
        Check("upsert create select omits unselected NameVi", createdViaUpsert?.NameVi, null);

        var updatedViaUpsert = table.Upsert(new UpsertArgs
        {
            Where = new Dictionary<string, object> { { "Id", "u1" } },
            Create = new Dictionary<string, object>
            {
                { "Id", "u1" },
                { "Key", "NOOP" },
                { "NameVi", "NOOP" },
            },
            Update = new Dictionary<string, object>
            {
                { "NameVi", "Updated Name" },
            },
            Select = new Dictionary<string, object> { { "Id", true }, { "NameVi", true } },
        });
        Check("upsert update returns updated NameVi", updatedViaUpsert?.NameVi, "Updated Name");
        Check("upsert update select omits unselected Key", updatedViaUpsert?.Key, null);

        var skipDupCount = table.CreateMany(new CreateManyArgs
        {
            SkipDuplicates = true,
            Data = new List<Dictionary<string, object>>
            {
                new Dictionary<string, object> { { "Id", "u1" }, { "Key", "DUP-IGNORED" }, { "NameVi", "Dup Id" } },
                new Dictionary<string, object> { { "Id", "u2" }, { "Key", "UPS2" }, { "NameVi", "Inserted Row" } },
            },
        });
        Check("createMany SkipDuplicates ignores unique error and inserts fresh rows", skipDupCount, 1);

        CheckThrows<Exception>("createMany SkipDuplicates rethrows NOT NULL errors", () =>
            table.CreateMany(new CreateManyArgs
            {
                SkipDuplicates = true,
                Data = new List<Dictionary<string, object>>
                {
                    new Dictionary<string, object> { { "Id", "u3" }, { "Key", "NULL-NAME" } },
                },
            }));

        var deletedProjected = table.Delete(new DeleteArgs
        {
            Where = new Dictionary<string, object> { { "Id", "u1" } },
            Select = new Dictionary<string, object> { { "Id", true }, { "NameVi", true } },
        });
        Check("delete with Select returns matched Id", deletedProjected?.Id, "u1");
        Check("delete with Select returns updated NameVi", deletedProjected?.NameVi, "Updated Name");
        Check("delete with Select omits unselected Key", deletedProjected?.Key, null);
        Check("delete removed only targeted row", table.FindUnique("u1", "Id"), null);
        Check("non-targeted row u2 still present", table.FindUnique("u2", "Id")?.Key, "UPS2");

        table.Delete(new DeleteArgs { Where = new Dictionary<string, object> { { "Id", "u2" } } });
    }

    private static void AutoIncrementCreate(An5Adapter adapter)
    {
        Console.WriteLine("\n[auto-increment create()]");
        try
        {
            An5AdapterMetadata.Set(new AdapterMetadata
            {
                ModelToTable = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
                {
                    { "Custom", "customs" },
                    { "AutoUser", "auto_users" },
                    { "AutoOrder", "auto_orders" },
                },
                ModelFields = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase)
                {
                    {
                        "Custom",
                        new Dictionary<string, object>
                        {
                            { "ownerId", new Dictionary<string, object> { { "ts", "string" } } },
                            { "key", new Dictionary<string, object> { { "ts", "string" }, { "isId", true } } },
                        }
                    },
                    {
                        "AutoUser",
                        new List<object>
                        {
                            new Dictionary<string, object> { { "name", "id" }, { "ts", "number" }, { "isId", true } },
                            new Dictionary<string, object> { { "name", "name" }, { "ts", "string" } },
                        }
                    },
                    {
                        "AutoOrder",
                        new List<object>
                        {
                            new Dictionary<string, object> { { "name", "id" }, { "ts", "number" }, { "isId", true } },
                            new Dictionary<string, object> { { "name", "userId" }, { "ts", "number" } },
                            new Dictionary<string, object> { { "name", "label" }, { "ts", "string" } },
                        }
                    },
                },
                RelationMap = new Dictionary<string, Dictionary<string, RelationDef>>(StringComparer.OrdinalIgnoreCase)
                {
                    {
                        "AutoUser",
                        new Dictionary<string, RelationDef>(StringComparer.OrdinalIgnoreCase)
                        {
                            { "orders", new RelationDef { ModelName = "AutoOrder", RelationType = "many", ForeignKey = "userId", LocalKey = "id" } },
                        }
                    },
                },
            });

            var customId = An5Metadata.ResolveIdField("Custom");
            Check("ResolveIdField custom isId name", customId.Name, "key");
            Check("ResolveIdField custom isId type", customId.RawType, "string");

            adapter.ExecuteRaw("CREATE TABLE \"auto_users\" (\"id\" INTEGER PRIMARY KEY AUTOINCREMENT, \"name\" TEXT NOT NULL DEFAULT 'anon')");
            adapter.ExecuteRaw("CREATE TABLE \"auto_orders\" (\"id\" INTEGER PRIMARY KEY AUTOINCREMENT, \"userId\" INTEGER NOT NULL, \"label\" TEXT NOT NULL)");

            var autoUsers = adapter.Table<AutoUser>("AutoUser");
            var defaulted = autoUsers.Create(new CreateArgs { Data = new Dictionary<string, object>() });
            Check("sqlite empty DEFAULT VALUES id", defaulted?.Id, 1);
            Check("sqlite empty DEFAULT VALUES name", defaulted?.Name, "anon");

            var firstDup = autoUsers.Create(new AutoUser { Name = "Repeat" });
            Check("sqlite entity Create(T) skips Id=0 and returns id=2", firstDup?.Id, 2);

            var secondDup = autoUsers.Create(new CreateArgs
            {
                Data = new Dictionary<string, object>
                {
                    { "name", "Repeat" },
                    { "orders", new Dictionary<string, object> { { "create", new List<object> { new Dictionary<string, object> { { "label", "second-order" } } } } } },
                },
                Include = new Dictionary<string, object> { { "orders", true } },
            });
            Check("sqlite duplicate non-PK id", secondDup?.Id, 3);
            Check("sqlite nested order count", secondDup?.Orders?.Count, 1);
            Check("sqlite nested order fk bound to id=3", Convert.ToInt32(secondDup?.Orders?[0]["userId"]), 3);

            var explicitRow = autoUsers.Create(new AutoUser { Id = 99, Name = "Explicit" });
            Check("sqlite explicit integer id preserved", explicitRow?.Id, 99);
        }
        finally
        {
            try { adapter.ExecuteRaw("DROP TABLE IF EXISTS \"auto_orders\""); } catch { }
            try { adapter.ExecuteRaw("DROP TABLE IF EXISTS \"auto_users\""); } catch { }
            An5AdapterMetadata.Set(new AdapterMetadata());
        }
    }

    private static void Transactions(An5Adapter adapter)
    {
        Console.WriteLine("\n[transaction]");
        var table = adapter.Table<CatalogType>("CatalogType");

        adapter.Transaction<int>(tx =>
        {
            table.Create(new CatalogType { Id = "t9", Key = "ZZZ", NameVi = "Trong giao dịch" });
            return 0;
        });
        Check("commit", table.FindUnique("t9", "Id")?.Key, "ZZZ");

        try
        {
            adapter.Transaction<int>(tx =>
            {
                table.Create(new CatalogType { Id = "t10", Key = "YYY", NameVi = "Sẽ rollback" });
                throw new InvalidOperationException("boom");
            });
            Console.WriteLine("  FAIL rollback: no exception surfaced");
            _failed++;
        }
        catch (InvalidOperationException)
        {
            Console.WriteLine("  ok   rollback path threw");
        }
        Check("rollback took effect", table.FindUnique("t10", "Id"), null);
    }

    private static void StoredProcedures(An5Adapter adapter)
    {
        Console.WriteLine("\n[stored procedures]");
        CheckThrows<NotSupportedException>("query_proc", () => adapter.QueryProc<CatalogType>("sp_who"));
        CheckThrows<NotSupportedException>("execute_proc", () => adapter.ExecuteProc("sp_who"));
    }

    private static void VectorSearch(An5Adapter adapter)
    {
        Console.WriteLine("\n[vector search -> a TEXT column, ranked by the driver function]");
        adapter.ExecuteRaw("CREATE TABLE \"Doc\" (\"Id\" TEXT PRIMARY KEY, \"Embedding\" TEXT)");
        adapter.ExecuteRaw(
            "INSERT INTO \"Doc\" VALUES ('d1', '[1.0, 0.0]'), ('d2', '[0.0, 1.0]'), ('d3', '[0.9, 0.1]')");

        var docs = adapter.Table<Doc>("Doc");
        var hits = docs.VectorSearch(new List<double> { 1.0, 0.0 }, take: 2, vectorField: "Embedding");
        Check("hit count", hits.Count, 2);
        Check("closest first", hits[0].Item.Id, "d1");
        Check("distance ordered", hits[0].Distance <= hits[1].Distance, true);
    }

    // A `VECTOR(n)` column stores a float32 BLOB. These cases cover the codec, the
    // strategy each column type selects, and the fallback when the connection
    // offers no in-database strategy at all. The module docstring in
    // Sqlite/SqliteVectors.cs is the shared specification for every runtime.
    private static void SqliteVectorSearch()
    {
        Console.WriteLine("\n[sqlite vector codec]");
        var encoded = SqliteVectors.EncodeVector(new List<double> { 1.0, -2.0, 0.5 });
        Check("float32 blob length", encoded.Length, 12);
        Check("little-endian 1.0", encoded[0] + "," + encoded[1] + "," + encoded[2] + "," + encoded[3], "0,0,128,63");
        var decoded = SqliteVectors.DecodeVector(encoded);
        Check("blob round trip", string.Join(",", decoded), "1,-2,0.5");
        Check("legacy JSON text", string.Join(",", SqliteVectors.DecodeVector("[1, 0, 0]")), "1,0,0");
        Check("already a list", SqliteVectors.DecodeVector(new List<double> { 1, 2 }).Count, 2);
        Check("already a float array", SqliteVectors.DecodeVector(new float[] { 1, 2, 3 })[2], 3.0);
        Check("read-only memory float", SqliteVectors.DecodeVector(new ReadOnlyMemory<float>(new float[] { 1, 2, 3 }))[2], 3.0);
        Check("read-only memory double", SqliteVectors.DecodeVector(new ReadOnlyMemory<double>(new double[] { 1, 2, 3 }))[2], 3.0);
        Check("rejects a partial blob", SqliteVectors.DecodeVector(new byte[3]) == null, true);
        Check("rejects text that is not JSON", SqliteVectors.DecodeVector("nope") == null, true);
        Check("cosine of a vector with itself", Math.Round(SqliteVectors.VectorDistance(new List<double> { 1, 0 }, new List<double> { 1, 0 }, "cosine").Value, 9), 0.0);
        Check("cosine of orthogonal vectors", Math.Round(SqliteVectors.VectorDistance(new List<double> { 1, 0 }, new List<double> { 0, 1 }, "cosine").Value, 9), 1.0);
        Check("euclidean distance", Math.Round(SqliteVectors.VectorDistance(new List<double> { 0, 3 }, new List<double> { 4, 0 }, "euclidean").Value, 9), 5.0);
        Check("dot distance is negated", SqliteVectors.VectorDistance(new List<double> { 1, 2 }, new List<double> { 2, 4 }, "dot").Value, -10.0);
        Check("mismatched dimensions", SqliteVectors.VectorDistance(new List<double> { 1, 2 }, new List<double> { 1, 2, 3 }, "cosine") == null, true);
        Check("is a VECTOR column", SqliteVectors.IsVectorField(new Dictionary<string, object> { ["sql"] = "VECTOR(3)" }), true);
        Check("is a TEXT column", SqliteVectors.IsVectorField(new Dictionary<string, object> { ["sql"] = "TEXT" }), false);

        Console.WriteLine("\n[sqlite vector strategy plan]");
        Check("a BLOB column drops the JSON strategy",
            string.Join(",", SqliteVectors.PlanStrategies(true, true, true, "BLOB", null)), "sqlite-vec,udf");
        Check("a TEXT column keeps the JSON strategy",
            string.Join(",", SqliteVectors.PlanStrategies(false, false, true, "TEXT", null)), "sql");
        Check("a pinned strategy wins",
            string.Join(",", SqliteVectors.PlanStrategies(true, true, true, "BLOB", "udf")), "udf");
        Check("memory is the caller's own path",
            SqliteVectors.PlanStrategies(true, true, true, "BLOB", "memory").Count, 0);

        Console.WriteLine("\n[sqlite vector search -> a BLOB column, ranked by the driver function]");
        var dbPath = Path.Combine(Path.GetTempPath(), "an5_dotnet_vector.db");
        if (File.Exists(dbPath)) File.Delete(dbPath);
        try
        {
            var nativePath = Environment.GetEnvironmentVariable("AN5_NATIVE_VECTOR_PATH");
            var vecAdapter = new An5Adapter(new An5AdapterOptions { ConnectionString = dbPath, SqliteVec = nativePath });
            if (!string.IsNullOrWhiteSpace(nativePath)) {
                Check("native C extension is loaded", vecAdapter.QueryRaw("SELECT an5_vector_version() AS v")[0]["v"], "an5-vector/1");
                var single = (double)(float)0.1;
                var measured = Convert.ToDouble(vecAdapter.QueryRaw("SELECT an5_vec_ip('[0.1]', '[0.1]') AS d")[0]["d"]);
                Check(".NET preserves the C function instead of replacing it", Math.Abs(measured + single * single) < 1e-12, true);
            }
            vecAdapter.ExecuteRaw("CREATE TABLE \"Vec\" (\"Id\" TEXT PRIMARY KEY, \"Embedding\" BLOB)");
            var insert = new Dictionary<string, object>();
            foreach (var pair in new[]
            {
                ("d1", new List<double> { 1, 0, 0 }),
                ("d2", new List<double> { 0.8, 0.2, 0 }),
                ("d3", new List<double> { 0, 1, 0 }),
            })
            {
                insert["Id"] = pair.Item1;
                insert["Embedding"] = SqliteVectors.EncodeVector(pair.Item2);
                vecAdapter.ExecuteRaw("INSERT INTO \"Vec\" (\"Id\", \"Embedding\") VALUES (@Id, @Embedding)", insert);
            }
            // A row with another dimension must never rank against a 3-dimension query.
            vecAdapter.ExecuteRaw(
                "INSERT INTO \"Vec\" (\"Id\", \"Embedding\") VALUES ('d4', @Embedding)",
                new Dictionary<string, object> { ["Embedding"] = SqliteVectors.EncodeVector(new List<double> { 1, 0, 0, 1 }) });

            var vecDocs = vecAdapter.Table<VecDoc>("Vec");
            var direct = vecAdapter.QueryRaw("SELECT an5_vec_cosine(Embedding, @q) AS distance FROM Vec WHERE Id = 'd1'",
                new Dictionary<string, object> { ["q"] = SqliteVectors.EncodeVector(new List<double> { 1, 0, 0 }) });
            Check("the registered SQL function runs", Convert.ToDouble(direct[0]["distance"]), 0.0);
            foreach (var metric in new[] { "cosine", "euclidean", "dot" })
            {
                var hits = vecDocs.VectorSearch(new List<double> { 1, 0, 0 }, take: 9, vectorField: "Embedding", distanceMetric: metric);
                Check($"{metric}: row order", string.Join(",", hits.Select(h => h.Item.Id)), "d1,d2,d3");
                Check($"{metric}: distance is a number", hits.All(h => !double.IsNaN(h.Distance)), true);
                Check($"{metric}: the vector decodes to numbers", hits[0].Item.Embedding.Length, 3);
                // Dot product ranks by -dot, so an exact match sits at -1 there.
                Check($"{metric}: closest distance", Math.Round(hits[0].Distance, 6),
                    metric == "dot" ? -1.0 : 0.0);
            }

            var whereHits = vecDocs.VectorSearch(
                new List<double> { 1, 0, 0 }, take: 5, vectorField: "Embedding",
                whereClause: "[Id] = @id",
                parameters: new Dictionary<string, object> { ["id"] = "d3" });
            Check("a where filter applies", string.Join(",", whereHits.Select(h => h.Item.Id)), "d3");

            var argsWhereHits = vecDocs.VectorSearch(new VectorSearchArgs
            {
                Vector = new List<double> { 1, 0, 0 },
                Take = 5,
                VectorField = "Embedding",
                Where = new Dictionary<string, object> { ["Id"] = "d2" },
            });
            Check("VectorSearchArgs Where filter applies", string.Join(",", argsWhereHits.Select(h => h.Item.Id)), "d2");

            vecAdapter.Dispose();

            // `VectorStrategy` pins the plan, so a project can force the in-process
            // fallback even on a connection that could rank in the database.
            var memoryAdapter = new An5Adapter(new An5AdapterOptions { ConnectionString = dbPath, VectorStrategy = "memory" });
            var memoryHits = memoryAdapter.Table<VecDoc>("Vec")
                .VectorSearch(new List<double> { 1, 0, 0 }, take: 9, vectorField: "Embedding");
            Check("the memory fallback ranks correctly", string.Join(",", memoryHits.Select(h => h.Item.Id)), "d1,d2,d3");
            Check("the memory fallback decodes the BLOB", memoryHits[0].Item.Embedding[0], 1.0f);
            memoryAdapter.Dispose();
        }
        finally
        {
            foreach (var suffix in new[] { "", "-wal", "-shm" })
                if (File.Exists(dbPath + suffix)) File.Delete(dbPath + suffix);
        }
    }

    public class Doc
    {
        public string Id { get; set; }
        public string Embedding { get; set; }
    }

    public class VecDoc
    {
        public string Id { get; set; }
        public float[] Embedding { get; set; }
    }

    private static object FromJson(System.Text.Json.JsonElement element)
    {
        switch (element.ValueKind)
        {
            case System.Text.Json.JsonValueKind.Object:
                return element.EnumerateObject().ToDictionary(p => p.Name, p => FromJson(p.Value));
            case System.Text.Json.JsonValueKind.Array:
                return element.EnumerateArray().Select(FromJson).ToList();
            case System.Text.Json.JsonValueKind.Number: return element.GetInt32();
            case System.Text.Json.JsonValueKind.String: return element.GetString();
            case System.Text.Json.JsonValueKind.True: return true;
            case System.Text.Json.JsonValueKind.False: return false;
            default: return null;
        }
    }

    private static void SharedQueryContract()
    {
        using var fixtures = System.Text.Json.JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "query-semantics.json")));
        using var connection = new Microsoft.Data.Sqlite.SqliteConnection("Data Source=:memory:");
        connection.Open();
        using (var setup = connection.CreateCommand())
        {
            setup.CommandText = "CREATE TABLE users (id INTEGER, score INTEGER); INSERT INTO users VALUES (1,0),(2,10),(3,20);";
            setup.ExecuteNonQuery();
        }
        foreach (var entry in fixtures.RootElement.GetProperty("cases").EnumerateArray())
        {
            var parameters = new Dictionary<string, object>();
            var clause = SqlBuilder.ParseWhere(FromJson(entry.GetProperty("where")), parameters, Dialect.Sqlite);
            using var command = connection.CreateCommand();
            command.CommandText = "SELECT id FROM users" + (clause.Length > 0 ? " WHERE " + clause : "") + " ORDER BY id";
            foreach (var parameter in parameters) command.Parameters.AddWithValue("@" + parameter.Key, parameter.Value ?? DBNull.Value);
            using var reader = command.ExecuteReader();
            var actual = new List<int>();
            while (reader.Read()) actual.Add(reader.GetInt32(0));
            var expected = entry.GetProperty("ids").EnumerateArray().Select(id => id.GetInt32());
            Check("shared query contract: " + entry.GetProperty("name").GetString(), string.Join(",", actual), string.Join(",", expected));
        }
    }

    private static void RelationFiltersAndValidation(string dbPath)
    {
        Console.WriteLine("\n[relation filters & strict validation]");
        An5AdapterMetadata.Set(new AdapterMetadata
        {
            ModelToTable = new Dictionary<string, string>
            {
                { "User", "dbo.rel_users" },
                { "Order", "dbo.rel_orders" },
                { "OrderItem", "dbo.rel_order_items" },
                { "Profile", "dbo.rel_profiles" },
                { "GrpOrder", "dbo.grp_orders" },
            },
            ModelFields = new Dictionary<string, object>
            {
                { "User", new Dictionary<string, bool> { { "id", true }, { "email", true }, { "created_at", true } } },
                { "Order", new Dictionary<string, bool> { { "id", true }, { "user_id", true }, { "total", true }, { "status", true } } },
                { "OrderItem", new Dictionary<string, bool> { { "id", true }, { "order_id", true }, { "sku", true } } },
                { "Profile", new Dictionary<string, bool> { { "id", true }, { "user_id", true }, { "bio", true } } },
                { "GrpOrder", new Dictionary<string, bool> { { "id", true }, { "status", true }, { "total", true }, { "note", true } } },
            },
            RelationMap = new Dictionary<string, Dictionary<string, RelationDef>>
            {
                { "User", new Dictionary<string, RelationDef>
                    {
                        { "orders", new RelationDef { ModelName = "Order", RelationType = "many", ForeignKey = "user_id", LocalKey = "id" } },
                        { "profile", new RelationDef { ModelName = "Profile", RelationType = "one", ForeignKey = "user_id", LocalKey = "id" } },
                    }
                },
                { "Order", new Dictionary<string, RelationDef>
                    {
                        { "user", new RelationDef { ModelName = "User", RelationType = "one", ForeignKey = "user_id", LocalKey = "id" } },
                        { "order_items", new RelationDef { ModelName = "OrderItem", RelationType = "many", ForeignKey = "order_id", LocalKey = "id" } },
                    }
                },
                { "OrderItem", new Dictionary<string, RelationDef>
                    {
                        { "order", new RelationDef { ModelName = "Order", RelationType = "one", ForeignKey = "order_id", LocalKey = "id" } },
                    }
                },
                { "Profile", new Dictionary<string, RelationDef>
                    {
                        { "user", new RelationDef { ModelName = "User", RelationType = "one", ForeignKey = "user_id", LocalKey = "id" } },
                    }
                },
            },
        });

        try
        {
            var manyKeys = An5AdapterMetadata.ResolveRelationKeys("User", new RelationDef { ModelName = "Order", RelationType = "many", ForeignKey = "user_id", LocalKey = "id" });
            Check("ResolveRelationKeys User.orders", $"{manyKeys.ChildCol}:{manyKeys.ParentCol}", "user_id:id");

            var toOneFkKeys = An5AdapterMetadata.ResolveRelationKeys("Order", new RelationDef { ModelName = "User", RelationType = "one", ForeignKey = "user_id", LocalKey = "id" });
            Check("ResolveRelationKeys Order.user", $"{toOneFkKeys.ChildCol}:{toOneFkKeys.ParentCol}", "id:user_id");

            var inverseKeys = An5AdapterMetadata.ResolveRelationKeys("User", new RelationDef { ModelName = "Profile", RelationType = "one", ForeignKey = "user_id", LocalKey = "id" });
            Check("ResolveRelationKeys User.profile inverse 1-to-1", $"{inverseKeys.ChildCol}:{inverseKeys.ParentCol}", "user_id:id");

            using var setupConn = new Microsoft.Data.Sqlite.SqliteConnection($"Data Source={dbPath}");
            setupConn.Open();
            using (var setup = setupConn.CreateCommand())
            {
                setup.CommandText = @"
CREATE TABLE rel_users (id INTEGER PRIMARY KEY, email TEXT, created_at TEXT);
CREATE TABLE rel_profiles (id INTEGER PRIMARY KEY, user_id INTEGER, bio TEXT);
CREATE TABLE rel_orders (id INTEGER PRIMARY KEY, user_id INTEGER, total INTEGER, status TEXT);
CREATE TABLE rel_order_items (id INTEGER PRIMARY KEY, order_id INTEGER, sku TEXT);
INSERT INTO rel_users VALUES (1,'alice@example.com','2026-01-01'),(2,'bob@example.com','2026-01-02'),(3,'carol@example.com','2026-01-03');
INSERT INTO rel_profiles VALUES (10,1,'VIP buyer'),(11,3,'New buyer');
INSERT INTO rel_orders VALUES (100,1,150,'paid'),(101,1,60,'open'),(102,2,40,'cancelled'),(103,99,200,'paid');
INSERT INTO rel_order_items VALUES (1000,100,'AN5-PRO'),(1001,102,'BASIC');";
                setup.ExecuteNonQuery();
            }

            var adapter = new An5Adapter($"sqlite:{dbPath}");
            var usersTbl = adapter.Table<RelUser>("User");
            var ordersTbl = adapter.Table<RelOrder>("Order");

            var someUsers = usersTbl.FindMany(new FindManyArgs
            {
                Where = new Dictionary<string, object> { { "orders", new Dictionary<string, object> { { "some", new Dictionary<string, object> { { "status", "paid" }, { "total", new Dictionary<string, object> { { "gte", 100 } } } } } } } },
                OrderBy = new Dictionary<string, object> { { "id", "asc" } },
            });
            Check("some orders paid >= 100", string.Join(",", someUsers.Select(u => u.Id)), "1");

            var noneCancelled = usersTbl.FindMany(new FindManyArgs
            {
                Where = new Dictionary<string, object> { { "orders", new Dictionary<string, object> { { "none", new Dictionary<string, object> { { "status", "cancelled" } } } } } },
                OrderBy = new Dictionary<string, object> { { "id", "asc" } },
            });
            Check("none cancelled", string.Join(",", noneCancelled.Select(u => u.Id)), "1,3");

            var everyBig = usersTbl.FindMany(new FindManyArgs
            {
                Where = new Dictionary<string, object> { { "orders", new Dictionary<string, object> { { "every", new Dictionary<string, object> { { "total", new Dictionary<string, object> { { "gte", 50 } } } } } } } },
                OrderBy = new Dictionary<string, object> { { "id", "asc" } },
            });
            Check("every total >= 50", string.Join(",", everyBig.Select(u => u.Id)), "1,3");

            var combinedSomeEvery = usersTbl.FindMany(new FindManyArgs
            {
                Where = new Dictionary<string, object>
                {
                    { "orders", new Dictionary<string, object>
                        {
                            { "some", new Dictionary<string, object> { { "status", new Dictionary<string, object> { { "not", new Dictionary<string, object> { { "equals", "cancelled" } } } } } } },
                            { "every", new Dictionary<string, object> { { "total", new Dictionary<string, object> { { "gte", 50 } } } } },
                        }
                    },
                },
                OrderBy = new Dictionary<string, object> { { "id", "asc" } },
            });
            Check("combined some + every + nested scalar not", string.Join(",", combinedSomeEvery.Select(u => u.Id)), "1");

            var multiHop = usersTbl.FindMany(new FindManyArgs
            {
                Where = new Dictionary<string, object>
                {
                    { "orders", new Dictionary<string, object> { { "some", new Dictionary<string, object> { { "order_items", new Dictionary<string, object> { { "some", new Dictionary<string, object> { { "sku", "AN5-PRO" } } } } } } } } },
                    { "created_at", new Dictionary<string, object> { { "gte", "2026-01-01" } } },
                    { "user_compound", new Dictionary<string, object> { { "email", "alice@example.com" } } },
                },
                OrderBy = new Dictionary<string, object> { { "id", "asc" } },
            });
            Check("multi-hop + cleanWhere protection/flattening", string.Join(",", multiHop.Select(u => u.Id)), "1");

            var inverseIs = usersTbl.FindMany(new FindManyArgs
            {
                Where = new Dictionary<string, object> { { "profile", new Dictionary<string, object> { { "is", new Dictionary<string, object> { { "bio", new Dictionary<string, object> { { "contains", "vip" }, { "mode", "insensitive" } } } } } } } },
                Include = new Dictionary<string, object> { { "profile", true }, { "_count", true } },
            });
            Check("inverse 1-to-1 profile.is mode=insensitive", string.Join(",", inverseIs.Select(u => u.Id)), "1");
            Check("inverse 1-to-1 Include profile bio", inverseIs.Count == 1 && inverseIs[0].Profile != null ? inverseIs[0].Profile["bio"] : null, "VIP buyer");
            Check("Include _count orders", inverseIs.Count == 1 && inverseIs[0]._count != null ? inverseIs[0]._count["orders"] : null, 2);

            var inverseIsNull = usersTbl.FindMany(new FindManyArgs
            {
                Where = new Dictionary<string, object> { { "profile", new Dictionary<string, object> { { "is", null } } } },
            });
            Check("inverse 1-to-1 profile.is null", string.Join(",", inverseIsNull.Select(u => u.Id)), "2");

            var inverseIsNotNull = usersTbl.FindMany(new FindManyArgs
            {
                Where = new Dictionary<string, object> { { "profile", new Dictionary<string, object> { { "isNot", null } } } },
                OrderBy = new Dictionary<string, object> { { "id", "asc" } },
            });
            Check("inverse 1-to-1 profile.isNot null", string.Join(",", inverseIsNotNull.Select(u => u.Id)), "1,3");

            var fkToOneIs = ordersTbl.FindMany(new FindManyArgs
            {
                Where = new Dictionary<string, object> { { "user", new Dictionary<string, object> { { "is", new Dictionary<string, object> { { "email", "alice@example.com" } } } } } },
                OrderBy = new Dictionary<string, object> { { "id", "asc" } },
            });
            Check("Order.user is alice", string.Join(",", fkToOneIs.Select(o => o.Id)), "100,101");

            var fkToOneIsNot = ordersTbl.FindMany(new FindManyArgs
            {
                Where = new Dictionary<string, object> { { "user", new Dictionary<string, object> { { "is_not", new Dictionary<string, object> { { "email", "alice@example.com" } } } } } },
                OrderBy = new Dictionary<string, object> { { "id", "asc" } },
            });
            Check("Order.user is_not alice", string.Join(",", fkToOneIsNot.Select(o => o.Id)), "102,103");

            var fkToOneNull = ordersTbl.FindMany(new FindManyArgs
            {
                Where = new Dictionary<string, object> { { "user", new Dictionary<string, object> { { "is", null } } } },
            });
            Check("Order.user is null (orphan)", string.Join(",", fkToOneNull.Select(o => o.Id)), "103");

            // Strict validation rejections
            CheckThrows<ArgumentException>("reject unknown scalar op", () =>
                usersTbl.FindMany(new FindManyArgs { Where = new Dictionary<string, object> { { "email", new Dictionary<string, object> { { "bogus", "x" } } } } }));
            CheckThrows<ArgumentException>("reject relation op on scalar", () =>
                usersTbl.FindMany(new FindManyArgs { Where = new Dictionary<string, object> { { "email", new Dictionary<string, object> { { "some", new Dictionary<string, object>() } } } } }));
            CheckThrows<ArgumentException>("reject to-one op on to-many", () =>
                usersTbl.FindMany(new FindManyArgs { Where = new Dictionary<string, object> { { "orders", new Dictionary<string, object> { { "is", new Dictionary<string, object>() } } } } }));
            CheckThrows<ArgumentException>("reject to-many op on to-one", () =>
                ordersTbl.FindMany(new FindManyArgs { Where = new Dictionary<string, object> { { "user", new Dictionary<string, object> { { "some", new Dictionary<string, object>() } } } } }));
            CheckThrows<ArgumentException>("reject unknown relation op", () =>
                usersTbl.FindMany(new FindManyArgs { Where = new Dictionary<string, object> { { "orders", new Dictionary<string, object> { { "any", new Dictionary<string, object>() } } } } }));
            CheckThrows<ArgumentException>("reject non-dict relation value", () =>
                usersTbl.FindMany(new FindManyArgs { Where = new Dictionary<string, object> { { "orders", "bad" } } }));
            CheckThrows<ArgumentException>("reject null some relation filter", () =>
                usersTbl.FindMany(new FindManyArgs { Where = new Dictionary<string, object> { { "orders", new Dictionary<string, object> { { "some", null } } } } }));
            CheckThrows<ArgumentException>("reject non-collection in operator", () =>
                usersTbl.FindMany(new FindManyArgs { Where = new Dictionary<string, object> { { "email", new Dictionary<string, object> { { "in", "not-a-list" } } } } }));
            CheckThrows<ArgumentException>("reject non-string contains", () =>
                usersTbl.FindMany(new FindManyArgs { Where = new Dictionary<string, object> { { "email", new Dictionary<string, object> { { "contains", 42 } } } } }));
            CheckThrows<ArgumentException>("reject invalid filter mode", () =>
                usersTbl.FindMany(new FindManyArgs { Where = new Dictionary<string, object> { { "email", new Dictionary<string, object> { { "mode", "fuzzy" }, { "equals", "a" } } } } }));
            CheckThrows<ArgumentException>("reject unknown model field", () =>
                usersTbl.FindMany(new FindManyArgs { Where = new Dictionary<string, object> { { "unknown_field", "x" } } }));
            CheckThrows<ArgumentException>("reject non-dict where", () =>
                usersTbl.FindMany(new FindManyArgs { Where = "not-a-dict" }));

            IncludePaginationAndFilteredCount(adapter);
            GroupByHavingAndInsensitiveFilters(adapter);
        }
        finally
        {
            An5AdapterMetadata.Set(new AdapterMetadata());
        }
    }

    private static void IncludePaginationAndFilteredCount(An5Adapter adapter)
    {
        Console.WriteLine("\n[include pagination, filtered _count, AND where composition, select+include preservation]");
        adapter.ExecuteRaw("INSERT INTO rel_orders VALUES (104,1,220,'paid'),(105,2,180,'paid'),(106,2,210,'paid');");
        var usersTbl = adapter.Table<RelUser>("User");

        var users = usersTbl.FindMany(new FindManyArgs
        {
            OrderBy = new Dictionary<string, object> { { "id", "asc" } },
            Select = new List<string> { "Email" },
            Include = new Dictionary<string, object>
            {
                {
                    "orders", new Dictionary<string, object>
                    {
                        { "where", new Dictionary<string, object> { { "user_id", new Dictionary<string, object> { { "in", new List<object> { 1, 2 } } } } } },
                        { "orderBy", new Dictionary<string, object> { { "id", "asc" } } },
                        { "skip", 1 },
                        { "take", 1 },
                        { "select", new List<string> { "id", "total" } },
                        {
                            "include", new Dictionary<string, object>
                            {
                                { "user", new Dictionary<string, object> { { "select", new List<string> { "email" } } } },
                            }
                        },
                    }
                },
                {
                    "_count", new Dictionary<string, object>
                    {
                        {
                            "select", new Dictionary<string, object>
                            {
                                { "orders", new Dictionary<string, object> { { "where", new Dictionary<string, object> { { "status", "paid" } } } } },
                            }
                        },
                    }
                },
            },
        });

        Check("include parity: parent count", users.Count, 3);
        Check("include parity: Select strips Id while preserving Email", users[0].Id == 0 && users[0].Email == "alice@example.com", true);
        Check("include parity: alice filtered _count.orders == 2", Convert.ToInt32(users[0]._count["orders"]), 2);
        Check("include parity: bob filtered _count.orders == 2", Convert.ToInt32(users[1]._count["orders"]), 2);
        Check("include parity: carol filtered _count.orders == 0", Convert.ToInt32(users[2]._count["orders"]), 0);
        Check("include parity: alice per-parent skip=1,take=1 -> [101]", users[0].Orders.Count == 1 && Convert.ToInt32(users[0].Orders[0]["id"]) == 101, true);
        Check("include parity: alice nested select strips user_id", users[0].Orders[0].ContainsKey("user_id"), false);
        var nestedUser = users[0].Orders[0]["user"] as Dictionary<string, object>;
        Check("include parity: alice nested user email preserved", nestedUser != null ? nestedUser["email"] : null, "alice@example.com");
        Check("include parity: bob per-parent skip=1,take=1 -> [105]", users[1].Orders.Count == 1 && Convert.ToInt32(users[1].Orders[0]["id"]) == 105, true);
        Check("include parity: carol orders empty", users[2].Orders.Count, 0);

        var zeroTake = usersTbl.FindMany(new FindManyArgs
        {
            OrderBy = new Dictionary<string, object> { { "id", "asc" } },
            Include = new Dictionary<string, object> { { "orders", new Dictionary<string, object> { { "take", 0 } } } },
        });
        Check("include parity: take=0 yields empty lists", zeroTake.All(u => u.Orders.Count == 0), true);

        CheckThrows<ArgumentException>("include parity: reject negative take", () =>
            usersTbl.FindMany(new FindManyArgs { Include = new Dictionary<string, object> { { "orders", new Dictionary<string, object> { { "take", -1 } } } } }));
        CheckThrows<ArgumentException>("include parity: reject unknown _count relation", () =>
            usersTbl.FindMany(new FindManyArgs { Include = new Dictionary<string, object> { { "_count", new Dictionary<string, object> { { "select", new Dictionary<string, object> { { "bogus", true } } } } } } }));
    }

    private static void GroupByHavingAndInsensitiveFilters(An5Adapter adapter)
    {
        Console.WriteLine("\n[groupBy having, per-field count, insensitive in/notIn, strict scalar validation]");
        adapter.ExecuteRaw(@"
CREATE TABLE grp_orders (id INTEGER PRIMARY KEY, status TEXT, total INTEGER, note TEXT);
INSERT INTO grp_orders VALUES
  (1, 'paid', 150, 'vip'),
  (2, 'paid', 50, NULL),
  (3, 'open', 120, 'hold'),
  (4, 'cancelled', 40, NULL);");

        var grpTbl = adapter.Table<GrpOrder>("GrpOrder");

        // Case-insensitive in / notIn
        var inCi = grpTbl.FindMany(new FindManyArgs
        {
            Where = new Dictionary<string, object>
            {
                { "status", new Dictionary<string, object> { { "in", new List<object> { "PAID", "OPEN" } }, { "mode", "insensitive" } } },
            },
            OrderBy = new Dictionary<string, object> { { "id", "asc" } },
        });
        Check("in mode=insensitive ids", string.Join(",", inCi.Select(r => r.Id)), "1,2,3");

        var notInCi = grpTbl.FindMany(new FindManyArgs
        {
            Where = new Dictionary<string, object>
            {
                { "status", new Dictionary<string, object> { { "notIn", new List<object> { "PAID" } }, { "mode", "insensitive" } } },
            },
            OrderBy = new Dictionary<string, object> { { "id", "asc" } },
        });
        Check("notIn mode=insensitive ids", string.Join(",", notInCi.Select(r => r.Id)), "3,4");

        // NULL-safe in/notIn membership (with insensitive mode and null-only lists)
        var inNullRows = grpTbl.FindMany(new FindManyArgs
        {
            Where = new Dictionary<string, object>
            {
                { "note", new Dictionary<string, object> { { "in", new List<object> { "VIP", null } }, { "mode", "insensitive" } } },
            },
            OrderBy = new Dictionary<string, object> { { "id", "asc" } },
        });
        Check("in with null and mode=insensitive ids", string.Join(",", inNullRows.Select(r => r.Id)), "1,2,4");

        var notInNullRows = grpTbl.FindMany(new FindManyArgs
        {
            Where = new Dictionary<string, object>
            {
                { "note", new Dictionary<string, object> { { "notIn", new List<object> { "VIP", null } }, { "mode", "insensitive" } } },
            },
            OrderBy = new Dictionary<string, object> { { "id", "asc" } },
        });
        Check("notIn with null and mode=insensitive ids", string.Join(",", notInNullRows.Select(r => r.Id)), "3");

        var onlyNullRows = grpTbl.FindMany(new FindManyArgs
        {
            Where = new Dictionary<string, object>
            {
                { "note", new Dictionary<string, object> { { "in", new List<object> { null } } } },
            },
            OrderBy = new Dictionary<string, object> { { "id", "asc" } },
        });
        Check("in [null] ids", string.Join(",", onlyNullRows.Select(r => r.Id)), "2,4");

        // LIKE wildcard escaping per dialect
        var pgLikeParams = new Dictionary<string, object>();
        var pgLikeSql = SqlBuilder.ParseWhere(
            new Dictionary<string, object>
            {
                { "code", new Dictionary<string, object> { { "contains", "100%_!x" }, { "mode", "insensitive" } } },
            },
            pgLikeParams,
            Dialect.Postgres);
        Check("postgres LIKE escape SQL", pgLikeSql.Contains("ILIKE", StringComparison.Ordinal) && pgLikeSql.Contains("ESCAPE '!'", StringComparison.Ordinal), true);
        Check("postgres LIKE escape param", pgLikeParams.Values.First(), "%100!%!_!!x%");

        var mssqlLikeParams = new Dictionary<string, object>();
        var mssqlLikeSql = SqlBuilder.ParseWhere(
            new Dictionary<string, object>
            {
                { "code", new Dictionary<string, object> { { "startsWith", "[a_b]%" } } },
            },
            mssqlLikeParams,
            Dialect.Mssql);
        Check("mssql LIKE escape SQL", mssqlLikeSql.Contains("ESCAPE '!'", StringComparison.Ordinal), true);
        Check("mssql LIKE escape param", mssqlLikeParams.Values.First(), "![a!_b]!%%");

        var mysqlLikeParams = new Dictionary<string, object>();
        var mysqlLikeSql = SqlBuilder.ParseWhere(
            new Dictionary<string, object>
            {
                { "path", new Dictionary<string, object> { { "endsWith", @"a\b" } } },
            },
            mysqlLikeParams,
            Dialect.Mysql);
        Check("mysql LIKE escape SQL", mysqlLikeSql.Contains("ESCAPE '!'", StringComparison.Ordinal), true);
        Check("mysql LIKE escape param", mysqlLikeParams.Values.First(), @"%a\b");

        // SortOrderInput nulls placement per dialect
        var nullsLast = new Dictionary<string, object>
        {
            { "score", new Dictionary<string, object> { { "sort", "desc" }, { "nulls", "last" } } },
        };
        Check("postgres orderBy nulls last", SqlBuilder.BuildOrderBy(nullsLast, Dialect.Postgres), "ORDER BY \"score\" DESC NULLS LAST");
        Check("sqlite orderBy nulls last", SqlBuilder.BuildOrderBy(nullsLast, Dialect.Sqlite), "ORDER BY \"score\" DESC NULLS LAST");
        Check("mssql orderBy nulls last", SqlBuilder.BuildOrderBy(nullsLast, Dialect.Mssql), "ORDER BY CASE WHEN [score] IS NULL THEN 1 ELSE 0 END ASC, [score] DESC");
        var nullsFirst = new Dictionary<string, object>
        {
            { "score", new Dictionary<string, object> { { "sort", "asc" }, { "nulls", "first" } } },
        };
        Check("mysql orderBy nulls first", SqlBuilder.BuildOrderBy(nullsFirst, Dialect.Mysql), "ORDER BY CASE WHEN `score` IS NULL THEN 0 ELSE 1 END ASC, `score` ASC");

        // take=0 short-circuits cleanly without invalid FETCH NEXT 0 ROWS ONLY
        var takeZeroRows = grpTbl.FindMany(new FindManyArgs { Skip = 1, Take = 0 });
        Check("findMany skip=1 take=0 empty", takeZeroRows.Count, 0);
        var groupTakeZeroRows = grpTbl.GroupBy(new GroupByArgs { By = new List<string> { "status" }, Skip = 1, Take = 0 });
        Check("groupBy skip=1 take=0 empty", groupTakeZeroRows.Count, 0);

        // Aggregate with per-field _count and string min/max preservation
        var agg = grpTbl.Aggregate(new AggregateArgs
        {
            Count = new Dictionary<string, object> { { "_all", true }, { "note", true } },
            Sum = new List<string> { "total" },
            Avg = new List<string> { "total" },
            Min = new List<string> { "status", "total" },
            Max = new List<string> { "status", "total" },
        });
        var aggCount = (Dictionary<string, object>)agg["_count"];
        var aggMin = (Dictionary<string, object>)agg["_min"];
        var aggMax = (Dictionary<string, object>)agg["_max"];
        var aggSum = (Dictionary<string, object>)agg["_sum"];
        var aggAvg = (Dictionary<string, object>)agg["_avg"];
        Check("aggregate _count._all", aggCount["_all"], 4);
        Check("aggregate _count.note", aggCount["note"], 2);
        Check("aggregate _min.status string", aggMin["status"], "cancelled");
        Check("aggregate _max.status string", aggMax["status"], "paid");
        Check("aggregate _sum.total", aggSum["total"], 360);
        Check("aggregate _avg.total", aggAvg["total"], 90);

        // GroupBy with Having (OR, NOT, _count._all, _sum), per-field _count, OrderBy
        var grouped = grpTbl.GroupBy(new GroupByArgs
        {
            By = new List<string> { "status" },
            Count = new Dictionary<string, object> { { "_all", true }, { "note", true } },
            Sum = new List<string> { "total" },
            Avg = new List<string> { "total" },
            Min = new List<string> { "total" },
            Max = new List<string> { "total" },
            Having = new Dictionary<string, object>
            {
                { "OR", new List<object>
                    {
                        new Dictionary<string, object> { { "_count", new Dictionary<string, object> { { "_all", new Dictionary<string, object> { { "gte", 2 } } } } } },
                        new Dictionary<string, object> { { "_sum", new Dictionary<string, object> { { "total", new Dictionary<string, object> { { "gte", 120 } } } } } },
                    }
                },
                { "NOT", new Dictionary<string, object> { { "status", "cancelled" } } },
            },
            OrderBy = new Dictionary<string, object> { { "status", "asc" } },
        });
        Check("groupBy having statuses", string.Join(",", grouped.Select(r => r["status"])), "open,paid");
        var paid = grouped[1];
        var paidCount = (Dictionary<string, object>)paid["_count"];
        var paidSum = (Dictionary<string, object>)paid["_sum"];
        var paidAvg = (Dictionary<string, object>)paid["_avg"];
        var paidMin = (Dictionary<string, object>)paid["_min"];
        var paidMax = (Dictionary<string, object>)paid["_max"];
        Check("paid _count._all", paidCount["_all"], 2);
        Check("paid _count.note", paidCount["note"], 1);
        Check("paid _sum.total", paidSum["total"], 200);
        Check("paid _avg.total", paidAvg["total"], 100);
        Check("paid _min.total", paidMin["total"], 50);
        Check("paid _max.total", paidMax["total"], 150);

        // GroupBy with grouped scalar field in Having using insensitive IN
        var paidOnly = grpTbl.GroupBy(new GroupByArgs
        {
            By = new List<string> { "status" },
            Having = new Dictionary<string, object>
            {
                { "status", new Dictionary<string, object> { { "in", new List<object> { "PAID" } }, { "mode", "insensitive" } } },
                { "_count", new Dictionary<string, object> { { "note", 1 } } },
                { "_min", new Dictionary<string, object> { { "total", new Dictionary<string, object> { { "lte", 50 } } } } },
            },
        });
        Check("groupBy having grouped scalar + _count.note + _min", string.Join(",", paidOnly.Select(r => r["status"])), "paid");

        // GroupBy offset-only pagination on SQLite (LIMIT -1 OFFSET 1)
        var offsetOnly = grpTbl.GroupBy(new GroupByArgs
        {
            By = new List<string> { "status" },
            OrderBy = new Dictionary<string, object> { { "status", "asc" } },
            Skip = 1,
        });
        Check("groupBy skip-only statuses", string.Join(",", offsetOnly.Select(r => r["status"])), "open,paid");

        // Strict validation rejections
        CheckThrows<ArgumentException>("reject ungrouped scalar in having", () =>
            grpTbl.GroupBy(new GroupByArgs
            {
                By = new List<string> { "status" },
                Having = new Dictionary<string, object> { { "total", new Dictionary<string, object> { { "gte", 100 } } } },
            }));
        CheckThrows<ArgumentException>("reject _all inside _sum in having", () =>
            grpTbl.GroupBy(new GroupByArgs
            {
                By = new List<string> { "status" },
                Having = new Dictionary<string, object> { { "_sum", new Dictionary<string, object> { { "_all", 1 } } } },
            }));
        CheckThrows<ArgumentException>("reject unknown field in having", () =>
            grpTbl.GroupBy(new GroupByArgs
            {
                By = new List<string> { "status" },
                Having = new Dictionary<string, object> { { "_count", new Dictionary<string, object> { { "bogus", 1 } } } },
            }));
        CheckThrows<ArgumentException>("reject non-list OR in where", () =>
            grpTbl.FindMany(new FindManyArgs { Where = new Dictionary<string, object> { { "OR", new Dictionary<string, object> { { "status", "paid" } } } } }));
        CheckThrows<ArgumentException>("reject non-list OR in having", () =>
            grpTbl.GroupBy(new GroupByArgs
            {
                By = new List<string> { "status" },
                Having = new Dictionary<string, object> { { "OR", new Dictionary<string, object> { { "status", "paid" } } } },
            }));
        CheckThrows<ArgumentException>("reject collection on direct scalar field", () =>
            grpTbl.FindMany(new FindManyArgs { Where = new Dictionary<string, object> { { "status", new List<object> { "paid" } } } }));
        CheckThrows<ArgumentException>("reject collection on equals", () =>
            grpTbl.FindMany(new FindManyArgs { Where = new Dictionary<string, object> { { "status", new Dictionary<string, object> { { "equals", new List<object> { "paid" } } } } } }));
        CheckThrows<ArgumentException>("reject collection on not", () =>
            grpTbl.FindMany(new FindManyArgs { Where = new Dictionary<string, object> { { "status", new Dictionary<string, object> { { "not", new List<object> { "paid" } } } } } }));
        CheckThrows<ArgumentException>("reject collection on gt", () =>
            grpTbl.FindMany(new FindManyArgs { Where = new Dictionary<string, object> { { "total", new Dictionary<string, object> { { "gt", new List<object> { 10 } } } } } }));
    }

    private static void RunLiveRelationAndTransactionSuite(string label, string connectionString, Dialect expectedDialect)
    {
        Console.WriteLine($"\n[live {label} adapter + relation integration]");
        var suffix = Guid.NewGuid().ToString("N").Substring(0, 8);
        var usersTbl = $"an5_net_rel_u_{suffix}";
        var profilesTbl = $"an5_net_rel_p_{suffix}";
        var ordersTbl = $"an5_net_rel_o_{suffix}";
        var itemsTbl = $"an5_net_rel_i_{suffix}";

        string Q(string name) => SqlQuote.QuoteName(name, expectedDialect);
        string DropSql(string tbl) => expectedDialect == Dialect.Mssql
            ? $"IF OBJECT_ID('{tbl}', 'U') IS NOT NULL DROP TABLE {Q(tbl)}"
            : $"DROP TABLE IF EXISTS {Q(tbl)}";

        var adapter = new An5Adapter(connectionString);
        Check($"live {label} dialect", adapter.Dialect, expectedDialect);

        An5AdapterMetadata.Set(new AdapterMetadata
        {
            ModelToTable = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            {
                { "User", usersTbl },
                { "Profile", profilesTbl },
                { "Order", ordersTbl },
                { "OrderItem", itemsTbl },
            },
            ModelFields = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase)
            {
                { "User", new Dictionary<string, bool> { { "id", true }, { "email", true }, { "created_at", true } } },
                { "Profile", new Dictionary<string, bool> { { "id", true }, { "user_id", true }, { "bio", true } } },
                { "Order", new Dictionary<string, bool> { { "id", true }, { "user_id", true }, { "total", true }, { "status", true } } },
                { "OrderItem", new Dictionary<string, bool> { { "id", true }, { "order_id", true }, { "sku", true } } },
            },
            RelationMap = new Dictionary<string, Dictionary<string, RelationDef>>(StringComparer.OrdinalIgnoreCase)
            {
                {
                    "User", new Dictionary<string, RelationDef>(StringComparer.OrdinalIgnoreCase)
                    {
                        { "orders", new RelationDef { ModelName = "Order", RelationType = "many", ForeignKey = "user_id", LocalKey = "id" } },
                        { "profile", new RelationDef { ModelName = "Profile", RelationType = "one", ForeignKey = "user_id", LocalKey = "id" } },
                    }
                },
                {
                    "Order", new Dictionary<string, RelationDef>(StringComparer.OrdinalIgnoreCase)
                    {
                        { "user", new RelationDef { ModelName = "User", RelationType = "one", ForeignKey = "user_id", LocalKey = "id" } },
                        { "order_items", new RelationDef { ModelName = "OrderItem", RelationType = "many", ForeignKey = "order_id", LocalKey = "id" } },
                    }
                },
            },
        });

        try
        {
            var strType = expectedDialect == Dialect.Mssql ? "NVARCHAR(255)" : (expectedDialect == Dialect.Mysql ? "VARCHAR(191)" : "TEXT");
            adapter.ExecuteRaw($"CREATE TABLE {Q(usersTbl)} ({Q("id")} INT PRIMARY KEY, {Q("email")} {strType}, {Q("created_at")} {strType})");
            adapter.ExecuteRaw($"CREATE TABLE {Q(profilesTbl)} ({Q("id")} INT PRIMARY KEY, {Q("user_id")} INT, {Q("bio")} {strType})");
            adapter.ExecuteRaw($"CREATE TABLE {Q(ordersTbl)} ({Q("id")} INT PRIMARY KEY, {Q("user_id")} INT, {Q("total")} INT, {Q("status")} {strType})");
            adapter.ExecuteRaw($"CREATE TABLE {Q(itemsTbl)} ({Q("id")} INT PRIMARY KEY, {Q("order_id")} INT, {Q("sku")} {strType})");

            adapter.ExecuteRaw($"INSERT INTO {Q(usersTbl)} ({Q("id")}, {Q("email")}, {Q("created_at")}) VALUES (1,'alice@example.com','2026-01-01'),(2,'bob@example.com','2026-01-02'),(3,'carol@example.com','2026-01-03')");
            adapter.ExecuteRaw($"INSERT INTO {Q(profilesTbl)} ({Q("id")}, {Q("user_id")}, {Q("bio")}) VALUES (10,1,'VIP buyer'),(11,3,'New buyer')");
            adapter.ExecuteRaw($"INSERT INTO {Q(ordersTbl)} ({Q("id")}, {Q("user_id")}, {Q("total")}, {Q("status")}) VALUES (100,1,150,'paid'),(101,1,60,'open'),(102,2,40,'cancelled'),(103,99,200,'paid')");
            adapter.ExecuteRaw($"INSERT INTO {Q(itemsTbl)} ({Q("id")}, {Q("order_id")}, {Q("sku")}) VALUES (1000,100,'AN5-PRO'),(1001,102,'BASIC')");

            var usersTblClient = adapter.Table<RelUser>("User");
            var ordersTblClient = adapter.Table<RelOrder>("Order");

            var someUsers = usersTblClient.FindMany(new FindManyArgs
            {
                Where = new Dictionary<string, object> { { "orders", new Dictionary<string, object> { { "some", new Dictionary<string, object> { { "status", "paid" }, { "total", new Dictionary<string, object> { { "gte", 100 } } } } } } } },
                OrderBy = new Dictionary<string, object> { { "id", "asc" } },
            });
            Check($"live {label} some paid >= 100", string.Join(",", someUsers.Select(u => u.Id)), "1");

            var noneCancelled = usersTblClient.FindMany(new FindManyArgs
            {
                Where = new Dictionary<string, object> { { "orders", new Dictionary<string, object> { { "none", new Dictionary<string, object> { { "status", "cancelled" } } } } } },
                OrderBy = new Dictionary<string, object> { { "id", "asc" } },
            });
            Check($"live {label} none cancelled", string.Join(",", noneCancelled.Select(u => u.Id)), "1,3");

            var everyBig = usersTblClient.FindMany(new FindManyArgs
            {
                Where = new Dictionary<string, object> { { "orders", new Dictionary<string, object> { { "every", new Dictionary<string, object> { { "total", new Dictionary<string, object> { { "gte", 50 } } } } } } } },
                OrderBy = new Dictionary<string, object> { { "id", "asc" } },
            });
            Check($"live {label} every total >= 50", string.Join(",", everyBig.Select(u => u.Id)), "1,3");

            var inverseIs = usersTblClient.FindMany(new FindManyArgs
            {
                Where = new Dictionary<string, object> { { "profile", new Dictionary<string, object> { { "is", new Dictionary<string, object> { { "bio", new Dictionary<string, object> { { "contains", "vip" }, { "mode", "insensitive" } } } } } } } },
                Include = new Dictionary<string, object> { { "profile", true }, { "_count", true } },
            });
            Check($"live {label} inverse profile.is insensitive", string.Join(",", inverseIs.Select(u => u.Id)), "1");
            Check($"live {label} Include profile bio", inverseIs.Count == 1 && inverseIs[0].Profile != null ? inverseIs[0].Profile["bio"] : null, "VIP buyer");
            Check($"live {label} Include _count orders", inverseIs.Count == 1 && inverseIs[0]._count != null ? inverseIs[0]._count["orders"] : null, 2);

            var includedOrders = usersTblClient.FindMany(new FindManyArgs
            {
                Where = new Dictionary<string, object> { { "id", 1 } },
                Include = new Dictionary<string, object>
                {
                    {
                        "orders", new Dictionary<string, object>
                        {
                            { "where", new Dictionary<string, object> { { "total", new Dictionary<string, object> { { "gte", 50 } } } } },
                            { "orderBy", new Dictionary<string, object> { { "id", "desc" } } },
                            { "take", 1 },
                            { "skip", 1 },
                        }
                    },
                    { "_count", new Dictionary<string, object> { { "select", new Dictionary<string, object> { { "orders", new Dictionary<string, object> { { "where", new Dictionary<string, object> { { "status", "paid" } } } } } } } } },
                },
            });
            Check($"live {label} Include orders skip/take", includedOrders.Count == 1 && includedOrders[0].Orders != null && includedOrders[0].Orders.Count == 1 ? includedOrders[0].Orders[0]["id"] : null, 100);
            Check($"live {label} filtered _count paid", includedOrders.Count == 1 && includedOrders[0]._count != null ? includedOrders[0]._count["orders"] : null, 1);

            var orphanOrders = ordersTblClient.FindMany(new FindManyArgs
            {
                Where = new Dictionary<string, object> { { "user", new Dictionary<string, object> { { "is", null } } } },
                OrderBy = new Dictionary<string, object> { { "id", "asc" } },
            });
            Check($"live {label} to-one user.is null", string.Join(",", orphanOrders.Select(o => o.Id)), "103");

            var grouped = ordersTblClient.GroupBy(new GroupByArgs
            {
                By = new List<string> { "status" },
                Sum = new List<string> { "total" },
                Having = new Dictionary<string, object>
                {
                    { "_sum", new Dictionary<string, object> { { "total", new Dictionary<string, object> { { "gte", 100 } } } } },
                },
                OrderBy = new Dictionary<string, object> { { "status", "asc" } },
            });
            Check($"live {label} GroupBy Having status", string.Join(",", grouped.Select(g => g["status"])), "paid");

            try
            {
                adapter.Transaction<int>(tx =>
                {
                    adapter.ExecuteRaw($"INSERT INTO {Q(usersTbl)} ({Q("id")}, {Q("email")}, {Q("created_at")}) VALUES (999,'rb@example.com','2026-01-09')");
                    throw new InvalidOperationException("live rollback probe");
                });
                Console.WriteLine($"  FAIL live {label} rollback did not throw");
                _failed++;
            }
            catch (InvalidOperationException)
            {
                Console.WriteLine($"  ok   live {label} rollback threw");
            }
            Check($"live {label} rollback took effect", usersTblClient.Count(), 3);

            // 6. Auto-increment Create(), nested create FK binding, and empty DEFAULT VALUES
            var autoUsersTbl = $"an5_net_autoinc_u_{suffix}";
            var autoOrdersTbl = $"an5_net_autoinc_o_{suffix}";
            try
            {
                if (expectedDialect == Dialect.Postgres)
                {
                    adapter.ExecuteRaw($"CREATE TABLE {Q(autoUsersTbl)} ({Q("id")} SERIAL PRIMARY KEY, {Q("name")} TEXT NOT NULL DEFAULT 'anon')");
                    adapter.ExecuteRaw($"CREATE TABLE {Q(autoOrdersTbl)} ({Q("id")} SERIAL PRIMARY KEY, {Q("userId")} INT NOT NULL, {Q("label")} TEXT NOT NULL)");
                }
                else if (expectedDialect == Dialect.Mssql)
                {
                    adapter.ExecuteRaw($"CREATE TABLE {Q(autoUsersTbl)} ({Q("id")} INT IDENTITY(1,1) PRIMARY KEY, {Q("name")} NVARCHAR(255) NOT NULL DEFAULT 'anon')");
                    adapter.ExecuteRaw($"CREATE TABLE {Q(autoOrdersTbl)} ({Q("id")} INT IDENTITY(1,1) PRIMARY KEY, {Q("userId")} INT NOT NULL, {Q("label")} NVARCHAR(255) NOT NULL)");
                }
                else
                {
                    adapter.ExecuteRaw($"CREATE TABLE {Q(autoUsersTbl)} ({Q("id")} INT AUTO_INCREMENT PRIMARY KEY, {Q("name")} VARCHAR(191) NOT NULL DEFAULT 'anon')");
                    adapter.ExecuteRaw($"CREATE TABLE {Q(autoOrdersTbl)} ({Q("id")} INT AUTO_INCREMENT PRIMARY KEY, {Q("userId")} INT NOT NULL, {Q("label")} VARCHAR(191) NOT NULL)");
                }

                An5AdapterMetadata.Set(new AdapterMetadata
                {
                    ModelToTable = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
                    {
                        { "AutoUser", autoUsersTbl },
                        { "AutoOrder", autoOrdersTbl },
                    },
                    ModelFields = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase)
                    {
                        {
                            "AutoUser",
                            new List<object>
                            {
                                new Dictionary<string, object> { { "name", "id" }, { "ts", "number" }, { "isId", true } },
                                new Dictionary<string, object> { { "name", "name" }, { "ts", "string" } },
                            }
                        },
                        {
                            "AutoOrder",
                            new List<object>
                            {
                                new Dictionary<string, object> { { "name", "id" }, { "ts", "number" }, { "isId", true } },
                                new Dictionary<string, object> { { "name", "userId" }, { "ts", "number" } },
                                new Dictionary<string, object> { { "name", "label" }, { "ts", "string" } },
                            }
                        },
                    },
                    RelationMap = new Dictionary<string, Dictionary<string, RelationDef>>(StringComparer.OrdinalIgnoreCase)
                    {
                        {
                            "AutoUser",
                            new Dictionary<string, RelationDef>(StringComparer.OrdinalIgnoreCase)
                            {
                                { "orders", new RelationDef { ModelName = "AutoOrder", RelationType = "many", ForeignKey = "userId", LocalKey = "id" } },
                            }
                        },
                    },
                });

                var autoUserClient = adapter.Table<AutoUser>("AutoUser");
                var firstAuto = autoUserClient.Create(new AutoUser { Name = "Repeat" });
                Check($"live {label} autoinc first id", firstAuto?.Id, 1);

                var secondAuto = autoUserClient.Create(new CreateArgs
                {
                    Data = new Dictionary<string, object>
                    {
                        { "name", "Repeat" },
                        { "orders", new Dictionary<string, object> { { "create", new List<object> { new Dictionary<string, object> { { "label", "second-order" } } } } } },
                    },
                    Include = new Dictionary<string, object> { { "orders", true } },
                });
                Check($"live {label} autoinc second id", secondAuto?.Id, 2);
                Check($"live {label} autoinc nested order fk", Convert.ToInt32(secondAuto?.Orders?[0]["userId"]), 2);

                var defaultAuto = autoUserClient.Create(new CreateArgs { Data = new Dictionary<string, object>() });
                Check($"live {label} autoinc empty default id", defaultAuto?.Id, 3);
                Check($"live {label} autoinc empty default name", defaultAuto?.Name, "anon");
            }
            finally
            {
                foreach (var tbl in new[] { autoOrdersTbl, autoUsersTbl })
                {
                    try { adapter.ExecuteRaw(DropSql(tbl)); } catch { }
                }
            }
        }
        finally
        {
            foreach (var tbl in new[] { itemsTbl, ordersTbl, profilesTbl, usersTbl })
            {
                try { adapter.ExecuteRaw(DropSql(tbl)); } catch { }
            }
        }
    }

    private sealed class MockHttpExchange
    {
        public string Method { get; init; } = "";
        public string PathAndQuery { get; init; } = "";
        public Dictionary<string, string> Headers { get; init; } = new(StringComparer.OrdinalIgnoreCase);
        public string Body { get; init; } = "";
    }

    private sealed class MockVectorHttpHandler : HttpMessageHandler
    {
        private readonly Func<MockHttpExchange, (HttpStatusCode Status, string Json)> _responder;
        public List<MockHttpExchange> Requests { get; } = new();

        public MockVectorHttpHandler(Func<MockHttpExchange, (HttpStatusCode Status, string Json)> responder)
        {
            _responder = responder;
        }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var h in request.Headers)
            {
                headers[h.Key] = string.Join(",", h.Value);
            }
            var body = request.Content != null ? await request.Content.ReadAsStringAsync(cancellationToken) : "";
            if (request.Content != null)
            {
                foreach (var h in request.Content.Headers)
                {
                    headers[h.Key] = string.Join(",", h.Value);
                }
            }
            var exchange = new MockHttpExchange
            {
                Method = request.Method.Method,
                PathAndQuery = request.RequestUri?.PathAndQuery ?? "",
                Headers = headers,
                Body = body,
            };
            Requests.Add(exchange);
            var (status, json) = _responder(exchange);
            return new HttpResponseMessage(status)
            {
                Content = new StringContent(json, Encoding.UTF8, "application/json"),
            };
        }
    }

    private static void VectorProviders()
    {
        Console.WriteLine("\n[vector providers offline]");

        Check("detect nbase", HttpVectorStoreClient.DetectProvider("nbase://localhost:7474/docs?apiKey=secret"), VectorProviderKind.NBase);
        Check("detect qdrant", HttpVectorStoreClient.DetectProvider("qdrant://localhost:6333/docs?apiKey=k"), VectorProviderKind.Qdrant);
        Check("detect chroma", HttpVectorStoreClient.DetectProvider("chroma://localhost:8000/docs?token=t"), VectorProviderKind.Chroma);
        Check("detect pinecone", HttpVectorStoreClient.DetectProvider("pinecone://idx.local/ns?apiKey=k"), VectorProviderKind.Pinecone);
        Check("detect weaviate", HttpVectorStoreClient.DetectProvider("weaviate://localhost:8080/Docs?token=k"), VectorProviderKind.Weaviate);
        Check("detect milvus", HttpVectorStoreClient.DetectProvider("milvus://localhost:19530/docs?token=t"), VectorProviderKind.Milvus);
        Check("is vector conn true", HttpVectorStoreClient.IsVectorConnectionString("qdrant://localhost/docs"), true);
        Check("is vector conn sql false", HttpVectorStoreClient.IsVectorConnectionString("postgres://user:pass@localhost/db"), false);

        Check("nbase id deterministic", NBaseIds.ToId("item-1"), NBaseIds.ToId("item-1"));
        Check("nbase id numeric passthrough", NBaseIds.ToId("42"), "42");
        Check("nbase id uint64 parses", ulong.TryParse(NBaseIds.Hash("item-1"), out _), true);
        Check("nbase resolve an5Id", NBaseIds.Resolve("123", new Dictionary<string, object> { { "an5Id", "item-1" } }), "item-1");
        Check("nbase resolve an5Model+an5Id", NBaseIds.Resolve("123", new Dictionary<string, object> { { "an5Model", "Doc" }, { "an5Id", "1" } }), "Doc:1");
        Check("nbase resolve uint64 empty", NBaseIds.Resolve("123", null), "");

        var meta = new Dictionary<string, object> { { "tag", "alpha" }, { "score", 7 } };

        // 1. NBase
        var nbaseHandler = new MockVectorHttpHandler(req => req.PathAndQuery switch
        {
            "/health" => (HttpStatusCode.OK, "{}"),
            "/api/vectors" => (HttpStatusCode.OK, "{\"added\":1}"),
            "/api/search" => (HttpStatusCode.OK, "{\"results\":[{\"id\":99,\"distance\":0.15,\"metadata\":{\"an5Id\":\"ext-1\",\"tag\":\"nb-meta\"}}]}"),
            _ when req.Method == "DELETE" && req.PathAndQuery.StartsWith("/api/vectors/", StringComparison.Ordinal) => (HttpStatusCode.OK, "{}"),
            _ => (HttpStatusCode.NotFound, "{}"),
        });
        var nbase = HttpVectorStoreClient.FromConnectionString("nbase://localhost:7474/docs?apiKey=nb-key&method=clustered", new HttpClient(nbaseHandler));
        Check("nbase health", nbase.HealthAsync().GetAwaiter().GetResult(), true);
        Check("nbase upsert count", nbase.UpsertAsync(new[] { new VectorRecord { Id = "ext-1", Vector = new List<double> { 1.0, 0.0 }, Metadata = meta } }).GetAwaiter().GetResult(), 1);
        var nbaseHits = nbase.SearchAsync(new[] { 1.0, 0.0 }, 3, "cosine").GetAwaiter().GetResult();
        Check("nbase search count", nbaseHits.Count, 1);
        Check("nbase search id resolved", nbaseHits[0].Id, "ext-1");
        Check("nbase search distance", Math.Abs(nbaseHits[0].Distance - 0.15) < 1e-6, true);
        Check("nbase search metadata tag", nbaseHits[0].Metadata["tag"]?.ToString(), "nb-meta");
        Check("nbase delete count", nbase.DeleteAsync(new[] { "ext-1" }).GetAwaiter().GetResult(), 1);
        Check("nbase bearer header", nbaseHandler.Requests[0].Headers.TryGetValue("Authorization", out var nbAuth) ? nbAuth : null, "Bearer nb-key");
        Check("nbase upsert vectors array", nbaseHandler.Requests[1].Body.Contains("\"vectors\":", StringComparison.Ordinal), true);
        Check("nbase search clustered maps to auto", nbaseHandler.Requests[2].Body.Contains("\"mode\":\"auto\"", StringComparison.Ordinal), true);
        var nbaseBadHandler = new MockVectorHttpHandler(_ => (HttpStatusCode.OK, "{\"status\":\"error\"}"));
        Check("nbase unhealthy status false", HttpVectorStoreClient.FromConnectionString("nbase://localhost:7474", new HttpClient(nbaseBadHandler)).HealthAsync().GetAwaiter().GetResult(), false);

        var nbaseScopedHandler = new MockVectorHttpHandler(req => req.PathAndQuery switch
        {
            "/health" => (HttpStatusCode.OK, "{}"),
            "/api/collections/docs_v2/vectors" => (HttpStatusCode.OK, "{\"added\":1}"),
            "/api/collections/docs_v2/search" => (HttpStatusCode.OK, "{\"results\":[{\"id\":99,\"distance\":0.1,\"metadata\":{\"an5Id\":\"ext-2\"}}]}"),
            _ when req.Method == "DELETE" && req.PathAndQuery.StartsWith("/api/collections/docs_v2/vectors/", StringComparison.Ordinal) => (HttpStatusCode.OK, "{}"),
            _ => (HttpStatusCode.NotFound, "{}"),
        });
        var nbaseScoped = HttpVectorStoreClient.FromConnectionString("nbase://localhost:7474?collection=docs_v2", new HttpClient(nbaseScopedHandler));
        Check("nbase scoped health", nbaseScoped.HealthAsync().GetAwaiter().GetResult(), true);
        Check("nbase scoped upsert", nbaseScoped.UpsertAsync(new[] { new VectorRecord { Id = "ext-2", Vector = new List<double> { 1.0, 0.0 } } }).GetAwaiter().GetResult(), 1);
        var scopedHits = nbaseScoped.SearchAsync(new[] { 1.0, 0.0 }, 2, "cosine").GetAwaiter().GetResult();
        Check("nbase scoped search count", scopedHits.Count, 1);
        Check("nbase scoped delete", nbaseScoped.DeleteAsync(new[] { "ext-2" }).GetAwaiter().GetResult(), 1);
        Check("nbase scoped upsert path", nbaseScopedHandler.Requests[1].PathAndQuery, "/api/collections/docs_v2/vectors");
        Check("nbase scoped search path", nbaseScopedHandler.Requests[2].PathAndQuery, "/api/collections/docs_v2/search");
        CheckThrows<ArgumentException>("nbase invalid collection rejected", () =>
            HttpVectorStoreClient.FromConnectionString("nbase://localhost:7474?collection=bad/name", new HttpClient(nbaseScopedHandler))
                .SearchAsync(new[] { 1.0, 0.0 }, 1, "cosine").GetAwaiter().GetResult());

        // 2. Qdrant (including percent-decoded path segments, blank param filtering, and payload hydration)
        var qdrantHandler = new MockVectorHttpHandler(req => req.PathAndQuery switch
        {
            "/healthz" => (HttpStatusCode.OK, "{}"),
            "/collections/my%20docs/points?wait=true" => (HttpStatusCode.OK, "{\"status\":\"ok\"}"),
            "/collections/my%20docs/points/search" => (HttpStatusCode.OK, "{\"result\":[{\"id\":\"q1\",\"score\":0.75,\"payload\":{\"tag\":\"q-meta\"}}]}"),
            "/collections/my%20docs/points/delete?wait=true" => (HttpStatusCode.OK, "{\"status\":\"ok\"}"),
            _ => (HttpStatusCode.NotFound, "{}"),
        });
        var qdrant = HttpVectorStoreClient.FromConnectionString("qdrant://localhost:6333/my%20docs?apiKey=q-key&collection=", new HttpClient(qdrantHandler));
        Check("qdrant decoded collection", qdrant.Collection, "my docs");
        Check("qdrant health", qdrant.HealthAsync().GetAwaiter().GetResult(), true);
        qdrant.UpsertAsync(new[] { new VectorRecord { Id = "q1", Vector = new List<double> { 1.0, 0.0 }, Metadata = meta } }).GetAwaiter().GetResult();
        var qdrantHits = qdrant.SearchAsync(new[] { 1.0, 0.0 }, 3, "cosine").GetAwaiter().GetResult();
        Check("qdrant search count", qdrantHits.Count, 1);
        Check("qdrant search id", qdrantHits[0].Id, "q1");
        Check("qdrant search distance", Math.Abs(qdrantHits[0].Distance - 0.25) < 1e-6, true);
        Check("qdrant search payload tag", qdrantHits[0].Metadata["tag"]?.ToString(), "q-meta");
        qdrant.DeleteAsync(new[] { "q1" }).GetAwaiter().GetResult();
        Check("qdrant api-key header", qdrantHandler.Requests[0].Headers.TryGetValue("api-key", out var qKey) ? qKey : null, "q-key");
        Check("qdrant upsert method", qdrantHandler.Requests[1].Method, "PUT");

        // 3. Chroma
        var chromaHandler = new MockVectorHttpHandler(req => req.PathAndQuery switch
        {
            "/api/v2/heartbeat" => (HttpStatusCode.OK, "{}"),
            "/api/v2/tenants/t%201/databases/d%201/collections/my%20docs" => (HttpStatusCode.OK, "{\"id\":\"col-uuid\"}"),
            "/api/v2/tenants/t%201/databases/d%201/collections/col-uuid/upsert" => (HttpStatusCode.OK, "{}"),
            "/api/v2/tenants/t%201/databases/d%201/collections/col-uuid/query" => (HttpStatusCode.OK, "{\"ids\":[[\"c1\"]],\"distances\":[[0.125]],\"metadatas\":[[{\"tag\":\"c-meta\"}]]}"),
            "/api/v2/tenants/t%201/databases/d%201/collections/col-uuid/delete" => (HttpStatusCode.OK, "{}"),
            _ => (HttpStatusCode.NotFound, "{}"),
        });
        var chroma = HttpVectorStoreClient.FromConnectionString("chroma://localhost:8000/my%20docs?tenant=t%201&database=d%201&token=ch-tok", new HttpClient(chromaHandler));
        Check("chroma health", chroma.HealthAsync().GetAwaiter().GetResult(), true);
        chroma.UpsertAsync(new[] { new VectorRecord { Id = "c1", Vector = new List<double> { 1.0, 0.0 }, Metadata = meta } }).GetAwaiter().GetResult();
        var chromaHits = chroma.SearchAsync(new[] { 1.0, 0.0 }, 2, "l2").GetAwaiter().GetResult();
        Check("chroma search count", chromaHits.Count, 1);
        Check("chroma search id", chromaHits[0].Id, "c1");
        Check("chroma search meta tag", chromaHits[0].Metadata["tag"]?.ToString(), "c-meta");
        chroma.DeleteAsync(new[] { "c1" }).GetAwaiter().GetResult();
        Check("chroma bearer header", chromaHandler.Requests[0].Headers.TryGetValue("Authorization", out var cAuth) ? cAuth : null, "Bearer ch-tok");

        // 4. Pinecone (including metadata hydration, null namespace omission, and similarity -> distance)
        var pineconeHandler = new MockVectorHttpHandler(req => req.PathAndQuery switch
        {
            "/describe_index_stats" => (HttpStatusCode.OK, "{\"totalVectorCount\":1}"),
            "/vectors/upsert" => (HttpStatusCode.OK, "{\"upsertedCount\":1}"),
            "/query" => (HttpStatusCode.OK, "{\"matches\":[{\"id\":\"p1\",\"score\":0.8,\"metadata\":{\"tag\":\"p-meta\"}}]}"),
            "/vectors/delete" => (HttpStatusCode.OK, "{}"),
            _ => (HttpStatusCode.NotFound, "{}"),
        });
        var pinecone = HttpVectorStoreClient.FromConnectionString("pinecone://idx.pinecone.io/ns1?apiKey=pc-key", new HttpClient(pineconeHandler));
        Check("pinecone health", pinecone.HealthAsync().GetAwaiter().GetResult(), true);
        pinecone.UpsertAsync(new[] { new VectorRecord { Id = "p1", Vector = new List<double> { 1.0, 0.0 }, Metadata = meta } }).GetAwaiter().GetResult();
        var pineconeHits = pinecone.SearchAsync(new[] { 1.0, 0.0 }, 2, "cosine").GetAwaiter().GetResult();
        Check("pinecone search count", pineconeHits.Count, 1);
        Check("pinecone search id", pineconeHits[0].Id, "p1");
        Check("pinecone search distance", Math.Abs(pineconeHits[0].Distance - 0.2) < 1e-6, true);
        Check("pinecone search metadata tag", pineconeHits[0].Metadata["tag"]?.ToString(), "p-meta");
        pinecone.DeleteAsync(new[] { "p1" }).GetAwaiter().GetResult();
        Check("pinecone api-key header", pineconeHandler.Requests[0].Headers.TryGetValue("api-key", out var pKey) ? pKey : null, "pc-key");
        Check("pinecone upsert namespace", pineconeHandler.Requests[1].Body.Contains("\"namespace\":\"ns1\"", StringComparison.Ordinal), true);
        var pineconeNoNs = HttpVectorStoreClient.FromConnectionString("pinecone://idx.pinecone.io?apiKey=pc-key&namespace=", new HttpClient(pineconeHandler));
        pineconeNoNs.UpsertAsync(new[] { new VectorRecord { Id = "p2", Vector = new List<double> { 1.0, 0.0 } } }).GetAwaiter().GetResult();
        Check("pinecone upsert omits null namespace", pineconeHandler.Requests[^1].Body.Contains("\"namespace\":null", StringComparison.Ordinal), false);

        // 5. Weaviate
        var weaviateHandler = new MockVectorHttpHandler(req => req.PathAndQuery switch
        {
            "/v1/.well-known/ready" => (HttpStatusCode.OK, "{}"),
            "/v1/batch/objects" => (HttpStatusCode.OK, "[]"),
            "/v1/graphql" => (HttpStatusCode.OK, "{\"data\":{\"Get\":{\"My Class\":[{\"_additional\":{\"id\":\"w1\",\"distance\":0.05},\"tag\":\"w-meta\"}]}}}"),
            "/v1/objects/My%20Class/w1" => (HttpStatusCode.OK, "{}"),
            _ => (HttpStatusCode.NotFound, "{}"),
        });
        var weaviate = HttpVectorStoreClient.FromConnectionString("weaviate://localhost:8080/My%20Class?token=wv-tok", new HttpClient(weaviateHandler));
        Check("weaviate health", weaviate.HealthAsync().GetAwaiter().GetResult(), true);
        weaviate.UpsertAsync(new[] { new VectorRecord { Id = "w1", Vector = new List<double> { 1.0, 0.0 }, Metadata = meta } }).GetAwaiter().GetResult();
        var weaviateHits = weaviate.SearchAsync(new[] { 1.0, 0.0 }, 2, "cosine").GetAwaiter().GetResult();
        Check("weaviate search count", weaviateHits.Count, 1);
        Check("weaviate search id", weaviateHits[0].Id, "w1");
        Check("weaviate search meta tag", weaviateHits[0].Metadata["tag"]?.ToString(), "w-meta");
        weaviate.DeleteAsync(new[] { "w1" }).GetAwaiter().GetResult();
        Check("weaviate bearer header", weaviateHandler.Requests[0].Headers.TryGetValue("Authorization", out var wAuth) ? wAuth : null, "Bearer wv-tok");
        Check("weaviate delete method", weaviateHandler.Requests[3].Method, "DELETE");

        // 6. Milvus (metadata merge, null dbName omission, dbName health propagation, error code check, and filter escaping)
        var milvusHandler = new MockVectorHttpHandler(req => req.PathAndQuery switch
        {
            "/v2/vectordb/collections/list" => (HttpStatusCode.OK, "{\"code\":0,\"data\":[\"docs\"]}"),
            "/v2/vectordb/entities/upsert" => (HttpStatusCode.OK, "{\"code\":0,\"data\":{\"upsertCount\":1}}"),
            "/v2/vectordb/entities/search" => (HttpStatusCode.OK, "{\"code\":0,\"data\":[{\"id\":\"m1\",\"distance\":0.15,\"tag\":\"m-meta\"}]}"),
            "/v2/vectordb/entities/delete" => (HttpStatusCode.OK, "{\"code\":0,\"data\":{}}"),
            _ => (HttpStatusCode.NotFound, "{}"),
        });
        var milvus = HttpVectorStoreClient.FromConnectionString("milvus://localhost:19530/docs?token=mv-tok&dbName=", new HttpClient(milvusHandler));
        Check("milvus health", milvus.HealthAsync().GetAwaiter().GetResult(), true);
        milvus.UpsertAsync(new[]
        {
            new VectorRecord
            {
                Id = "m1",
                Vector = new List<double> { 1.0, 0.0 },
                Metadata = new Dictionary<string, object> { { "id", "ignored" }, { "tag", "alpha" } },
            }
        }).GetAwaiter().GetResult();
        var milvusHits = milvus.SearchAsync(new[] { 1.0, 0.0 }, 2, "cosine").GetAwaiter().GetResult();
        Check("milvus search count", milvusHits.Count, 1);
        Check("milvus search id", milvusHits[0].Id, "m1");
        Check("milvus search meta tag", milvusHits[0].Metadata["tag"]?.ToString(), "m-meta");
        milvus.DeleteAsync(new[] { "doc\\1\"a" }).GetAwaiter().GetResult();
        Check("milvus bearer header", milvusHandler.Requests[0].Headers.TryGetValue("Authorization", out var mAuth) ? mAuth : null, "Bearer mv-tok");
        var milvusUpsertBody = milvusHandler.Requests[1].Body;
        Check("milvus upsert includes metadata", milvusUpsertBody.Contains("\"tag\":\"alpha\"", StringComparison.Ordinal), true);
        Check("milvus upsert preserves id", milvusUpsertBody.Contains("\"id\":\"m1\"", StringComparison.Ordinal), true);
        Check("milvus upsert omits null dbName", milvusUpsertBody.Contains("\"dbName\":", StringComparison.Ordinal), false);
        using var milvusDelDoc = JsonDocument.Parse(milvusHandler.Requests[3].Body);
        Check("milvus delete escapes backslash and quote", milvusDelDoc.RootElement.GetProperty("filter").GetString(), "id in [\"doc\\\\1\\\"a\"]");
        var milvusWithDb = HttpVectorStoreClient.FromConnectionString("milvus://localhost:19530/docs?dbName=custom_db", new HttpClient(milvusHandler));
        Check("milvus health with dbName", milvusWithDb.HealthAsync().GetAwaiter().GetResult(), true);
        Check("milvus health sends dbName", milvusHandler.Requests[^1].Body.Contains("\"dbName\":\"custom_db\"", StringComparison.Ordinal), true);
        var milvusErrHandler = new MockVectorHttpHandler(_ => (HttpStatusCode.OK, "{\"code\":100,\"message\":\"collection missing\"}"));
        Check("milvus non-zero code health false", HttpVectorStoreClient.FromConnectionString("milvus://localhost:19530/docs", new HttpClient(milvusErrHandler)).HealthAsync().GetAwaiter().GetResult(), false);

        // NBase per-call collection override
        var nbaseOverrideHandler = new MockVectorHttpHandler(req =>
        {
            if (req.PathAndQuery == "/api/collections/override_col/vectors" && req.Method == "POST")
                return (HttpStatusCode.OK, "{\"added\":1}");
            if (req.PathAndQuery == "/api/collections/override_col/search")
                return (HttpStatusCode.OK, "{\"results\":[{\"id\":9,\"distance\":0.02,\"metadata\":{\"an5Id\":\"9\",\"an5Model\":\"Doc\"}}]}");
            if (req.Method == "DELETE" && req.PathAndQuery == "/api/collections/override_col/vectors/9")
                return (HttpStatusCode.OK, "{\"deleted\":true}");
            return (HttpStatusCode.NotFound, "{\"error\":\"unexpected\"}");
        });
        var nbaseClient = HttpVectorStoreClient.FromConnectionString("nbase://localhost:1307", new HttpClient(nbaseOverrideHandler));
        Check("nbase override upsert", nbaseClient.UpsertAsync(new[] { new VectorRecord { Id = "9", Vector = new List<double> { 1.0, 0.0 } } }, "override_col").GetAwaiter().GetResult(), 1);
        var overrideHits = nbaseClient.SearchAsync(new[] { 1.0, 0.0 }, 1, "cosine", "override_col").GetAwaiter().GetResult();
        Check("nbase override search count", overrideHits.Count, 1);
        Check("nbase override delete", nbaseClient.DeleteAsync(new[] { "9" }, "override_col").GetAwaiter().GetResult(), 1);

        // NBase collections, text search, and hybrid search
        var colCreated = false;
        var colHandler = new MockVectorHttpHandler(req =>
        {
            if (req.Method == "GET" && req.PathAndQuery == "/api/collections")
                return (HttpStatusCode.OK, "{\"collections\":[{\"name\":\"docs_cs\",\"dim\":3}]}");
            if (req.Method == "GET" && req.PathAndQuery == "/api/collections/docs_cs")
                return colCreated ? (HttpStatusCode.OK, "{\"name\":\"docs_cs\",\"dim\":3}") : (HttpStatusCode.NotFound, "{\"error\":\"not found\"}");
            if (req.Method == "POST" && req.PathAndQuery == "/api/collections")
            {
                colCreated = true;
                return (HttpStatusCode.OK, "{\"name\":\"docs_cs\",\"dim\":3}");
            }
            if (req.Method == "DELETE" && req.PathAndQuery == "/api/collections/docs_cs")
            {
                colCreated = false;
                return (HttpStatusCode.OK, "{\"deleted\":true}");
            }
            if (req.Method == "POST" && req.PathAndQuery == "/api/collections/docs_cs/search/text")
                return (HttpStatusCode.OK, "{\"results\":[{\"id\":11,\"distance\":0.09,\"metadata\":{\"an5Id\":\"11\",\"an5Model\":\"Doc\"}}]}");
            if (req.Method == "POST" && req.PathAndQuery == "/api/collections/docs_cs/search/hybrid")
                return (HttpStatusCode.OK, "{\"results\":[{\"id\":11,\"distance\":0.02,\"metadata\":{\"an5Id\":\"11\",\"an5Model\":\"Doc\"}}]}");
            return (HttpStatusCode.NotFound, "{\"error\":\"unexpected\"}");
        });
        var nbaseCol = HttpVectorStoreClient.FromConnectionString("nbase://localhost:1307", new HttpClient(colHandler));
        Check("nbase collectionExists before ensure", nbaseCol.NBaseCollectionExistsAsync("docs_cs").GetAwaiter().GetResult(), false);
        var ensuredCol = nbaseCol.EnsureNBaseCollectionAsync("docs_cs", 3, "cosine", 64).GetAwaiter().GetResult();
        Check("nbase ensureCollection name", ensuredCol["name"]?.ToString(), "docs_cs");
        Check("nbase collectionExists after ensure", nbaseCol.NBaseCollectionExistsAsync("docs_cs").GetAwaiter().GetResult(), true);
        Check("nbase listCollections has key", nbaseCol.ListNBaseCollectionsAsync().GetAwaiter().GetResult().ContainsKey("collections"), true);
        var txtHits = nbaseCol.SearchNBaseTextAsync("vector", 2, includeText: true, rerank: true, collection: "docs_cs").GetAwaiter().GetResult();
        Check("nbase searchText id", txtHits[0].Id, "Doc:11");
        var hybHits = nbaseCol.SearchNBaseHybridAsync(new List<double> { 1.0, 0.0, 0.0 }, "vector", 2, "cosine", alpha: 0.5, rrfK: 60, rerank: true, collection: "docs_cs").GetAwaiter().GetResult();
        Check("nbase searchHybrid id", hybHits[0].Id, "Doc:11");
        CheckThrows<ArgumentException>("nbase deleteCollection default rejected", () => nbaseCol.DeleteNBaseCollectionAsync("default").GetAwaiter().GetResult());
        Check("nbase deleteCollection docs_cs", nbaseCol.DeleteNBaseCollectionAsync("docs_cs").GetAwaiter().GetResult().ContainsKey("deleted"), true);
    }

    private static void VectorStoreIntegration(string dbPath)
    {
        Console.WriteLine("An5Adapter VectorStore Integration:");

        // 1. Vector-only An5Adapter: connection string auto-detection, health, nil-engine guards, and VectorSearch
        var vectorOnlyAdapter = new An5Adapter("nbase://localhost:1307?collection=init_col");
        Check("vector-only flag set", vectorOnlyAdapter.VectorStoreOnly, true);
        Check("vector-only dialect defaults sqlite", vectorOnlyAdapter.Dialect, Dialect.Sqlite);
        CheckThrows<InvalidOperationException>("vector-only QueryRaw throws", () => vectorOnlyAdapter.QueryRaw("SELECT 1"));
        CheckThrows<InvalidOperationException>("vector-only ExecuteRaw throws", () => vectorOnlyAdapter.ExecuteRaw("DELETE FROM docs"));
        CheckThrows<InvalidOperationException>("vector-only Transaction throws", () => vectorOnlyAdapter.Transaction(_ => 1));
        CheckThrows<InvalidOperationException>("vector-only IndexVectors throws", () => vectorOnlyAdapter.Table<VecDoc>("VecDoc").IndexVectors());

        var onlyHandler = new MockVectorHttpHandler(req =>
        {
            if (req.PathAndQuery == "/health") return (HttpStatusCode.OK, "{\"status\":\"ok\"}");
            if (req.PathAndQuery == "/api/collections/docs_only/search")
                return (HttpStatusCode.OK, "{\"results\":[{\"id\":42,\"distance\":0.15,\"metadata\":{\"an5Id\":\"d42\",\"an5Model\":\"VecDoc\",\"tag\":\"guide\"}}]}");
            return (HttpStatusCode.NotFound, "{\"error\":\"unexpected\"}");
        });
        vectorOnlyAdapter.SetVectorStore(HttpVectorStoreClient.FromConnectionString("nbase://localhost:1307", new HttpClient(onlyHandler)));
        var health = vectorOnlyAdapter.VectorHealth();
        Check("vector-only VectorHealth ok", health["ok"], true);
        Check("vector-only VectorHealth provider", health["provider"], "nbase");

        Check("qdrant ListVectorCollections", string.Join(",", HttpVectorStoreClient.FromConnectionString("qdrant://localhost:6333/f", new HttpClient(new MockVectorHttpHandler(r => r.PathAndQuery == "/collections" ? (HttpStatusCode.OK, "{\"result\":{\"collections\":[{\"name\":\"q1\"},{\"name\":\"q2\"}]}}") : (HttpStatusCode.NotFound, "{}")))).ListVectorCollections()), "q1,q2");
        Check("chroma ListVectorCollections", string.Join(",", HttpVectorStoreClient.FromConnectionString("chroma://localhost:8000/f", new HttpClient(new MockVectorHttpHandler(r => r.PathAndQuery.EndsWith("/collections") ? (HttpStatusCode.OK, "[{\"name\":\"c1\"},{\"name\":\"c2\"}]") : (HttpStatusCode.NotFound, "{}")))).ListVectorCollections()), "c1,c2");
        Check("pinecone ListVectorCollections", string.Join(",", HttpVectorStoreClient.FromConnectionString("pinecone://idx.pinecone.io?namespace=ns1", new HttpClient(new MockVectorHttpHandler(r => r.PathAndQuery == "/describe_index_stats" ? (HttpStatusCode.OK, "{\"namespaces\":{\"\":{\"vectorCount\":1},\"ns1\":{\"vectorCount\":2},\"ns2\":{\"vectorCount\":3}}}") : (HttpStatusCode.NotFound, "{}")))).ListVectorCollections()), "ns1,ns2");
        Check("weaviate ListVectorCollections", string.Join(",", HttpVectorStoreClient.FromConnectionString("weaviate://localhost:8080/Article", new HttpClient(new MockVectorHttpHandler(r => r.PathAndQuery == "/v1/schema" ? (HttpStatusCode.OK, "{\"classes\":[{\"class\":\"Article\"},{\"class\":\"Chunk\"}]}") : (HttpStatusCode.NotFound, "{}")))).ListVectorCollections()), "Article,Chunk");
        Check("milvus ListVectorCollections", string.Join(",", HttpVectorStoreClient.FromConnectionString("milvus://localhost:19530/m", new HttpClient(new MockVectorHttpHandler(r => r.PathAndQuery == "/v2/vectordb/collections/list" ? (HttpStatusCode.OK, "{\"code\":0,\"data\":[\"m1\",{\"collectionName\":\"m2\"}]}") : (HttpStatusCode.NotFound, "{}")))).ListVectorCollections()), "m1,m2");
        var adapterWithFallback = new An5Adapter("sqlite::memory:");
        Check("unconfigured ListVectorCollections empty", adapterWithFallback.ListVectorCollections().Count, 0);
        adapterWithFallback.SetVectorStore(HttpVectorStoreClient.FromConnectionString("qdrant://localhost:6333/fallback_q", new HttpClient(new MockVectorHttpHandler(r => (HttpStatusCode.OK, "{\"result\":{\"collections\":[]}}")))));
        Check("adapter ListVectorCollections fallback", string.Join(",", adapterWithFallback.ListVectorCollections()), "fallback_q");

        var onlyHits = vectorOnlyAdapter.Table<Dictionary<string, object>>("VecDoc").VectorSearch(new VectorSearchArgs
        {
            Vector = new List<double> { 1.0, 0.0, 0.0 },
            Take = 2,
            Collection = "docs_only",
        });
        Check("vector-only search count", onlyHits.Count, 1);
        Check("vector-only search hit id", onlyHits[0].Item["id"], "VecDoc:d42");
        Check("vector-only search hit tag", onlyHits[0].Item["tag"], "guide");
        Check("vector-only search hit distance", Math.Abs(onlyHits[0].Distance - 0.15) < 1e-9, true);

        // 2. Sidecar SQLite + SetVectorStore: IndexVectors, rank-preserving hydration, and fallback
        var prevMeta = new AdapterMetadata
        {
            ModelToTable = new Dictionary<string, string> { ["VecDoc"] = "vec_docs" },
            ModelFields = new Dictionary<string, object>
            {
                ["VecDoc"] = new Dictionary<string, object>
                {
                    ["Id"] = new Dictionary<string, object> { ["sql"] = "TEXT", ["isId"] = true },
                    ["Embedding"] = new Dictionary<string, object> { ["sql"] = "VECTOR(3)" },
                },
            },
        };
        An5AdapterMetadata.Set(prevMeta);

        var sidecarPath = Path.Combine(Path.GetTempPath(), $"an5-dotnet-vec-{Guid.NewGuid():N}.db");
        try
        {
            var sidecarDb = new An5Adapter($"sqlite:{sidecarPath}");
            sidecarDb.ExecuteRaw("CREATE TABLE vec_docs (Id TEXT PRIMARY KEY, Embedding BLOB)");
            var docs = sidecarDb.Table<VecDoc>("VecDoc");
            docs.Create(new VecDoc { Id = "v1", Embedding = new[] { 1f, 0f, 0f } });
            docs.Create(new VecDoc { Id = "v2", Embedding = new[] { 0f, 1f, 0f } });

            bool failStore = false;
            string lastUpsertBody = null;
            string lastHybridBody = null;
            var sidecarHandler = new MockVectorHttpHandler(req =>
            {
                if (failStore) return (HttpStatusCode.ServiceUnavailable, "{\"error\":\"unavailable\"}");
                if (req.PathAndQuery == "/api/collections/docs_col/vectors" && req.Method == "POST")
                {
                    if (lastUpsertBody == null) lastUpsertBody = req.Body;
                    return (HttpStatusCode.OK, "{\"added\":1}");
                }
                if (req.PathAndQuery == "/api/collections/docs_col/search")
                    return (HttpStatusCode.OK, "{\"results\":[{\"id\":2,\"distance\":0.05,\"metadata\":{\"an5Id\":\"v2\",\"an5Model\":\"VecDoc\"}},{\"id\":1,\"distance\":0.25,\"metadata\":{\"an5Id\":\"v1\",\"an5Model\":\"VecDoc\"}}]}");
                if (req.PathAndQuery == "/api/collections/docs_col/search/text")
                    return (HttpStatusCode.OK, "{\"results\":[{\"id\":1,\"distance\":0.11,\"metadata\":{\"an5Id\":\"v1\",\"an5Model\":\"VecDoc\"}}]}");
                if (req.PathAndQuery == "/api/collections/docs_col/search/hybrid")
                {
                    lastHybridBody = req.Body;
                    return (HttpStatusCode.OK, "{\"results\":[{\"id\":2,\"distance\":0.02,\"metadata\":{\"an5Id\":\"v2\",\"an5Model\":\"VecDoc\"}},{\"id\":1,\"distance\":0.09,\"metadata\":{\"an5Id\":\"v1\",\"an5Model\":\"VecDoc\"}}]}");
                }
                return (HttpStatusCode.NotFound, "{\"error\":\"unexpected\"}");
            });
            sidecarDb.SetVectorStore(HttpVectorStoreClient.FromConnectionString("nbase://localhost:1307", new HttpClient(sidecarHandler)));

            int indexed = docs.IndexVectors(new IndexVectorsArgs
            {
                VectorField = "Embedding",
                TextField = "Id",
                BatchSize = 1,
                Collection = "docs_col",
            });
            Check("sidecar IndexVectors count", indexed, 2);
            Check("sidecar IndexVectors sends text", lastUpsertBody != null && lastUpsertBody.Contains("\"text\":\"v1\"", StringComparison.Ordinal), true);

            var sidecarHits = docs.VectorSearch(new VectorSearchArgs
            {
                Vector = new List<double> { 0.0, 1.0, 0.0 },
                Take = 2,
                Collection = "docs_col",
            });
            Check("sidecar VectorSearch count", sidecarHits.Count, 2);
            Check("sidecar rank order [0]", sidecarHits[0].Item.Id, "v2");
            Check("sidecar rank order [1]", sidecarHits[1].Item.Id, "v1");
            Check("sidecar hydrated Embedding[1]", sidecarHits[0].Item.Embedding != null && Math.Abs(sidecarHits[0].Item.Embedding[1] - 1f) < 1e-6, true);
            Check("sidecar hit distance", Math.Abs(sidecarHits[0].Distance - 0.05) < 1e-9, true);

            var txtHits = docs.VectorSearch(new VectorSearchArgs
            {
                Text = "v1",
                Take = 2,
                Rerank = true,
                IncludeText = true,
                Collection = "docs_col",
            });
            Check("sidecar text VectorSearch", txtHits.Count == 1 && txtHits[0].Item.Id == "v1", true);

            var hybHits = docs.VectorSearch(new VectorSearchArgs
            {
                Vector = new List<double> { 0.0, 1.0, 0.0 },
                Text = "v2",
                Take = 2,
                Alpha = 0.7,
                RrfK = 60,
                Rerank = true,
                IncludeText = true,
                Collection = "docs_col",
            });
            Check("sidecar hybrid VectorSearch", hybHits.Count == 2 && hybHits[0].Item.Id == "v2", true);
            Check("sidecar hybrid sends alpha/rrfK", lastHybridBody != null && lastHybridBody.Contains("\"alpha\":0.7", StringComparison.Ordinal) && lastHybridBody.Contains("\"rrfK\":60", StringComparison.Ordinal), true);

            var qdrantDb = sidecarDb;
            qdrantDb.SetVectorStore(HttpVectorStoreClient.FromConnectionString("qdrant://localhost:6333/docs", new HttpClient(sidecarHandler)));
            bool rejectedNonNBaseText = false;
            try { docs.VectorSearch(new VectorSearchArgs { Vector = new List<double> { 1.0, 0.0, 0.0 }, Text = "v1" }); }
            catch (NotSupportedException) { rejectedNonNBaseText = true; }
            Check("non-NBase hybrid rejected", rejectedNonNBaseText, true);
            sidecarDb.SetVectorStore(HttpVectorStoreClient.FromConnectionString("nbase://localhost:1307", new HttpClient(sidecarHandler)));

            // External store outage falls back cleanly to SQLite vector ranking
            failStore = true;
            var fallbackHits = docs.VectorSearch(new VectorSearchArgs
            {
                Vector = new List<double> { 1.0, 0.0, 0.0 },
                Take = 1,
                VectorField = "Embedding",
                Collection = "docs_col",
            });
            Check("sidecar fallback count", fallbackHits.Count, 1);
            Check("sidecar fallback winner", fallbackHits[0].Item.Id, "v1");
        }
        finally
        {
            An5AdapterMetadata.Set(new AdapterMetadata());
            foreach (var suffix in new[] { "", "-wal", "-shm" })
                if (File.Exists(sidecarPath + suffix)) File.Delete(sidecarPath + suffix);
        }
    }

    private static int Main(string[] args)
    {
        bool liveOnly = args != null && args.Any(a => a == "--live-only");
        _dbPath = Path.Combine(Path.GetTempPath(), $"an5-sqlite-smoke-{Guid.NewGuid():N}.db");

        try
        {
            DialectDetection();
            Normalisation();
            Quoting();

            if (!liveOnly)
            {
                SharedQueryContract();
                RelationFiltersAndValidation(_dbPath);

                var adapter = new An5Adapter($"sqlite:{_dbPath}");
                Crud(adapter);
                Transactions(adapter);
                StoredProcedures(adapter);
                VectorSearch(adapter);
                SqliteVectorSearch();
            }

            VectorProviders();
            if (!liveOnly)
            {
                VectorStoreIntegration(_dbPath);
            }

            var requireLive = string.Equals(Environment.GetEnvironmentVariable("REQUIRE_LIVE_DB"), "1", StringComparison.Ordinal);
            var pgUrl = Environment.GetEnvironmentVariable("POSTGRES_DATABASE_URL");
            var mysqlUrl = Environment.GetEnvironmentVariable("MYSQL_DATABASE_URL");
            var mssqlUrl = Environment.GetEnvironmentVariable("MSSQL_DATABASE_URL");

            if (!string.IsNullOrWhiteSpace(mysqlUrl))
            {
                RunLiveRelationAndTransactionSuite("MySQL", mysqlUrl, Dialect.Mysql);
            }
            else if (requireLive)
            {
                Console.WriteLine("  FAIL MYSQL_DATABASE_URL is required when REQUIRE_LIVE_DB=1");
                _failed++;
            }

            if (!string.IsNullOrWhiteSpace(pgUrl))
            {
                RunLiveRelationAndTransactionSuite("PostgreSQL", pgUrl, Dialect.Postgres);
            }
            else if (requireLive)
            {
                Console.WriteLine("  FAIL POSTGRES_DATABASE_URL is required when REQUIRE_LIVE_DB=1");
                _failed++;
            }

            if (!string.IsNullOrWhiteSpace(mssqlUrl))
            {
                RunLiveRelationAndTransactionSuite("SQL Server", mssqlUrl, Dialect.Mssql);
            }
            else if (requireLive)
            {
                Console.WriteLine("  FAIL MSSQL_DATABASE_URL is required when REQUIRE_LIVE_DB=1");
                _failed++;
            }
        }
        finally
        {
            try { File.Delete(_dbPath); } catch { }
        }

        Console.WriteLine();
        if (_failed > 0)
        {
            Console.WriteLine($"{_failed} CHECK FAIL");
            return 1;
        }

        Console.WriteLine("ALL CHECKS PASSED");
        return 0;
    }
}
