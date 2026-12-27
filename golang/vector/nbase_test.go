package vector

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"testing"
)

type nbaseCall struct {
	method string
	uri    string
	body   map[string]interface{}
}

type nbaseStub struct {
	routes   map[string]string
	statuses map[string]int
	calls    []nbaseCall
}

func (s *nbaseStub) Do(req *http.Request) (*http.Response, error) {
	var raw []byte
	if req.Body != nil {
		raw, _ = io.ReadAll(req.Body)
	}
	var body map[string]interface{}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &body)
	}
	key := req.Method + " " + req.URL.RequestURI()
	s.calls = append(s.calls, nbaseCall{method: req.Method, uri: req.URL.RequestURI(), body: body})
	status := s.statuses[key]
	if status == 0 {
		status = 200
	}
	text, ok := s.routes[key]
	if !ok {
		text = `{"error":"no route"}`
		status = 404
	}
	return &http.Response{StatusCode: status, Body: io.NopCloser(bytes.NewBufferString(text))}, nil
}

func (s *nbaseStub) last(method, uri string) *nbaseCall {
	for i := len(s.calls) - 1; i >= 0; i-- {
		if s.calls[i].method == method && s.calls[i].uri == uri {
			return &s.calls[i]
		}
	}
	return nil
}

func TestNBaseUint64IDs(t *testing.T) {
	wire := toNBaseID("Doc:1")
	if len(wire) == 0 || wire[0] < '0' || wire[0] > '9' {
		t.Fatalf("toNBaseID(%q) = %q, want a decimal uint64", "Doc:1", wire)
	}
	if wire != hashNBaseID("Doc:1") || toNBaseID("Doc:1") != wire {
		t.Fatalf("hash must be deterministic: %q", wire)
	}
	if toNBaseID("Doc:1") == toNBaseID("Post:1") {
		t.Fatal("the model must participate in the hash")
	}
	if toNBaseID("42") != "42" || toNBaseID("7") != "7" {
		t.Fatal("decimal ids must pass through")
	}
	if got := resolveNBaseHit(json.Number(wire), map[string]interface{}{"an5Id": "1", "an5Model": "Doc"}, "an5Id", "an5Model"); got != "Doc:1" {
		t.Fatalf("resolveNBaseHit = %q, want Doc:1", got)
	}
	if got := resolveNBaseHit(json.Number(wire), nil, "an5Id", "an5Model"); got != "" {
		t.Fatalf("a bare uint64 must be unmappable, got %q", got)
	}
}

func TestNBaseClientCurrentProtocol(t *testing.T) {
	ctx := context.Background()
	wireID := toNBaseID("Doc:1")
	stub := &nbaseStub{
		routes: map[string]string{
			"GET /health":                   `{"status":"ok","version":"1.23.0"}`,
			"POST /api/vectors":             `{"success":true,"added":1}`,
			"POST /api/search":              `{"results":[{"id":7052709461279881170,"distance":0.12,"metadata":{"an5Id":"1","an5Model":"Doc"}}],"count":1}`,
			"DELETE /api/vectors/" + wireID: `{"success":true,"deleted":1}`,
		},
	}
	c := NewNBaseClient("http://localhost:1307", "", stub)
	c.Method = "hnsw"

	if h, err := c.Health(ctx); err != nil || h["ok"] != true {
		t.Fatalf("health failed: %v %v", h, err)
	}

	n, err := c.Upsert(ctx, []VectorRecord{{ID: "Doc:1", Vector: []float64{1, 0}}}, nil)
	if err != nil || n != 1 {
		t.Fatalf("upsert failed: %d %v", n, err)
	}
	add := stub.last("POST", "/api/vectors")
	if add == nil {
		t.Fatal("upsert did not call /api/vectors")
	}
	vectors, ok := add.body["vectors"].([]interface{})
	if !ok || len(vectors) != 1 {
		t.Fatalf("vectors must be an array: %#v", add.body["vectors"])
	}
	if got := vectors[0].(map[string]interface{})["id"]; got != wireID {
		t.Fatalf("wire id = %v, want %s", got, wireID)
	}

	hits, err := c.Search(ctx, []float64{1, 0}, &SearchOptions{K: 3, DistanceMetric: "dot"})
	if err != nil || len(hits) != 1 {
		t.Fatalf("search failed: %v %v", hits, err)
	}
	if hits[0].ID != "Doc:1" || hits[0].Distance != 0.12 {
		t.Fatalf("unexpected hit: %#v", hits[0])
	}
	search := stub.last("POST", "/api/search")
	if search == nil {
		t.Fatal("search did not call /api/search")
	}
	if _, ok := search.body["query"]; !ok {
		t.Fatalf("search must send `query`: %#v", search.body)
	}
	if search.body["metric"] != "dot" || search.body["mode"] != "hnsw" {
		t.Fatalf("search options must use metric/mode: %#v", search.body)
	}
	if _, ok := search.body["distanceMetric"]; ok {
		t.Fatalf("search must not send the old distanceMetric key: %#v", search.body)
	}

	if deleted, err := c.Delete(ctx, []string{"Doc:1"}, nil); err != nil || deleted != 1 {
		t.Fatalf("delete failed: %d %v", deleted, err)
	}
	if stub.last("DELETE", "/api/vectors/"+wireID) == nil {
		t.Fatal("delete must use the uint64 id in the route")
	}
}

