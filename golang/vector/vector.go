// Package vector provides unified REST clients for external vector databases
// (NBase, Qdrant, Chroma, Pinecone, Weaviate, and Milvus) using Go's standard library.
package vector

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// VectorProviderError is returned when a vector database HTTP call fails.
type VectorProviderError struct {
	Provider string
	Status   int
	Message  string
}

func (e *VectorProviderError) Error() string {
	return fmt.Sprintf("%s: %s", e.Provider, e.Message)
}

// VectorRecord represents a vector point to upsert.
type VectorRecord struct {
	ID       string                 `json:"id"`
	Vector   []float64              `json:"vector"`
	Metadata map[string]interface{} `json:"metadata,omitempty"`
	Text     string                 `json:"text,omitempty"`
}

// SearchOptions configures a vector similarity search.
type SearchOptions struct {
	K               int
	DistanceMetric  string
	Filter          map[string]interface{}
	IncludeMetadata *bool
	IncludeVectors  bool
	IncludeText     bool
	Collection      string
	Namespace       string
	Text            string
	Alpha           *float64
	RrfK            *int
	Rerank          *bool
	RerankingMethod string
}

// VectorSearchHit represents a single search result from a vector store.
type VectorSearchHit struct {
	ID       string                 `json:"id"`
	Distance float64                `json:"distance"`
	Metadata map[string]interface{} `json:"metadata,omitempty"`
	Vector   []float64              `json:"vector,omitempty"`
}

// UpsertOptions configures an Upsert call.
type UpsertOptions struct {
	Collection string
	Namespace  string
}

// DeleteOptions configures a Delete call.
type DeleteOptions struct {
	Collection string
	Namespace  string
}

// VectorStoreProvider is the unified interface implemented by all vector DB clients.
type VectorStoreProvider interface {
	Provider() string
	Endpoint() string
	IDField() string
	ModelField() string
	Health(ctx context.Context) (map[string]interface{}, error)
	Upsert(ctx context.Context, vectors []VectorRecord, opts *UpsertOptions) (int, error)
	Search(ctx context.Context, vector []float64, opts *SearchOptions) ([]VectorSearchHit, error)
	Delete(ctx context.Context, ids []string, opts *DeleteOptions) (int, error)
}

// HybridSearchProvider is optionally implemented by stores supporting BM25 text
// and dense+BM25 hybrid search (NBase).
type HybridSearchProvider interface {
	SearchText(ctx context.Context, query string, opts *SearchOptions) ([]VectorSearchHit, error)
	SearchHybrid(ctx context.Context, vector []float64, text string, opts *SearchOptions) ([]VectorSearchHit, error)
}

// CollectionLister is implemented by vector stores supporting collection/namespace discovery.
type CollectionLister interface {
	ListVectorCollections(ctx context.Context) ([]string, error)
}

// HTTPDoer abstracts *http.Client for offline testing.
type HTTPDoer interface {
	Do(req *http.Request) (*http.Response, error)
}

// DetectVectorProvider returns the vector provider name for a connection string, or "".
func DetectVectorProvider(connStr string) string {
	lower := strings.ToLower(strings.TrimSpace(connStr))
	for _, p := range []string{"nbase", "qdrant", "chroma", "pinecone", "weaviate", "milvus"} {
		if strings.HasPrefix(lower, p+":") {
			return p
		}
	}
	return ""
}

// IsVectorConnectionString reports whether connStr targets an external vector database.
func IsVectorConnectionString(connStr string) bool {
	return DetectVectorProvider(connStr) != ""
}

type parsedConn struct {
	URL          string
	PathParam    string
	APIKey       string
	Token        string
	Tenant       string
	Database     string
	CollectionID string
	DBName       string
	IDField      string
	ModelField   string
	Method       string
	Timeout      time.Duration
	Query        url.Values
}

func parseVectorConn(provider, connStr, defaultScheme, fallbackHost string) (*parsedConn, error) {
	raw := strings.TrimSpace(connStr)
	lower := strings.ToLower(raw)
	prefix := provider + ":"
	if !strings.HasPrefix(lower, prefix) {
		return nil, fmt.Errorf("not a %s connection string: %s", provider, raw)
	}
	rest := raw[len(prefix):]
	if strings.HasPrefix(rest, "//") {
		rest = rest[2:]
	}
	pathPart := rest
	queryPart := ""
	if idx := strings.IndexByte(rest, '?'); idx != -1 {
		pathPart = rest[:idx]
		queryPart = rest[idx+1:]
	}
	q, _ := url.ParseQuery(queryPart)
	for k, vals := range q {
		if len(vals) == 0 || vals[0] == "" {
			q.Del(k)
		}
	}
	trimmed := strings.TrimRight(strings.TrimSpace(pathPart), "/")
	var tail string
	if trimmed != "" && !strings.Contains(trimmed, "://") {
		if slash := strings.IndexByte(trimmed, '/'); slash != -1 {
			rawTail := trimmed[slash+1:]
			if unesc, err := url.PathUnescape(rawTail); err == nil {
				tail = unesc
			} else {
				tail = rawTail
			}
			trimmed = trimmed[:slash]
		}
	}
	var baseURL string
	if trimmed == "" {
		baseURL = defaultScheme + "://" + fallbackHost
	} else if strings.Contains(trimmed, "://") {
		baseURL = trimmed
	} else {
		baseURL = defaultScheme + "://" + trimmed
	}
	timeout := 30 * time.Second
	if msStr := q.Get("timeoutMs"); msStr != "" {
		if ms, err := strconv.Atoi(msStr); err == nil && ms > 0 {
			timeout = time.Duration(ms) * time.Millisecond
		}
	}
	idField := q.Get("idField")
	if idField == "" {
		idField = "an5Id"
	}
	modelField := q.Get("modelField")
	if modelField == "" {
		modelField = "an5Model"
	}
	return &parsedConn{
		URL:          baseURL,
		PathParam:    tail,
		APIKey:       q.Get("apiKey"),
		Token:        q.Get("token"),
		Tenant:       q.Get("tenant"),
		Database:     q.Get("database"),
		CollectionID: q.Get("collectionId"),
		DBName:       q.Get("dbName"),
		IDField:      idField,
		ModelField:   modelField,
		Method:       q.Get("method"),
		Timeout:      timeout,
		Query:        q,
	}, nil
}

