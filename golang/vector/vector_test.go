package vector

import (
	"bytes"
	"context"
	"io"
	"math"
	"net/http"
	"strings"
	"testing"
)

type roundTripFunc func(req *http.Request) (*http.Response, error)

func (f roundTripFunc) Do(req *http.Request) (*http.Response, error) {
	return f(req)
}

type recordedReq struct {
	Key     string
	Headers http.Header
	Body    string
}

type stubRecorder struct {
	Reqs []recordedReq
}

func stubHTTP(routes map[string]string) (HTTPDoer, *stubRecorder) {
	rec := &stubRecorder{}
	doer := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		key := req.Method + " " + req.URL.RequestURI()
		var bodyBytes []byte
		if req.Body != nil {
			bodyBytes, _ = io.ReadAll(req.Body)
		}
		rec.Reqs = append(rec.Reqs, recordedReq{
			Key:     key,
			Headers: req.Header.Clone(),
			Body:    string(bodyBytes),
		})
		body, ok := routes[key]
		if !ok {
			return &http.Response{
				StatusCode: 404,
				Body:       io.NopCloser(bytes.NewBufferString(`{"error":"not found"}`)),
			}, nil
		}
		return &http.Response{
			StatusCode: 200,
			Body:       io.NopCloser(bytes.NewBufferString(body)),
		}, nil
	})
	return doer, rec
}

func TestDetectAndCreateVectorStore(t *testing.T) {
	cases := map[string]string{
		"nbase://localhost:1307?apiKey=nk":             "nbase",
		"qdrant://localhost:6333/docs?token=qt":        "qdrant",
		"chroma://localhost:8000/docs?apiKey=ck":       "chroma",
		"pinecone://idx.pinecone.io/ns1?token=pt":      "pinecone",
		"weaviate://localhost:8080/Article?apiKey=wk":  "weaviate",
		"milvus://localhost:19530/docs?apiKey=mk":      "milvus",
	}
	for conn, want := range cases {
		if got := DetectVectorProvider(conn); got != want {
			t.Fatalf("DetectVectorProvider(%q) = %q, want %q", conn, got, want)
		}
		store, err := CreateVectorStore(conn)
		if err != nil {
			t.Fatalf("CreateVectorStore(%q) error: %v", conn, err)
		}
		if store.Provider() != want {
			t.Fatalf("store.Provider() = %q, want %q", store.Provider(), want)
		}
	}
	if store, err := CreateVectorStore("chroma://localhost:8000/docs?apiKey=secret-ch"); err != nil || store.(*ChromaClient).token != "secret-ch" {
		t.Fatalf("chroma should accept apiKey param fallback, got err=%v", err)
	}
	if store, err := CreateVectorStore("qdrant://localhost:6333/my%20docs?apiKey=&token=secret-q&collection="); err != nil || store.(*QdrantClient).Collection != "my docs" || store.(*QdrantClient).token != "secret-q" {
		t.Fatalf("qdrant should decode path segments and ignore blank query params, got store=%#v err=%v", store, err)
	}
	if store, err := CreateVectorStore("milvus://localhost:19530/docs?apiKey=secret-mv"); err != nil || store.(*MilvusClient).token != "secret-mv" {
		t.Fatalf("milvus should accept apiKey param fallback, got err=%v", err)
	}
	if store, err := CreateVectorStore("nbase://localhost:1307?apiKey=secret-nb"); err != nil || store.(*NBaseClient).token != "secret-nb" {
		t.Fatalf("nbase should accept apiKey param fallback, got err=%v", err)
	}
	if store, err := CreateVectorStore("weaviate://localhost:8080?collection=Docs"); err != nil || store.(*WeaviateClient).ClassName != "Docs" {
		t.Fatalf("weaviate should accept collection param fallback, got err=%v", err)
	}
	if IsVectorConnectionString("postgres://localhost:5432/db") {
		t.Fatal("postgres should not be detected as vector provider")
	}
}

