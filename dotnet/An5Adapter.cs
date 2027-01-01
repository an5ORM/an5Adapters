// An5Adapter.cs
// Standalone .NET runtime adapter for AN5 ORM.

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using An5Adapters.Vector;

namespace An5Orm
{
// ─── Adapter ────────────────────────────────────────────────────────────────

    public class An5Adapter : IDisposable
    {
        public string ConnectionString { get; }
        public Dialect Dialect => _engine?.Dialect ?? Dialect.Sqlite;
        public IVectorStoreProvider VectorStore { get; private set; }
        public bool VectorStoreOnly { get; }
        internal bool HasRelationalEngine => _engine != null;
        private readonly IQueryEngine _engine;
        private readonly int _commandTimeout;

        public An5Adapter(string connectionString, int commandTimeout = 60)
            : this(connectionString, commandTimeout, null) { }

        public An5Adapter(string connectionString, int commandTimeout, SqliteVectorSupport vectorSupport)
        {
            ConnectionString = connectionString ?? throw new ArgumentNullException(nameof(connectionString));
            _commandTimeout = commandTimeout;
            if (HttpVectorStoreClient.IsVectorConnectionString(connectionString))
            {
                VectorStore = HttpVectorStoreClient.FromConnectionString(connectionString);
                VectorStoreOnly = true;
                _engine = null;
            }
            else
            {
                _engine = DialectDetector.Detect(connectionString) switch
                {
                    Dialect.Postgres => new PostgresEngine(connectionString, commandTimeout),
                    Dialect.Mysql => new MysqlEngine(connectionString, commandTimeout),
                    Dialect.Sqlite => new SqliteEngine(connectionString, commandTimeout, vectorSupport),
                    _ => new MssqlEngine(connectionString, commandTimeout)
                };
            }
        }

        public An5Adapter(An5AdapterOptions options)
            : this(options.ConnectionString, options.CommandTimeout,
                   new SqliteVectorSupport { SqliteVecPath = options.SqliteVec, Preference = options.VectorStrategy })
        { }

        public static An5Adapter CreateVector(string connectionString) => new An5Adapter(connectionString);

        public void SetVectorStore(IVectorStoreProvider store) => VectorStore = store;

        public async Task<Dictionary<string, object>> VectorHealthAsync(CancellationToken ct = default)
        {
            if (VectorStore == null)
            {
                return new Dictionary<string, object>
                {
                    ["ok"] = false,
                    ["error"] = "No vector store configured.",
                };
            }
            var healthy = await VectorStore.HealthAsync(ct);
            return new Dictionary<string, object>
            {
                ["ok"] = healthy,
                ["provider"] = VectorStore.Provider.ToString().ToLowerInvariant(),
                ["endpoint"] = VectorStore.Endpoint,
            };
        }

        public Dictionary<string, object> VectorHealth()
            => VectorHealthAsync().GetAwaiter().GetResult();

        public async Task<List<string>> ListVectorCollectionsAsync(CancellationToken ct = default)
        {
            if (VectorStore == null) return new List<string>();
            if (VectorStore is HttpVectorStoreClient httpStore)
            {
                var names = await httpStore.ListVectorCollectionsAsync(ct);
                if (names.Count > 0) return names;
                var fallback = httpStore.Provider == VectorProviderKind.Pinecone
                    ? httpStore.Namespace
                    : httpStore.Collection;
                return !string.IsNullOrWhiteSpace(fallback)
                    ? new List<string> { fallback.Trim() }
                    : new List<string>();
            }
            return new List<string>();
        }

        public List<string> ListVectorCollections()
            => ListVectorCollectionsAsync().GetAwaiter().GetResult();

        private IQueryEngine RequireEngine()
        {
            if (VectorStoreOnly || _engine == null)
            {
                throw new InvalidOperationException("Adapter is configured in vector-only mode and has no relational database connection.");
            }
            return _engine;
        }

        // ── Raw query execution ────────────────────────────────────────────────

        /// <summary>
        /// SQLite only: the vector hooks of the configured connection, or null on
        /// the other providers. `VectorSearch` needs them to rank a `VECTOR(n)`
        /// column inside the database.
        /// </summary>
        public SqliteVectorSupport VectorSupport => _engine?.VectorSupport;

        public List<Dictionary<string, object>> QueryRaw(string sql, Dictionary<string, object> parameters = null)
            => RequireEngine().QueryRaw(sql, parameters);

        public List<T> QueryRaw<T>(string sql, Dictionary<string, object> parameters = null) where T : new()
            => RequireEngine().QueryRaw<T>(sql, parameters);

        public int ExecuteRaw(string sql, Dictionary<string, object> parameters = null)
            => RequireEngine().ExecuteRaw(sql, parameters);

        internal long? ExecuteInsert(string sql, Dictionary<string, object> parameters = null)
            => RequireEngine().ExecuteInsert(sql, parameters);

        // ── Stored Procedure Execution ────────────────────────────────────────

        private void ThrowIfNoStoredProcedures()
        {
            if (Dialect == Dialect.Sqlite)
                throw new NotSupportedException(
                    "SQLite has no stored procedures. Run the statements directly with QueryRaw or ExecuteRaw.");
        }

        public List<T> QueryProc<T>(string procName, Dictionary<string, object> parameters = null) where T : new()
        {
            ThrowIfNoStoredProcedures();
            var paramList = new List<string>();
            var useCallProc = Dialect == Dialect.Postgres || Dialect == Dialect.Mysql;
            if (parameters != null)
            {
                foreach (var k in parameters.Keys)
                {
                    paramList.Add(useCallProc ? "@" + k : "@" + k + " = @" + k);
                }
            }
            var sql = useCallProc
                ? $"CALL {procName}({string.Join(", ", paramList)})"
                : (paramList.Count > 0 ? $"EXEC {procName} {string.Join(", ", paramList)}" : $"EXEC {procName}");
            return QueryRaw<T>(sql, parameters);
        }

        public int ExecuteProc(string procName, Dictionary<string, object> parameters = null)
        {
            ThrowIfNoStoredProcedures();
            var paramList = new List<string>();
            var useCallProc = Dialect == Dialect.Postgres || Dialect == Dialect.Mysql;
            if (parameters != null)
            {
                foreach (var k in parameters.Keys)
                {
                    paramList.Add(useCallProc ? "@" + k : "@" + k + " = @" + k);
                }
            }
            var sql = useCallProc
                ? $"CALL {procName}({string.Join(", ", paramList)})"
                : (paramList.Count > 0 ? $"EXEC {procName} {string.Join(", ", paramList)}" : $"EXEC {procName}");
            return ExecuteRaw(sql, parameters);
        }

        // ── Transaction ────────────────────────────────────────────────────────

        public An5Transaction BeginTransaction()
        {
            return new An5Transaction(RequireEngine().BeginTransaction());
        }

        public TResult Transaction<TResult>(Func<An5Adapter, TResult> fn)
        {
            using var txScope = RequireEngine().BeginTransaction();
            try
            {
                var result = fn(this);
                txScope.Commit();
                return result;
            }
            catch
            {
                txScope.Rollback();
                throw;
            }
        }

        // ── Table & View client factory ────────────────────────────────────────

        public AdapterTableClient<T> Table<T>(string tableName) where T : new()
            => new AdapterTableClient<T>(this, tableName, Dialect);

        public ViewClient<T> View<T>(string viewName) where T : new()
            => new ViewClient<T>(this, viewName, Dialect);

        public ViewClient<T> View<T>(string viewName, string modelName) where T : new()
            => new ViewClient<T>(this, viewName, modelName, Dialect);

        public void Dispose() { }
    }

// ─── Adapter metadata injection ─────────────────────────────────────────────

    public static class An5AdapterMetadata
    {
        public static void Set(AdapterMetadata metadata)
            => An5Metadata.SetAdapterMetadata(metadata);

        public static Dictionary<string, string> GetModelToTable()
            => An5Metadata.GetModelToTable();

        public static Dictionary<string, RelationDef> GetRelationsForModel(string modelName)
            => An5Metadata.GetRelationsForModel(modelName);

        public static object GetFieldsForModel(string modelName)
            => An5Metadata.GetFieldsForModel(modelName);

        public static (string ChildCol, string ParentCol) ResolveRelationKeys(string parentModel, RelationDef relation)
            => An5Metadata.ResolveRelationKeys(parentModel, relation);
    }

// ─── Transaction wrapper ───────────────────────────────────────────────────

    public class An5Transaction : IDisposable
    {
        private readonly An5TransactionBase _inner;

        internal An5Transaction(An5TransactionBase inner) => _inner = inner;

        public void Commit() => _inner.Commit();
        public void Rollback() => _inner.Rollback();
        public void Dispose() => _inner.Dispose();
    }

// ─── Read-Only View Client ──────────────────────────────────────────────────

    public class ViewClient<T> where T : new()
    {
        private readonly AdapterTableClient<T> _tableClient;
        public string ViewName { get; }

        public ViewClient(An5Adapter adapter, string viewName, Dialect dialect)
        {
            ViewName = viewName;
            _tableClient = new AdapterTableClient<T>(adapter, viewName, dialect);
        }

        public ViewClient(An5Adapter adapter, string viewName, string modelName, Dialect dialect)
        {
            ViewName = viewName;
            _tableClient = new AdapterTableClient<T>(adapter, viewName, modelName, dialect);
        }

        public List<T> FindMany(string whereClause = null, Dictionary<string, object> parameters = null, string orderBy = null, int? skip = null, int? take = null)
            => _tableClient.FindMany(whereClause, parameters, orderBy, skip, take);

        public List<T> FindMany(FindManyArgs args)
            => _tableClient.FindMany(args);

        public T FindFirst(string whereClause = null, Dictionary<string, object> parameters = null, string orderBy = null)
            => _tableClient.FindFirst(whereClause, parameters, orderBy);

        public T FindFirst(FindManyArgs args)
            => _tableClient.FindFirst(args);

        public T FindUnique(object id, string idColumnName = "Id")
            => _tableClient.FindUnique(id, idColumnName);

        public T FindUnique(FindManyArgs args)
            => _tableClient.FindUnique(args);

        public int Count(string whereClause = null, Dictionary<string, object> parameters = null)
            => _tableClient.Count(whereClause, parameters);

        public int Count(CountArgs args)
            => _tableClient.Count(args);

        public List<(T Item, double Distance)> VectorSearch(List<double> vector, int take = 10, string whereClause = null, Dictionary<string, object> parameters = null, string vectorField = "Embedding", string distanceMetric = "cosine")
            => _tableClient.VectorSearch(vector, take, whereClause, parameters, vectorField, distanceMetric);

        public List<(T Item, double Distance)> VectorSearch(VectorSearchArgs args)
            => _tableClient.VectorSearch(args);

        public Dictionary<string, object> Aggregate(AggregateArgs args)
            => _tableClient.Aggregate(args);

        public List<Dictionary<string, object>> GroupBy(GroupByArgs args)
            => _tableClient.GroupBy(args);

