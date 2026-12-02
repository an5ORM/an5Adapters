using System;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;

namespace An5Adapters.Vector
{
    /// <summary>Chroma wire contract: v2 tenant/database collections with a resolved collection id.</summary>
    public sealed partial class HttpVectorStoreClient
    {
        private async Task<bool> ChromaHealthAsync(CancellationToken ct)
        {
            await SendJsonAsync(HttpMethod.Get, "/api/v2/heartbeat", null, ct);
            return true;
        }

        private async Task<int> ChromaUpsertAsync(List<VectorRecord> list, string col, CancellationToken ct)
        {
            var cid = await ResolveChromaIdAsync(col, ct);
            await SendJsonAsync(
                HttpMethod.Post,
                $"{ChromaBase()}/{Uri.EscapeDataString(cid)}/upsert",
                new
                {
                    ids = list.Select(v => v.Id),
                    embeddings = list.Select(v => v.Vector),
                    metadatas = list.Select(v => v.Metadata ?? new()),
                },
                ct);
            return list.Count;
        }

        private string ChromaBase() =>
            $"/api/v2/tenants/{Uri.EscapeDataString(Tenant)}/databases/{Uri.EscapeDataString(Database)}/collections";

        private async Task<string> ResolveChromaIdAsync(string name, CancellationToken ct)
        {
            if (_chromaIds.TryGetValue(name, out var cached)) return cached;
            try
            {
                using var doc = await SendJsonAsync(HttpMethod.Get, $"{ChromaBase()}/{Uri.EscapeDataString(name)}", null, ct);
                if (doc.RootElement.TryGetProperty("id", out var idEl))
                {
                    var id = idEl.GetString() ?? name;
                    _chromaIds[name] = id;
                    return id;
                }
            }
            catch { }
            using var created = await SendJsonAsync(HttpMethod.Post, ChromaBase(), new { name, get_or_create = true }, ct);
            var cid = created.RootElement.TryGetProperty("id", out var cidEl) ? (cidEl.GetString() ?? name) : name;
            _chromaIds[name] = cid;
            return cid;
        }
    }
}
