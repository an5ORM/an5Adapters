#nullable enable
using System;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace An5Adapters.Vector
{
    public enum VectorProviderKind
    {
        NBase,
        Qdrant,
        Chroma,
        Pinecone,
        Weaviate,
        Milvus
    }

    public sealed class VectorRecord
    {
        public string Id { get; set; } = string.Empty;
        public List<double> Vector { get; set; } = new();
        public Dictionary<string, object?>? Metadata { get; set; }
        public string? Text { get; set; }
    }

    public sealed class VectorSearchHit
    {
        public string Id { get; set; } = string.Empty;
        public double Distance { get; set; }
        public Dictionary<string, object?>? Metadata { get; set; }
    }

    public interface IVectorStoreProvider
    {
        VectorProviderKind Provider { get; }
        string Endpoint { get; }
        string IdField { get; }
        string ModelField { get; }
        Task<bool> HealthAsync(CancellationToken ct = default);
        Task<int> UpsertAsync(IEnumerable<VectorRecord> vectors, string? collection = null, CancellationToken ct = default);
        Task<List<VectorSearchHit>> SearchAsync(IEnumerable<double> vector, int k = 10, string distanceMetric = "cosine", string? collection = null, CancellationToken ct = default);
        Task<int> DeleteAsync(IEnumerable<string> ids, string? collection = null, CancellationToken ct = default);
    }

    /// <summary>
    /// Vector-database client. The shared plumbing lives here; each provider's
    /// wire contract is a partial-class file under <c>Vector/Providers</c>.
    /// </summary>
    public sealed partial class HttpVectorStoreClient : IVectorStoreProvider
    {
        private static readonly HttpClient SharedHttp = new() { Timeout = TimeSpan.FromSeconds(30) };

        public VectorProviderKind Provider { get; }
        public string Endpoint { get; }
        public string Collection { get; }
        public string? Namespace { get; }
        public string Tenant { get; }
        public string Database { get; }
        public string? DbName { get; }
        public string IdField { get; }
        public string ModelField { get; }
        /// <summary>NBase search mode: auto, exact or hnsw.</summary>
        public string? Method { get; }
        private readonly string? _token;
        private readonly HttpClient _http;
        private readonly Dictionary<string, string> _chromaIds = new();

        public HttpVectorStoreClient(
            VectorProviderKind provider,
            string endpoint,
            string collection = "an5",
            string? ns = null,
            string tenant = "default_tenant",
            string database = "default_database",
            string? dbName = null,
            string? token = null,
            HttpClient? httpClient = null,
            string? method = null,
            string idField = "an5Id",
            string modelField = "an5Model")
        {
            Provider = provider;
            Endpoint = endpoint.TrimEnd('/');
            Collection = collection;
            Namespace = ns;
            Tenant = tenant;
            Database = database;
            DbName = dbName;
            Method = method;
            IdField = string.IsNullOrWhiteSpace(idField) ? "an5Id" : idField;
            ModelField = string.IsNullOrWhiteSpace(modelField) ? "an5Model" : modelField;
            _token = token;
            _http = httpClient ?? SharedHttp;
        }

        public static VectorProviderKind? DetectProvider(string? connStr)
        {
            if (string.IsNullOrWhiteSpace(connStr)) return null;
            var lower = connStr.Trim().ToLowerInvariant();
            if (lower.StartsWith("nbase:")) return VectorProviderKind.NBase;
            if (lower.StartsWith("qdrant:")) return VectorProviderKind.Qdrant;
            if (lower.StartsWith("chroma:")) return VectorProviderKind.Chroma;
            if (lower.StartsWith("pinecone:")) return VectorProviderKind.Pinecone;
            if (lower.StartsWith("weaviate:")) return VectorProviderKind.Weaviate;
            if (lower.StartsWith("milvus:")) return VectorProviderKind.Milvus;
            return null;
        }

        public static bool IsVectorConnectionString(string? connStr) => DetectProvider(connStr) != null;

        public static HttpVectorStoreClient FromConnectionString(string connStr, HttpClient? httpClient = null)
        {
            var kind = DetectProvider(connStr) ?? throw new ArgumentException($"Unsupported vector connection string: {connStr}");
            var raw = connStr.Trim();
            var idx = raw.IndexOf(':');
            var rest = raw[(idx + 1)..];
            if (rest.StartsWith("//")) rest = rest[2..];

            var qIdx = rest.IndexOf('?');
            var pathPart = qIdx >= 0 ? rest[..qIdx] : rest;
            var queryPart = qIdx >= 0 ? rest[(qIdx + 1)..] : string.Empty;
            var query = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var pair in queryPart.Split('&', StringSplitOptions.RemoveEmptyEntries))
            {
                var eq = pair.IndexOf('=');
                if (eq > 0)
                {
                    var key = Uri.UnescapeDataString(pair[..eq]);
                    var value = Uri.UnescapeDataString(pair[(eq + 1)..]);
                    if (!string.IsNullOrEmpty(value)) query[key] = value;
                }
            }

            var host = pathPart.Trim().TrimEnd('/');
            string? pathParam = null;
            if (!string.IsNullOrEmpty(host) && !host.Contains("://"))
            {
                var slash = host.IndexOf('/');
                if (slash >= 0)
                {
                    var decodedTail = Uri.UnescapeDataString(host[(slash + 1)..]);
                    pathParam = string.IsNullOrEmpty(decodedTail) ? null : decodedTail;
                    host = host[..slash];
                }
            }

            var scheme = kind == VectorProviderKind.Pinecone ? "https" : "http";
            var fallback = kind switch
            {
                VectorProviderKind.NBase => "localhost:1307",
                VectorProviderKind.Qdrant => "localhost:6333",
                VectorProviderKind.Chroma => "localhost:8000",
                VectorProviderKind.Pinecone => "localhost",
                VectorProviderKind.Weaviate => "localhost:8080",
                VectorProviderKind.Milvus => "localhost:19530",
                _ => "localhost"
            };
            var url = string.IsNullOrEmpty(host) ? $"{scheme}://{fallback}" : (host.Contains("://") ? host : $"{scheme}://{host}");
            var col = kind == VectorProviderKind.NBase
                ? (query.GetValueOrDefault("collection") ?? query.GetValueOrDefault("namespace") ?? string.Empty)
                : (query.GetValueOrDefault("collection") ?? query.GetValueOrDefault("className") ?? pathParam ?? (kind == VectorProviderKind.Weaviate ? "An5Vector" : "an5"));
            var ns = query.GetValueOrDefault("namespace") ?? (kind == VectorProviderKind.Pinecone ? pathParam : null);
            var token = query.GetValueOrDefault("apiKey") ?? query.GetValueOrDefault("token");

            return new HttpVectorStoreClient(
                kind,
                url,
                col,
                ns,
                query.GetValueOrDefault("tenant") ?? "default_tenant",
                query.GetValueOrDefault("database") ?? "default_database",
                query.GetValueOrDefault("dbName"),
                token,
                httpClient,
                query.GetValueOrDefault("method"),
                query.GetValueOrDefault("idField") ?? "an5Id",
                query.GetValueOrDefault("modelField") ?? "an5Model");
        }

        private static string ReadJsonId(JsonElement el, string prop = "id")
        {
            if (!el.TryGetProperty(prop, out var idEl)) return string.Empty;
            return idEl.ValueKind == JsonValueKind.String ? (idEl.GetString() ?? string.Empty) : idEl.GetRawText();
        }

        private static Dictionary<string, object?> DeserializeJsonObject(JsonElement obj)
            => JsonSerializer.Deserialize<Dictionary<string, object?>>(obj.GetRawText()) ?? new();

        private static Dictionary<string, object?>? ReadJsonMetadata(JsonElement el, string prop)
        {
            if (el.TryGetProperty(prop, out var metaEl) && metaEl.ValueKind == JsonValueKind.Object)
                return DeserializeJsonObject(metaEl);
            return null;
        }

        private static double SimilarityToDistance(double score, string distanceMetric)
            => distanceMetric == "euclidean" ? score : (distanceMetric == "dot" ? -score : 1.0 - score);

        private async Task<JsonDocument> SendJsonAsync(HttpMethod method, string path, object? payload, CancellationToken ct)
        {
            using var req = new HttpRequestMessage(method, Endpoint + path);
            if (!string.IsNullOrEmpty(_token))
            {
                if (Provider is VectorProviderKind.Qdrant or VectorProviderKind.Pinecone)
                    req.Headers.TryAddWithoutValidation("api-key", _token);
                else
                    req.Headers.TryAddWithoutValidation("Authorization", $"Bearer {_token}");
            }
            if (payload != null)
            {
                req.Content = new StringContent(JsonSerializer.Serialize(payload), Encoding.UTF8, "application/json");
            }
            using var resp = await _http.SendAsync(req, ct);
            var text = await resp.Content.ReadAsStringAsync(ct);
            if (!resp.IsSuccessStatusCode)
            {
                throw new HttpRequestException($"Vector HTTP {(int)resp.StatusCode}: {text}", null, resp.StatusCode);
            }
            return string.IsNullOrWhiteSpace(text) ? JsonDocument.Parse("{}") : JsonDocument.Parse(text);
        }

        public async Task<bool> HealthAsync(CancellationToken ct = default)
        {
            try
            {
                await (Provider switch
                {
                    VectorProviderKind.NBase => NBaseHealthAsync(ct),
                    VectorProviderKind.Qdrant => QdrantHealthAsync(ct),
                    VectorProviderKind.Chroma => ChromaHealthAsync(ct),
                    VectorProviderKind.Pinecone => PineconeHealthAsync(ct),
                    VectorProviderKind.Weaviate => WeaviateHealthAsync(ct),
                    VectorProviderKind.Milvus => MilvusHealthAsync(ct),
                    _ => throw new ArgumentOutOfRangeException(),
                });
                return true;
            }
            catch
            {
                return false;
            }
        }

        public Task<int> UpsertAsync(IEnumerable<VectorRecord> vectors, string? collection = null, CancellationToken ct = default)
        {
            var list = vectors.ToList();
            if (list.Count == 0) return Task.FromResult(0);
            var col = collection ?? Collection;
            return Provider switch
            {
                VectorProviderKind.NBase => NBaseUpsertAsync(list, col, ct),
                VectorProviderKind.Qdrant => QdrantUpsertAsync(list, col, ct),
                VectorProviderKind.Chroma => ChromaUpsertAsync(list, col, ct),
                VectorProviderKind.Pinecone => PineconeUpsertAsync(list, ct),
                VectorProviderKind.Weaviate => WeaviateUpsertAsync(list, col, ct),
                VectorProviderKind.Milvus => MilvusUpsertAsync(list, col, ct),
                _ => throw new ArgumentOutOfRangeException(),
            };
        }

        public Task<List<VectorSearchHit>> SearchAsync(IEnumerable<double> vector, int k = 10, string distanceMetric = "cosine", string? collection = null, CancellationToken ct = default)
        {
            var vec = vector.ToList();
            var col = collection ?? Collection;
            return Provider switch
            {
                VectorProviderKind.NBase => NBaseSearchAsync(vec, k, distanceMetric, col, ct),
                VectorProviderKind.Qdrant => QdrantSearchAsync(vec, k, distanceMetric, col, ct),
                VectorProviderKind.Chroma => ChromaSearchAsync(vec, k, col, ct),
                VectorProviderKind.Pinecone => PineconeSearchAsync(vec, k, distanceMetric, ct),
                VectorProviderKind.Weaviate => WeaviateSearchAsync(vec, k, col, ct),
                VectorProviderKind.Milvus => MilvusSearchAsync(vec, k, col, ct),
                _ => throw new ArgumentOutOfRangeException(),
            };
        }

        public Task<int> DeleteAsync(IEnumerable<string> ids, string? collection = null, CancellationToken ct = default)
        {
            var list = ids.ToList();
            if (list.Count == 0) return Task.FromResult(0);
            var col = collection ?? Collection;
            return Provider switch
            {
                VectorProviderKind.NBase => NBaseDeleteAsync(list, col, ct),
                VectorProviderKind.Qdrant => QdrantDeleteAsync(list, col, ct),
                VectorProviderKind.Chroma => ChromaDeleteAsync(list, col, ct),
                VectorProviderKind.Pinecone => PineconeDeleteAsync(list, ct),
                VectorProviderKind.Weaviate => WeaviateDeleteAsync(list, col, ct),
                VectorProviderKind.Milvus => MilvusDeleteAsync(list, col, ct),
                _ => throw new ArgumentOutOfRangeException(),
            };
        }

        public Task<List<string>> ListVectorCollectionsAsync(CancellationToken ct = default) => Provider switch
        {
            VectorProviderKind.NBase => NBaseListVectorCollectionsAsync(ct),
            VectorProviderKind.Qdrant => QdrantListCollectionsAsync(ct),
            VectorProviderKind.Chroma => ChromaListCollectionsAsync(ct),
            VectorProviderKind.Pinecone => PineconeListCollectionsAsync(ct),
            VectorProviderKind.Weaviate => WeaviateListCollectionsAsync(ct),
            VectorProviderKind.Milvus => MilvusListCollectionsAsync(ct),
            _ => throw new ArgumentOutOfRangeException(),
        };

        public List<string> ListVectorCollections()
            => ListVectorCollectionsAsync().GetAwaiter().GetResult();
    }
}
#nullable restore
