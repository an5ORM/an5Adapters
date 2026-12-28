/**
 * Tests for the unified vector database providers:
 * Qdrant, Chroma, Pinecone, Weaviate, Milvus, and NBase.
 *
 * Uses a stub fetch implementation so the suite runs completely offline.
 */
const assert = require('assert');
const path = require('path');

const root = path.resolve(__dirname, '..');
const {
  VectorProviderError,
  QdrantVectorClient,
  parseQdrantConnectionString,
  isQdrantConnectionString,
  ChromaVectorClient,
  parseChromaConnectionString,
  isChromaConnectionString,
  PineconeVectorClient,
  parsePineconeConnectionString,
  isPineconeConnectionString,
  WeaviateVectorClient,
  parseWeaviateConnectionString,
  isWeaviateConnectionString,
  MilvusVectorClient,
  parseMilvusConnectionString,
  isMilvusConnectionString,
  detectVectorProvider,
  isVectorConnectionString,
  createVectorStore,
} = require(path.join(root, 'dist', 'vector', 'index.js'));
const { createAn5Adapter, setAdapterMetadata } = require(path.join(root, 'dist', 'index.js'));

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.log(`  ✗ ${name}`);
    console.log(`    ${err.stack || err.message}`);
  }
}

async function atest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.log(`  ✗ ${name}`);
    console.log(`    ${err.message}`);
  }
}

function stubFetch(routes) {
  const calls = [];
  const impl = async (url, init) => {
    const method = (init?.method || 'GET').toUpperCase();
    const cleanUrl = String(url).replace(/^https?:\/\/[^/]+/, '');
    const key = `${method} ${cleanUrl}`;
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ key, headers: init?.headers || {}, body });
    const handler = routes[key];
    if (!handler) {
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: `no route for ${key}` }) };
    }
    const result = typeof handler === 'function' ? handler(calls[calls.length - 1]) : handler;
    return {
      ok: result.status === undefined || result.status < 400,
      status: result.status ?? 200,
      text: async () => JSON.stringify(result.body ?? {}),
    };
  };
  return { impl, calls };
}

console.log('\nConnection string parsing & detection:');

test('detects all 6 vector providers', () => {
  assert.strictEqual(detectVectorProvider('nbase://localhost:1307'), 'nbase');
  assert.strictEqual(detectVectorProvider('qdrant://localhost:6333'), 'qdrant');
  assert.strictEqual(detectVectorProvider('chroma://localhost:8000'), 'chroma');
  assert.strictEqual(detectVectorProvider('pinecone://my-index.svc.pinecone.io'), 'pinecone');
  assert.strictEqual(detectVectorProvider('weaviate://localhost:8080'), 'weaviate');
  assert.strictEqual(detectVectorProvider('milvus://localhost:19530'), 'milvus');
  assert.strictEqual(detectVectorProvider('postgres://localhost:5432/db'), null);
  assert.strictEqual(isVectorConnectionString('qdrant://localhost:6333'), true);
  assert.strictEqual(isVectorConnectionString('sqlite:///:memory:'), false);
});

test('parses qdrant:// with collection and apiKey', () => {
  assert.strictEqual(isQdrantConnectionString('qdrant://localhost:6333'), true);
  const cfg = parseQdrantConnectionString('qdrant://qdrant.internal:6333/docs?apiKey=qk_123&timeoutMs=2500');
  assert.strictEqual(cfg.url, 'http://qdrant.internal:6333');
  assert.strictEqual(cfg.collection, 'docs');
  assert.strictEqual(cfg.apiKey, 'qk_123');
  assert.strictEqual(cfg.timeoutMs, 2500);
});

test('parses chroma:// with tenant, database, collection', () => {
  assert.strictEqual(isChromaConnectionString('chroma://localhost:8000'), true);
  const cfg = parseChromaConnectionString('chroma://chroma.local:8000/articles?tenant=t1&database=d1&token=ctok');
  assert.strictEqual(cfg.url, 'http://chroma.local:8000');
  assert.strictEqual(cfg.collection, 'articles');
  assert.strictEqual(cfg.tenant, 't1');
  assert.strictEqual(cfg.database, 'd1');
  assert.strictEqual(cfg.token, 'ctok');
});

