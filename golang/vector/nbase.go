// NBase vector database client.
package vector

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"time"
)

// ─── NBase ───────────────────────────────────────────────────────────────────

type NBaseClient struct {
	baseConfig
	Method     string
	Collection string
}

func normalizeNBaseCollection(name string) (string, error) {
	col := strings.TrimSpace(name)
	if col == "" || strings.EqualFold(col, "default") {
		return "", nil
	}
	if len(col) > 64 {
		return "", fmt.Errorf("nbase: collection name must match [A-Za-z0-9_-]{1,64}")
	}
	for i := 0; i < len(col); i++ {
		ch := col[i]
		ok := (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '_' || ch == '-'
		if !ok {
			return "", fmt.Errorf("nbase: collection name must match [A-Za-z0-9_-]{1,64}")
		}
	}
	return col, nil
}

func nbaseScopedPath(configured, override, path string) (string, error) {
	raw := override
	if strings.TrimSpace(raw) == "" {
		raw = configured
	}
	col, err := normalizeNBaseCollection(raw)
	if err != nil {
		return "", err
	}
	if col != "" && strings.HasPrefix(path, "/api/") && !strings.HasPrefix(path, "/api/collections") {
		return "/api/collections/" + url.PathEscape(col) + path[len("/api"):], nil
	}
	return path, nil
}

func NewNBaseClient(endpoint, token string, httpClient HTTPDoer) *NBaseClient {
	return &NBaseClient{
		baseConfig: baseConfig{provider: "nbase", endpoint: strings.TrimRight(endpoint, "/"), token: token, idField: "an5Id", modelField: "an5Model", timeout: 30 * time.Second, httpClient: httpClient},
	}
}

func (c *NBaseClient) headers() map[string]string {
	if c.token != "" {
		return map[string]string{"Authorization": "Bearer " + c.token}
	}
	return nil
}

func (c *NBaseClient) Health(ctx context.Context) (map[string]interface{}, error) {
	var res map[string]interface{}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "GET", "/health", c.headers(), nil, &res); err != nil {
		// A reachable but unhealthy NBase answers 503 with a reason. That is
		// different from an unreachable server and is reported as unhealthy
		// instead of a transport failure.
		if pe, ok := err.(*VectorProviderError); ok && pe.Status == 503 {
			return map[string]interface{}{
				"ok": false, "provider": c.provider, "status": "error", "error": pe.Message,
			}, nil
		}
		return map[string]interface{}{"ok": false, "provider": c.provider, "error": err.Error()}, err
	}
	if res == nil {
		res = map[string]interface{}{}
	}
	res["ok"] = res["status"] == "ok"
	res["provider"] = c.provider
	return res, nil
}

func (c *NBaseClient) Upsert(ctx context.Context, vectors []VectorRecord, opts *UpsertOptions) (int, error) {
	if len(vectors) == 0 {
		return 0, nil
	}
	override := ""
	if opts != nil {
		override = opts.Collection
	}
	path, err := nbaseScopedPath(c.Collection, override, "/api/vectors")
	if err != nil {
		return 0, err
	}
	payload := make([]map[string]interface{}, 0, len(vectors))
	for _, v := range vectors {
		entry := map[string]interface{}{"id": toNBaseID(v.ID), "vector": v.Vector}
		if v.Metadata != nil {
			entry["metadata"] = v.Metadata
		}
		payload = append(payload, entry)
	}
	var res struct {
		Added int `json:"added"`
		Count int `json:"count"`
	}
	// nbase requires a `vectors` array, even when there is a single vector.
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "POST", path, c.headers(), map[string]interface{}{"vectors": payload}, &res); err != nil {
		return 0, err
	}
	if res.Added != 0 {
		return res.Added, nil
	}
	if res.Count != 0 {
		return res.Count, nil
	}
	return len(vectors), nil
}

func (c *NBaseClient) Search(ctx context.Context, vector []float64, opts *SearchOptions) ([]VectorSearchHit, error) {
	k := 10
	metric := "cosine"
	includeMeta := true
	includeVectors := false
	if opts != nil {
		if opts.K > 0 {
			k = opts.K
		}
		if opts.DistanceMetric != "" {
			metric = opts.DistanceMetric
		}
		if opts.IncludeMetadata != nil {
			includeMeta = *opts.IncludeMetadata
		}
		includeVectors = opts.IncludeVectors
	}
	// nbase 1.x reads query/metric/mode; vector/distanceMetric/method were
	// silently ignored, which ranked results with the wrong metric.
	body := map[string]interface{}{
		"query":           vector,
		"k":               k,
		"metric":          metric,
		"includeMetadata": includeMeta,
		"includeVectors":  includeVectors,
	}
	if c.Method != "" {
		if c.Method == "clustered" {
			body["mode"] = "auto"
		} else {
			body["mode"] = c.Method
		}
	}
	if opts != nil && opts.Filter != nil {
		body["filters"] = opts.Filter
	}
	var res struct {
		Results []struct {
			// json.Number keeps uint64 ids exact; decoding into interface{}
			// would round them through float64 above 2^53.
			ID       json.Number            `json:"id"`
			Distance float64                `json:"distance"`
			Metadata map[string]interface{} `json:"metadata"`
			Vector   []float64              `json:"vector"`
		} `json:"results"`
	}
	override := ""
	if opts != nil {
		override = opts.Collection
	}
	path, err := nbaseScopedPath(c.Collection, override, "/api/search")
	if err != nil {
		return nil, err
	}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "POST", path, c.headers(), body, &res); err != nil {
		return nil, err
	}
	hits := make([]VectorSearchHit, 0, len(res.Results))
	for _, r := range res.Results {
		id := resolveNBaseHit(r.ID, r.Metadata, c.idField, c.modelField)
		if id == "" {
			id = r.ID.String()
		}
		hits = append(hits, VectorSearchHit{
			ID:       id,
			Distance: r.Distance,
			Metadata: r.Metadata,
			Vector:   r.Vector,
		})
	}
	return hits, nil
}

func (c *NBaseClient) Delete(ctx context.Context, ids []string, opts *DeleteOptions) (int, error) {
	override := ""
	if opts != nil {
		override = opts.Collection
	}
	deleted := 0
	for _, id := range ids {
		wireID := toNBaseID(id)
		path, err := nbaseScopedPath(c.Collection, override, "/api/vectors/"+url.PathEscape(wireID))
		if err != nil {
			return deleted, err
		}
		if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "DELETE", path, c.headers(), nil, nil); err != nil {
			return deleted, err
		}
		deleted++
	}
	return deleted, nil
}
