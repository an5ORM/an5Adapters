using System;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;

namespace An5Adapters.Vector
{
    /// <summary>
    /// Shared fallback used by providers whose search/delete shape predates the
    /// current contract (Chroma, Weaviate, Milvus).
    /// </summary>
    public sealed partial class HttpVectorStoreClient
    {
        private async Task<List<VectorSearchHit>> LegacySearchAsync(List<double> vec, int k, CancellationToken ct)
        {
            var hits = new List<VectorSearchHit>();
            using var doc = await SendJsonAsync(HttpMethod.Post, "/api/search", new { vector = vec, k, includeMetadata = true }, ct);
            if (!doc.RootElement.TryGetProperty("results", out var arr)) return hits;
            foreach (var el in arr.EnumerateArray())
            {
                hits.Add(new VectorSearchHit
                {
                    Id = el.GetProperty("id").ToString(),
                    Distance = el.TryGetProperty("dist", out var d) ? d.GetDouble() : 0.0,
                });
            }
            return hits;
        }

        private async Task<int> LegacyDeleteAsync(List<string> list, CancellationToken ct)
        {
            foreach (var id in list)
            {
                await SendJsonAsync(HttpMethod.Delete, $"/api/vectors/{Uri.EscapeDataString(id)}", null, ct);
            }
            return list.Count;
        }
    }
}