        public T Create(T entity) => throw new NotSupportedException($"View '{ViewName}' is read-only. Create is not allowed.");
        public T Create(CreateArgs args) => throw new NotSupportedException($"View '{ViewName}' is read-only. Create is not allowed.");
        public int CreateMany(CreateManyArgs args) => throw new NotSupportedException($"View '{ViewName}' is read-only. CreateMany is not allowed.");
        public T Update(T entity, string idColumnName = "Id") => throw new NotSupportedException($"View '{ViewName}' is read-only. Update is not allowed.");
        public T Update(UpdateArgs args) => throw new NotSupportedException($"View '{ViewName}' is read-only. Update is not allowed.");
        public int UpdateMany(UpdateManyArgs args) => throw new NotSupportedException($"View '{ViewName}' is read-only. UpdateMany is not allowed.");
        public bool Delete(object id, string idColumnName = "Id") => throw new NotSupportedException($"View '{ViewName}' is read-only. Delete is not allowed.");
        public T Delete(DeleteArgs args) => throw new NotSupportedException($"View '{ViewName}' is read-only. Delete is not allowed.");
        public int DeleteMany(string whereClause = null, Dictionary<string, object> parameters = null) => throw new NotSupportedException($"View '{ViewName}' is read-only. DeleteMany is not allowed.");
        public int DeleteMany(DeleteManyArgs args) => throw new NotSupportedException($"View '{ViewName}' is read-only. DeleteMany is not allowed.");
        public T Upsert(T entity, string idColumnName = "Id") => throw new NotSupportedException($"View '{ViewName}' is read-only. Upsert is not allowed.");
        public T Upsert(UpsertArgs args) => throw new NotSupportedException($"View '{ViewName}' is read-only. Upsert is not allowed.");
    }

// ─── ORM-style Args types ────────────────────────────────────────────────────

    public class FindManyArgs
    {
        public object Where { get; set; }
        public object OrderBy { get; set; }
        public int? Skip { get; set; }
        public int? Take { get; set; }
        public object Select { get; set; }
        public object Include { get; set; }
    }

    public class CountArgs
    {
        public object Where { get; set; }
    }

    public class CreateArgs
    {
        public Dictionary<string, object> Data { get; set; }
        public object Include { get; set; }
        public object Select { get; set; }
    }

    public class CreateManyArgs
    {
        public List<Dictionary<string, object>> Data { get; set; }
        public bool SkipDuplicates { get; set; }
    }

    public class UpdateArgs
    {
        public object Where { get; set; }
        public Dictionary<string, object> Data { get; set; }
        public object Include { get; set; }
        public object Select { get; set; }
    }

    public class UpdateManyArgs
    {
        public object Where { get; set; }
        public Dictionary<string, object> Data { get; set; }
    }

    public class DeleteArgs
    {
        public object Where { get; set; }
        public object Include { get; set; }
        public object Select { get; set; }
    }

    public class DeleteManyArgs
    {
        public object Where { get; set; }
    }

    public class UpsertArgs
    {
        public object Where { get; set; }
        public Dictionary<string, object> Create { get; set; }
        public Dictionary<string, object> Update { get; set; }
        public object Include { get; set; }
        public object Select { get; set; }
    }

    public class AggregateArgs
    {
        public object Where { get; set; }
        public object Count { get; set; }
        public object Sum { get; set; }
        public object Avg { get; set; }
        public object Min { get; set; }
        public object Max { get; set; }
    }

    public class GroupByArgs
    {
        public object By { get; set; }
        public object Where { get; set; }
        public object Having { get; set; }
        public object OrderBy { get; set; }
        public int? Skip { get; set; }
        public int? Take { get; set; }
        public object Count { get; set; }
        public object Sum { get; set; }
        public object Avg { get; set; }
        public object Min { get; set; }
        public object Max { get; set; }
    }

    public class VectorSearchArgs
    {
        public List<double> Vector { get; set; }
        public string Text { get; set; }
        public int Take { get; set; } = 10;
        public object Where { get; set; }
        public string VectorField { get; set; } = "Embedding";
        public string DistanceMetric { get; set; } = "cosine";
        public string Collection { get; set; }
        public string Namespace { get; set; }
        public double? Alpha { get; set; }
        public int? RrfK { get; set; }
        public bool? Rerank { get; set; }
        public bool? IncludeText { get; set; }
    }

    public class IndexVectorsArgs
    {
        public string VectorField { get; set; } = "Embedding";
        public string TextField { get; set; }
        public object Where { get; set; }
        public int? Take { get; set; }
        public int BatchSize { get; set; } = 200;
        public string Collection { get; set; }
        public string Namespace { get; set; }
    }

    internal class DictionaryModel
    {
    }

    internal static class ArgsHelper
    {
        public static List<string> SelectedFields(object select)
        {
            var keys = new List<string>();
            switch (select)
            {
                case null:
                    return keys;
                case string s when !string.IsNullOrEmpty(s):
                    keys.Add(s);
                    return keys;
                case System.Collections.IList list:
                    foreach (var item in list)
                        if (item is string key) keys.Add(key);
                    return keys;
                case Dictionary<string, object> map:
                    foreach (var kv in map)
                        if (kv.Value is bool b && b) keys.Add(kv.Key);
                    return keys;
                case Dictionary<string, bool> bmap:
                    foreach (var kv in bmap)
                        if (kv.Value) keys.Add(kv.Key);
                    return keys;
            }
            return keys;
        }

        public static bool HasRelationSelect(object select, Dictionary<string, RelationDef> relations)
        {
            foreach (var key in SelectedFields(select))
                if (key == "_count" || relations.ContainsKey(key)) return true;
            return false;
        }

        public static List<string> SelectedAggregateFields(object fields)
        {
            var outList = new List<string>();
            switch (fields)
            {
                case null:
                    break;
                case string s when !string.IsNullOrEmpty(s):
                    outList.Add(s);
                    break;
                case System.Collections.IList list:
                    foreach (var item in list)
                        if (item is string key && !string.IsNullOrEmpty(key)) outList.Add(key);
                    break;
                case Dictionary<string, object> map:
                    foreach (var kv in map)
                        if (kv.Value is bool b && b) outList.Add(kv.Key);
                    break;
                case Dictionary<string, bool> bmap:
                    foreach (var kv in bmap)
                        if (kv.Value) outList.Add(kv.Key);
                    break;
            }
            outList.Sort();
            return outList;
        }

        public static List<string> NormalizeByFields(object by)
        {
            var outList = new List<string>();
            switch (by)
            {
                case string s when !string.IsNullOrEmpty(s):
                    outList.Add(s);
                    break;
                case System.Collections.IList list:
                    foreach (var item in list)
                        if (item is string key && !string.IsNullOrEmpty(key)) outList.Add(key);
                    break;
            }
            return outList;
        }

        public static HashSet<string> CollectIncludeKeys(object include)
        {
            var keys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (include is System.Collections.IDictionary dict)
            {
                foreach (System.Collections.DictionaryEntry de in dict)
                {
                    if (de.Value == null) continue;
                    if (de.Value is bool b && !b) continue;
                    var ks = de.Key?.ToString();
                    if (!string.IsNullOrEmpty(ks)) keys.Add(ks);
                }
            }
            return keys;
        }

        public static Dictionary<string, object> ProjectDict(Dictionary<string, object> row, object select, IEnumerable<string> extraKeys = null)
        {
            if (row == null) return null;
            var projected = new Dictionary<string, object>();
            foreach (var key in SelectedFields(select))
                if (row.TryGetValue(key, out var v)) projected[key] = v;
            if (extraKeys != null)
            {
                foreach (var extra in extraKeys)
                    if (!string.IsNullOrEmpty(extra) && row.TryGetValue(extra, out var ev) && !projected.ContainsKey(extra))
                        projected[extra] = ev;
            }
            if (row.TryGetValue("_count", out var count) && !projected.ContainsKey("_count"))
                projected["_count"] = count;
            return projected;
        }
    }

// ─── Typed Table Client ────────────────────────────────────────────────────

    public class AdapterTableClient<T> where T : new()
    {
        private readonly An5Adapter _adapter;
        private readonly string _tableName;
        private readonly string _rawTable;
        private readonly string _modelName;
        private readonly Dialect _dialect;

        public AdapterTableClient(An5Adapter adapter, string tableName, Dialect dialect)
        {
            _adapter = adapter;
            _modelName = tableName;
            _rawTable = An5Metadata.ResolveTable(tableName);
            _tableName = SqlQuote.QuoteTable(_rawTable, dialect);
            _dialect = dialect;
        }

        public AdapterTableClient(An5Adapter adapter, string tableName, string modelName, Dialect dialect)
        {
            _adapter = adapter;
            _modelName = string.IsNullOrEmpty(modelName) ? tableName : modelName;
            _rawTable = An5Metadata.TryResolveTable(_modelName, out var resolved) ? resolved : tableName;
            _tableName = SqlQuote.QuoteTable(_rawTable, dialect);
            _dialect = dialect;
        }

        public string TableName => _rawTable;
        public string ModelName => _modelName;

        private string Nolock => _dialect == Dialect.Mssql ? " WITH (NOLOCK)" : "";

        /// <summary>
        /// True for the dialects that paginate with LIMIT/OFFSET rather than
        /// OFFSET ... FETCH NEXT, and have no SELECT TOP.
        /// </summary>
        private bool UsesLimitOffset => _dialect == Dialect.Postgres || _dialect == Dialect.Sqlite || _dialect == Dialect.Mysql;

        private string UnboundedSkipLimit =>
            _dialect == Dialect.Sqlite ? " LIMIT -1"
            : (_dialect == Dialect.Mysql ? " LIMIT 18446744073709551615" : " LIMIT ALL");

        private string BuildPagination(string orderBy, int? skip, int? take)
        {
            // A skip on its own still has to skip. OFFSET without FETCH NEXT is
            // valid on MSSQL, and on the LIMIT/OFFSET dialects an unbounded page
            // is LIMIT -1; without this, `skip` was silently discarded whenever
            // `take` was null.
            if (take == null && skip == null) return "";
            if (UsesLimitOffset)
            {
                if (take == null) return $" LIMIT -1 OFFSET {skip.Value}";
                if (skip == null) return $" LIMIT {take.Value}";
                return $" LIMIT {take.Value} OFFSET {skip.Value}";
            }
            var o = !string.IsNullOrEmpty(orderBy) ? $" ORDER BY {orderBy}" : " ORDER BY (SELECT NULL)";
            if (take == null) return $"{o} OFFSET {skip.Value} ROWS";
            return $"{o} OFFSET {skip ?? 0} ROWS FETCH NEXT {take.Value} ROWS ONLY";
        }

        public List<T> FindMany(string whereClause = null, Dictionary<string, object> parameters = null,
            string orderBy = null, int? skip = null, int? take = null)
        {
            var sb = new StringBuilder($"SELECT * FROM {_tableName}{Nolock}");
            if (!string.IsNullOrEmpty(whereClause)) sb.Append($" WHERE {whereClause}");
            if (!string.IsNullOrEmpty(orderBy)) sb.Append($" ORDER BY {orderBy}");
            // LIMIT precedes OFFSET, and neither carries MSSQL's `ROWS` keyword.
            // Postgres tolerates either order, SQLite does not: `OFFSET n LIMIT m`
            // is a syntax error there.
            sb.Append(BuildPagination(orderBy, skip, take));
            return _adapter.QueryRaw<T>(sb.ToString(), parameters);
        }

