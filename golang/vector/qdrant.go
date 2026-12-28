// Qdrant vector database client.
package vector

import (
	"context"
	"net/url"
	"strings"
	"time"
)

// ─── Qdrant ──────────────────────────────────────────────────────────────────

type QdrantClient struct {
	baseConfig
	Collection string
}

func NewQdrantClient(endpoint, collection, apiKey string, httpClient HTTPDoer) *QdrantClient {
	if collection == "" {
		collection = "an5"
	}
	return &QdrantClient{
		baseConfig: baseConfig{provider: "qdrant", endpoint: strings.TrimRight(endpoint, "/"), token: apiKey, idField: "an5Id", modelField: "an5Model", timeout: 30 * time.Second, httpClient: httpClient},
		Collection: collection,
	}
}

func (c *QdrantClient) headers() map[string]string {
	if c.token != "" {
		return map[string]string{"api-key": c.token}
	}
	return nil
}

func (c *QdrantClient) Health(ctx context.Context) (map[string]interface{}, error) {
	var res map[string]interface{}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "GET", "/healthz", c.headers(), nil, &res); err != nil {
		return map[string]interface{}{"ok": false, "provider": c.provider, "error": err.Error()}, err
	}
	return map[string]interface{}{"ok": true, "provider": c.provider, "endpoint": c.endpoint}, nil
}

func (c *QdrantClient) ListVectorCollections(ctx context.Context) ([]string, error) {
	var res struct {
		Result struct {
			Collections []struct {
				Name string `json:"name"`
			} `json:"collections"`
		} `json:"result"`
	}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "GET", "/collections", c.headers(), nil, &res); err != nil {
		return nil, err
	}
	names := make([]string, 0, len(res.Result.Collections))
	for _, col := range res.Result.Collections {
		if t := strings.TrimSpace(col.Name); t != "" {
			names = append(names, t)
		}
	}
	return names, nil
}

func (c *QdrantClient) Upsert(ctx context.Context, vectors []VectorRecord, opts *UpsertOptions) (int, error) {
	if len(vectors) == 0 {
		return 0, nil
	}
	col := c.Collection
	if opts != nil && opts.Collection != "" {
		col = opts.Collection
	}
	points := make([]map[string]interface{}, 0, len(vectors))
	for _, v := range vectors {
		p := map[string]interface{}{"id": v.ID, "vector": v.Vector}
		if v.Metadata != nil {
			p["payload"] = v.Metadata
		}
		points = append(points, p)
	}
	path := "/collections/" + url.PathEscape(col) + "/points?wait=true"
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "PUT", path, c.headers(), map[string]interface{}{"points": points}, nil); err != nil {
		return 0, err
	}
	return len(vectors), nil
}

func (c *QdrantClient) Search(ctx context.Context, vector []float64, opts *SearchOptions) ([]VectorSearchHit, error) {
	col := c.Collection
	k := 10
	metric := "cosine"
	includeMeta := true
	includeVec := false
	if opts != nil {
		if opts.Collection != "" {
			col = opts.Collection
		}
		if opts.K > 0 {
			k = opts.K
		}
		if opts.DistanceMetric != "" {
			metric = opts.DistanceMetric
		}
		if opts.IncludeMetadata != nil {
			includeMeta = *opts.IncludeMetadata
		}
		includeVec = opts.IncludeVectors
	}
	body := map[string]interface{}{
		"vector":       vector,
		"limit":        k,
		"with_payload": includeMeta,
		"with_vector":  includeVec,
	}
	if opts != nil && opts.Filter != nil {
		body["filter"] = opts.Filter
	}
	var res struct {
		Result []struct {
			ID      interface{}            `json:"id"`
			Score   float64                `json:"score"`
			Payload map[string]interface{} `json:"payload"`
			Vector  []float64              `json:"vector"`
		} `json:"result"`
	}
	path := "/collections/" + url.PathEscape(col) + "/points/search"
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "POST", path, c.headers(), body, &res); err != nil {
		return nil, err
	}
	hits := make([]VectorSearchHit, 0, len(res.Result))
	for _, r := range res.Result {
		hits = append(hits, VectorSearchHit{
			ID:       sprintID(r.ID),
			Distance: similarityToDistance(r.Score, metric),
			Metadata: r.Payload,
			Vector:   r.Vector,
		})
	}
	return hits, nil
}

func (c *QdrantClient) Delete(ctx context.Context, ids []string, opts *DeleteOptions) (int, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	col := c.Collection
	if opts != nil && opts.Collection != "" {
		col = opts.Collection
	}
	path := "/collections/" + url.PathEscape(col) + "/points/delete?wait=true"
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "POST", path, c.headers(), map[string]interface{}{"points": ids}, nil); err != nil {
		return 0, err
	}
	return len(ids), nil
}
