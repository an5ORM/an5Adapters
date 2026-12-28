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
    /// <summary>Pinecone wire contract: /vectors endpoints and a matches result.</summary>
    public sealed partial class HttpVectorStoreClient
    {
        private async Task<bool> PineconeHealthAsync(CancellationToken ct)
        {
            await SendJsonAsync(HttpMethod.Post, "/describe_index_stats", new { }, ct);
            return true;
        }

        private async Task<List<string>> PineconeListCollectionsAsync(CancellationToken ct)
        {
            var names = new List<string>();
            using var doc = await SendJsonAsync(HttpMethod.Post, "/describe_index_stats", new { }, ct);
            if (!doc.RootElement.TryGetProperty("namespaces", out var ns) || ns.ValueKind != JsonValueKind.Object) return names;
            foreach (var prop in ns.EnumerateObject())
            {
                var name = prop.Name?.Trim();
                if (!string.IsNullOrEmpty(name)) names.Add(name);
            }
            return names;
        }

        private async Task<int> PineconeUpsertAsync(List<VectorRecord> list, CancellationToken ct)
        {
            var vectors = list.Select(v => new { id = v.Id, values = v.Vector, metadata = v.Metadata });
            object body = string.IsNullOrEmpty(Namespace)
                ? new { vectors }
                : new { vectors, @namespace = Namespace };
            await SendJsonAsync(HttpMethod.Post, "/vectors/upsert", body, ct);
            return list.Count;
        }

        private async Task<List<VectorSearchHit>> PineconeSearchAsync(List<double> vec, int k, string distanceMetric, CancellationToken ct)
        {
            var hits = new List<VectorSearchHit>();
            object body = string.IsNullOrEmpty(Namespace)
                ? new { vector = vec, topK = k, includeMetadata = true }
                : new { vector = vec, topK = k, includeMetadata = true, @namespace = Namespace };
            using var doc = await SendJsonAsync(HttpMethod.Post, "/query", body, ct);
            if (!doc.RootElement.TryGetProperty("matches", out var arr)) return hits;
            foreach (var el in arr.EnumerateArray())
            {
                var score = el.TryGetProperty("score", out var s) ? s.GetDouble() : 0.0;
                hits.Add(new VectorSearchHit
                {
                    Id = ReadJsonId(el),
                    Distance = SimilarityToDistance(score, distanceMetric),
                    Metadata = ReadJsonMetadata(el, "metadata"),
                });
            }
            return hits;
        }

        private async Task<int> PineconeDeleteAsync(List<string> list, CancellationToken ct)
        {
            object body = string.IsNullOrEmpty(Namespace)
                ? new { ids = list }
                : new { ids = list, @namespace = Namespace };
            await SendJsonAsync(HttpMethod.Post, "/vectors/delete", body, ct);
            return list.Count;
        }
    }
}
#nullable restore