        public List<T> FindMany(FindManyArgs args)
        {
            var parameters = new Dictionary<string, object>();
            var whereSql = SqlBuilder.ParseWhere(args?.Where, parameters, _dialect, "", _modelName);
            var orderSql = SqlBuilder.BuildOrderBy(args?.OrderBy, _dialect);
            var skip = args?.Skip;
            var take = args?.Take;
            var hasSkip = skip != null;

            var cols = "*";
            var keys = ArgsHelper.SelectedFields(args?.Select);
            var usesLimitOffset = UsesLimitOffset;
            var includeDict = args?.Include as Dictionary<string, object>;
            var hasInclude = includeDict != null && ArgsHelper.CollectIncludeKeys(includeDict).Count > 0;

            if (keys.Count > 0 && !ArgsHelper.HasRelationSelect(args?.Select, An5Metadata.GetRelationsForModel(_modelName)) && !hasInclude)
            {
                var quoted = keys.ConvertAll(k => SqlQuote.QuoteName(k, _dialect));
                cols = string.Join(", ", quoted);
            }

            if (take == 0)
                return new List<T>();

            string query;
            if (take != null && !hasSkip)
            {
                if (!usesLimitOffset)
                {
                    query = $"SELECT TOP ({take.Value}) {cols} FROM {_tableName}{Nolock}";
                    if (!string.IsNullOrEmpty(whereSql)) query += $" WHERE {whereSql}";
                    if (!string.IsNullOrEmpty(orderSql)) query += $" {orderSql}";
                }
                else
                {
                    query = $"SELECT {cols} FROM {_tableName}";
                    if (!string.IsNullOrEmpty(whereSql)) query += $" WHERE {whereSql}";
                    if (!string.IsNullOrEmpty(orderSql)) query += $" {orderSql}";
                    query += $" LIMIT {take.Value}";
                }
            }
            else if (hasSkip)
            {
                if (!usesLimitOffset)
                {
                    query = $"SELECT {cols} FROM {_tableName}{Nolock}";
                    if (!string.IsNullOrEmpty(whereSql)) query += $" WHERE {whereSql}";
                    query += $" {(!string.IsNullOrEmpty(orderSql) ? orderSql : "ORDER BY (SELECT NULL)")}";
                    query += $" OFFSET {skip.Value} ROWS";
                    if (take != null) query += $" FETCH NEXT {take.Value} ROWS ONLY";
                }
                else
                {
                    query = $"SELECT {cols} FROM {_tableName}";
                    if (!string.IsNullOrEmpty(whereSql)) query += $" WHERE {whereSql}";
                    if (!string.IsNullOrEmpty(orderSql)) query += $" {orderSql}";
                    if (take != null) query += $" LIMIT {take.Value}";
                    else query += UnboundedSkipLimit;
                    query += $" OFFSET {skip.Value}";
                }
            }
            else
            {
                query = $"SELECT {cols} FROM {_tableName}{Nolock}";
                if (!string.IsNullOrEmpty(whereSql)) query += $" WHERE {whereSql}";
                if (!string.IsNullOrEmpty(orderSql)) query += $" {orderSql}";
            }

            var rows = _adapter.QueryRaw<T>(query, parameters);
            return FinalizeRows(rows, args?.Include, args?.Select);
        }

        // ── ORM-standard FindFirst / FindUnique / Count ────────────────────────

        public T FindFirst(FindManyArgs args)
        {
            var list = FindMany(new FindManyArgs
            {
                Where = args?.Where,
                OrderBy = args?.OrderBy,
                Take = 1,
                Select = args?.Select,
                Include = args?.Include,
            });
            return list.Count > 0 ? list[0] : default;
        }

        public T FindUnique(FindManyArgs args)
            => FindFirst(args);

        public int Count(CountArgs args)
        {
            var parameters = new Dictionary<string, object>();
            var whereSql = args != null ? SqlBuilder.ParseWhere(args.Where, parameters, _dialect, "", _modelName) : "";
            var sql = $"SELECT COUNT(*) FROM {_tableName}{Nolock}";
            if (!string.IsNullOrEmpty(whereSql)) sql += $" WHERE {whereSql}";
            var rows = _adapter.QueryRaw(sql, parameters);
            if (rows.Count > 0)
            {
                using var e = rows[0].Values.GetEnumerator();
                if (e.MoveNext() && e.Current != null) return Convert.ToInt32(e.Current);
            }
            return 0;
        }

        // ── Projection / Include helpers ──────────────────────────────────────

        // Applies top-level Include and Select projections uniformly across query and mutation methods.
        private List<T> FinalizeRows(List<T> rows, object includeObj, object selectObj)
        {
            if (rows == null || rows.Count == 0) return rows;
            var include = includeObj is Dictionary<string, object> incDict && incDict.Count > 0
                ? incDict
                : null;
            if (include != null)
                ResolveIncludes(rows, include);

            if (selectObj != null)
            {
                if (selectObj is Dictionary<string, object> relSelectDict && ArgsHelper.HasRelationSelect(selectObj, An5Metadata.GetRelationsForModel(_modelName)))
                    ResolveIncludes(rows, relSelectDict);
                return ApplyProjection(rows, selectObj, ArgsHelper.CollectIncludeKeys(include));
            }

            return rows;
        }

        private T FinalizeSingleRow(T record, object includeObj, object selectObj)
        {
            if (EqualityComparer<T>.Default.Equals(record, default)) return default;
            if (includeObj == null && selectObj == null) return record;
            var finalized = FinalizeRows(new List<T> { record }, includeObj, selectObj);
            return finalized != null && finalized.Count > 0 ? finalized[0] : default;
        }

        private List<T> ApplyProjection(List<T> rows, object select, IEnumerable<string> extraKeys = null)
        {
            var result = new List<T>();
            var allowed = new HashSet<string>(ArgsHelper.SelectedFields(select), StringComparer.OrdinalIgnoreCase);
            if (extraKeys != null)
            {
                foreach (var ek in extraKeys)
                {
                    if (!string.IsNullOrEmpty(ek)) allowed.Add(ek);
                }
            }
            if (select is Dictionary<string, object> dictSel)
            {
                foreach (var kv in dictSel)
                {
                    if (kv.Value != null && !(kv.Value is bool b && !b)) allowed.Add(kv.Key);
                }
            }

            var props = typeof(T).GetProperties(BindingFlags.Public | BindingFlags.Instance);
            foreach (var row in rows)
            {
                if (row is Dictionary<string, object> dictRow)
                {
                    result.Add((T)(object)ArgsHelper.ProjectDict(dictRow, select, extraKeys));
                    continue;
                }
                var item = new T();
                foreach (var prop in props)
                {
                    if (!prop.CanWrite) continue;
                    if (allowed.Contains(prop.Name) || (prop.Name == "_count" && prop.GetValue(row) != null))
                        prop.SetValue(item, prop.GetValue(row));
                }
                result.Add(item);
            }
            return result;
        }

        private static (bool Has, int Value) ParseIncludePageBound(Dictionary<string, object> subArgs, string key, string relKey)
        {
            if (subArgs == null || !subArgs.TryGetValue(key, out var raw) || raw == null)
                return (false, 0);
            if (raw is bool)
                throw new ArgumentException($"Include.{key} for relation '{relKey}' must be a non-negative integer.");
            int val;
            try
            {
                val = Convert.ToInt32(raw);
            }
            catch
            {
                throw new ArgumentException($"Include.{key} for relation '{relKey}' must be a non-negative integer.");
            }
            if (val < 0)
                throw new ArgumentException($"Include.{key} for relation '{relKey}' cannot be negative: {val}.");
            return (true, val);
        }

        private static List<(string RelKey, RelationDef Relation, object Where)> ParseCountTargets(
            string modelName,
            Dictionary<string, RelationDef> modelRelations,
            object rawCount)
        {
            var targets = new List<(string, RelationDef, object)>();
            if (rawCount == null) return targets;
            if (rawCount is bool rb)
            {
                if (!rb) return targets;
                var sorted = new List<string>();
                foreach (var kv in modelRelations)
                    if (kv.Value.RelationType == "many") sorted.Add(kv.Key);
                sorted.Sort(StringComparer.Ordinal);
                foreach (var k in sorted) targets.Add((k, modelRelations[k], null));
                return targets;
            }
            if (!(rawCount is Dictionary<string, object> rawMap))
                throw new ArgumentException($"Invalid _count payload for model '{modelName}'.");

            Dictionary<string, object> selection = rawMap;
            if (rawMap.TryGetValue("select", out var selObj))
            {
                if (rawMap.Count > 1)
                    throw new ArgumentException($"Unknown option alongside 'select' in _count for model '{modelName}'.");
                if (selObj == null) return targets;
                if (selObj is Dictionary<string, bool> sb)
                {
                    selection = new Dictionary<string, object>();
                    foreach (var kv in sb) selection[kv.Key] = kv.Value;
                }
                else if (selObj is Dictionary<string, object> sd)
                {
                    selection = sd;
                }
                else
                {
                    throw new ArgumentException($"_count.select for model '{modelName}' must be a dictionary.");
                }
            }

            foreach (var kv in selection)
            {
                if (kv.Value == null) continue;
                if (kv.Value is bool bb && !bb) continue;
                if (!An5Metadata.ResolveRelationForModel(modelName, kv.Key, out var canonKey, out var relation) || relation == null || relation.RelationType != "many")
                    throw new ArgumentException($"Unknown or non-list relation '{kv.Key}' in _count for model '{modelName}'.");

                object relWhere = null;
                if (kv.Value is bool bTrue && bTrue)
                {
                    relWhere = null;
                }
                else if (kv.Value is Dictionary<string, object> optDict)
                {
                    foreach (var opt in optDict)
                    {
                        if (!string.Equals(opt.Key, "where", StringComparison.OrdinalIgnoreCase))
                            throw new ArgumentException($"Unsupported option '{opt.Key}' in _count.{canonKey}.");
                        relWhere = opt.Value;
                    }
                }
                else
                {
                    throw new ArgumentException($"Unsupported _count option type for relation '{canonKey}' on '{modelName}'.");
                }
                targets.Add((canonKey, relation, relWhere));
            }
            return targets;
        }

        private void ResolveIncludes(List<T> rows, Dictionary<string, object> include)
            => ResolveIncludesCore(rows, _modelName, include);

