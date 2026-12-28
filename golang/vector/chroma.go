// Chroma vector database client.
package vector

import (
	"context"
	"net/url"
	"strings"
	"sync"
	"time"
)

// ─── Chroma ──────────────────────────────────────────────────────────────────

type ChromaClient struct {
	baseConfig
	Collection    string
	Tenant        string
	Database      string
	mu            sync.Mutex
	collectionIDs map[string]string
}

func NewChromaClient(endpoint, collection, tenant, database, token string, httpClient HTTPDoer) *ChromaClient {
	if collection == "" {
		collection = "an5"
	}
	if tenant == "" {
		tenant = "default_tenant"
	}
	if database == "" {
		database = "default_database"
	}
	return &ChromaClient{
		baseConfig:    baseConfig{provider: "chroma", endpoint: strings.TrimRight(endpoint, "/"), token: token, idField: "an5Id", modelField: "an5Model", timeout: 30 * time.Second, httpClient: httpClient},
		Collection:    collection,
		Tenant:        tenant,
		Database:      database,
		collectionIDs: map[string]string{},
	}
}

func (c *ChromaClient) headers() map[string]string {
	if c.token != "" {
		return map[string]string{"Authorization": "Bearer " + c.token}
	}
	return nil
}

func (c *ChromaClient) basePath() string {
	return "/api/v2/tenants/" + url.PathEscape(c.Tenant) + "/databases/" + url.PathEscape(c.Database) + "/collections"
}

func (c *ChromaClient) resolveCollectionID(ctx context.Context, name string) (string, error) {
	c.mu.Lock()
	if id, ok := c.collectionIDs[name]; ok {
		c.mu.Unlock()
		return id, nil
	}
	c.mu.Unlock()

	var col struct {
		ID string `json:"id"`
	}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "GET", c.basePath()+"/"+url.PathEscape(name), c.headers(), nil, &col); err == nil && col.ID != "" {
		c.mu.Lock()
		c.collectionIDs[name] = col.ID
		c.mu.Unlock()
		return col.ID, nil
	}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "POST", c.basePath(), c.headers(), map[string]interface{}{"name": name, "get_or_create": true}, &col); err != nil {
		return "", err
	}
	id := col.ID
	if id == "" {
		id = name
	}
	c.mu.Lock()
	c.collectionIDs[name] = id
	c.mu.Unlock()
	return id, nil
}

func (c *ChromaClient) Health(ctx context.Context) (map[string]interface{}, error) {
	var res map[string]interface{}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "GET", "/api/v2/heartbeat", c.headers(), nil, &res); err != nil {
		return map[string]interface{}{"ok": false, "provider": c.provider, "error": err.Error()}, err
	}
	return map[string]interface{}{"ok": true, "provider": c.provider, "endpoint": c.endpoint}, nil
}

func (c *ChromaClient) ListVectorCollections(ctx context.Context) ([]string, error) {
	var raw interface{}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "GET", c.basePath(), c.headers(), nil, &raw); err != nil {
		return nil, err
	}
	var items []interface{}
	switch v := raw.(type) {
	case []interface{}:
		items = v
	case map[string]interface{}:
		if arr, ok := v["collections"].([]interface{}); ok {
			items = arr
		}
	}
	names := make([]string, 0, len(items))
	for _, it := range items {
		switch s := it.(type) {
		case string:
			if t := strings.TrimSpace(s); t != "" {
				names = append(names, t)
			}
		case map[string]interface{}:
			if name, ok := s["name"].(string); ok {
				if t := strings.TrimSpace(name); t != "" {
					names = append(names, t)
				}
			}
		}
	}
	return names, nil
}

func (c *ChromaClient) Upsert(ctx context.Context, vectors []VectorRecord, opts *UpsertOptions) (int, error) {
	if len(vectors) == 0 {
		return 0, nil
	}
	name := c.Collection
	if opts != nil && opts.Collection != "" {
		name = opts.Collection
	}
	cid, err := c.resolveCollectionID(ctx, name)
	if err != nil {
		return 0, err
	}
	ids := make([]string, len(vectors))
	embs := make([][]float64, len(vectors))
	metas := make([]map[string]interface{}, len(vectors))
	for i, v := range vectors {
		ids[i] = v.ID
		embs[i] = v.Vector
		if v.Metadata != nil {
			metas[i] = v.Metadata
		} else {
			metas[i] = map[string]interface{}{}
		}
	}
	body := map[string]interface{}{"ids": ids, "embeddings": embs, "metadatas": metas}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "POST", c.basePath()+"/"+url.PathEscape(cid)+"/upsert", c.headers(), body, nil); err != nil {
		return 0, err
	}
	return len(vectors), nil
}

func (c *ChromaClient) Search(ctx context.Context, vector []float64, opts *SearchOptions) ([]VectorSearchHit, error) {
	name := c.Collection
	k := 10
	if opts != nil {
		if opts.Collection != "" {
			name = opts.Collection
		}
		if opts.K > 0 {
			k = opts.K
		}
	}
	cid, err := c.resolveCollectionID(ctx, name)
	if err != nil {
		return nil, err
	}
	include := []string{"distances", "metadatas"}
	body := map[string]interface{}{"query_embeddings": [][]float64{vector}, "n_results": k, "include": include}
	var res struct {
		IDs       [][]string                 `json:"ids"`
		Distances [][]float64                `json:"distances"`
		Metadatas [][]map[string]interface{} `json:"metadatas"`
	}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "POST", c.basePath()+"/"+url.PathEscape(cid)+"/query", c.headers(), body, &res); err != nil {
		return nil, err
	}
	if len(res.IDs) == 0 {
		return nil, nil
	}
	hits := make([]VectorSearchHit, 0, len(res.IDs[0]))
	for i, id := range res.IDs[0] {
		var dist float64
		if len(res.Distances) > 0 && i < len(res.Distances[0]) {
			dist = res.Distances[0][i]
		}
		var meta map[string]interface{}
		if len(res.Metadatas) > 0 && i < len(res.Metadatas[0]) {
			meta = res.Metadatas[0][i]
		}
		hits = append(hits, VectorSearchHit{ID: id, Distance: dist, Metadata: meta})
	}
	return hits, nil
}

func (c *ChromaClient) Delete(ctx context.Context, ids []string, opts *DeleteOptions) (int, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	name := c.Collection
	if opts != nil && opts.Collection != "" {
		name = opts.Collection
	}
	cid, err := c.resolveCollectionID(ctx, name)
	if err != nil {
		return 0, err
	}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "POST", c.basePath()+"/"+url.PathEscape(cid)+"/delete", c.headers(), map[string]interface{}{"ids": ids}, nil); err != nil {
		return 0, err
	}
	return len(ids), nil
}
