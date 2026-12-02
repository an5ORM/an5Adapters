using System;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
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
    }
}