func TestNBaseHealthUnhealthy(t *testing.T) {
	stub := &nbaseStub{
		routes:   map[string]string{"GET /health": `{"error":"index unavailable"}`},
		statuses: map[string]int{"GET /health": 503},
	}
	c := NewNBaseClient("http://localhost:1307", "", stub)
	h, err := c.Health(context.Background())
	if err != nil {
		t.Fatalf("a reachable-but-unhealthy server must not be a transport error: %v", err)
	}
	if h["ok"] != false || h["status"] != "error" {
		t.Fatalf("unexpected health result: %#v", h)
	}
}

func TestNBaseCollectionsAndHybridSearch(t *testing.T) {
	ctx := context.Background()
	wireID := toNBaseID("Doc:5")
	created := false
	stub := &nbaseStub{
		routes: map[string]string{
			"GET /api/collections":                        `{"collections":[{"name":"docs_go","dim":3,"metric":"cosine"}]}`,
			"POST /api/collections":                       `{"name":"docs_go","dim":3,"metric":"cosine"}`,
			"DELETE /api/collections/docs_go":             `{"deleted":true}`,
			"POST /api/collections/docs_go/search/text":   `{"results":[{"id":` + wireID + `,"distance":0.14,"metadata":{"an5Id":"5","an5Model":"Doc"}}]}`,
			"POST /api/collections/docs_go/search/hybrid": `{"results":[{"id":` + wireID + `,"distance":0.03,"metadata":{"an5Id":"5","an5Model":"Doc"}}]}`,
		},
	}
	c := NewNBaseClient("http://localhost:1307", "", stub)

	exists, err := c.CollectionExists(ctx, "docs_go")
	if err != nil || exists {
		t.Fatalf("expected CollectionExists=false before create, got %v err=%v", exists, err)
	}
	cache := 32
	ensured, err := c.EnsureCollection(ctx, NBaseCollectionOptions{Name: "docs_go", Dim: 3, Metric: "cosine", CacheSize: &cache})
	if err != nil || ensured["name"] != "docs_go" {
		t.Fatalf("EnsureCollection failed: %#v %v", ensured, err)
	}
	created = true
	_ = created
	stub.routes["GET /api/collections/docs_go"] = `{"name":"docs_go","dim":3,"metric":"cosine"}`
	if exists2, err2 := c.CollectionExists(ctx, "docs_go"); err2 != nil || !exists2 {
		t.Fatalf("expected CollectionExists=true after create, got %v %v", exists2, err2)
	}
	cols, err := c.ListCollections(ctx)
	if err != nil || cols["collections"] == nil {
		t.Fatalf("ListCollections failed: %#v %v", cols, err)
	}

	rerank := true
	alpha := 0.7
	rrfK := 60
	textHits, err := c.SearchText(ctx, "neural", &SearchOptions{K: 2, Collection: "docs_go", Rerank: &rerank, IncludeText: true})
	if err != nil || len(textHits) != 1 || textHits[0].ID != "Doc:5" {
		t.Fatalf("SearchText failed: %#v %v", textHits, err)
	}
	hybHits, err := c.SearchHybrid(ctx, []float64{1, 0, 0}, "neural", &SearchOptions{K: 2, Collection: "docs_go", Alpha: &alpha, RrfK: &rrfK})
	if err != nil || len(hybHits) != 1 || hybHits[0].ID != "Doc:5" {
		t.Fatalf("SearchHybrid failed: %#v %v", hybHits, err)
	}
	hybCall := stub.last("POST", "/api/collections/docs_go/search/hybrid")
	if hybCall == nil || hybCall.body["alpha"] != 0.7 || hybCall.body["rrfK"] != float64(60) {
		t.Fatalf("unexpected hybrid body: %#v", hybCall)
	}
	if _, err := c.DeleteCollection(ctx, "default"); err == nil {
		t.Fatal("expected deleting default collection to fail")
	}
	if del, err := c.DeleteCollection(ctx, "docs_go"); err != nil || del["deleted"] != true {
		t.Fatalf("DeleteCollection failed: %#v %v", del, err)
	}
}
