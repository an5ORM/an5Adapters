using System;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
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
            await SendJsonAsync(
                HttpMethod.Post,
                "/v2/vectordb/entities/upsert",
                new
                {
                    collectionName = col,
                    dbName = DbName,
                    data = list.Select(v => new { id = v.Id, vector = v.Vector }),
                },
                ct);
            return list.Count;
        }
    }
}
