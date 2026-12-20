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
        private async Task<bool> MilvusHealthAsync(CancellationToken ct)
        {
            await SendJsonAsync(HttpMethod.Post, "/v2/vectordb/collections/list", new { }, ct);
            return true;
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
            await SendJsonAsync(HttpMethod.Post, "/v2/vectordb/entities/upsert", body, ct);
            return list.Count;
        }
        private async Task<List<VectorSearchHit>> MilvusSearchAsync(List<double> vec, int k, string col, CancellationToken ct)
        {
            var hits = new List<VectorSearchHit>();
            object body = DbName is null
                ? new { collectionName = col, data = new[] { vec }, limit = k, outputFields = new[] { "*" } }
                : new { collectionName = col, data = new[] { vec }, limit = k, outputFields = new[] { "*" }, dbName = DbName };
            using var doc = await SendJsonAsync(HttpMethod.Post, "/v2/vectordb/entities/search", body, ct);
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

        private async Task<int> MilvusDeleteAsync(List<string> list, string col, CancellationToken ct)
        {
            var quoted = list.Select(id => "\"" + id.Replace("\"", "\\\"") + "\"");
            object body = DbName is null
                ? new { collectionName = col, filter = $"id in [{string.Join(", ", quoted)}]" }
                : new { collectionName = col, filter = $"id in [{string.Join(", ", quoted)}]", dbName = DbName };
            await SendJsonAsync(HttpMethod.Post, "/v2/vectordb/entities/delete", body, ct);
            return list.Count;
        }
    }
}
#nullable restore
