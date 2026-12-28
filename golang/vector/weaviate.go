// Weaviate vector database client.
package vector

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"time"
)

// ─── Weaviate ────────────────────────────────────────────────────────────────

type WeaviateClient struct {
	baseConfig
	ClassName string
}

func NewWeaviateClient(endpoint, className, apiKey string, httpClient HTTPDoer) *WeaviateClient {
	if className == "" {
		className = "An5Vector"
	}
	return &WeaviateClient{
		baseConfig: baseConfig{provider: "weaviate", endpoint: strings.TrimRight(endpoint, "/"), token: apiKey, idField: "an5Id", modelField: "an5Model", timeout: 30 * time.Second, httpClient: httpClient},
		ClassName:  className,
	}
}

func (c *WeaviateClient) headers() map[string]string {
	if c.token != "" {
		return map[string]string{"Authorization": "Bearer " + c.token}
	}
	return nil
}

func (c *WeaviateClient) Health(ctx context.Context) (map[string]interface{}, error) {
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "GET", "/v1/.well-known/ready", c.headers(), nil, nil); err != nil {
		return map[string]interface{}{"ok": false, "provider": c.provider, "error": err.Error()}, err
	}
	return map[string]interface{}{"ok": true, "provider": c.provider, "endpoint": c.endpoint}, nil
}

func (c *WeaviateClient) ListVectorCollections(ctx context.Context) ([]string, error) {
	var res struct {
		Classes []struct {
			Class string `json:"class"`
			Name  string `json:"name"`
		} `json:"classes"`
	}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "GET", "/v1/schema", c.headers(), nil, &res); err != nil {
		return nil, err
	}
	names := make([]string, 0, len(res.Classes))
	for _, cls := range res.Classes {
		name := strings.TrimSpace(cls.Class)
		if name == "" {
			name = strings.TrimSpace(cls.Name)
		}
		if name != "" {
			names = append(names, name)
		}
	}
	return names, nil
}

func (c *WeaviateClient) Upsert(ctx context.Context, vectors []VectorRecord, opts *UpsertOptions) (int, error) {
	if len(vectors) == 0 {
		return 0, nil
	}
	cls := c.ClassName
	if opts != nil && opts.Collection != "" {
		cls = opts.Collection
	}
	objs := make([]map[string]interface{}, len(vectors))
	for i, v := range vectors {
		props := v.Metadata
		if props == nil {
			props = map[string]interface{}{}
		}
		objs[i] = map[string]interface{}{"class": cls, "id": v.ID, "vector": v.Vector, "properties": props}
	}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "POST", "/v1/batch/objects", c.headers(), map[string]interface{}{"objects": objs}, nil); err != nil {
		return 0, err
	}
	return len(vectors), nil
}

func (c *WeaviateClient) Search(ctx context.Context, vector []float64, opts *SearchOptions) ([]VectorSearchHit, error) {
	cls := c.ClassName
	k := 10
	if opts != nil {
		if opts.Collection != "" {
			cls = opts.Collection
		}
		if opts.K > 0 {
			k = opts.K
		}
	}
	vecJSON, _ := json.Marshal(vector)
	gql := fmt.Sprintf(`{ Get { %s(nearVector: { vector: %s }, limit: %d) { %s %s _additional { id distance } } } }`, cls, string(vecJSON), k, c.idField, c.modelField)
	var res struct {
		Data struct {
			Get map[string][]map[string]interface{} `json:"Get"`
		} `json:"data"`
		Errors []struct {
			Message string `json:"message"`
		} `json:"errors"`
	}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "POST", "/v1/graphql", c.headers(), map[string]interface{}{"query": gql}, &res); err != nil {
		return nil, err
	}
	if len(res.Errors) > 0 {
		msgs := make([]string, len(res.Errors))
		for i, e := range res.Errors {
			msgs[i] = e.Message
		}
		return nil, &VectorProviderError{
			Provider: c.provider,
			Message:  "weaviate graphql error: " + strings.Join(msgs, "; "),
		}
	}
	items := res.Data.Get[cls]
	hits := make([]VectorSearchHit, 0, len(items))
	for _, item := range items {
		add, _ := item["_additional"].(map[string]interface{})
		id := ""
		var dist float64
		if add != nil {
			id = sprintID(add["id"])
			dist, _ = add["distance"].(float64)
		}
		meta := map[string]interface{}{}
		for mk, mv := range item {
			if mk != "_additional" {
				meta[mk] = mv
			}
		}
		hits = append(hits, VectorSearchHit{ID: id, Distance: dist, Metadata: meta})
	}
	return hits, nil
}

func (c *WeaviateClient) Delete(ctx context.Context, ids []string, opts *DeleteOptions) (int, error) {
	cls := c.ClassName
	if opts != nil && opts.Collection != "" {
		cls = opts.Collection
	}
	deleted := 0
	for _, id := range ids {
		if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "DELETE", "/v1/objects/"+url.PathEscape(cls)+"/"+url.PathEscape(id), c.headers(), nil, nil); err != nil {
			return deleted, err
		}
		deleted++
	}
	return deleted, nil
}