        internal void ResolveIncludesCore(System.Collections.IList rows, string modelName, Dictionary<string, object> include)
        {
            if (rows == null || rows.Count == 0 || include == null || include.Count == 0) return;
            var modelRelations = An5Metadata.GetRelationsForModel(modelName);
            if (modelRelations.Count == 0) return;

            foreach (var kv in include)
            {
                var key = kv.Key;
                if (kv.Value == null) continue;
                if (kv.Value is bool b && !b) continue;
                if (key == "_count")
                {
                    var countTargets = ParseCountTargets(modelName, modelRelations, kv.Value);
                    foreach (var target in countTargets)
                    {
                        var (matchKey, joinKey) = An5Metadata.ResolveRelationKeys(modelName, target.Relation);
                        var relKeys = new HashSet<object>();
                        var rawList = new List<object>();
                        foreach (var r in rows)
                        {
                            var lk = GetPropValue(r, joinKey);
                            var norm = NormalizeJoinKey(lk);
                            if (norm != null && relKeys.Add(norm)) rawList.Add(lk);
                        }
                        var childClient = new AdapterTableClient<DictionaryModel>(_adapter, target.Relation.ModelName, _dialect);
                        var cmap = new Dictionary<object, int>();
                        if (rawList.Count > 0)
                        {
                            var baseWhere = new Dictionary<string, object> { { matchKey, new Dictionary<string, object> { { "in", rawList } } } };
                            var countWhere = target.Where is Dictionary<string, object> tw && tw.Count > 0
                                ? new Dictionary<string, object> { { "AND", new List<object> { baseWhere, tw } } }
                                : baseWhere;
                            var matches = childClient.FindManyDynamic(new FindManyArgs { Where = countWhere });
                            foreach (var m in matches)
                            {
                                var mk = NormalizeJoinKey(GetDictValue(m, matchKey));
                                if (mk != null)
                                    cmap[mk] = cmap.GetValueOrDefault(mk) + 1;
                            }
                        }
                        foreach (var r in rows)
                        {
                            var lk = NormalizeJoinKey(GetPropValue(r, joinKey));
                            var countBox = GetPropValue(r, "_count") as Dictionary<string, object> ?? new Dictionary<string, object>();
                            countBox[target.RelKey] = lk != null && cmap.TryGetValue(lk, out var n) ? n : 0;
                            TrySetProp(r, "_count", countBox);
                        }
                    }
                    continue;
                }

                if (!An5Metadata.ResolveRelationForModel(modelName, key, out _, out var relation) || relation == null) continue;
                var isMany = relation.RelationType == "many";
                var (relMatchKey, relJoinKey) = An5Metadata.ResolveRelationKeys(modelName, relation);

                var subArgs = kv.Value as Dictionary<string, object> ?? new Dictionary<string, object>();
                var takeSpec = ParseIncludePageBound(subArgs, "take", key);
                var skipSpec = ParseIncludePageBound(subArgs, "skip", key);

                var uniqueNorms = new HashSet<object>();
                var uniqueKeys = new List<object>();
                foreach (var r in rows)
                {
                    var jv = GetPropValue(r, relJoinKey);
                    var norm = NormalizeJoinKey(jv);
                    if (norm != null && uniqueNorms.Add(norm)) uniqueKeys.Add(jv);
                }
                if (uniqueKeys.Count == 0 || (isMany && takeSpec.Has && takeSpec.Value == 0))
                {
                    foreach (var r in rows)
                        TrySetProp(r, key, isMany ? new List<Dictionary<string, object>>() : null);
                    continue;
                }

                var childIncludeClient = new AdapterTableClient<DictionaryModel>(_adapter, relation.ModelName, _dialect);
                var baseWhereRel = new Dictionary<string, object>
                {
                    { relMatchKey, new Dictionary<string, object> { { "in", uniqueKeys } } },
                };
                var subWhere = subArgs.TryGetValue("where", out var subWhereVal) && subWhereVal is Dictionary<string, object> sw && sw.Count > 0
                    ? new Dictionary<string, object> { { "AND", new List<object> { baseWhereRel, sw } } }
                    : baseWhereRel;

                var orderBy = subArgs.TryGetValue("orderBy", out var oB) ? oB : null;
                var children = childIncludeClient.FindManyDynamic(new FindManyArgs
                {
                    Where = subWhere,
                    OrderBy = orderBy,
                });

                var groupMap = new Dictionary<object, List<int>>();
                for (int idx = 0; idx < children.Count; idx++)
                {
                    var gk = NormalizeJoinKey(GetDictValue(children[idx], relMatchKey));
                    if (gk == null) continue;
                    if (!groupMap.TryGetValue(gk, out var list)) { list = new List<int>(); groupMap[gk] = list; }
                    list.Add(idx);
                }

                var slicedIdxs = new Dictionary<object, List<int>>();
                var surviving = new List<Dictionary<string, object>>();
                var survivingOrder = new List<int>();
                var seenSurviving = new HashSet<int>();
                foreach (var pair in groupMap)
                {
                    var bucket = pair.Value;
                    var picked = new List<int>();
                    if (isMany)
                    {
                        for (int i = skipSpec.Value; i < bucket.Count; i++)
                        {
                            if (takeSpec.Has && picked.Count >= takeSpec.Value) break;
                            picked.Add(bucket[i]);
                        }
                    }
                    else if (bucket.Count > 0)
                    {
                        picked.Add(bucket[0]);
                    }
                    slicedIdxs[pair.Key] = picked;
                    foreach (var idx in picked)
                    {
                        if (seenSurviving.Add(idx))
                        {
                            surviving.Add(children[idx]);
                            survivingOrder.Add(idx);
                        }
                    }
                }

                var nestedInc = subArgs.TryGetValue("include", out var niVal) && niVal is Dictionary<string, object> niDict ? niDict : null;
                if (nestedInc != null && surviving.Count > 0)
                {
                    var deeperClient = new AdapterTableClient<Dictionary<string, object>>(_adapter, relation.ModelName, _dialect);
                    deeperClient.ResolveIncludesCore(surviving, relation.ModelName, nestedInc);
                }

                subArgs.TryGetValue("select", out var nestedSel);
                if (nestedSel != null && surviving.Count > 0 && ArgsHelper.HasRelationSelect(nestedSel, An5Metadata.GetRelationsForModel(relation.ModelName)))
                {
                    if (nestedSel is Dictionary<string, object> relSelDict)
                    {
                        var deeperClient = new AdapterTableClient<Dictionary<string, object>>(_adapter, relation.ModelName, _dialect);
                        deeperClient.ResolveIncludesCore(surviving, relation.ModelName, relSelDict);
                    }
                }

                var preserveNested = ArgsHelper.CollectIncludeKeys(nestedInc);
                var projectedByIdx = new Dictionary<int, Dictionary<string, object>>();
                if (nestedSel != null)
                {
                    foreach (var idx in survivingOrder)
                        projectedByIdx[idx] = ArgsHelper.ProjectDict(children[idx], nestedSel, preserveNested);
                }

                foreach (var r in rows)
                {
                    var gk = NormalizeJoinKey(GetPropValue(r, relJoinKey));
                    var idxs = gk != null && slicedIdxs.TryGetValue(gk, out var ml) ? ml : new List<int>();
                    if (isMany)
                    {
                        var listOut = new List<Dictionary<string, object>>(idxs.Count);
                        foreach (var idx in idxs)
                            listOut.Add(nestedSel != null ? projectedByIdx[idx] : children[idx]);
                        TrySetProp(r, key, listOut);
                    }
                    else
                    {
                        TrySetProp(r, key, idxs.Count > 0 ? (nestedSel != null ? projectedByIdx[idxs[0]] : children[idxs[0]]) : null);
                    }
                }
            }
        }

        private static object NormalizeJoinKey(object value)
        {
            if (value == null || value == DBNull.Value) return null;
            switch (value)
            {
                case sbyte _:
                case byte _:
                case short _:
                case ushort _:
                case int _:
                case uint _:
                case long _:
                    return Convert.ToInt64(value);
                default:
                    return value;
            }
        }

        private List<Dictionary<string, object>> FindManyDynamic(FindManyArgs args)
        {
            var parameters = new Dictionary<string, object>();
            var whereSql = SqlBuilder.ParseWhere(args?.Where, parameters, _dialect, "", _modelName);
            var orderSql = SqlBuilder.BuildOrderBy(args?.OrderBy, _dialect);
            var query = $"SELECT * FROM {_tableName}{Nolock}";
            if (!string.IsNullOrEmpty(whereSql)) query += $" WHERE {whereSql}";
            if (!string.IsNullOrEmpty(orderSql)) query += $" {orderSql}";
            return _adapter.QueryRaw(query, parameters);
        }

        private static object GetDictValue(IDictionary<string, object> dict, string key)
        {
            if (dict == null || string.IsNullOrEmpty(key)) return null;
            if (dict.TryGetValue(key, out var exact)) return exact;
            foreach (var kv in dict)
            {
                if (string.Equals(kv.Key, key, StringComparison.OrdinalIgnoreCase))
                    return kv.Value;
            }
            var targetSnake = An5Metadata.ToSnakeCase(key);
            foreach (var kv in dict)
            {
                if (string.Equals(An5Metadata.ToSnakeCase(kv.Key), targetSnake, StringComparison.Ordinal))
                    return kv.Value;
            }
            return null;
        }

        private static object GetPropValue(object obj, string propName)
        {
            if (obj == null || string.IsNullOrEmpty(propName)) return null;
            if (obj is IDictionary<string, object> dict) return GetDictValue(dict, propName);
            var prop = obj.GetType().GetProperty(propName, BindingFlags.Public | BindingFlags.Instance | BindingFlags.IgnoreCase);
            return prop?.GetValue(obj);
        }

        private static void TrySetProp(object obj, string propName, object value)
        {
            if (obj == null || string.IsNullOrEmpty(propName)) return;
            if (obj is IDictionary<string, object> dict)
            {
                dict[propName] = value;
                return;
            }
            var prop = obj.GetType().GetProperty(propName, BindingFlags.Public | BindingFlags.Instance | BindingFlags.IgnoreCase);
            if (prop == null || !prop.CanWrite) return;
            if (value == null) { prop.SetValue(obj, null); return; }
            try
            {
                if (prop.PropertyType.IsAssignableFrom(value.GetType()))
                    prop.SetValue(obj, value);
                else if (prop.PropertyType == typeof(string))
                    prop.SetValue(obj, System.Text.Json.JsonSerializer.Serialize(value));
            }
            catch { }
        }

        private static List<object> ToList(ICollection<object> src)
        {
            var list = new List<object>(src.Count);
            foreach (var item in src) list.Add(item);
            return list;
        }

        // ── ORM-standard Aggregate / GroupBy ───────────────────────────────────

        public Dictionary<string, object> Aggregate(AggregateArgs args)
        {
            args ??= new AggregateArgs();
            var parameters = new Dictionary<string, object>();
            var whereSql = SqlBuilder.ParseWhere(args.Where, parameters, _dialect, "", _modelName);
            var aggs = new List<string>();
            AddCountAggregates(aggs, args.Count, defaultAll: false, allAlias: "cnt_all");
            AddAggregates(aggs, "SUM", args.Sum);
            AddAggregates(aggs, "AVG", args.Avg);
            AddAggregates(aggs, "MIN", args.Min);
            AddAggregates(aggs, "MAX", args.Max);
            if (aggs.Count == 0)
                throw new InvalidOperationException("Aggregate requires at least one aggregator field");

            var sql = $"SELECT {string.Join(", ", aggs)} FROM {_tableName}{Nolock}";
            if (!string.IsNullOrEmpty(whereSql)) sql += $" WHERE {whereSql}";
            var rows = _adapter.QueryRaw(sql, parameters);
            var row = rows.Count > 0 ? rows[0] : new Dictionary<string, object>();
            var result = new Dictionary<string, object>();
            ShapeAggregateResult(result, row, args.Count, args.Sum, args.Avg, args.Min, args.Max, isGroupBy: false);
            return result;
        }

        private void AddCountAggregates(List<string> aggs, object countSpec, bool defaultAll, string allAlias)
        {
            if (countSpec is bool bFalse && !bFalse) return;
            if (countSpec == null)
            {
                if (defaultAll) aggs.Add($"COUNT(*) AS {allAlias}");
                return;
            }
            var fields = ArgsHelper.SelectedAggregateFields(countSpec);
            if (countSpec is bool || fields.Count == 0 || fields.Contains("_all") || defaultAll)
                aggs.Add($"COUNT(*) AS {allAlias}");
            foreach (var f in fields)
            {
                if (f == "_all") continue;
                ValidateAggregateField(f, "_count");
                aggs.Add($"COUNT({SqlQuote.QuoteName(f, _dialect)}) AS cnt_{ArgsHelper_Sanitize(f)}");
            }
        }

        private void AddAggregates(List<string> aggs, string op, object fields)
        {
            foreach (var f in ArgsHelper.SelectedAggregateFields(fields))
            {
                ValidateAggregateField(f, "_" + op.ToLowerInvariant());
                aggs.Add($"{op}({SqlQuote.QuoteName(f, _dialect)}) AS {op.ToLowerInvariant()}_{ArgsHelper_Sanitize(f)}");
            }
        }

        private void ValidateAggregateField(string field, string section)
        {
            if (An5Metadata.ModelHasFields(_modelName) && !An5Metadata.ModelHasField(_modelName, field))
                throw new ArgumentException($"Unknown field '{field}' on model '{_modelName}' in '{section}'.");
        }

        private static bool TryGetRowValue(Dictionary<string, object> row, string key, out object value)
        {
            value = null;
            if (row == null || string.IsNullOrEmpty(key)) return false;
            if (row.TryGetValue(key, out value)) return true;
            foreach (var kv in row)
            {
                if (string.Equals(kv.Key, key, StringComparison.OrdinalIgnoreCase))
                {
                    value = kv.Value;
                    return true;
                }
            }
            return false;
        }

