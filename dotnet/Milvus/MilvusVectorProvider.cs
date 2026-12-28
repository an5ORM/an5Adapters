#nullable enable
using System;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace An5Adapters.Vector
{
    /// <summary>Milvus wire contract: v2 entity endpoints.</summary>
    public sealed partial class HttpVectorStoreClient
    {
        private static void EnsureMilvusOk(JsonDocument doc, string path)
        {
            if (doc.RootElement.TryGetProperty("code", out var codeEl) && codeEl.TryGetInt32(out var code) && code != 0 && code != 200)
            {
                var msg = doc.RootElement.TryGetProperty("message", out var msgEl) ? msgEl.GetString() : null;
                throw new InvalidOperationException($"Milvus {path} failed (code {code}): {msg ?? "unknown error"}");
            }
        }

        private async Task<bool> MilvusHealthAsync(CancellationToken ct)
        {
            object body = DbName is null ? new { } : new { dbName = DbName };
            using var doc = await SendJsonAsync(HttpMethod.Post, "/v2/vectordb/collections/list", body, ct);
            EnsureMilvusOk(doc, "/v2/vectordb/collections/list");
            return true;
        }

        private async Task<List<string>> MilvusListCollectionsAsync(CancellationToken ct)
        {
            var names = new List<string>();
            object body = DbName is null ? new { } : new { dbName = DbName };
            using var doc = await SendJsonAsync(HttpMethod.Post, "/v2/vectordb/collections/list", body, ct);
            EnsureMilvusOk(doc, "/v2/vectordb/collections/list");
            if (!doc.RootElement.TryGetProperty("data", out var data)) return names;
            var arr = data.ValueKind == JsonValueKind.Array
                ? data
                : (data.ValueKind == JsonValueKind.Object && data.TryGetProperty("collections", out var cEl) && cEl.ValueKind == JsonValueKind.Array ? cEl : default);
            if (arr.ValueKind != JsonValueKind.Array) return names;
            foreach (var el in arr.EnumerateArray())
            {
                string? raw = null;
                if (el.ValueKind == JsonValueKind.String) raw = el.GetString();
                else if (el.ValueKind == JsonValueKind.Object)
                {
                    if (el.TryGetProperty("collectionName", out var cn) && cn.ValueKind == JsonValueKind.String) raw = cn.GetString();
                    else if (el.TryGetProperty("name", out var nEl) && nEl.ValueKind == JsonValueKind.String) raw = nEl.GetString();
                }
                var trimmed = raw?.Trim();
                if (!string.IsNullOrEmpty(trimmed)) names.Add(trimmed);
            }
            return names;
        }

        private async Task<int> MilvusUpsertAsync(List<VectorRecord> list, string col, CancellationToken ct)
        {
            var rows = list.Select(v =>
            {
                var row = new Dictionary<string, object?>();
                if (v.Metadata != null)
                {
                    foreach (var kv in v.Metadata) row[kv.Key] = kv.Value;
                }
                row["id"] = v.Id;
                row["vector"] = v.Vector;
                return row;
            });
            object body = DbName is null
                ? new { collectionName = col, data = rows }
                : new { collectionName = col, dbName = DbName, data = rows };
            using var doc = await SendJsonAsync(HttpMethod.Post, "/v2/vectordb/entities/upsert", body, ct);
            EnsureMilvusOk(doc, "/v2/vectordb/entities/upsert");
            return list.Count;
        }
        private async Task<List<VectorSearchHit>> MilvusSearchAsync(List<double> vec, int k, string col, CancellationToken ct)
        {
            var hits = new List<VectorSearchHit>();
            object body = DbName is null
                ? new { collectionName = col, data = new[] { vec }, limit = k, outputFields = new[] { "*" } }
                : new { collectionName = col, data = new[] { vec }, limit = k, outputFields = new[] { "*" }, dbName = DbName };
            using var doc = await SendJsonAsync(HttpMethod.Post, "/v2/vectordb/entities/search", body, ct);
            EnsureMilvusOk(doc, "/v2/vectordb/entities/search");
            if (!doc.RootElement.TryGetProperty("data", out var arr) || arr.ValueKind != JsonValueKind.Array) return hits;
            foreach (var el in arr.EnumerateArray())
            {
                var id = el.TryGetProperty("id", out var idEl)
                    ? (idEl.ValueKind == JsonValueKind.String ? idEl.GetString() ?? string.Empty : idEl.GetRawText())
                    : string.Empty;
                var distance = el.TryGetProperty("distance", out var d) ? d.GetDouble() : 0.0;
                var metadata = DeserializeJsonObject(el);
                metadata.Remove("id");
                metadata.Remove("distance");
                metadata.Remove("vector");
                hits.Add(new VectorSearchHit { Id = id, Distance = distance, Metadata = metadata });
            }
            return hits;
        }

        private static string QuoteMilvusId(string id) =>
            "\"" + id.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n").Replace("\t", "\\t") + "\"";

        private async Task<int> MilvusDeleteAsync(List<string> list, string col, CancellationToken ct)
        {
            var quoted = list.Select(QuoteMilvusId);
            object body = DbName is null
                ? new { collectionName = col, filter = $"id in [{string.Join(", ", quoted)}]" }
                : new { collectionName = col, filter = $"id in [{string.Join(", ", quoted)}]", dbName = DbName };
            using var doc = await SendJsonAsync(HttpMethod.Post, "/v2/vectordb/entities/delete", body, ct);
            EnsureMilvusOk(doc, "/v2/vectordb/entities/delete");
            return list.Count;
        }
    }
}
#nullable restore