func TestAllGoVectorClients(t *testing.T) {
	ctx := context.Background()
	meta := map[string]interface{}{"id": "ignored-id", "vector": []float64{9, 9}, "tag": "alpha", "an5Id": "1"}

	// 1. Qdrant
	qDoer, qRec := stubHTTP(map[string]string{
		"GET /healthz":                                   `{"status":"ok"}`,
		"PUT /collections/docs/points?wait=true":         `{"status":"ok"}`,
		"POST /collections/docs/points/search":           `{"result":[{"id":"Doc:1","score":0.75,"payload":{"an5Id":"1"}}]}`,
		"POST /collections/docs/points/delete?wait=true": `{"status":"ok"}`,
	})
	q := NewQdrantClient("http://localhost:6333", "docs", "qk", qDoer)
	if h, err := q.Health(ctx); err != nil || h["ok"] != true {
		t.Fatalf("qdrant health failed: %v %v", h, err)
	}
	if n, err := q.Upsert(ctx, []VectorRecord{{ID: "Doc:1", Vector: []float64{1, 0}, Metadata: meta}}, nil); err != nil || n != 1 {
		t.Fatalf("qdrant upsert failed: %d %v", n, err)
	}
	if hits, err := q.Search(ctx, []float64{1, 0}, nil); err != nil || len(hits) != 1 || math.Abs(hits[0].Distance-0.25) > 1e-6 {
		t.Fatalf("qdrant search failed: %v %v", hits, err)
	}
	if d, err := q.Delete(ctx, []string{"Doc:1"}, nil); err != nil || d != 1 {
		t.Fatalf("qdrant delete failed: %d %v", d, err)
	}
	if qRec.Reqs[0].Headers.Get("api-key") != "qk" {
		t.Fatalf("qdrant missing api-key header: %v", qRec.Reqs[0].Headers)
	}

	// 2. Chroma
	chDoer, chRec := stubHTTP(map[string]string{
		"GET /api/v2/heartbeat":                                                                  `{"nanosecond heartbeat":1}`,
		"GET /api/v2/tenants/default_tenant/databases/default_database/collections/docs":          `{"id":"cid-1"}`,
		"POST /api/v2/tenants/default_tenant/databases/default_database/collections/cid-1/upsert": `{}`,
		"POST /api/v2/tenants/default_tenant/databases/default_database/collections/cid-1/query":  `{"ids":[["Doc:1"]],"distances":[[0.2]],"metadatas":[[{"an5Id":"1"}]]}`,
		"POST /api/v2/tenants/default_tenant/databases/default_database/collections/cid-1/delete": `{}`,
	})
	ch := NewChromaClient("http://localhost:8000", "docs", "", "", "ctok", chDoer)
	if h, err := ch.Health(ctx); err != nil || h["ok"] != true {
		t.Fatalf("chroma health failed: %v %v", h, err)
	}
	if _, err := ch.Upsert(ctx, []VectorRecord{{ID: "Doc:1", Vector: []float64{1, 0}, Metadata: meta}}, nil); err != nil {
		t.Fatalf("chroma upsert failed: %v", err)
	}
	if hits, err := ch.Search(ctx, []float64{1, 0}, nil); err != nil || len(hits) != 1 || hits[0].Distance != 0.2 {
		t.Fatalf("chroma search failed: %v %v", hits, err)
	}
	if d, err := ch.Delete(ctx, []string{"Doc:1"}, nil); err != nil || d != 1 {
		t.Fatalf("chroma delete failed: %d %v", d, err)
	}
	if chRec.Reqs[0].Headers.Get("Authorization") != "Bearer ctok" {
		t.Fatalf("chroma missing Bearer token: %v", chRec.Reqs[0].Headers)
	}

	// 3. Pinecone
	pcDoer, pcRec := stubHTTP(map[string]string{
		"POST /describe_index_stats": `{"totalVectorCount":1}`,
		"POST /vectors/upsert":       `{"upsertedCount":1}`,
		"POST /query":                `{"matches":[{"id":"Doc:1","score":0.8,"metadata":{"an5Id":"1"}}]}`,
		"POST /vectors/delete":       `{}`,
	})
	pc := NewPineconeClient("https://idx.pinecone.io", "ns1", "pk", pcDoer)
	if h, err := pc.Health(ctx); err != nil || h["ok"] != true {
		t.Fatalf("pinecone health failed: %v %v", h, err)
	}
	if n, err := pc.Upsert(ctx, []VectorRecord{{ID: "Doc:1", Vector: []float64{1, 0}, Metadata: meta}}, nil); err != nil || n != 1 {
		t.Fatalf("pinecone upsert failed: %d %v", n, err)
	}
	if hits, err := pc.Search(ctx, []float64{1, 0}, nil); err != nil || len(hits) != 1 || math.Abs(hits[0].Distance-0.2) > 1e-6 {
		t.Fatalf("pinecone search failed: %v %v", hits, err)
	}
	if d, err := pc.Delete(ctx, []string{"Doc:1"}, nil); err != nil || d != 1 {
		t.Fatalf("pinecone delete failed: %d %v", d, err)
	}
	if pcRec.Reqs[0].Headers.Get("api-key") != "pk" {
		t.Fatalf("pinecone missing api-key header: %v", pcRec.Reqs[0].Headers)
	}

	// 4. Weaviate (including nil-safe _additional.id handling & GraphQL error rejection)
	wvDoer, wvRec := stubHTTP(map[string]string{
		"GET /v1/.well-known/ready":           `{}`,
		"POST /v1/batch/objects":              `[]`,
		"POST /v1/graphql":                    `{"data":{"Get":{"My Class":[{"an5Id":"1","_additional":{"id":"u1","distance":0.05}},{"an5Id":"2","_additional":{}}]}}}`,
		"DELETE /v1/objects/My%20Class/u1":    `{}`,
	})
	wv := NewWeaviateClient("http://localhost:8080", "My Class", "wk", wvDoer)
	if h, err := wv.Health(ctx); err != nil || h["ok"] != true {
		t.Fatalf("weaviate health failed: %v %v", h, err)
	}
	if n, err := wv.Upsert(ctx, []VectorRecord{{ID: "u1", Vector: []float64{1, 0}, Metadata: meta}}, nil); err != nil || n != 1 {
		t.Fatalf("weaviate upsert failed: %d %v", n, err)
	}
	if hits, err := wv.Search(ctx, []float64{1, 0}, nil); err != nil || len(hits) != 2 || hits[0].Distance != 0.05 || hits[1].ID != "" {
		t.Fatalf("weaviate search failed: %v %v", hits, err)
	}
	if d, err := wv.Delete(ctx, []string{"u1"}, nil); err != nil || d != 1 {
		t.Fatalf("weaviate delete failed: %d %v", d, err)
	}
	if wvRec.Reqs[0].Headers.Get("Authorization") != "Bearer wk" {
		t.Fatalf("weaviate missing Bearer token: %v", wvRec.Reqs[0].Headers)
	}
	wvErrDoer, _ := stubHTTP(map[string]string{
		"POST /v1/graphql": `{"errors":[{"message":"bad vector"}]}`,
	})
	wvErr := NewWeaviateClient("http://localhost:8080", "Article", "wk", wvErrDoer)
	if _, err := wvErr.Search(ctx, []float64{1, 0}, nil); err == nil || !strings.Contains(err.Error(), "bad vector") {
		t.Fatalf("weaviate should propagate GraphQL errors, got %v", err)
	}

	// 5. Milvus (including metadata merge preserving id/vector, dbName, Delete, & non-zero code validation)
	mvDoer, mvRec := stubHTTP(map[string]string{
		"POST /v2/vectordb/collections/list": `{"code":0,"data":["docs"]}`,
		"POST /v2/vectordb/entities/upsert":  `{"code":0}`,
		"POST /v2/vectordb/entities/search":  `{"code":0,"data":[{"id":"Doc:1","distance":0.11,"an5Id":"1"}]}`,
		"POST /v2/vectordb/entities/delete":  `{"code":0}`,
	})
	mv := NewMilvusClient("http://localhost:19530", "docs", "prod", "mtok", mvDoer)
	if h, err := mv.Health(ctx); err != nil || h["ok"] != true {
		t.Fatalf("milvus health failed: %v %v", h, err)
	}
	if n, err := mv.Upsert(ctx, []VectorRecord{{ID: "Doc:1", Vector: []float64{1, 0}, Metadata: meta}}, nil); err != nil || n != 1 {
		t.Fatalf("milvus upsert failed: %d %v", n, err)
	}
	if !strings.Contains(mvRec.Reqs[1].Body, `"id":"Doc:1"`) || strings.Contains(mvRec.Reqs[1].Body, `"ignored-id"`) || !strings.Contains(mvRec.Reqs[1].Body, `"vector":[1,0]`) || !strings.Contains(mvRec.Reqs[1].Body, `"dbName":"prod"`) {
		t.Fatalf("milvus upsert overwrote id/vector or dropped dbName/tag: %s", mvRec.Reqs[1].Body)
	}
	if hits, err := mv.Search(ctx, []float64{1, 0}, nil); err != nil || len(hits) != 1 || hits[0].Distance != 0.11 {
		t.Fatalf("milvus search failed: %v %v", hits, err)
	}
	if d, err := mv.Delete(ctx, []string{"Doc:1"}, nil); err != nil || d != 1 {
		t.Fatalf("milvus delete failed: %d %v", d, err)
	}
	if mvRec.Reqs[0].Headers.Get("Authorization") != "Bearer mtok" || !strings.Contains(mvRec.Reqs[3].Body, `"filter":"id in [\"Doc:1\"]"`) {
		t.Fatalf("milvus delete or auth header unexpected: req=%v", mvRec.Reqs)
	}
	mvErrDoer, _ := stubHTTP(map[string]string{
		"POST /v2/vectordb/collections/list": `{"code":100,"message":"missing collection"}`,
		"POST /v2/vectordb/entities/search":  `{"code":100,"message":"missing collection"}`,
	})
	mvErr := NewMilvusClient("http://localhost:19530", "docs", "", "", mvErrDoer)
	if h, err := mvErr.Health(ctx); err == nil || h["ok"] != false {
		t.Fatalf("milvus non-zero code health should fail, got %v %v", h, err)
	}
	if _, err := mvErr.Search(ctx, []float64{1, 0}, nil); err == nil || !strings.Contains(err.Error(), "code 100") {
		t.Fatalf("milvus non-zero code search should return error, got %v", err)
	}

	// 6. NBase scoped collection routing (?collection=docs_v2) & validation
	nbWire := toNBaseID("Doc:2")
	nbDoer, nbRec := stubHTTP(map[string]string{
		"GET /health":                                      `{"status":"ok"}`,
		"POST /api/collections/docs_v2/vectors":            `{"added":1}`,
		"POST /api/collections/docs_v2/search":             `{"results":[{"id":1,"distance":0.05,"metadata":{"an5Id":"2","an5Model":"Doc"}}]}`,
		"DELETE /api/collections/docs_v2/vectors/" + nbWire: `{}`,
	})
	nbScoped := NewNBaseClient("http://localhost:1307", "nb-tok", nbDoer)
	nbScoped.Collection = "docs_v2"
	if h, err := nbScoped.Health(ctx); err != nil || h["ok"] != true {
		t.Fatalf("nbase scoped health failed: %v %v", h, err)
	}
	if n, err := nbScoped.Upsert(ctx, []VectorRecord{{ID: "Doc:2", Vector: []float64{1, 0}}}, nil); err != nil || n != 1 {
		t.Fatalf("nbase scoped upsert failed: %d %v", n, err)
	}
	if hits, err := nbScoped.Search(ctx, []float64{1, 0}, nil); err != nil || len(hits) != 1 || hits[0].ID != "Doc:2" {
		t.Fatalf("nbase scoped search failed: %v %v", hits, err)
	}
	if d, err := nbScoped.Delete(ctx, []string{"Doc:2"}, nil); err != nil || d != 1 {
		t.Fatalf("nbase scoped delete failed: %d %v", d, err)
	}
	if nbRec.Reqs[0].Key != "GET /health" || nbRec.Reqs[1].Key != "POST /api/collections/docs_v2/vectors" || nbRec.Reqs[2].Key != "POST /api/collections/docs_v2/search" {
		t.Fatalf("nbase scoped paths unexpected: %+v", nbRec.Reqs)
	}
	if store, err := CreateVectorStore("nbase://localhost:1307?collection=docs_v2"); err != nil || store.(*NBaseClient).Collection != "docs_v2" {
		t.Fatalf("CreateVectorStore nbase collection unexpected: %+v %v", store, err)
	}
	nbScoped.Collection = "bad/name"
	if _, err := nbScoped.Search(ctx, []float64{1, 0}, nil); err == nil || !strings.Contains(err.Error(), "collection name") {
		t.Fatalf("expected invalid nbase collection name error, got %v", err)
	}
}