        private void ShapeAggregateResult(
            Dictionary<string, object> result,
            Dictionary<string, object> row,
            object countSpec,
            object sumSpec,
            object avgSpec,
            object minSpec,
            object maxSpec,
            bool isGroupBy)
        {
            if (!(countSpec is bool bFalse && !bFalse) && (countSpec != null || isGroupBy))
            {
                var countFields = ArgsHelper.SelectedAggregateFields(countSpec);
                var hasAll = TryGetRowValue(row, "cnt_all", out var ca) || TryGetRowValue(row, "_count", out ca);
                var all = ToNumber(hasAll ? ca : 0);
                if (countFields.Count > 0)
                {
                    var countRes = new Dictionary<string, object> { { "_all", all } };
                    foreach (var f in countFields)
                    {
                        if (f == "_all") continue;
                        var v = TryGetRowValue(row, "cnt_" + ArgsHelper_Sanitize(f), out var cv) ? cv : all;
                        countRes[f] = ToNumber(v);
                    }
                    result["_count"] = countRes;
                }
                else
                {
                    result["_count"] = isGroupBy
                        ? (object)all
                        : new Dictionary<string, object> { { "_all", all } };
                }
            }
            AddAggregateResult(result, "sum", sumSpec, row, coerceNumber: true);
            AddAggregateResult(result, "avg", avgSpec, row, coerceNumber: true);
            AddAggregateResult(result, "min", minSpec, row, coerceNumber: false);
            AddAggregateResult(result, "max", maxSpec, row, coerceNumber: false);
        }

        private void AddAggregateResult(Dictionary<string, object> result, string key, object fields, Dictionary<string, object> row, bool coerceNumber)
        {
            var list = ArgsHelper.SelectedAggregateFields(fields);
            if (list.Count == 0) return;
            var sub = new Dictionary<string, object>();
            foreach (var f in list)
            {
                var kk = key + "_" + ArgsHelper_Sanitize(f);
                var v = TryGetRowValue(row, kk, out var rv) ? rv : null;
                sub[f] = v == null ? null : (coerceNumber ? (object)ToNumber(v) : v);
            }
            result["_" + key] = sub;
        }

        private static string ArgsHelper_Sanitize(string name) => SqlBuilder.SanitizeParamName(name);

        private static double ToNumber(object v)
        {
            if (v == null) return 0;
            try { return Convert.ToDouble(v); } catch { return 0; }
        }

        public List<Dictionary<string, object>> GroupBy(GroupByArgs args)
        {
            args ??= new GroupByArgs();
            var byFields = ArgsHelper.NormalizeByFields(args.By);
            if (byFields.Count == 0)
                throw new InvalidOperationException("groupBy requires 'by' fields");
            if (An5Metadata.ModelHasFields(_modelName))
            {
                foreach (var f in byFields)
                {
                    if (!An5Metadata.ModelHasField(_modelName, f))
                        throw new ArgumentException($"Unknown field '{f}' on model '{_modelName}' in groupBy 'by'.");
                }
            }

            var parameters = new Dictionary<string, object>();
            var whereSql = SqlBuilder.ParseWhere(args.Where, parameters, _dialect, "", _modelName);
            var havingSql = SqlBuilder.BuildHaving(args.Having, parameters, _dialect, byFields, "h_", _modelName);
            var byCols = string.Join(", ", byFields.ConvertAll(f => SqlQuote.QuoteName(f, _dialect)));
            var aggs = new List<string>();
            AddCountAggregates(aggs, args.Count, defaultAll: true, allAlias: "_count");
            AddAggregates(aggs, "SUM", args.Sum);
            AddAggregates(aggs, "AVG", args.Avg);
            AddAggregates(aggs, "MIN", args.Min);
            AddAggregates(aggs, "MAX", args.Max);

            var selectCols = aggs.Count > 0 ? $"{byCols}, {string.Join(", ", aggs)}" : byCols;
            var query = $"SELECT {selectCols} FROM {_tableName}{Nolock}";
            if (!string.IsNullOrEmpty(whereSql)) query += $" WHERE {whereSql}";
            query += $" GROUP BY {byCols}";
            if (!string.IsNullOrEmpty(havingSql)) query += $" HAVING {havingSql}";

            var orderSql = SqlBuilder.BuildOrderBy(args.OrderBy, _dialect);
            if (args.Take == 0)
                return new List<Dictionary<string, object>>();
            var hasSkip = args.Skip != null;
            var hasTake = args.Take != null;
            if (!string.IsNullOrEmpty(orderSql)) query += $" {orderSql}";
            else if (hasSkip || hasTake) query += $" ORDER BY {byCols}";
            if (hasSkip || hasTake)
            {
                var skip = args.Skip ?? 0;
                if (UsesLimitOffset)
                {
                    if (hasTake) query += $" LIMIT {args.Take.Value}";
                    else if (hasSkip) query += UnboundedSkipLimit;
                    if (hasSkip) query += $" OFFSET {skip}";
                }
                else
                {
                    query += $" OFFSET {skip} ROWS";
                    if (hasTake) query += $" FETCH NEXT {args.Take.Value} ROWS ONLY";
                }
            }

            var rawRows = _adapter.QueryRaw(query, parameters);
            var reshaped = new List<Dictionary<string, object>>(rawRows.Count);
            foreach (var row in rawRows)
            {
                var item = new Dictionary<string, object>();
                foreach (var f in byFields)
                    item[f] = GetDictValue(row, f);
                ShapeAggregateResult(item, row, args.Count, args.Sum, args.Avg, args.Min, args.Max, isGroupBy: true);
                reshaped.Add(item);
            }
            return reshaped;
        }

        // ── ORM-standard VectorSearch ──────────────────────────────────────────

        public List<(T Item, double Distance)> VectorSearch(VectorSearchArgs args)
        {
            args ??= new VectorSearchArgs();
            return VectorSearchCore(
                args.Vector,
                args.Take,
                args.Where,
                null,
                null,
                args.VectorField,
                args.DistanceMetric,
                args.Collection,
                args.Namespace,
                args.Text,
                args.Alpha,
                args.RrfK,
                args.Rerank,
                args.IncludeText);
        }

        public async Task<int> IndexVectorsAsync(IndexVectorsArgs args = null, CancellationToken ct = default)
        {
            var store = _adapter.VectorStore ?? throw new InvalidOperationException("No vector store configured on this adapter.");
            if (_adapter.VectorStoreOnly || !_adapter.HasRelationalEngine)
            {
                throw new InvalidOperationException("IndexVectors requires a relational database, but this adapter is vector-only.");
            }
            args ??= new IndexVectorsArgs();
            var vectorField = string.IsNullOrWhiteSpace(args.VectorField) ? "Embedding" : args.VectorField;
            var batchSize = args.BatchSize > 0 ? args.BatchSize : 200;
            var (idFieldName, _) = An5Metadata.ResolveIdField(_modelName);
            var pk = string.IsNullOrEmpty(idFieldName) ? "Id" : idFieldName;
            var col = !string.IsNullOrWhiteSpace(args.Collection) ? args.Collection : (!string.IsNullOrWhiteSpace(args.Namespace) ? args.Namespace : null);

            var textField = string.IsNullOrWhiteSpace(args.TextField) ? null : args.TextField.Trim();
            var rows = FindMany(new FindManyArgs { Where = args.Where, Take = args.Take });
            int indexed = 0;
            for (int i = 0; i < rows.Count; i += batchSize)
            {
                var batch = new List<VectorRecord>();
                int limit = Math.Min(batchSize, rows.Count - i);
                for (int j = 0; j < limit; j++)
                {
                    var row = rows[i + j];
                    var rawVec = GetPropValue(row, vectorField);
                    if (rawVec == null) continue;
                    var vec = SqliteVectors.DecodeVector(rawVec);
                    if (vec == null || vec.Count == 0) continue;
                    var rawId = GetPropValue(row, pk);
                    if (rawId == null) continue;
                    var rid = Convert.ToString(rawId, System.Globalization.CultureInfo.InvariantCulture);
                    if (string.IsNullOrEmpty(rid)) continue;
                    var rawText = textField != null ? GetPropValue(row, textField) : null;
                    var textVal = rawText != null ? Convert.ToString(rawText, System.Globalization.CultureInfo.InvariantCulture) : null;
                    batch.Add(new VectorRecord
                    {
                        Id = $"{_modelName}:{rid}",
                        Vector = vec,
                        Metadata = new Dictionary<string, object>
                        {
                            [store.IdField] = rid,
                            [store.ModelField] = _modelName,
                        },
                        Text = string.IsNullOrEmpty(textVal) ? null : textVal,
                    });
                }
                if (batch.Count > 0)
                {
                    indexed += await store.UpsertAsync(batch, col, ct);
                }
            }
            return indexed;
        }

        public int IndexVectors(IndexVectorsArgs args = null)
            => IndexVectorsAsync(args).GetAwaiter().GetResult();

        public T FindFirst(string whereClause = null, Dictionary<string, object> parameters = null, string orderBy = null)
        {
            var rows = FindMany(whereClause, parameters, orderBy, skip: null, take: 1);
            return rows.Count > 0 ? rows[0] : default;
        }

        public T FindUnique(object id, string idColumnName = "Id")
        {
            return FindFirst($"{SqlQuote.QuoteName(idColumnName, _dialect)} = @id",
                new Dictionary<string, object> { { "id", id } });
        }

        public int Count(string whereClause = null, Dictionary<string, object> parameters = null)
        {
            var sql = $"SELECT COUNT(*) FROM {_tableName}";
            if (!string.IsNullOrEmpty(whereClause)) sql += $" WHERE {whereClause}";
            var rows = _adapter.QueryRaw(sql, parameters);
            if (rows.Count > 0)
            {
                var val = rows[0].Values.GetEnumerator();
                val.MoveNext();
                return Convert.ToInt32(val.Current);
            }
            return 0;
        }

        private static readonly HashSet<string> StringIdTypeNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "string", "str", "uuid", "uniqueidentifier",
            "nvarchar", "varchar", "char", "nchar", "text", "ntext", "citext"
        };

        private static bool IsStringIdType(string rawType)
        {
            if (string.IsNullOrWhiteSpace(rawType)) return false;
            var normalized = rawType.Trim().ToLowerInvariant();
            normalized = System.Text.RegularExpressions.Regex.Replace(normalized, @"\b(not\s+null|null)\b", "").Trim();
            normalized = normalized.TrimEnd('?', '*', ' ');
            var parenIdx = normalized.IndexOf('(');
            if (parenIdx >= 0) normalized = normalized.Substring(0, parenIdx).Trim();
            var bracketIdx = normalized.IndexOf('[');
            if (bracketIdx >= 0) normalized = normalized.Substring(0, bracketIdx).Trim();
            return StringIdTypeNames.Contains(normalized);
        }