func doJSON(ctx context.Context, doer HTTPDoer, timeout time.Duration, provider, baseURL, method, path string, headers map[string]string, body interface{}, out interface{}) error {
	var bodyReader io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		bodyReader = bytes.NewReader(b)
	}
	if doer == nil {
		doer = &http.Client{Timeout: timeout}
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(baseURL, "/")+path, bodyReader)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := doer.Do(req)
	if err != nil {
		return &VectorProviderError{Provider: provider, Message: err.Error()}
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 400 {
		return &VectorProviderError{
			Provider: provider,
			Status:   resp.StatusCode,
			Message:  fmt.Sprintf("HTTP %d on %s: %s", resp.StatusCode, path, string(raw)),
		}
	}
	if out != nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return err
		}
	}
	return nil
}

func similarityToDistance(score float64, metric string) float64 {
	switch metric {
	case "euclidean":
		return score
	case "dot":
		return -score
	default:
		return 1.0 - score
	}
}

func pickToken(primary, fallback string) string {
	if primary != "" {
		return primary
	}
	return fallback
}

func sprintID(v interface{}) string {
	if v == nil {
		return ""
	}
	return fmt.Sprint(v)
}

type baseConfig struct {
	provider   string
	endpoint   string
	token      string
	idField    string
	modelField string
	timeout    time.Duration
	httpClient HTTPDoer
}

func (b *baseConfig) Provider() string   { return b.provider }
func (b *baseConfig) Endpoint() string   { return b.endpoint }
func (b *baseConfig) IDField() string    { return b.idField }
func (b *baseConfig) ModelField() string { return b.modelField }
func CreateVectorStore(connStr string) (VectorStoreProvider, error) {
	provider := DetectVectorProvider(connStr)
	switch provider {
	case "nbase":
		cfg, err := parseVectorConn("nbase", connStr, "http", "localhost:1307")
		if err != nil {
			return nil, err
		}
		c := NewNBaseClient(cfg.URL, pickToken(cfg.Token, cfg.APIKey), nil)
		c.Method = cfg.Method
		c.Collection = cfg.Query.Get("collection")
		if c.Collection == "" {
			c.Collection = cfg.Query.Get("namespace")
		}
		c.idField = cfg.IDField
		c.modelField = cfg.ModelField
		c.timeout = cfg.Timeout
		return c, nil
	case "qdrant":
		cfg, err := parseVectorConn("qdrant", connStr, "http", "localhost:6333")
		if err != nil {
			return nil, err
		}
		col := pickToken(cfg.Query.Get("collection"), cfg.PathParam)
		c := NewQdrantClient(cfg.URL, col, pickToken(cfg.APIKey, cfg.Token), nil)
		c.idField = cfg.IDField
		c.modelField = cfg.ModelField
		c.timeout = cfg.Timeout
		return c, nil
	case "chroma":
		cfg, err := parseVectorConn("chroma", connStr, "http", "localhost:8000")
		if err != nil {
			return nil, err
		}
		col := pickToken(cfg.Query.Get("collection"), cfg.PathParam)
		c := NewChromaClient(cfg.URL, col, cfg.Tenant, cfg.Database, pickToken(cfg.Token, cfg.APIKey), nil)
		if cfg.CollectionID != "" && col != "" {
			c.collectionIDs[col] = cfg.CollectionID
		}
		c.idField = cfg.IDField
		c.modelField = cfg.ModelField
		c.timeout = cfg.Timeout
		return c, nil
	case "pinecone":
		cfg, err := parseVectorConn("pinecone", connStr, "https", "localhost")
		if err != nil {
			return nil, err
		}
		ns := pickToken(cfg.Query.Get("namespace"), cfg.PathParam)
		c := NewPineconeClient(cfg.URL, ns, pickToken(cfg.APIKey, cfg.Token), nil)
		c.idField = cfg.IDField
		c.modelField = cfg.ModelField
		c.timeout = cfg.Timeout
		return c, nil
	case "weaviate":
		cfg, err := parseVectorConn("weaviate", connStr, "http", "localhost:8080")
		if err != nil {
			return nil, err
		}
		cls := pickToken(cfg.Query.Get("className"), pickToken(cfg.Query.Get("collection"), cfg.PathParam))
		c := NewWeaviateClient(cfg.URL, cls, pickToken(cfg.APIKey, cfg.Token), nil)
		c.idField = cfg.IDField
		c.modelField = cfg.ModelField
		c.timeout = cfg.Timeout
		return c, nil
	case "milvus":
		cfg, err := parseVectorConn("milvus", connStr, "http", "localhost:19530")
		if err != nil {
			return nil, err
		}
		col := pickToken(cfg.Query.Get("collection"), cfg.PathParam)
		c := NewMilvusClient(cfg.URL, col, cfg.DBName, pickToken(cfg.Token, cfg.APIKey), nil)
		c.idField = cfg.IDField
		c.modelField = cfg.ModelField
		c.timeout = cfg.Timeout
		return c, nil
	default:
		return nil, fmt.Errorf("unsupported vector database connection string: %s", connStr)
	}
}
