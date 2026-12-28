// Pinecone vector database client.
package vector

import (
	"context"
	"strings"
	"time"
)

// ─── Pinecone ────────────────────────────────────────────────────────────────

type PineconeClient struct {
	baseConfig
	Namespace string
}

func NewPineconeClient(endpoint, namespace, apiKey string, httpClient HTTPDoer) *PineconeClient {
	return &PineconeClient{
		baseConfig: baseConfig{provider: "pinecone", endpoint: strings.TrimRight(endpoint, "/"), token: apiKey, idField: "an5Id", modelField: "an5Model", timeout: 30 * time.Second, httpClient: httpClient},
		Namespace:  namespace,
	}
}

func (c *PineconeClient) headers() map[string]string {
	if c.token != "" {
		return map[string]string{"api-key": c.token}
	}
	return nil
}

func (c *PineconeClient) Health(ctx context.Context) (map[string]interface{}, error) {
	var res map[string]interface{}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "POST", "/describe_index_stats", c.headers(), map[string]interface{}{}, &res); err != nil {
		return map[string]interface{}{"ok": false, "provider": c.provider, "error": err.Error()}, err
	}
	return map[string]interface{}{"ok": true, "provider": c.provider, "endpoint": c.endpoint}, nil
}

func (c *PineconeClient) ListVectorCollections(ctx context.Context) ([]string, error) {
	var res struct {
		Namespaces map[string]interface{} `json:"namespaces"`
	}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "POST", "/describe_index_stats", c.headers(), map[string]interface{}{}, &res); err != nil {
		return nil, err
	}
	names := make([]string, 0, len(res.Namespaces))
	for k := range res.Namespaces {
		if t := strings.TrimSpace(k); t != "" {
			names = append(names, t)
		}
	}
	return names, nil
}

func (c *PineconeClient) Upsert(ctx context.Context, vectors []VectorRecord, opts *UpsertOptions) (int, error) {
	if len(vectors) == 0 {
		return 0, nil
	}
	ns := c.Namespace
	if opts != nil && opts.Namespace != "" {
		ns = opts.Namespace
	}
	vecs := make([]map[string]interface{}, len(vectors))
	for i, v := range vectors {
		item := map[string]interface{}{"id": v.ID, "values": v.Vector}
		if v.Metadata != nil {
			item["metadata"] = v.Metadata
		}
		vecs[i] = item
	}
	body := map[string]interface{}{"vectors": vecs}
	if ns != "" {
		body["namespace"] = ns
	}
	var res struct {
		UpsertedCount int `json:"upsertedCount"`
	}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "POST", "/vectors/upsert", c.headers(), body, &res); err != nil {
		return 0, err
	}
	if res.UpsertedCount == 0 {
		return len(vectors), nil
	}
	return res.UpsertedCount, nil
}

func (c *PineconeClient) Search(ctx context.Context, vector []float64, opts *SearchOptions) ([]VectorSearchHit, error) {
	ns := c.Namespace
	k := 10
	metric := "cosine"
	if opts != nil {
		if opts.Namespace != "" {
			ns = opts.Namespace
		}
		if opts.K > 0 {
			k = opts.K
		}
		if opts.DistanceMetric != "" {
			metric = opts.DistanceMetric
		}
	}
	body := map[string]interface{}{"vector": vector, "topK": k, "includeMetadata": true}
	if ns != "" {
		body["namespace"] = ns
	}
	var res struct {
		Matches []struct {
			ID       string                 `json:"id"`
			Score    float64                `json:"score"`
			Metadata map[string]interface{} `json:"metadata"`
		} `json:"matches"`
	}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "POST", "/query", c.headers(), body, &res); err != nil {
		return nil, err
	}
	hits := make([]VectorSearchHit, 0, len(res.Matches))
	for _, m := range res.Matches {
		hits = append(hits, VectorSearchHit{ID: m.ID, Distance: similarityToDistance(m.Score, metric), Metadata: m.Metadata})
	}
	return hits, nil
}

func (c *PineconeClient) Delete(ctx context.Context, ids []string, opts *DeleteOptions) (int, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	ns := c.Namespace
	if opts != nil && opts.Namespace != "" {
		ns = opts.Namespace
	}
	body := map[string]interface{}{"ids": ids}
	if ns != "" {
		body["namespace"] = ns
	}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "POST", "/vectors/delete", c.headers(), body, nil); err != nil {
		return 0, err
	}
	return len(ids), nil
}