        private static bool IsDuplicateKeyError(Exception ex)
        {
            for (var cur = ex; cur != null; cur = cur.InnerException)
            {
                var type = cur.GetType();
                var sqlState = type.GetProperty("SqlState")?.GetValue(cur) as string;
                if (string.Equals(sqlState, "23505", StringComparison.Ordinal))
                    return true;

                var numberObj = type.GetProperty("Number")?.GetValue(cur);
                if (numberObj != null)
                {
                    try
                    {
                        var num = Convert.ToInt32(numberObj);
                        if (num == 2627 || num == 2601 || num == 1062) return true;
                    }
                    catch { }
                }

                var sqliteErrObj = type.GetProperty("SqliteErrorCode")?.GetValue(cur);
                if (sqliteErrObj != null)
                {
                    try
                    {
                        if (Convert.ToInt32(sqliteErrObj) == 19)
                        {
                            var extObj = type.GetProperty("SqliteExtendedErrorCode")?.GetValue(cur);
                            if (extObj != null)
                            {
                                var ext = Convert.ToInt32(extObj);
                                if (ext == 2067 || ext == 1555) return true;
                                if (ext != 19) return false;
                            }
                        }
                    }
                    catch { }
                }

                var msg = (cur.Message ?? string.Empty).ToLowerInvariant();
                if (msg.Contains("unique constraint failed")
                    || msg.Contains("primary key constraint failed")
                    || msg.Contains("is not unique")
                    || msg.Contains("duplicate key value violates unique constraint")
                    || msg.Contains("violation of primary key constraint")
                    || msg.Contains("violation of unique key constraint")
                    || msg.Contains("cannot insert duplicate key")
                    || msg.Contains("duplicate entry"))
                {
                    return true;
                }
            }
            return false;
        }

        private static bool TryFindKeyIgnoreCase(Dictionary<string, object> dict, string targetKey, out string matchedKey, out object value)
        {
            matchedKey = null;
            value = null;
            if (dict == null || string.IsNullOrEmpty(targetKey)) return false;
            if (dict.TryGetValue(targetKey, out value))
            {
                matchedKey = targetKey;
                return true;
            }
            foreach (var kv in dict)
            {
                if (string.Equals(kv.Key, targetKey, StringComparison.OrdinalIgnoreCase))
                {
                    matchedKey = kv.Key;
                    value = kv.Value;
                    return true;
                }
            }
            return false;
        }

