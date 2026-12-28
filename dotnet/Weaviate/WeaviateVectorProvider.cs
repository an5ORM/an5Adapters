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
    /// <summary>Weaviate wire contract: batch objects plus the ready probe.</summary>
    public sealed partial class HttpVectorStoreClient
    {
        private async Task<bool> WeaviateHealthAsync(CancellationToken ct)
        {
            await SendJsonAsync(HttpMethod.Get, "/v1/.well-known/ready", null, ct);
            return true;
        }

        private async Task<List<string>> WeaviateListCollectionsAsync(CancellationToken ct)
        {
            var names = new List<string>();
            using var doc = await SendJsonAsync(HttpMethod.Get, "/v1/schema", null, ct);
            if (!doc.RootElement.TryGetProperty("classes", out var classes) || classes.ValueKind != JsonValueKind.Array) return names;
            foreach (var el in classes.EnumerateArray())
            {
                string? raw = null;
                if (el.TryGetProperty("class", out var cEl) && cEl.ValueKind == JsonValueKind.String) raw = cEl.GetString();
                else if (el.TryGetProperty("name", out var nEl) && nEl.ValueKind == JsonValueKind.String) raw = nEl.GetString();
                var trimmed = raw?.Trim();
                if (!string.IsNullOrEmpty(trimmed)) names.Add(trimmed);
            }
            return names;
        }

        private async Task<int> WeaviateUpsertAsync(List<VectorRecord> list, string col, CancellationToken ct)
        {
            await SendJsonAsync(
                HttpMethod.Post,
                "/v1/batch/objects",
                new
                {
                    objects = list.Select(v => new { @class = col, id = v.Id, vector = v.Vector, properties = v.Metadata ?? new() }),
                },
                ct);
            return list.Count;
        }
        private async Task<List<VectorSearchHit>> WeaviateSearchAsync(List<double> vec, int k, string col, CancellationToken ct)
        {
            var hits = new List<VectorSearchHit>();
            var vecJson = JsonSerializer.Serialize(vec);
            var gql = $"{{ Get {{ {col}(nearVector: {{ vector: {vecJson} }}, limit: {k}) {{ an5Id an5Model _additional {{ id distance }} }} }} }}";
            using var doc = await SendJsonAsync(HttpMethod.Post, "/v1/graphql", new { query = gql }, ct);
            if (!doc.RootElement.TryGetProperty("data", out var data)
                || !data.TryGetProperty("Get", out var get)
                || !get.TryGetProperty(col, out var arr)
                || arr.ValueKind != JsonValueKind.Array) return hits;
            foreach (var el in arr.EnumerateArray())
            {
                var additional = el.TryGetProperty("_additional", out var add) && add.ValueKind == JsonValueKind.Object ? add : default;
                var id = additional.ValueKind == JsonValueKind.Object && additional.TryGetProperty("id", out var idEl)
                    ? (idEl.ValueKind == JsonValueKind.String ? idEl.GetString() ?? string.Empty : idEl.GetRawText())
                    : string.Empty;
                var distance = additional.ValueKind == JsonValueKind.Object && additional.TryGetProperty("distance", out var d) ? d.GetDouble() : 0.0;
                var metadata = DeserializeJsonObject(el);
                metadata.Remove("_additional");
                hits.Add(new VectorSearchHit { Id = id, Distance = distance, Metadata = metadata });
            }
            return hits;
        }

        private async Task<int> WeaviateDeleteAsync(List<string> list, string col, CancellationToken ct)
        {
            foreach (var id in list)
            {
                await SendJsonAsync(HttpMethod.Delete, $"/v1/objects/{Uri.EscapeDataString(col)}/{Uri.EscapeDataString(id)}", null, ct);
            }
            return list.Count;
        }
    }
}
#nullable restore
