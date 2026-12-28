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
    /// <summary>Chroma wire contract: v2 tenant/database collections with a resolved collection id.</summary>
    public sealed partial class HttpVectorStoreClient
    {
        private async Task<bool> ChromaHealthAsync(CancellationToken ct)
        {
            await SendJsonAsync(HttpMethod.Get, "/api/v2/heartbeat", null, ct);
            return true;
        }

        private async Task<List<string>> ChromaListCollectionsAsync(CancellationToken ct)
        {
            var names = new List<string>();
            using var doc = await SendJsonAsync(HttpMethod.Get, ChromaBase(), null, ct);
            var arr = doc.RootElement.ValueKind == JsonValueKind.Array
                ? doc.RootElement
                : (doc.RootElement.TryGetProperty("collections", out var colEl) && colEl.ValueKind == JsonValueKind.Array ? colEl : default);
            if (arr.ValueKind != JsonValueKind.Array) return names;
            foreach (var el in arr.EnumerateArray())
            {
                if (el.ValueKind == JsonValueKind.String)
                {
                    var name = el.GetString()?.Trim();
                    if (!string.IsNullOrEmpty(name)) names.Add(name);
                }
                else if (el.ValueKind == JsonValueKind.Object && el.TryGetProperty("name", out var nEl) && nEl.ValueKind == JsonValueKind.String)
                {
                    var name = nEl.GetString()?.Trim();
                    if (!string.IsNullOrEmpty(name)) names.Add(name);
                }
            }
            return names;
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

        private async Task<List<VectorSearchHit>> ChromaSearchAsync(List<double> vec, int k, string col, CancellationToken ct)
        {
            var cid = await ResolveChromaIdAsync(col, ct);
            var hits = new List<VectorSearchHit>();
            using var doc = await SendJsonAsync(
                HttpMethod.Post,
                $"{ChromaBase()}/{Uri.EscapeDataString(cid)}/query",
                new { query_embeddings = new[] { vec }, n_results = k, include = new[] { "distances", "metadatas" } },
                ct);
            if (!doc.RootElement.TryGetProperty("ids", out var ids) || ids.ValueKind != JsonValueKind.Array || ids.GetArrayLength() == 0) return hits;
            var idRow = ids[0];
            var distRow = doc.RootElement.TryGetProperty("distances", out var distances) && distances.ValueKind == JsonValueKind.Array && distances.GetArrayLength() > 0
                ? distances[0]
                : default;
            var metaRow = doc.RootElement.TryGetProperty("metadatas", out var metadatas) && metadatas.ValueKind == JsonValueKind.Array && metadatas.GetArrayLength() > 0
                ? metadatas[0]
                : default;
            for (var i = 0; i < idRow.GetArrayLength(); i++)
            {
                Dictionary<string, object?>? metadata = null;
                if (metaRow.ValueKind == JsonValueKind.Array && i < metaRow.GetArrayLength() && metaRow[i].ValueKind == JsonValueKind.Object)
                {
                    metadata = DeserializeJsonObject(metaRow[i]);
                }
                hits.Add(new VectorSearchHit
                {
                    Id = idRow[i].ValueKind == JsonValueKind.String ? idRow[i].GetString() ?? string.Empty : idRow[i].GetRawText(),
                    Distance = distRow.ValueKind == JsonValueKind.Array && i < distRow.GetArrayLength() ? distRow[i].GetDouble() : 0.0,
                    Metadata = metadata,
                });
            }
            return hits;
        }

        private async Task<int> ChromaDeleteAsync(List<string> list, string col, CancellationToken ct)
        {
            var cid = await ResolveChromaIdAsync(col, ct);
            await SendJsonAsync(
                HttpMethod.Post,
                $"{ChromaBase()}/{Uri.EscapeDataString(cid)}/delete",
                new { ids = list },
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
#nullable restore
