import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "python"))

from an5_adapter import An5Adapter
from base import set_adapter_metadata
from base.vector_providers import (
    ChromaVectorClient,
    MilvusVectorClient,
    NBaseVectorClient,
    PineconeVectorClient,
    QdrantVectorClient,
    VectorProviderError,
    WeaviateVectorClient,
    create_vector_store,
    detect_vector_provider,
    hash_nbase_id,
    is_vector_connection_string,
    resolve_nbase_hit,
    to_nbase_id,
)


def make_requester(routes):
    calls = []

    def requester(method, url, headers, body, timeout_s):
        path = "/" + url.split("://", 1)[1].split("/", 1)[1] if "://" in url else url
        key = f"{method} {path}"
        calls.append({"key": key, "headers": headers, "body": body})
        if key not in routes:
            raise VectorProviderError("test", f"no route for {key}", status=404)
        return routes[key]

    return requester, calls


class TestPythonVectorProviders(unittest.TestCase):
    def test_detect_and_factory(self):
        for scheme, expected in [
            ("nbase://localhost:1307", "nbase"),
            ("qdrant://localhost:6333/docs?apiKey=qk", "qdrant"),
            ("chroma://localhost:8000/docs?tenant=t1&database=d1", "chroma"),
            ("pinecone://idx.pinecone.io/ns1?apiKey=pk", "pinecone"),
            ("weaviate://localhost:8080/Article?apiKey=wk", "weaviate"),
            ("milvus://localhost:19530/docs?dbName=mydb", "milvus"),
        ]:
            self.assertEqual(detect_vector_provider(scheme), expected)
            self.assertTrue(is_vector_connection_string(scheme))
            store = create_vector_store(scheme)
            self.assertEqual(store.provider, expected)

        self.assertIsNone(detect_vector_provider("postgres://localhost:5432/db"))
        self.assertFalse(is_vector_connection_string("sqlite:///:memory:"))

    def test_qdrant_client(self):
        req, calls = make_requester({
            "GET /healthz": {"status": "ok"},
            "PUT /collections/my%20docs/points?wait=true": {"status": "ok"},
            "POST /collections/my%20docs/points/search": {
                "result": [{"id": "Doc:1", "score": 0.9, "payload": {"an5Id": "1", "an5Model": "Doc"}}]
            },
            "POST /collections/my%20docs/points/delete?wait=true": {"status": "ok"},
        })
        c = create_vector_store("qdrant://localhost:6333/my%20docs?apiKey=qk", requester=req)
        self.assertEqual(c.collection, "my docs")
        self.assertTrue(c.health()["ok"])
        self.assertEqual(c.upsert([{"id": "Doc:1", "vector": [1.0, 0.0], "metadata": {"an5Id": "1"}}])["count"], 1)
        self.assertEqual(calls[1]["headers"]["api-key"], "qk")
        hits = c.search([1.0, 0.0], k=5)
        self.assertEqual(len(hits), 1)
        self.assertAlmostEqual(hits[0]["distance"], 0.1)
        self.assertEqual(hits[0]["metadata"]["an5Id"], "1")
        self.assertEqual(c.delete(["Doc:1"])["deleted"], 1)

    def test_chroma_client(self):
        req, calls = make_requester({
            "GET /api/v2/heartbeat": {"nanosecond heartbeat": 1},
            "GET /api/v2/tenants/t%201/databases/d%201/collections/my%20docs": {"id": "cid-1"},
            "POST /api/v2/tenants/t%201/databases/d%201/collections/cid-1/upsert": {},
            "POST /api/v2/tenants/t%201/databases/d%201/collections/cid-1/query": {
                "ids": [["Doc:1"]],
                "distances": [[0.2]],
                "metadatas": [[{"an5Id": "1"}]],
            },
            "POST /api/v2/tenants/t%201/databases/d%201/collections/cid-1/delete": {},
        })
        c = create_vector_store("chroma://localhost:8000/my%20docs?tenant=t%201&database=d%201&token=chk", requester=req)
        self.assertTrue(c.health()["ok"])
        self.assertEqual(c.upsert([{"id": "Doc:1", "vector": [1.0, 0.0], "metadata": {"tag": "alpha"}}])["count"], 1)
        self.assertEqual(calls[0]["headers"]["Authorization"], "Bearer chk")
        hits = c.search([1.0, 0.0])
        self.assertEqual(hits[0]["distance"], 0.2)
        self.assertEqual(hits[0]["metadata"]["an5Id"], "1")
        self.assertEqual(c.delete(["Doc:1"])["deleted"], 1)

    def test_pinecone_weaviate_milvus_nbase(self):
        req_p, calls_p = make_requester({
            "POST /describe_index_stats": {"totalVectorCount": 1},
            "POST /vectors/upsert": {"upsertedCount": 1},
            "POST /query": {"matches": [{"id": "Doc:1", "score": 0.8, "metadata": {"an5Id": "1"}}]},
            "POST /vectors/delete": {},
        })
        p = create_vector_store("pinecone://idx.pinecone.io/ns1?apiKey=pk", requester=req_p)
        self.assertTrue(p.health()["ok"])
        self.assertEqual(p.upsert([{"id": "Doc:1", "vector": [1.0, 0.0], "metadata": {"an5Id": "1"}}])["count"], 1)
        self.assertEqual(calls_p[1]["headers"]["api-key"], "pk")
        self.assertEqual(calls_p[1]["body"]["namespace"], "ns1")
        p_hits = p.search([1.0, 0.0])
        self.assertAlmostEqual(p_hits[0]["distance"], 0.2)
        self.assertEqual(p_hits[0]["metadata"]["an5Id"], "1")
        self.assertEqual(p.delete(["Doc:1"])["deleted"], 1)
        self.assertEqual(calls_p[3]["body"]["namespace"], "ns1")

        req_w, calls_w = make_requester({
            "GET /v1/.well-known/ready": {},
            "POST /v1/batch/objects": [],
            "POST /v1/graphql": {"data": {"Get": {"My Class": [{"an5Id": "1", "_additional": {"id": "u1", "distance": 0.05}}]}}},
            "DELETE /v1/objects/My%20Class/u1": {},
        })
        w = create_vector_store("weaviate://localhost:8080/My%20Class?token=wk", requester=req_w)
        self.assertTrue(w.health()["ok"])
        self.assertEqual(w.upsert([{"id": "u1", "vector": [1.0, 0.0], "metadata": {"an5Id": "1"}}])["count"], 1)
        self.assertEqual(calls_w[0]["headers"]["Authorization"], "Bearer wk")
        w_hits = w.search([1.0, 0.0])
        self.assertEqual(w_hits[0]["distance"], 0.05)
        self.assertEqual(w_hits[0]["metadata"]["an5Id"], "1")
        self.assertEqual(w.delete(["u1"])["deleted"], 1)

        req_m, calls_m = make_requester({
            "POST /v2/vectordb/collections/list": {"code": 0, "data": ["docs"]},
            "POST /v2/vectordb/entities/upsert": {"code": 0, "data": {"upsertCount": 1}},
            "POST /v2/vectordb/entities/search": {"code": 0, "data": [{"id": "Doc:1", "distance": 0.11, "an5Id": "1"}]},
            "POST /v2/vectordb/entities/delete": {"code": 0},
        })
        m = create_vector_store("milvus://localhost:19530/docs?apiKey=mvk&dbName=", requester=req_m)
        self.assertTrue(m.health()["ok"])
        self.assertEqual(
            m.upsert([{"id": "Doc:1", "vector": [1.0, 0.0], "metadata": {"id": "ignored", "vector": [9.0, 9.0], "tag": "alpha"}}])["count"],
            1,
        )
        m_upsert = calls_m[1]["body"]
        self.assertEqual(calls_m[0]["headers"]["Authorization"], "Bearer mvk")
        self.assertNotIn("dbName", m_upsert)
        self.assertEqual(m_upsert["data"][0]["id"], "Doc:1")
        self.assertEqual(m_upsert["data"][0]["vector"], [1.0, 0.0])
        self.assertEqual(m_upsert["data"][0]["tag"], "alpha")
        m_hits = m.search([1.0, 0.0])
        self.assertEqual(m_hits[0]["distance"], 0.11)
        self.assertEqual(m_hits[0]["metadata"]["an5Id"], "1")
        self.assertEqual(m.delete([r'doc\1"a', 42])["deleted"], 2)
        self.assertEqual(calls_m[3]["body"]["filter"], r'id in ["doc\\1\"a", 42]')

        wire_id = to_nbase_id("Doc:1")
        req_n, calls_n = make_requester({
            "GET /health": {"status": "ok"},
            "POST /api/vectors": {"added": 1},
            "POST /api/search": {
                "results": [{
                    "id": int(wire_id),
                    "distance": 0.12,
                    "metadata": {"an5Id": "1", "an5Model": "Doc"},
                }],
            },
            f"DELETE /api/vectors/{wire_id}": {"deleted": True},
        })
        n = create_vector_store("nbase://localhost:1307?apiKey=nbk&method=clustered", requester=req_n)
        self.assertTrue(n.health()["ok"])
        self.assertEqual(calls_n[0]["headers"]["Authorization"], "Bearer nbk")
        self.assertEqual(n.upsert([{"id": "Doc:1", "vector": [1.0, 0.0], "metadata": {"an5Id": "1", "an5Model": "Doc"}}])["count"], 1)
        # nbase wants a vectors array of uint64 ids, not a bare array or Model:id.
        add = next(c for c in calls_n if c["key"] == "POST /api/vectors")
        self.assertIsInstance(add["body"]["vectors"], list)
        self.assertEqual(add["body"]["vectors"][0]["id"], wire_id)
        hits = n.search([1.0, 0.0])
        self.assertEqual(hits[0]["distance"], 0.12)
        self.assertEqual(hits[0]["id"], "Doc:1")
        search = next(c for c in calls_n if c["key"] == "POST /api/search")
        self.assertEqual(search["body"]["query"], [1.0, 0.0])
        self.assertEqual(search["body"]["metric"], "cosine")
        self.assertEqual(search["body"]["mode"], "auto")
        self.assertNotIn("distanceMetric", search["body"])
        self.assertEqual(n.delete([])["deleted"], 0)
        self.assertEqual(n.delete(["Doc:1"])["deleted"], 1)
        self.assertEqual(calls_n[-1]["key"], f"DELETE /api/vectors/{wire_id}")

    def test_null_search_payloads_return_empty_lists(self):
        self.assertEqual(QdrantVectorClient("http://localhost:6333", requester=lambda *_: {"result": None}).search([1.0, 0.0]), [])
        self.assertEqual(PineconeVectorClient("https://idx.pinecone.io", requester=lambda *_: {"matches": None}).search([1.0, 0.0]), [])
        self.assertEqual(WeaviateVectorClient("http://localhost:8080", requester=lambda *_: {"data": {"Get": None}}).search([1.0, 0.0]), [])
        self.assertEqual(MilvusVectorClient("http://localhost:19530", requester=lambda *_: {"code": 0, "data": None}).search([1.0, 0.0]), [])
        self.assertEqual(NBaseVectorClient("http://localhost:1307", requester=lambda *_: {"results": None}).search([1.0, 0.0]), [])

    def test_nbase_uint64_id_mapping(self):
        wire = to_nbase_id("Doc:1")
        self.assertRegex(wire, r"^\d+$")
        self.assertLessEqual(int(wire), 0x7FFFFFFFFFFFFFFF)
        self.assertEqual(to_nbase_id("Doc:1"), str(hash_nbase_id("Doc:1")))
        self.assertNotEqual(to_nbase_id("Doc:1"), to_nbase_id("Post:1"))
        self.assertEqual(to_nbase_id("42"), "42")
        self.assertEqual(to_nbase_id(42), "42")
        self.assertEqual(
            resolve_nbase_hit({"id": int(wire), "metadata": {"an5Id": "1", "an5Model": "Doc"}}),
            ("1", "Doc"),
        )
        self.assertIsNone(resolve_nbase_hit({"id": 42}))

    def test_nbase_unhealthy_server_keeps_its_reason(self):
        def unhealthy(method, url, headers, body, timeout_s):
            raise VectorProviderError("nbase", "HTTP 503", status=503, body={"error": "index unavailable"})
        n = NBaseVectorClient("http://localhost:1307", requester=unhealthy)
        result = n.health()
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"], "index unavailable")

    def test_nbase_collection_scoping_and_text_forwarding(self):
        wire_id = to_nbase_id("Doc:2")
        req_sc, calls_sc = make_requester({
            "GET /health": {"status": "ok"},
            "POST /api/collections/docs_v2/vectors": {"added": 1},
            "POST /api/collections/docs_v2/search": {
                "results": [
                    {"id": int(wire_id), "distance": 0.05, "metadata": {"an5Id": "2", "an5Model": "Doc"}, "text": "hello"}
                ]
            },
            f"DELETE /api/collections/docs_v2/vectors/{wire_id}": {"deleted": True},
        })
        scoped = create_vector_store("nbase://localhost:1307?collection=docs_v2&apiKey=k", requester=req_sc)
        self.assertTrue(scoped.health()["ok"])
        self.assertEqual(scoped.upsert([{"id": "Doc:2", "vector": [1.0, 0.0], "text": "hello"}])["count"], 1)
        self.assertEqual(calls_sc[1]["key"], "POST /api/collections/docs_v2/vectors")
        self.assertEqual(calls_sc[1]["body"]["vectors"][0]["text"], "hello")
        hits = scoped.search([1.0, 0.0])
        self.assertEqual(calls_sc[2]["key"], "POST /api/collections/docs_v2/search")
        self.assertEqual(hits[0]["text"], "hello")
        self.assertEqual(scoped.delete(["Doc:2"])["deleted"], 1)
        self.assertEqual(calls_sc[3]["key"], f"DELETE /api/collections/docs_v2/vectors/{wire_id}")
        with self.assertRaises(ValueError):
            create_vector_store("nbase://localhost:1307?collection=bad/name")

    def test_adapter_connection_string_providers(self):
        for uri, expected in [
            ("nbase://localhost:1307", "nbase"),
            ("qdrant://localhost:6333/docs", "qdrant"),
            ("chroma://localhost:8000?collection=docs", "chroma"),
            ("pinecone:https://idx.svc.region.pinecone.io?apiKey=k", "pinecone"),
            ("weaviate://localhost:8080?className=Doc", "weaviate"),
            ("milvus://localhost:19530?collection=docs", "milvus"),
        ]:
            db = An5Adapter(uri)
            self.assertTrue(db.vector_store_only)
            self.assertEqual(db.vector_store().provider, expected)

    def test_nbase_collections_text_and_hybrid_search(self):
        wire_id = to_nbase_id("Doc:9")
        created = {"value": False}

        def nbase_req(method, url, headers, body, timeout_s):
            path = "/" + url.split("://", 1)[1].split("/", 1)[1] if "://" in url else url
            if method == "GET" and path == "/api/collections":
                return {"collections": [{"name": "docs_v2", "dim": 3, "metric": "cosine"}]}
            if method == "GET" and path == "/api/collections/docs_v2":
                if not created["value"]:
                    raise VectorProviderError("nbase", "HTTP 404", status=404)
                return {"name": "docs_v2", "dim": 3, "metric": "cosine"}
            if method == "POST" and path == "/api/collections":
                created["value"] = True
                return {"name": body["name"], "dim": body["dim"], "metric": body["metric"]}
            if method == "DELETE" and path == "/api/collections/docs_v2":
                created["value"] = False
                return {"deleted": True}
            if method == "POST" and path == "/api/collections/docs_v2/search/text":
                return {"results": [{"id": int(wire_id), "distance": 0.11, "metadata": {"an5Id": "9", "an5Model": "Doc"}, "text": "bm25"}]}
            if method == "POST" and path == "/api/collections/docs_v2/search/hybrid":
                return {"results": [{"id": int(wire_id), "distance": 0.04, "metadata": {"an5Id": "9", "an5Model": "Doc"}, "text": "hybrid"}]}
            raise VectorProviderError("nbase", f"unexpected {method} {path}", status=404)

        client = NBaseVectorClient("http://localhost:1307", requester=nbase_req)
        self.assertFalse(client.collection_exists("docs_v2"))
        ensured = client.ensure_collection("docs_v2", 3, metric="cosine", cache_size=64)
        self.assertEqual(ensured["name"], "docs_v2")
        self.assertTrue(client.collection_exists("docs_v2"))
        self.assertEqual(client.list_collections()["collections"][0]["name"], "docs_v2")
        text_hits = client.search_text("hello", k=2, collection="docs_v2", rerank=True, include_text=True)
        self.assertEqual(text_hits[0]["id"], "Doc:9")
        self.assertEqual(text_hits[0]["text"], "bm25")
        hyb_hits = client.search_hybrid([1.0, 0.0, 0.0], "hello", k=2, alpha=0.6, rrf_k=60, collection="docs_v2")
        self.assertEqual(hyb_hits[0]["id"], "Doc:9")
        with self.assertRaises(ValueError):
            client.delete_collection("default")
        self.assertEqual(client.delete_collection("docs_v2")["deleted"], True)

    def test_table_client_text_and_hybrid_vector_search(self):
        from an5_adapter import An5Adapter
        from base.metadata import set_adapter_metadata

        set_adapter_metadata(
            {
                "modelToTable": {"Document": "documents"},
                "modelFields": {
                    "Document": [
                        {"name": "id", "type": "string", "sql": "TEXT", "isId": True},
                        {"name": "title", "type": "string", "sql": "TEXT"},
                        {"name": "embedding", "type": "vector", "sql": "TEXT"},
                    ]
                },
            }
        )
        db = None
        try:
            db = An5Adapter(":memory:")
            db.execute("CREATE TABLE documents (id TEXT PRIMARY KEY, title TEXT, embedding TEXT)")
            db.execute("INSERT INTO documents VALUES ('d1', 'Neural search', '[1.0, 0.0, 0.0]')")
            db.execute("INSERT INTO documents VALUES ('d2', 'BM25 ranking', '[0.0, 1.0, 0.0]')")
            calls = []

            def req(method, url, headers, body, timeout_s):
                path = "/" + url.split("://", 1)[1].split("/", 1)[1] if "://" in url else url
                calls.append({"method": method, "path": path, "body": body})
                if path == "/api/collections/docs_tc/vectors":
                    return {"added": len(body["vectors"])}
                if path == "/api/collections/docs_tc/search/text":
                    return {"results": [{"id": 2, "distance": 0.12, "metadata": {"an5Id": "d2", "an5Model": "Document"}}]}
                if path == "/api/collections/docs_tc/search/hybrid":
                    return {"results": [{"id": 1, "distance": 0.03, "metadata": {"an5Id": "d1", "an5Model": "Document"}}, {"id": 2, "distance": 0.08, "metadata": {"an5Id": "d2", "an5Model": "Document"}}]}
                raise VectorProviderError("nbase", f"unexpected {path}", status=404)

            store = create_vector_store("nbase://localhost:1307?collection=docs_tc", requester=req)
            db.set_vector_store(store)
            docs = db.table("Document")
            res = docs.index_vectors(vector_field="embedding", text_field="title", collection="docs_tc")
            self.assertEqual(res["indexed"], 2)
            self.assertEqual(calls[0]["body"]["vectors"][0]["text"], "Neural search")

            txt_hits = docs.vector_search(text="ranking", take=2, rerank=True, include_text=True, collection="docs_tc")
            self.assertEqual([r["id"] for r in txt_hits], ["d2"])
            self.assertEqual(calls[1]["path"], "/api/collections/docs_tc/search/text")

            hyb_hits = docs.vector_search(
                vector=[1.0, 0.0, 0.0],
                text="neural",
                take=2,
                alpha=0.7,
                rrf_k=60,
                rerank=True,
                include_text=True,
                collection="docs_tc",
            )
            self.assertEqual([r["id"] for r in hyb_hits], ["d1", "d2"])
            self.assertEqual(calls[2]["body"]["alpha"], 0.7)
            self.assertEqual(calls[2]["body"]["rrfK"], 60)

            qdrant = create_vector_store("qdrant://localhost:6333/docs_q", requester=lambda *a: {})
            db.set_vector_store(qdrant)
            with self.assertRaises(ValueError):
                docs.vector_search(vector=[1.0, 0.0, 0.0], text="neural")
        finally:
            if db is not None:
                db.close()
            set_adapter_metadata({})

    def test_list_vector_collections_across_all_providers(self):
        q = create_vector_store("qdrant://localhost:6333/fallback_q", requester=lambda m, u, h, b, t: {"result": {"collections": [{"name": "q1"}, {"name": "q2"}]}})
        self.assertEqual(q.list_vector_collections(), ["q1", "q2"])
        q_empty = create_vector_store("qdrant://localhost:6333/fallback_q", requester=lambda *a: {"result": {"collections": []}})
        db_q = An5Adapter(":memory:")
        self.assertEqual(db_q.list_vector_collections(), [])
        db_q.set_vector_store(q_empty)
        self.assertEqual(db_q.list_vector_collections(), ["fallback_q"])
        db_q.close()

        c = create_vector_store("chroma://localhost:8000/c_def", requester=lambda *a: [{"name": "c1"}, {"name": "c2"}])
        self.assertEqual(c.list_vector_collections(), ["c1", "c2"])

        p = create_vector_store("pinecone:https://idx.pinecone.io?namespace=ns1", requester=lambda *a: {"namespaces": {"": {"vectorCount": 1}, "ns1": {"vectorCount": 2}, "ns2": {"vectorCount": 3}}})
        self.assertEqual(p.list_vector_collections(), ["ns1", "ns2"])

        w = create_vector_store("weaviate://localhost:8080/Article", requester=lambda *a: {"classes": [{"class": "Article"}, {"class": "Chunk"}]})
        self.assertEqual(w.list_vector_collections(), ["Article", "Chunk"])

        m = create_vector_store("milvus://localhost:19530/m_def", requester=lambda *a: {"code": 0, "data": ["m1", {"collectionName": "m2"}]})
        self.assertEqual(m.list_vector_collections(), ["m1", "m2"])

        nb = create_vector_store("nbase://localhost:1307?collection=nb_def", requester=lambda *a: {"collections": [{"name": "docs"}, {"name": "kb"}]})
        self.assertEqual(nb.list_vector_collections(), ["docs", "kb"])


if __name__ == "__main__":
    unittest.main()