func TestListVectorCollectionsAcrossProviders(t *testing.T) {
	ctx := context.Background()

	qdDoer, _ := stubHTTP(map[string]string{
		"GET /collections": `{"result":{"collections":[{"name":"q1"},{"name":"q2"}]}}`,
	})
	qd := NewQdrantClient("http://localhost:6333", "fallback_q", "", qdDoer)
	if cols, err := qd.ListVectorCollections(ctx); err != nil || len(cols) != 2 || cols[0] != "q1" || cols[1] != "q2" {
		t.Fatalf("qdrant ListVectorCollections failed: %#v %v", cols, err)
	}

	chDoer, _ := stubHTTP(map[string]string{
		"GET /api/v2/tenants/default_tenant/databases/default_database/collections": `[{"name":"c1"},{"name":"c2"}]`,
	})
	ch := NewChromaClient("http://localhost:8000", "fallback_c", "", "", "", chDoer)
	if cols, err := ch.ListVectorCollections(ctx); err != nil || len(cols) != 2 || cols[0] != "c1" || cols[1] != "c2" {
		t.Fatalf("chroma ListVectorCollections failed: %#v %v", cols, err)
	}

	pcDoer, _ := stubHTTP(map[string]string{
		"POST /describe_index_stats": `{"namespaces":{"":{"vectorCount":1},"ns1":{"vectorCount":2},"ns2":{"vectorCount":3}}}`,
	})
	pc := NewPineconeClient("https://idx.pinecone.io", "ns1", "k", pcDoer)
	if cols, err := pc.ListVectorCollections(ctx); err != nil || len(cols) != 2 {
		t.Fatalf("pinecone ListVectorCollections failed: %#v %v", cols, err)
	}

	wvDoer, _ := stubHTTP(map[string]string{
		"GET /v1/schema": `{"classes":[{"class":"Article"},{"class":"Chunk"}]}`,
	})
	wv := NewWeaviateClient("http://localhost:8080", "Article", "", wvDoer)
	if cols, err := wv.ListVectorCollections(ctx); err != nil || len(cols) != 2 || cols[0] != "Article" || cols[1] != "Chunk" {
		t.Fatalf("weaviate ListVectorCollections failed: %#v %v", cols, err)
	}

	mvDoer, _ := stubHTTP(map[string]string{
		"POST /v2/vectordb/collections/list": `{"code":0,"data":["m1",{"collectionName":"m2"}]}`,
	})
	mv := NewMilvusClient("http://localhost:19530", "docs", "", "", mvDoer)
	if cols, err := mv.ListVectorCollections(ctx); err != nil || len(cols) != 2 || cols[0] != "m1" || cols[1] != "m2" {
		t.Fatalf("milvus ListVectorCollections failed: %#v %v", cols, err)
	}

	nbDoer, _ := stubHTTP(map[string]string{
		"GET /api/collections": `{"collections":[{"name":"nb1"},{"name":"nb2"}]}`,
	})
	nb := NewNBaseClient("http://localhost:1307", "", nbDoer)
	if cols, err := nb.ListVectorCollections(ctx); err != nil || len(cols) != 2 || cols[0] != "nb1" || cols[1] != "nb2" {
		t.Fatalf("nbase ListVectorCollections failed: %#v %v", cols, err)
	}
}
