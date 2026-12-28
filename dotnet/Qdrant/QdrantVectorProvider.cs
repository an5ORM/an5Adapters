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
    /// <summary>Qdrant wire contract: points endpoints with a score result.</summary>
    public sealed partial class HttpVectorStoreClient
    {
        private async Task<bool> QdrantHealthAsync(CancellationToken ct)
        {
            await SendJsonAsync(HttpMethod.Get, "/healthz", null, ct);
            return true;
        }

        private async Task<List<string>> QdrantListCollectionsAsync(CancellationToken ct)
        {
            var names = new List<string>();
            using var doc = await SendJsonAsync(HttpMethod.Get, "/collections", null, ct);
            if (!doc.RootElement.TryGetProperty("result", out var result)
                || !result.TryGetProperty("collections", out var arr)
                || arr.ValueKind != JsonValueKind.Array) return names;
            foreach (var el in arr.EnumerateArray())
            {
                if (el.TryGetProperty("name", out var nEl) && nEl.ValueKind == JsonValueKind.String)
                {
                    var name = nEl.GetString()?.Trim();
                    if (!string.IsNullOrEmpty(name)) names.Add(name);
                }
            }
            return names;
        }

        private async Task<int> QdrantUpsertAsync(List<VectorRecord> list, string col, CancellationToken ct)
        {
            await SendJsonAsync(
                HttpMethod.Put,
                $"/collections/{Uri.EscapeDataString(col)}/points?wait=true",
                new { points = list.Select(v => new { id = v.Id, vector = v.Vector, payload = v.Metadata }) },
                ct);
            return list.Count;
        }

        private async Task<List<VectorSearchHit>> QdrantSearchAsync(List<double> vec, int k, string distanceMetric, string col, CancellationToken ct)
        {
            var hits = new List<VectorSearchHit>();
            using var doc = await SendJsonAsync(
                HttpMethod.Post,
                $"/collections/{Uri.EscapeDataString(col)}/points/search",
                new { vector = vec, limit = k, with_payload = true },
                ct);
            if (!doc.RootElement.TryGetProperty("result", out var arr)) return hits;
            foreach (var el in arr.EnumerateArray())
            {
                var score = el.TryGetProperty("score", out var s) ? s.GetDouble() : 0.0;
                hits.Add(new VectorSearchHit
                {
                    Id = ReadJsonId(el),
                    Distance = SimilarityToDistance(score, distanceMetric),
                    Metadata = ReadJsonMetadata(el, "payload"),
                });
            }
            return hits;
        }

        private async Task<int> QdrantDeleteAsync(List<string> list, string col, CancellationToken ct)
        {
            await SendJsonAsync(
                HttpMethod.Post,
                $"/collections/{Uri.EscapeDataString(col)}/points/delete?wait=true",
                new { points = list },
                ct);
            return list.Count;
        }
    }
}
#nullable restore