test('parses pinecone:// defaulting to https and namespace', () => {
  assert.strictEqual(isPineconeConnectionString('pinecone://idx.svc.pinecone.io'), true);
  const cfg = parsePineconeConnectionString('pinecone://idx-123.svc.us-east1.pinecone.io/prod?apiKey=pc_key');
  assert.strictEqual(cfg.url, 'https://idx-123.svc.us-east1.pinecone.io');
  assert.strictEqual(cfg.namespace, 'prod');
  assert.strictEqual(cfg.apiKey, 'pc_key');
});

test('parses weaviate:// with className', () => {
  assert.strictEqual(isWeaviateConnectionString('weaviate://localhost:8080'), true);
  const cfg = parseWeaviateConnectionString('weaviate://weaviate.local:8080/Article?apiKey=w_key');
  assert.strictEqual(cfg.url, 'http://weaviate.local:8080');
  assert.strictEqual(cfg.className, 'Article');
  assert.strictEqual(cfg.apiKey, 'w_key');
});

test('parses milvus:// with collection and dbName', () => {
  assert.strictEqual(isMilvusConnectionString('milvus://localhost:19530'), true);
  const cfg = parseMilvusConnectionString('milvus://milvus.local:19530/docs?dbName=mydb&token=m_tok');
  assert.strictEqual(cfg.url, 'http://milvus.local:19530');
  assert.strictEqual(cfg.collection, 'docs');
  assert.strictEqual(cfg.dbName, 'mydb');
  assert.strictEqual(cfg.token, 'm_tok');
});

test('decodes URL path segments and filters blank query params across all providers', () => {
  const q = parseQdrantConnectionString('qdrant://qdrant.internal:6333/my%20docs?collection=&apiKey=&token=q_tok&timeoutMs=abc');
  assert.strictEqual(q.collection, 'my docs');
  assert.strictEqual(q.apiKey, 'q_tok');
  assert.strictEqual(q.timeoutMs, undefined);

  const c = parseChromaConnectionString('chroma://chroma.local:8000/my%20articles?tenant=&database=&token=&apiKey=c_key');
  assert.strictEqual(c.collection, 'my articles');
  assert.strictEqual(c.tenant, undefined);
  assert.strictEqual(c.database, undefined);
  assert.strictEqual(c.token, 'c_key');

  const p = parsePineconeConnectionString('pinecone://idx.svc.pinecone.io/my%20ns?namespace=&apiKey=&token=p_tok');
  assert.strictEqual(p.namespace, 'my ns');
  assert.strictEqual(p.apiKey, 'p_tok');

  const w = parseWeaviateConnectionString('weaviate://weaviate.local:8080/My%20Class?collection=&apiKey=&token=w_tok');
  assert.strictEqual(w.className, 'My Class');
  assert.strictEqual(w.apiKey, 'w_tok');

  const m = parseMilvusConnectionString('milvus://milvus.local:19530/my%20col?dbName=&token=&apiKey=m_key');
  assert.strictEqual(m.collection, 'my col');
  assert.strictEqual(m.dbName, undefined);
  assert.strictEqual(m.token, 'm_key');
});

test('createVectorStore constructs each provider and rejects unknown schemes', () => {
  assert.strictEqual(createVectorStore('qdrant://localhost:6333').provider, 'qdrant');
  assert.strictEqual(createVectorStore('chroma://localhost:8000').provider, 'chroma');
  assert.strictEqual(createVectorStore('pinecone://idx.pinecone.io').provider, 'pinecone');
  assert.strictEqual(createVectorStore('weaviate://localhost:8080').provider, 'weaviate');
  assert.strictEqual(createVectorStore('milvus://localhost:19530').provider, 'milvus');
  assert.strictEqual(createVectorStore('nbase://localhost:1307').provider, 'nbase');
  assert.throws(() => createVectorStore('redis://localhost:6379'), /Unsupported vector database/);
});