        private T ExecuteCreateAndFetch(Dictionary<string, object> rawScalars, string idFieldName, string idRawType)
        {
            var data = new Dictionary<string, object>(rawScalars);
            var effectiveIdField = !string.IsNullOrEmpty(idFieldName) ? idFieldName : null;

            bool hasIdEntry = TryFindKeyIgnoreCase(data, effectiveIdField ?? "id", out var existingIdKey, out var existingIdVal);
            if (!string.IsNullOrEmpty(effectiveIdField) && IsStringIdType(idRawType))
            {
                if (!hasIdEntry || existingIdVal == null || (existingIdVal is string s && s.Length == 0))
                {
                    var generated = Guid.NewGuid().ToString();
                    var targetKey = existingIdKey ?? effectiveIdField;
                    data[targetKey] = generated;
                    existingIdKey = targetKey;
                    existingIdVal = generated;
                    hasIdEntry = true;
                }
            }
            bool hasExplicitOrGeneratedId = hasIdEntry && existingIdVal != null;

            var sortedKeys = new List<string>(data.Keys);
            sortedKeys.Sort(StringComparer.Ordinal);
            var cols = new List<string>();
            var vals = new List<string>();
            var parameters = new Dictionary<string, object>();

            foreach (var key in sortedKeys)
            {
                var val = data[key];
                if (val == null) continue;
                cols.Add(SqlQuote.QuoteName(key, _dialect));
                var p = "@c_" + SqlBuilder.SanitizeParamName(key);
                vals.Add(p);
                parameters[p] = val;
            }

            var baseInsertSql = cols.Count > 0
                ? $"INSERT INTO {_tableName} ({string.Join(", ", cols)}) VALUES ({string.Join(", ", vals)})"
                : (_dialect == Dialect.Mysql
                    ? $"INSERT INTO {_tableName} () VALUES ()"
                    : $"INSERT INTO {_tableName} DEFAULT VALUES");

            T createdRecord = default;
            if (hasExplicitOrGeneratedId)
            {
                _adapter.ExecuteRaw(baseInsertSql, parameters);
                var lookupKey = existingIdKey ?? effectiveIdField ?? "Id";
                createdRecord = FindFirst(new FindManyArgs
                {
                    Where = new Dictionary<string, object> { { lookupKey, existingIdVal } },
                });
            }
            else
            {
                if (_dialect == Dialect.Postgres || _dialect == Dialect.Sqlite)
                {
                    var rows = _adapter.QueryRaw<T>($"{baseInsertSql} RETURNING *", parameters);
                    if (rows != null && rows.Count > 0) createdRecord = rows[0];
                }
                else if (_dialect == Dialect.Mssql)
                {
                    var mssqlInsert = cols.Count > 0
                        ? $"INSERT INTO {_tableName} ({string.Join(", ", cols)}) OUTPUT INSERTED.* VALUES ({string.Join(", ", vals)})"
                        : $"INSERT INTO {_tableName} OUTPUT INSERTED.* DEFAULT VALUES";
                    try
                    {
                        var rows = _adapter.QueryRaw<T>(mssqlInsert, parameters);
                        if (rows != null && rows.Count > 0) createdRecord = rows[0];
                    }
                    catch (Exception err) when (err.Message != null && err.Message.IndexOf("OUTPUT clause without an INTO clause", StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        _adapter.ExecuteRaw(baseInsertSql, parameters);
                    }
                }
                else if (_dialect == Dialect.Mysql)
                {
                    var generatedId = _adapter.ExecuteInsert(baseInsertSql, parameters);
                    if (!string.IsNullOrEmpty(effectiveIdField) && generatedId.HasValue && generatedId.Value != 0)
                    {
                        createdRecord = FindFirst(new FindManyArgs
                        {
                            Where = new Dictionary<string, object> { { effectiveIdField, generatedId.Value } },
                        });
                    }
                }
                else
                {
                    _adapter.ExecuteRaw(baseInsertSql, parameters);
                }

                if (EqualityComparer<T>.Default.Equals(createdRecord, default))
                {
                    var fallbackWhere = new Dictionary<string, object>();
                    foreach (var key in sortedKeys)
                    {
                        var val = data[key];
                        if (val == null || val is byte[]) continue;
                        fallbackWhere[key] = val;
                    }
                    var orderBy = !string.IsNullOrEmpty(effectiveIdField)
                        ? new Dictionary<string, object> { { effectiveIdField, "desc" } }
                        : null;
                    createdRecord = FindFirst(new FindManyArgs
                    {
                        Where = fallbackWhere.Count > 0 ? fallbackWhere : null,
                        OrderBy = orderBy,
                    });
                }
            }

            return createdRecord;
        }

        public T Create(T entity)
        {
            if (entity == null) return default;
            var (idFieldName, idRawType) = An5Metadata.ResolveIdField(_modelName);
            var modelRelations = An5Metadata.GetRelationsForModel(_modelName);
            var props = typeof(T).GetProperties(BindingFlags.Public | BindingFlags.Instance);
            var rawScalars = new Dictionary<string, object>();

            foreach (var prop in props)
            {
                if (!prop.CanRead || modelRelations.ContainsKey(prop.Name) || prop.Name == "_count") continue;
                var val = prop.GetValue(entity);
                if (val == null) continue;
                var colName = An5Metadata.ResolveFieldName(_modelName, prop.Name);
                bool isIdProp = !string.IsNullOrEmpty(idFieldName)
                    ? colName.Equals(idFieldName, StringComparison.OrdinalIgnoreCase)
                    : colName.Equals("Id", StringComparison.OrdinalIgnoreCase);
                if (isIdProp && !IsStringIdType(idRawType))
                {
                    if ((val is int iv && iv == 0) || (val is long lv && lv == 0L))
                        continue;
                }
                rawScalars[colName] = val;
            }

            var created = ExecuteCreateAndFetch(rawScalars, idFieldName, idRawType);
            return !EqualityComparer<T>.Default.Equals(created, default) ? created : entity;
        }

        public T Update(T entity, string idColumnName = "Id")
        {
            var props = typeof(T).GetProperties(BindingFlags.Public | BindingFlags.Instance);
            var sets = new List<string>();
            var parameters = new Dictionary<string, object>();
            object idVal = null;

            foreach (var prop in props)
            {
                var val = prop.GetValue(entity);
                if (prop.Name.Equals(idColumnName, StringComparison.OrdinalIgnoreCase))
                {
                    idVal = val;
                }
                else if (val != null)
                {
                    sets.Add($"{SqlQuote.QuoteName(prop.Name, _dialect)} = @{prop.Name}");
                    parameters["@" + prop.Name] = val;
                }
            }

            if (idVal == null) throw new InvalidOperationException($"Cannot update entity without {idColumnName}");
            parameters["@_id"] = idVal;
            var quotedIdCol = SqlQuote.QuoteName(idColumnName, _dialect);
            var sql = $"UPDATE {_tableName} SET {string.Join(", ", sets)} WHERE {quotedIdCol} = @_id";
            _adapter.ExecuteRaw(sql, parameters);
            return entity;
        }

        public bool Delete(object id, string idColumnName = "Id")
        {
            var quotedIdCol = SqlQuote.QuoteName(idColumnName, _dialect);
            var sql = $"DELETE FROM {_tableName} WHERE {quotedIdCol} = @id";
            var n = _adapter.ExecuteRaw(sql, new Dictionary<string, object> { { "@id", id } });
            return n > 0;
        }

        public int DeleteMany(string whereClause = null, Dictionary<string, object> parameters = null)
        {
            var sql = $"DELETE FROM {_tableName}";
            if (!string.IsNullOrEmpty(whereClause)) sql += $" WHERE {whereClause}";
            return _adapter.ExecuteRaw(sql, parameters);
        }

        public T Upsert(T entity, string idColumnName = "Id")
        {
            var idProp = typeof(T).GetProperty(idColumnName, BindingFlags.Public | BindingFlags.Instance | BindingFlags.IgnoreCase);
            if (idProp == null) throw new InvalidOperationException($"Property {idColumnName} not found on {typeof(T).Name}");
            var idVal = idProp.GetValue(entity);
            var existing = idVal != null ? FindUnique(idVal, idColumnName) : default;
            if (existing != null) return Update(entity, idColumnName);
            return Create(entity);
        }

        private static void AppendUpdateSet(List<string> sets, Dictionary<string, object> parameters, string col, object val, Dialect dialect, ref int counter)
        {
            var quoted = SqlQuote.QuoteName(col, dialect);
            var pName = $"@s_{counter++}_{SqlBuilder.SanitizeParamName(col)}";

            if (val is Dictionary<string, object> dict)
            {
                if (dict.TryGetValue("increment", out var incVal))
                {
                    sets.Add($"{quoted} = {quoted} + {pName}");
                    parameters[pName] = incVal;
                    return;
                }
                if (dict.TryGetValue("decrement", out var decVal))
                {
                    sets.Add($"{quoted} = {quoted} - {pName}");
                    parameters[pName] = decVal;
                    return;
                }
                if (dict.TryGetValue("multiply", out var mulVal))
                {
                    sets.Add($"{quoted} = {quoted} * {pName}");
                    parameters[pName] = mulVal;
                    return;
                }
                if (dict.TryGetValue("divide", out var divVal))
                {
                    sets.Add($"{quoted} = {quoted} / {pName}");
                    parameters[pName] = divVal;
                    return;
                }
                if (dict.TryGetValue("set", out var setVal))
                {
                    sets.Add($"{quoted} = {pName}");
                    parameters[pName] = setVal;
                    return;
                }
            }

            sets.Add($"{quoted} = {pName}");
            parameters[pName] = val;
        }

        public T Create(CreateArgs args)
        {
            if (args == null) return default;
            var modelRelations = An5Metadata.GetRelationsForModel(_modelName);
            var rawData = args.Data != null ? new Dictionary<string, object>(args.Data) : new Dictionary<string, object>();
            var relationWrites = new Dictionary<string, object>();

            foreach (var kv in rawData)
            {
                if (modelRelations.ContainsKey(kv.Key) && kv.Value is Dictionary<string, object> d && !d.ContainsKey("increment") && !d.ContainsKey("decrement") && !d.ContainsKey("multiply") && !d.ContainsKey("divide") && !d.ContainsKey("set"))
                {
                    relationWrites[kv.Key] = kv.Value;
                }
            }
            foreach (var k in relationWrites.Keys) rawData.Remove(k);

            var (idFieldName, idRawType) = An5Metadata.ResolveIdField(_modelName);
            T createdRecord = ExecuteCreateAndFetch(rawData, idFieldName, idRawType);

            if (createdRecord != null && relationWrites.Count > 0)
            {
                foreach (var rw in relationWrites)
                {
                    if (!modelRelations.TryGetValue(rw.Key, out var rel)) continue;
                    if (!(rw.Value is Dictionary<string, object> relWrite)) continue;

                    var childClient = new AdapterTableClient<DictionaryModel>(_adapter, rel.ModelName, _dialect);
                    if (relWrite.TryGetValue("create", out var createObj))
                    {
                        var createItems = createObj is System.Collections.IList list ? list : new List<object> { createObj };
                        var parentKeyVal = GetPropValue(createdRecord, rel.LocalKey);
                        foreach (var item in createItems)
                        {
                            if (item is Dictionary<string, object> itemDict)
                            {
                                var childData = new Dictionary<string, object>(itemDict);
                                childData[rel.ForeignKey] = parentKeyVal;
                                childClient.Create(new CreateArgs { Data = childData });
                            }
                        }
                    }
                }
            }

            return FinalizeSingleRow(createdRecord, args.Include, args.Select);
        }

        public int CreateMany(CreateManyArgs args)
        {
            if (args?.Data == null || args.Data.Count == 0) return 0;
            int count = 0;
            foreach (var row in args.Data)
            {
                try
                {
                    Create(new CreateArgs { Data = row });
                    count++;
                }
                catch (Exception ex) when (args.SkipDuplicates && IsDuplicateKeyError(ex))
                {
                    // Skip only unique/primary-key violations when SkipDuplicates is enabled.
                }
            }
            return count;
        }

        public T Update(UpdateArgs args)
        {
            if (args == null || args.Data == null) return default;
            var modelRelations = An5Metadata.GetRelationsForModel(_modelName);
            var rawData = new Dictionary<string, object>(args.Data);
            var relationWrites = new Dictionary<string, object>();

            foreach (var kv in rawData)
            {
                if (modelRelations.ContainsKey(kv.Key) && kv.Value is Dictionary<string, object> d && !d.ContainsKey("increment") && !d.ContainsKey("decrement") && !d.ContainsKey("multiply") && !d.ContainsKey("divide") && !d.ContainsKey("set"))
                {
                    relationWrites[kv.Key] = kv.Value;
                }
            }
            foreach (var k in relationWrites.Keys) rawData.Remove(k);

            var parameters = new Dictionary<string, object>();
            var whereSql = SqlBuilder.ParseWhere(args.Where, parameters, _dialect, "", _modelName);
            var sets = new List<string>();
            int counter = 0;

            foreach (var kv in rawData)
            {
                AppendUpdateSet(sets, parameters, kv.Key, kv.Value, _dialect, ref counter);
            }

            if (sets.Count > 0)
            {
                var sql = $"UPDATE {_tableName} SET {string.Join(", ", sets)}";
                if (!string.IsNullOrEmpty(whereSql)) sql += $" WHERE {whereSql}";
                _adapter.ExecuteRaw(sql, parameters);
            }

            var updatedRecord = FindFirst(new FindManyArgs { Where = args.Where });

            if (updatedRecord != null && relationWrites.Count > 0)
            {
                foreach (var rw in relationWrites)
                {
                    if (!modelRelations.TryGetValue(rw.Key, out var rel)) continue;
                    if (!(rw.Value is Dictionary<string, object> relWrite)) continue;

                    var childClient = new AdapterTableClient<DictionaryModel>(_adapter, rel.ModelName, _dialect);
                    if (relWrite.TryGetValue("create", out var createObj))
                    {
                        var createItems = createObj is System.Collections.IList list ? list : new List<object> { createObj };
                        var parentKeyVal = GetPropValue(updatedRecord, rel.LocalKey);
                        foreach (var item in createItems)
                        {
                            if (item is Dictionary<string, object> itemDict)
                            {
                                var childData = new Dictionary<string, object>(itemDict);
                                childData[rel.ForeignKey] = parentKeyVal;
                                childClient.Create(new CreateArgs { Data = childData });
                            }
                        }
                    }
                }
            }

            return FinalizeSingleRow(updatedRecord, args.Include, args.Select);
        }

        public int UpdateMany(UpdateManyArgs args)
        {
            if (args == null || args.Data == null || args.Data.Count == 0) return 0;
            var parameters = new Dictionary<string, object>();
            var whereSql = SqlBuilder.ParseWhere(args.Where, parameters, _dialect, "", _modelName);
            var sets = new List<string>();
            int counter = 0;

            foreach (var kv in args.Data)
            {
                AppendUpdateSet(sets, parameters, kv.Key, kv.Value, _dialect, ref counter);
            }

            if (sets.Count > 0)
            {
                var sql = $"UPDATE {_tableName} SET {string.Join(", ", sets)}";
                if (!string.IsNullOrEmpty(whereSql)) sql += $" WHERE {whereSql}";
                return _adapter.ExecuteRaw(sql, parameters);
            }
            return 0;
        }

        public T Delete(DeleteArgs args)
        {
            if (args == null || args.Where == null)
                throw new ArgumentException("delete() requires a non-empty 'Where' filter.", nameof(args));
            var parameters = new Dictionary<string, object>();
            var whereSql = SqlBuilder.ParseWhere(args.Where, parameters, _dialect, "", _modelName);
            if (string.IsNullOrWhiteSpace(whereSql))
                throw new ArgumentException("delete() requires a non-empty 'Where' filter.", nameof(args));

            var record = FindFirst(new FindManyArgs
            {
                Where = args.Where,
                Include = args.Include,
                Select = args.Select,
            });
            if (EqualityComparer<T>.Default.Equals(record, default))
                return default;

            var affected = _adapter.ExecuteRaw($"DELETE FROM {_tableName} WHERE {whereSql}", parameters);
            return affected > 0 ? record : default;
        }

        public int DeleteMany(DeleteManyArgs args)
        {
            var parameters = new Dictionary<string, object>();
            var whereSql = SqlBuilder.ParseWhere(args?.Where, parameters, _dialect, "", _modelName);
            var sql = $"DELETE FROM {_tableName}";
            if (!string.IsNullOrEmpty(whereSql)) sql += $" WHERE {whereSql}";
            return _adapter.ExecuteRaw(sql, parameters);
        }

        public T Upsert(UpsertArgs args)
        {
            if (args == null) return default;
            var existing = FindFirst(new FindManyArgs { Where = args.Where });
            if (!EqualityComparer<T>.Default.Equals(existing, default))
            {
                return Update(new UpdateArgs
                {
                    Where = args.Where,
                    Data = args.Update,
                    Include = args.Include,
                    Select = args.Select,
                });
            }
            return Create(new CreateArgs
            {
                Data = args.Create,
                Include = args.Include,
                Select = args.Select,
            });
        }

        // ── Vector Search ──────────────────────────────────────────────────────

        public List<(T Item, double Distance)> VectorSearch(
            List<double> vector, int take = 10,
            string whereClause = null, Dictionary<string, object> parameters = null,
            string vectorField = "Embedding", string distanceMetric = "cosine")
            => VectorSearchCore(vector, take, null, whereClause, parameters, vectorField, distanceMetric, null, null);

        private static List<VectorSearchHit> RunExternalVectorSearch(
            IVectorStoreProvider store,
            List<double> vector,
            int take,
            string distanceMetric,
            string col,
            string text,
            double? alpha,
            int? rrfK,
            bool? rerank,
            bool? includeText)
        {
            var hasVec = vector != null && vector.Count > 0;
            var hasText = !string.IsNullOrWhiteSpace(text);
            if (!hasVec && !hasText)
            {
                throw new ArgumentException("VectorSearch requires a query vector or non-empty text.");
            }
            if (hasText)
            {
                if (store is not HttpVectorStoreClient client || client.Provider != VectorProviderKind.NBase)
                {
                    throw new NotSupportedException("Text or hybrid VectorSearch requires an NBase vector store.");
                }
                return hasVec
                    ? client.SearchNBaseHybridAsync(vector, text, take, distanceMetric, alpha, rrfK, rerank, includeText, col).GetAwaiter().GetResult()
                    : client.SearchNBaseTextAsync(text, take, includeText, rerank, col).GetAwaiter().GetResult();
            }
            return store.SearchAsync(vector, take, distanceMetric, col).GetAwaiter().GetResult();
        }

        private List<(T Item, double Distance)> VectorSearchCore(
            List<double> vector,
            int take,
            object whereObj,
            string whereClause,
            Dictionary<string, object> parameters,
            string vectorField,
            string distanceMetric,
            string collection,
            string ns,
            string text = null,
            double? alpha = null,
            int? rrfK = null,
            bool? rerank = null,
            bool? includeText = null)
        {
            take = take > 0 ? take : 10;
            vectorField = string.IsNullOrWhiteSpace(vectorField) ? "Embedding" : vectorField;
            distanceMetric = string.IsNullOrWhiteSpace(distanceMetric) ? "cosine" : distanceMetric;
            var col = !string.IsNullOrWhiteSpace(collection) ? collection : (!string.IsNullOrWhiteSpace(ns) ? ns : null);
            var hasVec = vector != null && vector.Count > 0;
            var hasText = !string.IsNullOrWhiteSpace(text);
            if (!hasVec && !hasText)
            {
                throw new ArgumentException("VectorSearch requires a query vector or non-empty text.");
            }

            // 0. External VectorStoreProvider (NBase, Qdrant, Chroma, Pinecone, Weaviate, Milvus).
            var store = _adapter.VectorStore;
            if (store != null)
            {
                if (_adapter.VectorStoreOnly || !_adapter.HasRelationalEngine)
                {
                    var hits = RunExternalVectorSearch(store, vector, take, distanceMetric, col, text, alpha, rrfK, rerank, includeText);
                    return MaterializeVectorHits(hits, take, vectorField);
                }
                try
                {
                    var hits = RunExternalVectorSearch(store, vector, take, distanceMetric, col, text, alpha, rrfK, rerank, includeText);
                    return HydrateVectorHitsFromRelationalDb(store, hits, take, vectorField);
                }
                catch (Exception ex) when (hasVec && (ex is HttpRequestException || ex is TaskCanceledException || ex is IOException || ex is InvalidOperationException))
                {
                    // Fall through to relational SQL / in-memory vector search when external vector store is unreachable.
                }
            }
            else if (hasText)
            {
                throw new InvalidOperationException("Text or hybrid VectorSearch requires an NBase vector store.");
            }

            if (_adapter.VectorStoreOnly || !_adapter.HasRelationalEngine)
            {
                throw new InvalidOperationException("Adapter is configured in vector-only mode and has no relational database connection.");
            }
            if (!hasVec)
            {
                throw new ArgumentException("VectorSearch requires a query vector when NBase is unavailable.");
            }

            if (whereObj != null && string.IsNullOrEmpty(whereClause))
            {
                parameters = new Dictionary<string, object>();
                whereClause = SqlBuilder.ParseWhere(whereObj, parameters, _dialect, "", _modelName);
                if (string.IsNullOrEmpty(whereClause)) whereClause = null;
            }

            // 1. SQLite ranks through sqlite-vec, a driver function or json_each,
            //    whichever this connection supports, so the table never has to
            //    leave the database.
            if (_dialect == Dialect.Sqlite)
            {
                var p = parameters != null ? new Dictionary<string, object>(parameters) : new Dictionary<string, object>();
                var quotedVectorField = SqlQuote.QuoteName(vectorField, _dialect);
                var ranked = SqliteVectors.RunSearch(
                    _adapter.QueryRaw,
                    _tableName,
                    _rawTable.Trim('[', ']'),
                    quotedVectorField,
                    vectorField,
                    vector,
                    distanceMetric,
                    take,
                    string.IsNullOrWhiteSpace(whereClause) ? "" : $" WHERE {whereClause}",
                    p,
                    _adapter.VectorSupport);
                if (ranked != null) return ToRanked(ranked, take);
            }

            // 2. Primary path: Native database SQL vector query execution (MSSQL VECTOR_DISTANCE / Postgres pgvector)
            if (_dialect == Dialect.Postgres || _dialect == Dialect.Mssql)
            try
            {
                var dim = vector.Count;
                var vecJson = JsonSerializer.Serialize(vector);
                var p = parameters != null ? new Dictionary<string, object>(parameters) : new Dictionary<string, object>();
                p["query_vector"] = vecJson;
                var quotedVectorField = SqlQuote.QuoteName(vectorField, _dialect);

                string sql;
                if (_dialect == Dialect.Postgres)
                {
                    string op = distanceMetric.Equals("cosine", StringComparison.OrdinalIgnoreCase) ? "<=>" :
                               (distanceMetric.Equals("euclidean", StringComparison.OrdinalIgnoreCase) ? "<->" : "<#>");
                    sql = $"SELECT *, ({quotedVectorField} {op} @query_vector::vector) AS distance FROM {_tableName}";
                    if (!string.IsNullOrWhiteSpace(whereClause))
                        sql += $" WHERE {quotedVectorField} IS NOT NULL AND ({whereClause})";
                    else
                        sql += $" WHERE {quotedVectorField} IS NOT NULL";
                    sql += $" ORDER BY distance ASC LIMIT {take}";
                }
                else
                {
                    sql = $"SELECT TOP ({take}) *, VECTOR_DISTANCE('{distanceMetric}', CAST({quotedVectorField} AS VECTOR({dim}, float32)), CAST(@query_vector AS VECTOR({dim}, float32))) AS distance FROM {_tableName}{Nolock}";
                    if (!string.IsNullOrWhiteSpace(whereClause))
                        sql += $" WHERE {quotedVectorField} IS NOT NULL AND ({whereClause})";
                    else
                        sql += $" WHERE {quotedVectorField} IS NOT NULL";
                    sql += " ORDER BY distance ASC";
                }

                var nativeRows = _adapter.QueryRaw<T>(sql, p);
                if (nativeRows != null && nativeRows.Count > 0)
                {
                    var nativeResults = new List<(T, double)>();
                    foreach (var row in nativeRows)
                    {
                        var distanceProp = typeof(T).GetProperty("Distance", BindingFlags.Public | BindingFlags.Instance | BindingFlags.IgnoreCase);
                        double dist = 0;
                        if (distanceProp != null && distanceProp.GetValue(row) is double dVal)
                        {
                            dist = dVal;
                        }
                        nativeResults.Add((row, dist));
                    }
                    return nativeResults;
                }
            }
            catch
            {
                // Secondary fallback: In-memory similarity computation if DB instance lacks native vector extension
            }

            // 3. Secondary fallback: In-memory similarity computation
            var rows = FindMany(whereClause, parameters);
            var results = new List<(T, double)>();
            var vectorProp = typeof(T).GetProperty(vectorField, BindingFlags.Public | BindingFlags.Instance | BindingFlags.IgnoreCase);
            if (vectorProp == null) return results;

            foreach (var row in rows)
            {
                // A float32 BLOB, a legacy JSON text column or an already-decoded
                // array all decode the same way.
                var vec = SqliteVectors.DecodeVector(vectorProp.GetValue(row));
                if (vec == null || vec.Count != vector.Count) continue;
                var dist = SqliteVectors.VectorDistance(vector, vec, distanceMetric);
                if (!dist.HasValue) continue;
                results.Add((row, dist.Value));
            }

            results.Sort((a, b) => a.Item2.CompareTo(b.Item2));
            return results.GetRange(0, Math.Min(take, results.Count));
        }

        private static object UnwrapJsonValue(object value)
        {
            if (value is not JsonElement el) return value;
            return el.ValueKind switch
            {
                JsonValueKind.String => el.GetString(),
                JsonValueKind.True => true,
                JsonValueKind.False => false,
                JsonValueKind.Null => null,
                JsonValueKind.Undefined => null,
                JsonValueKind.Number => el.TryGetInt64(out var l) ? l : el.GetDouble(),
                _ => el.GetRawText(),
            };
        }

        private List<(T Item, double Distance)> MaterializeVectorHits(List<VectorSearchHit> hits, int take, string vectorField)
        {
            var results = new List<(T, double)>();
            foreach (var hit in hits)
            {
                var row = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
                if (hit.Metadata != null)
                {
                    foreach (var kv in hit.Metadata)
                    {
                        row[kv.Key] = UnwrapJsonValue(kv.Value);
                    }
                }
                row["id"] = hit.Id;
                row["distance"] = hit.Distance;
                results.Add((MaterializeRow(row, vectorField), hit.Distance));
                if (results.Count >= take) break;
            }
            return results;
        }

        private List<(T Item, double Distance)> HydrateVectorHitsFromRelationalDb(
            IVectorStoreProvider store,
            List<VectorSearchHit> hits,
            int take,
            string vectorField)
        {
            var ids = new List<string>();
            var distances = new Dictionary<string, double>(StringComparer.Ordinal);
            foreach (var hit in hits)
            {
                string rid = null;
                if (hit.Metadata != null && TryFindKeyIgnoreCase(hit.Metadata, store.IdField, out _, out var rawIdObj) && rawIdObj != null)
                {
                    rid = Convert.ToString(UnwrapJsonValue(rawIdObj), System.Globalization.CultureInfo.InvariantCulture);
                }
                if (string.IsNullOrEmpty(rid) && !string.IsNullOrEmpty(hit.Id))
                {
                    var colon = hit.Id.IndexOf(':');
                    rid = colon >= 0 ? hit.Id[(colon + 1)..] : hit.Id;
                }
                if (!string.IsNullOrEmpty(rid) && !distances.ContainsKey(rid))
                {
                    ids.Add(rid);
                    distances[rid] = hit.Distance;
                }
            }
            if (ids.Count == 0) return new List<(T, double)>();

            var (idFieldName, idRawType) = An5Metadata.ResolveIdField(_modelName);
            var pkField = string.IsNullOrEmpty(idFieldName) ? "Id" : idFieldName;
            var pkCol = An5Metadata.ResolveFieldName(_modelName, pkField);
            var parseNumeric = !string.IsNullOrEmpty(idRawType) && !IsStringIdType(idRawType);
            var phs = new List<string>(ids.Count);
            var p = new Dictionary<string, object>();
            for (int i = 0; i < ids.Count; i++)
            {
                var pKey = $"p_{i}";
                phs.Add($"@{pKey}");
                p[pKey] = parseNumeric && long.TryParse(ids[i], System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out var numVal)
                    ? (object)numVal
                    : ids[i];
            }
            var sql = $"SELECT * FROM {_tableName}{Nolock} WHERE {SqlQuote.QuoteName(pkCol, _dialect)} IN ({string.Join(", ", phs)})";
            var rows = _adapter.QueryRaw(sql, p);
            var byKey = new Dictionary<string, Dictionary<string, object>>(StringComparer.Ordinal);
            foreach (var r in rows)
            {
                var rawVal = GetPropValue(r, pkField) ?? GetPropValue(r, pkCol);
                if (rawVal != null)
                {
                    var key = Convert.ToString(rawVal, System.Globalization.CultureInfo.InvariantCulture);
                    if (!string.IsNullOrEmpty(key)) byKey[key] = r;
                }
            }

            var hydrated = new List<(T, double)>();
            foreach (var rid in ids)
            {
                if (!byKey.TryGetValue(rid, out var row)) continue;
                var rowWithDist = new Dictionary<string, object>(row)
                {
                    ["distance"] = distances[rid],
                };
                hydrated.Add((MaterializeRow(rowWithDist, vectorField), distances[rid]));
                if (hydrated.Count >= take) break;
            }
            return hydrated;
        }

        private static T MaterializeRow(Dictionary<string, object> row, string vectorField)
        {
            if (typeof(Dictionary<string, object>).IsAssignableFrom(typeof(T)))
            {
                var copy = new Dictionary<string, object>(row.Count);
                foreach (var kv in row)
                {
                    var v = UnwrapJsonValue(kv.Value);
                    if (v is byte[] && string.Equals(kv.Key, vectorField, StringComparison.OrdinalIgnoreCase))
                    {
                        var decoded = SqliteVectors.DecodeVector(v);
                        if (decoded != null) v = decoded;
                    }
                    copy[kv.Key] = v;
                }
                return (T)(object)copy;
            }

            var item = Activator.CreateInstance<T>();
            foreach (var prop in typeof(T).GetProperties(BindingFlags.Public | BindingFlags.Instance))
            {
                if (!prop.CanWrite) continue;
                var value = GetDictValue(row, prop.Name);
                if (value == null || value == DBNull.Value) continue;
                value = UnwrapJsonValue(value);
                if (value == null) continue;
                if (prop.Name.Equals("Distance", StringComparison.OrdinalIgnoreCase))
                {
                    try { prop.SetValue(item, Convert.ToDouble(value, System.Globalization.CultureInfo.InvariantCulture)); } catch { }
                    continue;
                }
                // A vector column arrives as float32 bytes; the entity declares
                // it as float[] or List<double>.
                if (prop.PropertyType == typeof(float[]))
                {
                    var vec = SqliteVectors.DecodeVector(value);
                    if (vec != null)
                    {
                        prop.SetValue(item, vec.Select(v => (float)v).ToArray());
                        continue;
                    }
                }
                else if (prop.PropertyType == typeof(List<double>))
                {
                    var vec = SqliteVectors.DecodeVector(value);
                    if (vec != null)
                    {
                        prop.SetValue(item, vec);
                        continue;
                    }
                }
                try
                {
                    var targetType = Nullable.GetUnderlyingType(prop.PropertyType) ?? prop.PropertyType;
                    prop.SetValue(item, Convert.ChangeType(value, targetType, System.Globalization.CultureInfo.InvariantCulture));
                }
                catch { }
            }
            return item;
        }

        /// <summary>
        /// Projects the ranked rows the in-database strategies return into the
        /// caller's entity type, taking `distance` from the added column.
        /// </summary>
        private List<(T, double)> ToRanked(List<Dictionary<string, object>> rows, int take)
        {
            var results = new List<(T, double)>();
            foreach (var row in rows)
            {
                var item = MaterializeRow(row, null);
                double distance = row.TryGetValue("distance", out var raw) && raw != null
                    ? Convert.ToDouble(raw)
                    : 0;
                results.Add((item, distance));
                if (results.Count >= take) break;
            }
            return results;
        }

        private static double EuclideanDistance(List<double> left, List<double> right)
        {
            double sum = 0;
            for (int i = 0; i < left.Count; i++)
            {
                var diff = left[i] - right[i];
                sum += diff * diff;
            }
            return Math.Sqrt(sum);
        }
    }
}
