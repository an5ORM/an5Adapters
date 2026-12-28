#nullable enable
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace An5Adapters.Vector
{
    /// <summary>
    /// Maps AN5's string ids onto the uint64 ids NBase stores.
    ///
    /// The hash is FNV-1a 64-bit over the UTF-8 bytes of the logical id, masked
    /// to 63 bits so it fits a signed long. Every language port uses the same
    /// hash, and the original id travels in the vector metadata.
    /// </summary>
    internal static class NBaseIds
    {
        private const ulong OffsetBasis = 0xCBF29CE484222325UL;
        private const ulong Prime = 0x100000001B3UL;
        private const ulong Int63Max = 0x7FFFFFFFFFFFFFFFUL;

        public static string Hash(string value)
        {
            ulong h = OffsetBasis;
            foreach (byte b in Encoding.UTF8.GetBytes(value))
            {
                h ^= b;
                h *= Prime;
            }
            return (h & Int63Max).ToString(CultureInfo.InvariantCulture);
        }

        public static string ToId(string id) =>
            ulong.TryParse(id, NumberStyles.None, CultureInfo.InvariantCulture, out var n)
                ? n.ToString(CultureInfo.InvariantCulture)
                : Hash(id);

        /// <summary>
        /// Recovers the AN5 id a search hit was written with, from its
        /// metadata first and from a legacy <c>Model:id</c> id second.
        /// A bare uint64 maps to an empty string: no row is behind it.
        /// </summary>
        public static string Resolve(string wireId, Dictionary<string, object?>? metadata, string idField = "an5Id", string modelField = "an5Model")
        {
            var raw = string.Empty;
            var model = string.Empty;
            if (metadata != null)
            {
                if (metadata.TryGetValue(idField, out var idValue) && idValue != null) raw = Scalar(idValue);
                if (metadata.TryGetValue(modelField, out var modelValue) && modelValue != null) model = Scalar(modelValue);
            }
            if (raw.Length > 0) return model.Length > 0 ? model + ":" + raw : raw;
            if (ulong.TryParse(wireId, NumberStyles.None, CultureInfo.InvariantCulture, out _)) return string.Empty;
            var colon = wireId.IndexOf(':');
            return colon >= 0 ? wireId.Substring(colon + 1) : wireId;
        }

        private static string Scalar(object value) => value switch
        {
            JsonElement e when e.ValueKind == JsonValueKind.String => e.GetString() ?? string.Empty,
            JsonElement e => e.GetRawText(),
            _ => value.ToString() ?? string.Empty,
        };
    }

    /// <summary>
    /// NBase 1.x wire contract: uint64 ids, a `vectors` array on upsert,
    /// `query`/`metric`/`mode` on search and `distance` on each result.
    /// </summary>
    public sealed partial class HttpVectorStoreClient
    {
        private async Task<bool> NBaseHealthAsync(CancellationToken ct)
        {
            using var doc = await SendJsonAsync(HttpMethod.Get, "/health", null, ct);
            if (doc.RootElement.TryGetProperty("status", out var statusEl)
                && statusEl.ValueKind == JsonValueKind.String
                && !string.Equals(statusEl.GetString(), "ok", StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException($"NBase unhealthy status: {statusEl.GetString()}");
            }
            return true;
        }

        private string NBasePath(string path, string? collectionOverride = null)
        {
            var col = (collectionOverride ?? Collection)?.Trim();
            if (string.IsNullOrEmpty(col) || string.Equals(col, "default", StringComparison.OrdinalIgnoreCase))
            {
                return path;
            }
            if (col.Length > 64)
            {
                throw new ArgumentException("NBase collection name must match [A-Za-z0-9_-]{1,64}.");
            }
            foreach (var ch in col)
            {
                var ok = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '_' || ch == '-';
                if (!ok)
                {
                    throw new ArgumentException("NBase collection name must match [A-Za-z0-9_-]{1,64}.");
                }
            }
            if (path.StartsWith("/api/", StringComparison.Ordinal) && !path.StartsWith("/api/collections", StringComparison.Ordinal))
            {
                return $"/api/collections/{Uri.EscapeDataString(col)}{path.Substring(4)}";
            }
            return path;
        }

        private async Task<int> NBaseUpsertAsync(List<VectorRecord> list, string? col, CancellationToken ct)
        {
            // nbase wants a `vectors` array of uint64 ids, even for one vector,
            // and reports the batch size as `added`.
            var count = list.Count;
            var payload = list.Select(v =>
            {
                var entry = new Dictionary<string, object?>
                {
                    ["id"] = NBaseIds.ToId(v.Id),
                    ["vector"] = v.Vector,
                };
                if (v.Metadata != null) entry["metadata"] = v.Metadata;
                if (!string.IsNullOrEmpty(v.Text)) entry["text"] = v.Text;
                return entry;
            }).ToList();
            using var doc = await SendJsonAsync(
                HttpMethod.Post,
                NBasePath("/api/vectors", col),
                new { vectors = payload },
                ct);
            if (doc.RootElement.TryGetProperty("added", out var added) && added.TryGetInt32(out var n)) count = n;
            else if (doc.RootElement.TryGetProperty("count", out var reported) && reported.TryGetInt32(out var c)) count = c;
            return count;
        }

        private string ValidateNBaseCollection(string name)
        {
            if (Provider != VectorProviderKind.NBase)
            {
                throw new InvalidOperationException("Collection management helpers require an NBase provider.");
            }
            var col = name?.Trim() ?? "";
            if (col.Length == 0 || col.Length > 64)
            {
                throw new ArgumentException("NBase collection name must match [A-Za-z0-9_-]{1,64}.");
            }
            foreach (var ch in col)
            {
                var ok = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '_' || ch == '-';
                if (!ok)
                {
                    throw new ArgumentException("NBase collection name must match [A-Za-z0-9_-]{1,64}.");
                }
            }
            return col;
        }

        public async Task<Dictionary<string, object?>> ListNBaseCollectionsAsync(CancellationToken ct = default)
        {
            if (Provider != VectorProviderKind.NBase)
            {
                throw new InvalidOperationException("ListNBaseCollectionsAsync requires an NBase provider.");
            }
            using var doc = await SendJsonAsync(HttpMethod.Get, "/api/collections", null, ct);
            return DeserializeJsonObject(doc.RootElement);
        }

        private async Task<List<string>> NBaseListVectorCollectionsAsync(CancellationToken ct)
        {
            var names = new List<string>();
            using var doc = await SendJsonAsync(HttpMethod.Get, "/api/collections", null, ct);
            if (!doc.RootElement.TryGetProperty("collections", out var arr) || arr.ValueKind != JsonValueKind.Array) return names;
            foreach (var el in arr.EnumerateArray())
            {
                string? raw = el.ValueKind == JsonValueKind.String
                    ? el.GetString()
                    : (el.ValueKind == JsonValueKind.Object && el.TryGetProperty("name", out var nEl) && nEl.ValueKind == JsonValueKind.String ? nEl.GetString() : null);
                var trimmed = raw?.Trim();
                if (!string.IsNullOrEmpty(trimmed)) names.Add(trimmed);
            }
            return names;
        }

        public async Task<Dictionary<string, object?>> GetNBaseCollectionAsync(string name, CancellationToken ct = default)
        {
            var col = ValidateNBaseCollection(name);
            using var doc = await SendJsonAsync(HttpMethod.Get, $"/api/collections/{Uri.EscapeDataString(col)}", null, ct);
            return DeserializeJsonObject(doc.RootElement);
        }

        public async Task<Dictionary<string, object?>> CreateNBaseCollectionAsync(
            string name, int dim, string metric = "cosine", int? cacheSize = null, CancellationToken ct = default)
        {
            var col = ValidateNBaseCollection(name);
            if (dim < 1 || dim > 65536)
            {
                throw new ArgumentOutOfRangeException(nameof(dim), "dim must be in 1..65536.");
            }
            if (metric is not ("cosine" or "euclidean" or "dot"))
            {
                throw new ArgumentException($"Invalid metric: {metric}", nameof(metric));
            }
            var body = new Dictionary<string, object?> { ["name"] = col, ["dim"] = dim, ["metric"] = metric };
            if (cacheSize.HasValue)
            {
                if (cacheSize.Value < 0) throw new ArgumentOutOfRangeException(nameof(cacheSize), "cacheSize must be non-negative.");
                body["cacheSize"] = cacheSize.Value;
            }
            using var doc = await SendJsonAsync(HttpMethod.Post, "/api/collections", body, ct);
            return DeserializeJsonObject(doc.RootElement);
        }

        public async Task<Dictionary<string, object?>> DeleteNBaseCollectionAsync(string name, CancellationToken ct = default)
        {
            var col = ValidateNBaseCollection(name);
            if (string.Equals(col, "default", StringComparison.OrdinalIgnoreCase))
            {
                throw new ArgumentException("Cannot delete the default collection.", nameof(name));
            }
            using var doc = await SendJsonAsync(HttpMethod.Delete, $"/api/collections/{Uri.EscapeDataString(col)}", null, ct);
            return DeserializeJsonObject(doc.RootElement);
        }

        public async Task<bool> NBaseCollectionExistsAsync(string name, CancellationToken ct = default)
        {
            try
            {
                await GetNBaseCollectionAsync(name, ct);
                return true;
            }
            catch (HttpRequestException ex) when (ex.StatusCode == System.Net.HttpStatusCode.NotFound)
            {
                return false;
            }
        }

        public async Task<Dictionary<string, object?>> EnsureNBaseCollectionAsync(
            string name, int dim, string metric = "cosine", int? cacheSize = null, CancellationToken ct = default)
        {
            try
            {
                return await GetNBaseCollectionAsync(name, ct);
            }
            catch (HttpRequestException ex) when (ex.StatusCode == System.Net.HttpStatusCode.NotFound)
            {
                return await CreateNBaseCollectionAsync(name, dim, metric, cacheSize, ct);
            }
        }

        private List<VectorSearchHit> ParseNBaseHits(JsonDocument doc)
        {
            var hits = new List<VectorSearchHit>();
            if (!doc.RootElement.TryGetProperty("results", out var arr)) return hits;
            foreach (var el in arr.EnumerateArray())
            {
                var wireId = el.TryGetProperty("id", out var idEl) ? idEl.GetRawText() : string.Empty;
                var metadata = ReadJsonMetadata(el, "metadata");
                var originalId = NBaseIds.Resolve(wireId, metadata, IdField, ModelField);
                var distance = el.TryGetProperty("distance", out var d) ? d.GetDouble() : 0.0;
                hits.Add(new VectorSearchHit
                {
                    Id = originalId.Length > 0 ? originalId : wireId,
                    Distance = distance,
                    Metadata = metadata,
                });
            }
            return hits;
        }

        private async Task<List<VectorSearchHit>> NBaseSearchAsync(List<double> vec, int k, string distanceMetric, string? col, CancellationToken ct)
        {
            // nbase 1.x reads query/metric/mode and returns `distance`;
            // vector/distanceMetric/dist were silently ignored.
            var body = new Dictionary<string, object?>
            {
                ["query"] = vec,
                ["k"] = k,
                ["metric"] = distanceMetric,
                ["includeMetadata"] = true,
            };
            if (!string.IsNullOrEmpty(Method))
            {
                body["mode"] = Method == "clustered" ? "auto" : Method;
            }

            using var doc = await SendJsonAsync(HttpMethod.Post, NBasePath("/api/search", col), body, ct);
            return ParseNBaseHits(doc);
        }

        public async Task<List<VectorSearchHit>> SearchNBaseTextAsync(
            string query, int k = 10, bool? includeText = null, bool? rerank = null, string? collection = null, CancellationToken ct = default)
        {
            if (Provider != VectorProviderKind.NBase) throw new InvalidOperationException("SearchNBaseTextAsync requires an NBase provider.");
            if (query == null) throw new ArgumentNullException(nameof(query));
            var body = new Dictionary<string, object?> { ["query"] = query, ["k"] = k, ["includeMetadata"] = true };
            if (!string.IsNullOrEmpty(Method)) body["mode"] = Method == "clustered" ? "auto" : Method;
            if (includeText.HasValue) body["includeText"] = includeText.Value;
            if (rerank.HasValue) body["rerank"] = rerank.Value;
            using var doc = await SendJsonAsync(HttpMethod.Post, NBasePath("/api/search/text", collection), body, ct);
            return ParseNBaseHits(doc);
        }

        public async Task<List<VectorSearchHit>> SearchNBaseHybridAsync(
            List<double>? vector, string? text, int k = 10, string distanceMetric = "cosine",
            double? alpha = null, int? rrfK = null, bool? rerank = null, bool? includeText = null,
            string? collection = null, CancellationToken ct = default)
        {
            if (Provider != VectorProviderKind.NBase) throw new InvalidOperationException("SearchNBaseHybridAsync requires an NBase provider.");
            if ((vector == null || vector.Count == 0) && string.IsNullOrWhiteSpace(text))
            {
                throw new ArgumentException("Provide a query vector or non-empty text.");
            }
            var body = new Dictionary<string, object?>
            {
                ["query"] = vector,
                ["text"] = text,
                ["k"] = k,
                ["metric"] = distanceMetric,
                ["includeMetadata"] = true,
            };
            if (!string.IsNullOrEmpty(Method)) body["mode"] = Method == "clustered" ? "auto" : Method;
            if (alpha.HasValue) body["alpha"] = alpha.Value;
            if (rrfK.HasValue) body["rrfK"] = rrfK.Value;
            if (rerank.HasValue) body["rerank"] = rerank.Value;
            if (includeText.HasValue) body["includeText"] = includeText.Value;
            using var doc = await SendJsonAsync(HttpMethod.Post, NBasePath("/api/search/hybrid", collection), body, ct);
            return ParseNBaseHits(doc);
        }

        private async Task<int> NBaseDeleteAsync(List<string> ids, string? col, CancellationToken ct)
        {
            foreach (var id in ids)
            {
                await SendJsonAsync(HttpMethod.Delete, NBasePath($"/api/vectors/{Uri.EscapeDataString(NBaseIds.ToId(id))}", col), null, ct);
            }
            return ids.Count;
        }
    }
}
#nullable restore