async function main() {
  console.log('\nProvider REST clients:');

  await atest('Qdrant: health, upsert, search, delete', async () => {
    const { impl, calls } = stubFetch({
      'GET /healthz': { body: { status: 'ok', version: '1.12.0' } },
      'GET /collections': { body: { result: { collections: [{ name: 'docs' }, { name: 'articles' }] } } },
      'PUT /collections/docs/points?wait=true': { body: { status: 'ok' } },
      'POST /collections/docs/points/search': {
        body: {
          result: [
            { id: 'Article:1', score: 0.9, payload: { an5Id: '1', an5Model: 'Article' } },
          ],
        },
      },
      'POST /collections/docs/points/delete?wait=true': { body: { status: 'ok' } },
    });
    const client = new QdrantVectorClient({
      url: 'http://localhost:6333',
      collection: 'docs',
      apiKey: 'secret',
      fetchImpl: impl,
    });
    const h = await client.health();
    assert.strictEqual(h.ok, true);
    assert.strictEqual(h.provider, 'qdrant');
    assert.deepStrictEqual(await client.listCollections(), ['docs', 'articles']);

    const up = await client.upsert([{ id: 'Article:1', vector: [0.1, 0.2], metadata: { an5Id: '1' } }]);
    assert.strictEqual(up.count, 1);
    assert.strictEqual(calls[1].headers['api-key'], 'secret');

    const hits = await client.search([0.1, 0.2], { k: 5, distanceMetric: 'cosine' });
    assert.strictEqual(hits.length, 1);
    assert.ok(Math.abs(hits[0].distance - 0.1) < 1e-9);
    assert.strictEqual(hits[0].metadata.an5Id, '1');

    const del = await client.delete(['Article:1']);
    assert.strictEqual(del.deleted, 1);
  });

  await atest('Chroma: health, collection resolution, upsert, search, delete', async () => {
    const { impl } = stubFetch({
      'GET /api/v2/heartbeat': { body: { 'nanosecond heartbeat': 12345 } },
      'GET /api/v2/tenants/default_tenant/databases/default_database/collections': {
        body: [{ id: 'col-uuid-1', name: 'docs' }, { id: 'col-uuid-2', name: 'notes' }],
      },
      'GET /api/v2/tenants/default_tenant/databases/default_database/collections/docs': {
        body: { id: 'col-uuid-1', name: 'docs' },
      },
      'POST /api/v2/tenants/default_tenant/databases/default_database/collections/col-uuid-1/upsert': {
        body: {},
      },
      'POST /api/v2/tenants/default_tenant/databases/default_database/collections/col-uuid-1/query': {
        body: {
          ids: [['Article:1']],
          distances: [[0.15]],
          metadatas: [[{ an5Id: '1', an5Model: 'Article' }]],
        },
      },
      'POST /api/v2/tenants/default_tenant/databases/default_database/collections/col-uuid-1/delete': {
        body: {},
      },
    });
    const client = new ChromaVectorClient({
      url: 'http://localhost:8000',
      collection: 'docs',
      fetchImpl: impl,
    });
    assert.strictEqual((await client.health()).ok, true);
    assert.deepStrictEqual(await client.listCollections(), ['docs', 'notes']);
    assert.strictEqual((await client.upsert([{ id: 'Article:1', vector: [1, 0], metadata: { an5Id: '1' } }])).count, 1);
    const hits = await client.search([1, 0], { k: 3 });
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].distance, 0.15);
    assert.strictEqual((await client.delete(['Article:1'])).deleted, 1);
  });

  await atest('Pinecone: health, upsert, query, delete', async () => {
    const { impl, calls } = stubFetch({
      'POST /describe_index_stats': { body: { totalVectorCount: 42, namespaces: { '': { vectorCount: 2 }, ns1: { vectorCount: 20 }, ns2: { vectorCount: 20 } } } },
      'POST /vectors/upsert': { body: { upsertedCount: 1 } },
      'POST /query': {
        body: {
          matches: [{ id: 'Article:2', score: 0.85, metadata: { an5Id: '2', an5Model: 'Article' } }],
        },
      },
      'POST /vectors/delete': { body: {} },
    });
    const client = new PineconeVectorClient({
      url: 'https://idx.pinecone.io',
      namespace: 'ns1',
      apiKey: 'pc_123',
      fetchImpl: impl,
    });
    assert.strictEqual((await client.health()).ok, true);
    assert.strictEqual((await client.upsert([{ id: 'Article:2', vector: [0.5, 0.5], metadata: { an5Id: '2' } }])).count, 1);
    assert.strictEqual(calls[1].headers['api-key'], 'pc_123');
    assert.strictEqual(calls[1].body.namespace, 'ns1');
    assert.deepStrictEqual(await client.listCollections(), ['ns1', 'ns2']);
    const hits = await client.search([0.5, 0.5], { k: 2 });
    assert.strictEqual(hits.length, 1);
    assert.ok(Math.abs(hits[0].distance - 0.15) < 1e-9);
    assert.strictEqual((await client.delete(['Article:2'])).deleted, 1);
  });

  await atest('Weaviate: health, batch upsert, graphql search, delete', async () => {
    const { impl } = stubFetch({
      'GET /v1/.well-known/ready': { body: {} },
      'GET /v1/schema': { body: { classes: [{ class: 'Article' }, { class: 'Chunk' }] } },
      'POST /v1/batch/objects': { body: [] },
      'POST /v1/graphql': {
        body: {
          data: {
            Get: {
              Article: [
                { an5Id: '7', an5Model: 'Article', _additional: { id: 'uuid-7', distance: 0.08 } },
              ],
            },
          },
        },
      },
      'DELETE /v1/objects/Article/uuid-7': { body: {} },
    });
    const client = new WeaviateVectorClient({
      url: 'http://localhost:8080',
      className: 'Article',
      fetchImpl: impl,
    });
    assert.strictEqual((await client.health()).ok, true);
    assert.deepStrictEqual(await client.listCollections(), ['Article', 'Chunk']);
    assert.strictEqual((await client.upsert([{ id: 'uuid-7', vector: [0.2, 0.8], metadata: { an5Id: '7' } }])).count, 1);
    const hits = await client.search([0.2, 0.8], { k: 1 });
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].id, 'uuid-7');
    assert.strictEqual(hits[0].distance, 0.08);
    assert.strictEqual((await client.delete(['uuid-7'])).deleted, 1);
  });

  await atest('Milvus: health, upsert, search, delete', async () => {
    const { impl } = stubFetch({
      'POST /v2/vectordb/collections/list': { body: { code: 0, data: ['docs'] } },
      'POST /v2/vectordb/entities/upsert': { body: { code: 0, data: { upsertCount: 1 } } },
      'POST /v2/vectordb/entities/search': {
        body: {
          code: 0,
          data: [{ id: 'Article:9', distance: 0.12, an5Id: '9', an5Model: 'Article' }],
        },
      },
      'POST /v2/vectordb/entities/delete': { body: { code: 0 } },
    });
    const client = new MilvusVectorClient({
      url: 'http://localhost:19530',
      collection: 'docs',
      fetchImpl: impl,
    });
    assert.strictEqual((await client.health()).ok, true);
    assert.deepStrictEqual(await client.listCollections(), ['docs']);
    assert.strictEqual((await client.upsert([{ id: 'Article:9', vector: [0.3, 0.7], metadata: { an5Id: '9' } }])).count, 1);
    const hits = await client.search([0.3, 0.7], { k: 4 });
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].distance, 0.12);
    assert.strictEqual(hits[0].metadata.an5Id, '9');
    assert.strictEqual((await client.delete(['Article:9'])).deleted, 1);
  });

  await atest('Milvus: protects id/vector from metadata, escapes delete ids, and surfaces non-zero code errors', async () => {
    const { impl, calls } = stubFetch({
      'POST /v2/vectordb/collections/list': { body: { code: 100, message: 'db offline' } },
      'POST /v2/vectordb/entities/upsert': { body: { code: 0, data: { upsertCount: 1 } } },
      'POST /v2/vectordb/entities/search': { body: { code: 101, message: 'bad index' } },
      'POST /v2/vectordb/entities/delete': { body: { code: 0 } },
    });
    const client = new MilvusVectorClient({
      url: 'http://localhost:19530',
      collection: 'docs',
      dbName: 'appdb',
      token: '',
      apiKey: 'fallback_tok',
      fetchImpl: impl,
    });
    const h = await client.health();
    assert.strictEqual(h.ok, false);
    assert.match(h.error, /code 100/);

    await client.upsert([
      { id: 'Article:10', vector: [0.1, 0.9], metadata: { id: 'spoof', vector: [9], tag: 'ok' } },
    ]);
    assert.strictEqual(calls[1].headers.authorization, 'Bearer fallback_tok');
    assert.strictEqual(calls[1].body.dbName, 'appdb');
    assert.strictEqual(calls[1].body.data[0].id, 'Article:10');
    assert.deepStrictEqual(calls[1].body.data[0].vector, [0.1, 0.9]);
    assert.strictEqual(calls[1].body.data[0].tag, 'ok');

    await client.delete(['a\\"b']);
    assert.strictEqual(calls[2].body.filter, 'id in ["a\\\\\\"b"]');

    await assert.rejects(() => client.search([0.1, 0.9]), VectorProviderError);
  });

  await atest('Weaviate: surfaces GraphQL errors as VectorProviderError', async () => {
    const { impl } = stubFetch({
      'POST /v1/graphql': { body: { errors: [{ message: 'class not found' }] } },
    });
    const client = new WeaviateVectorClient({
      url: 'http://localhost:8080',
      className: 'MissingClass',
      fetchImpl: impl,
    });
    await assert.rejects(() => client.search([0.1, 0.2]), /weaviate graphql error: class not found/);
  });

  console.log('\nAn5Adapter integration:');

  await atest('vector-only adapter works with qdrant:// connectionString', async () => {
    const db = createAn5Adapter({ connectionString: 'qdrant://localhost:6333/articles' });
    assert.strictEqual(db.vectorStoreOnly, true);
    assert.strictEqual(db.vectorStore().provider, 'qdrant');
  });

  await atest('connectionString supports all vector providers in An5Adapter', async () => {
    for (const [uri, expected] of [
      ['nbase://localhost:1307', 'nbase'],
      ['qdrant://localhost:6333?collection=docs', 'qdrant'],
      ['chroma://localhost:8000?collection=docs', 'chroma'],
      ['pinecone:https://idx.svc.region.pinecone.io?apiKey=k', 'pinecone'],
      ['weaviate://localhost:8080?className=Doc', 'weaviate'],
      ['milvus://localhost:19530?collection=docs', 'milvus'],
    ]) {
      const db = createAn5Adapter({ connectionString: uri });
      assert.strictEqual(db.vectorStoreOnly, true);
      assert.strictEqual(db.vectorStore().provider, expected);
    }
  });

  await atest('An5Adapter.$listVectorCollections queries live providers and falls back to configured collection', async () => {
    const sqliteDb = createAn5Adapter({ connectionString: 'sqlite::memory:' });
    assert.deepStrictEqual(await sqliteDb.$listVectorCollections(), []);

    const origFetch = global.fetch;
    let emptyQdrant = false;
    try {
      global.fetch = async (url) => {
        const target = String(url);
        if (target.endsWith('/api/collections')) {
          return { ok: true, status: 200, headers: new Map([['content-type', 'application/json']]), async text() { return JSON.stringify({ collections: [{ name: 'nbase_main' }] }); } };
        }
        if (target.endsWith('/collections')) {
          const cols = emptyQdrant ? [] : [{ name: 'articles' }, { name: 'faqs' }];
          return { ok: true, status: 200, headers: new Map([['content-type', 'application/json']]), async text() { return JSON.stringify({ result: { collections: cols } }); } };
        }
        return { ok: true, status: 200, headers: new Map([['content-type', 'application/json']]), async text() { return '{}'; } };
      };
      const qdrantLive = createAn5Adapter({ connectionString: 'qdrant://localhost:6333/fallback_col' });
      assert.deepStrictEqual(await qdrantLive.$listVectorCollections(), ['articles', 'faqs']);
      assert.deepStrictEqual(await qdrantLive.vectorStore().listCollections(), ['articles', 'faqs']);

      emptyQdrant = true;
      const qdrantEmpty = createAn5Adapter({ connectionString: 'qdrant://localhost:6333/configured_col' });
      assert.deepStrictEqual(await qdrantEmpty.$listVectorCollections(), ['configured_col']);

      const nbaseDb = createAn5Adapter({ connectionString: 'nbase://localhost:1307?collection=fallback_nb' });
      assert.deepStrictEqual(await nbaseDb.$listVectorCollections(), ['nbase_main']);
    } finally {
      global.fetch = origFetch;
    }
  });

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
