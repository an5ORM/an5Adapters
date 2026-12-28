// Milvus vector database client.
package vector

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// ─── Milvus ──────────────────────────────────────────────────────────────────

type MilvusClient struct {
	baseConfig
	Collection string
	DBName     string
}

func NewMilvusClient(endpoint, collection, dbName, token string, httpClient HTTPDoer) *MilvusClient {
	if collection == "" {
		collection = "an5"
	}
	return &MilvusClient{
		baseConfig: baseConfig{provider: "milvus", endpoint: strings.TrimRight(endpoint, "/"), token: token, idField: "an5Id", modelField: "an5Model", timeout: 30 * time.Second, httpClient: httpClient},
		Collection: collection,
		DBName:     dbName,
	}
}

func (c *MilvusClient) headers() map[string]string {
	if c.token != "" {
		return map[string]string{"Authorization": "Bearer " + c.token}
	}
	return nil
}

func checkMilvusStatus(provider string, code int, message, path string) error {
	if code == 0 || code == 200 {
		return nil
	}
	if message == "" {
		message = "unknown error"
	}
	return &VectorProviderError{
		Provider: provider,
		Message:  fmt.Sprintf("milvus %s failed (code %d): %s", path, code, message),
	}
}

func (c *MilvusClient) Health(ctx context.Context) (map[string]interface{}, error) {
	body := map[string]interface{}{}
	if c.DBName != "" {
		body["dbName"] = c.DBName
	}
	var res struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "POST", "/v2/vectordb/collections/list", c.headers(), body, &res); err != nil {
		return map[string]interface{}{"ok": false, "provider": c.provider, "error": err.Error()}, err
	}
	if err := checkMilvusStatus(c.provider, res.Code, res.Message, "/v2/vectordb/collections/list"); err != nil {
		return map[string]interface{}{"ok": false, "provider": c.provider, "error": err.Error()}, err
	}
	return map[string]interface{}{"ok": true, "provider": c.provider, "endpoint": c.endpoint}, nil
}

func (c *MilvusClient) ListVectorCollections(ctx context.Context) ([]string, error) {
	body := map[string]interface{}{}
	if c.DBName != "" {
		body["dbName"] = c.DBName
	}
	var res struct {
		Code    int         `json:"code"`
		Message string      `json:"message"`
		Data    interface{} `json:"data"`
	}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "POST", "/v2/vectordb/collections/list", c.headers(), body, &res); err != nil {
		return nil, err
	}
	if err := checkMilvusStatus(c.provider, res.Code, res.Message, "/v2/vectordb/collections/list"); err != nil {
		return nil, err
	}
	var items []interface{}
	switch v := res.Data.(type) {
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
			raw, _ := s["collectionName"].(string)
			if raw == "" {
				raw, _ = s["name"].(string)
			}
			if t := strings.TrimSpace(raw); t != "" {
				names = append(names, t)
			}
		}
	}
	return names, nil
}

func (c *MilvusClient) Upsert(ctx context.Context, vectors []VectorRecord, opts *UpsertOptions) (int, error) {
	if len(vectors) == 0 {
		return 0, nil
	}
	col := c.Collection
	if opts != nil && opts.Collection != "" {
		col = opts.Collection
	}
	data := make([]map[string]interface{}, len(vectors))
	for i, v := range vectors {
		row := map[string]interface{}{"id": v.ID, "vector": v.Vector}
		for mk, mv := range v.Metadata {
			if mk == "id" || mk == "vector" {
				continue
			}
			row[mk] = mv
		}
		data[i] = row
	}
	body := map[string]interface{}{"collectionName": col, "data": data}
	if c.DBName != "" {
		body["dbName"] = c.DBName
	}
	var res struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "POST", "/v2/vectordb/entities/upsert", c.headers(), body, &res); err != nil {
		return 0, err
	}
	if err := checkMilvusStatus(c.provider, res.Code, res.Message, "/v2/vectordb/entities/upsert"); err != nil {
		return 0, err
	}
	return len(vectors), nil
}

func (c *MilvusClient) Search(ctx context.Context, vector []float64, opts *SearchOptions) ([]VectorSearchHit, error) {
	col := c.Collection
	k := 10
	if opts != nil {
		if opts.Collection != "" {
			col = opts.Collection
		}
		if opts.K > 0 {
			k = opts.K
		}
	}
	body := map[string]interface{}{"collectionName": col, "data": [][]float64{vector}, "limit": k, "outputFields": []string{"*"}}
	if c.DBName != "" {
		body["dbName"] = c.DBName
	}
	var res struct {
		Code    int                      `json:"code"`
		Message string                   `json:"message"`
		Data    []map[string]interface{} `json:"data"`
	}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "POST", "/v2/vectordb/entities/search", c.headers(), body, &res); err != nil {
		return nil, err
	}
	if err := checkMilvusStatus(c.provider, res.Code, res.Message, "/v2/vectordb/entities/search"); err != nil {
		return nil, err
	}
	hits := make([]VectorSearchHit, 0, len(res.Data))
	for _, item := range res.Data {
		dist, _ := item["distance"].(float64)
		meta := map[string]interface{}{}
		for mk, mv := range item {
			if mk != "id" && mk != "distance" && mk != "vector" {
				meta[mk] = mv
			}
		}
		hits = append(hits, VectorSearchHit{ID: sprintID(item["id"]), Distance: dist, Metadata: meta})
	}
	return hits, nil
}

func (c *MilvusClient) Delete(ctx context.Context, ids []string, opts *DeleteOptions) (int, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	col := c.Collection
	if opts != nil && opts.Collection != "" {
		col = opts.Collection
	}
	quoted := make([]string, len(ids))
	for i, id := range ids {
		quoted[i] = strconv.Quote(id)
	}
	body := map[string]interface{}{"collectionName": col, "filter": "id in [" + strings.Join(quoted, ", ") + "]"}
	if c.DBName != "" {
		body["dbName"] = c.DBName
	}
	var res struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	}
	if err := doJSON(ctx, c.httpClient, c.timeout, c.provider, c.endpoint, "POST", "/v2/vectordb/entities/delete", c.headers(), body, &res); err != nil {
		return 0, err
	}
	if err := checkMilvusStatus(c.provider, res.Code, res.Message, "/v2/vectordb/entities/delete"); err != nil {
		return 0, err
	}
	return len(ids), nil
}
