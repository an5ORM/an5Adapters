using System;
using System.Collections.Generic;
using System.Data;
using System.Globalization;
using System.Reflection;
using MySqlConnector;

namespace An5Orm
{
// ─── MySQL Engine ──────────────────────────────────────────────────────────

    internal class MysqlEngine : IQueryEngine
    {
        public Dialect Dialect => Dialect.Mysql;
        // Only SQLite has a vector hook; this provider has none to offer.
        public SqliteVectorSupport VectorSupport => null;
        private readonly string _connectionString;
        private readonly int _commandTimeout;

        [ThreadStatic] private static MySqlConnection _txConn;
        [ThreadStatic] private static MySqlTransaction _tx;

        public MysqlEngine(string connectionString, int commandTimeout)
        {
            _connectionString = DialectDetector.NormalizeMysql(connectionString);
            _commandTimeout = commandTimeout;
        }

        private MySqlConnection OpenConnection(out bool isInTransaction)
        {
            if (_txConn != null) { isInTransaction = true; return _txConn; }
            isInTransaction = false;
            var conn = new MySqlConnection(_connectionString);
            conn.Open();
            return conn;
        }

        private static object BindableValue(object value)
        {
            if (value is float[] floats)
            {
                var parts = new string[floats.Length];
                for (int i = 0; i < floats.Length; i++) parts[i] = floats[i].ToString("R", CultureInfo.InvariantCulture);
                return "[" + string.Join(", ", parts) + "]";
            }
            if (value is double[] doubles)
            {
                var parts = new string[doubles.Length];
                for (int i = 0; i < doubles.Length; i++) parts[i] = doubles[i].ToString("R", CultureInfo.InvariantCulture);
                return "[" + string.Join(", ", parts) + "]";
            }
            if (value is ReadOnlyMemory<float> romFloats)
                return BindableValue(romFloats.ToArray());
            if (value is Memory<float> memFloats)
                return BindableValue(memFloats.ToArray());
            if (value is ReadOnlyMemory<double> romDoubles)
                return BindableValue(romDoubles.ToArray());
            if (value is Memory<double> memDoubles)
                return BindableValue(memDoubles.ToArray());
            return value;
        }

        private MySqlCommand BuildCommand(
            MySqlConnection conn, string sql, Dictionary<string, object> parameters)
        {
            var cmd = new MySqlCommand(sql, conn) { CommandTimeout = _commandTimeout };
            if (_tx != null) cmd.Transaction = _tx;
            if (parameters != null)
            {
                foreach (var kv in parameters)
                {
                    var paramName = kv.Key.StartsWith("@") ? kv.Key : "@" + kv.Key;
                    cmd.Parameters.AddWithValue(paramName, BindableValue(kv.Value) ?? DBNull.Value);
                }
            }
            return cmd;
        }

        public List<Dictionary<string, object>> QueryRaw(string sql, Dictionary<string, object> parameters)
        {
            var results = new List<Dictionary<string, object>>();
            var conn = OpenConnection(out bool isTx);
            try
            {
                using var cmd = BuildCommand(conn, sql, parameters);
                using var reader = cmd.ExecuteReader();
                while (reader.Read())
                {
                    var row = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
                    for (int i = 0; i < reader.FieldCount; i++)
                    {
                        row[reader.GetName(i)] = reader.IsDBNull(i) ? null : reader.GetValue(i);
                    }
                    results.Add(row);
                }
            }
            finally { if (!isTx) conn.Dispose(); }
            return results;
        }

        public List<T> QueryRaw<T>(string sql, Dictionary<string, object> parameters) where T : new()
        {
            var results = new List<T>();
            var conn = OpenConnection(out bool isTx);
            try
            {
                using var cmd = BuildCommand(conn, sql, parameters);
                using var reader = cmd.ExecuteReader();
                var props = typeof(T).GetProperties(BindingFlags.Public | BindingFlags.Instance);
                while (reader.Read())
                {
                    var item = new T();
                    foreach (var prop in props)
                    {
                        if (!HasColumn(reader, prop.Name)) continue;
                        var val = reader[prop.Name];
                        if (val == DBNull.Value) continue;
                        if (prop.PropertyType == typeof(float[]))
                        {
                            var vector = SqliteVectors.DecodeVector(val);
                            if (vector != null)
                            {
                                var floats = new float[vector.Count];
                                for (int i = 0; i < vector.Count; i++) floats[i] = (float)vector[i];
                                prop.SetValue(item, floats);
                                continue;
                            }
                        }
                        var targetType = Nullable.GetUnderlyingType(prop.PropertyType) ?? prop.PropertyType;
                        try
                        {
                            if (targetType == typeof(bool) && val is sbyte sb)
                                prop.SetValue(item, sb != 0);
                            else if (targetType == typeof(bool) && val is byte b)
                                prop.SetValue(item, b != 0);
                            else if (targetType == typeof(string) && val is DateTime dt)
                                prop.SetValue(item, dt.ToString("O", CultureInfo.InvariantCulture));
                            else
                                prop.SetValue(item, Convert.ChangeType(val, targetType, CultureInfo.InvariantCulture));
                        }
                        catch { }
                    }
                    results.Add(item);
                }
            }
            finally { if (!isTx) conn.Dispose(); }
            return results;
        }

        public int ExecuteRaw(string sql, Dictionary<string, object> parameters)
        {
            var conn = OpenConnection(out bool isTx);
            try
            {
                using var cmd = BuildCommand(conn, sql, parameters);
                return cmd.ExecuteNonQuery();
            }
            finally { if (!isTx) conn.Dispose(); }
        }

        public long? ExecuteInsert(string sql, Dictionary<string, object> parameters)
        {
            var conn = OpenConnection(out bool isTx);
            try
            {
                using var cmd = BuildCommand(conn, sql, parameters);
                cmd.ExecuteNonQuery();
                return cmd.LastInsertedId > 0 ? cmd.LastInsertedId : (long?)null;
            }
            finally { if (!isTx) conn.Dispose(); }
        }

        private static bool HasColumn(MySqlDataReader reader, string name)
        {
            for (int i = 0; i < reader.FieldCount; i++)
                if (reader.GetName(i).Equals(name, StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }

        public An5TransactionBase BeginTransaction()
        {
            var conn = new MySqlConnection(_connectionString);
            conn.Open();
            var tx = conn.BeginTransaction();
            _txConn = conn;
            _tx = tx;
            return new MysqlTransaction(conn, tx, () => { _txConn = null; _tx = null; });
        }
    }

    internal class MysqlTransaction : An5TransactionBase
    {
        private readonly MySqlConnection _conn;
        private readonly MySqlTransaction _tx;
        private readonly Action _cleanup;

        public MysqlTransaction(MySqlConnection conn, MySqlTransaction tx, Action cleanup)
        {
            _conn = conn;
            _tx = tx;
            _cleanup = cleanup;
        }

        public override void Commit() { _tx.Commit(); _cleanup(); }
        public override void Rollback() { _tx.Rollback(); _cleanup(); }
        public override void Dispose() { _tx.Dispose(); _conn.Dispose(); _cleanup(); }
    }
}
