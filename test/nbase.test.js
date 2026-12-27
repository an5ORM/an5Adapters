/**
 * Tests for the NBase (Neural Vector Database) client and its integration with
 * the an5 adapter's vector search.
 *
 * The NBase HTTP API is faked with a stub fetch, so the suite runs offline.
 */
const assert = require('assert');
const path = require('path');

const root = path.resolve(__dirname, '..');
const {
  NBaseVectorClient,
  NBaseError,
  parseNBaseConnectionString,
  isNBaseConnectionString,
  createNBaseClient,
  buildVectorId,
  parseVectorId,
  toNBaseId,
  hashNBaseId,
  preserveIdPrecision,
  resolveNBaseHit,
} = require(path.join(root, 'dist', 'nbase', 'index.js'));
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
    console.log(`    ${err.message}`);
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

/** Builds a fetch stub that answers from a route table. */
function stubFetch(routes) {
  const calls = [];
  const impl = async (url, init) => {
    const method = (init?.method || 'GET').toUpperCase();
    const key = `${method} ${url.replace(/^https?:\/\/[^/]+/, '')}`;
    calls.push({ key, body: init?.body ? JSON.parse(init.body) : undefined });
    const handler = routes[key];
    if (!handler) {
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: `no route for ${key}` }) };
    }
    const result = typeof handler === 'function' ? handler(calls[calls.length - 1]) : handler;
    return {
      ok: result.status === undefined || result.status < 400,
      status: result.status ?? 200,
      // `raw` sends the body verbatim, which is how a fixture keeps an
      // integer above Number.MAX_SAFE_INTEGER exact on the way in.
      text: async () => (result.raw !== undefined ? result.raw : JSON.stringify(result.body ?? {})),
    };
  };
  return { impl, calls };
}

function client(routes) {
  const { impl, calls } = stubFetch(routes);
  return {
    calls,
    nbase: new NBaseVectorClient({ url: 'http://localhost:1307', fetchImpl: impl }),
  };
}

// ─── Connection strings ───────────────────────────────────────────────────────

console.log('\nConnection string:');

test('parses nbase:// with host, port and token', () => {
  const config = parseNBaseConnectionString('nbase://db.internal:1307/vectors?token=secret');
  // A path is kept as a base path, for deployments behind a reverse proxy.
  assert.strictEqual(config.url, 'http://db.internal:1307/vectors');
  assert.strictEqual(config.token, 'secret');
});

test('nbase connection parser falls back to apiKey and ignores blank or invalid query params', () => {
  const config = parseNBaseConnectionString('nbase://db.internal:1307/vectors?token=&apiKey=nb_key&timeoutMs=abc&method=');
  assert.strictEqual(config.token, 'nb_key');
  assert.strictEqual(config.timeoutMs, undefined);
  assert.strictEqual(config.method, undefined);
});

test('defaults to localhost:1307', () => {
  assert.strictEqual(parseNBaseConnectionString('nbase://').url, 'http://localhost:1307');
});

test('rejects a non-nbase connection string', () => {
  assert.throws(() => parseNBaseConnectionString('sqlserver://localhost:1433'), /Not an NBase/);
});

test('builds and parses vector ids', () => {
  const id = buildVectorId('User', 'u1');
  assert.strictEqual(id, 'User:u1');
  assert.deepStrictEqual(parseVectorId(id), { model: 'User', id: 'u1' });
  assert.deepStrictEqual(parseVectorId('42'), { model: '', id: '42' });
});

test('createNBaseClient accepts a string or an object', () => {
  assert.ok(createNBaseClient('nbase://localhost:1307').client);
  assert.ok(createNBaseClient({ url: 'http://localhost:1307' }).client);
});

// ─── uint64 id mapping ───────────────────────────────────────────────────────

console.log('\nuint64 id mapping:');

test('a Model:id string hashes onto a 64-bit decimal id', () => {
  const wire = toNBaseId('User:u1');
  assert.match(wire, /^\d+$/);
  assert.ok(BigInt(wire) <= 0x7fffffffffffffffn, `${wire} must fit a signed 64-bit integer`);
});

test('the hash is deterministic and model-scoped', () => {
  assert.strictEqual(toNBaseId('User:u1'), toNBaseId('User:u1'));
  assert.strictEqual(toNBaseId('User:u1'), hashNBaseId('User:u1').toString());
  assert.notStrictEqual(toNBaseId('User:1'), toNBaseId('Post:1'));
  assert.strictEqual(toNBaseId('User:1'), toNBaseId('User:1'));
});

test('numeric ids are passed through untouched', () => {
  assert.strictEqual(toNBaseId(42), '42');
  assert.strictEqual(toNBaseId('42'), '42');
  assert.strictEqual(toNBaseId('18446744073709551615'), '18446744073709551615');
});

test('a non-integer id is rejected', () => {
  assert.throws(() => toNBaseId(1.5), /non-negative safe integers/);
});

test('ids above Number.MAX_SAFE_INTEGER survive JSON.parse', () => {
  const raw = '{"id":9007199254740993,"metadata":{"an5Id":9007199254740993}}';
  const parsed = JSON.parse(preserveIdPrecision(raw));
  assert.strictEqual(parsed.id, '9007199254740993');
  assert.strictEqual(parsed.metadata.an5Id, '9007199254740993');
  // Safe integers and ordinary strings keep their original JSON shape.
  const plain = JSON.parse(preserveIdPrecision('{"id":7,"ids":[1,2],"metadata":{"n":3}}'));
  assert.strictEqual(plain.id, 7);
  assert.deepStrictEqual(plain.ids, [1, 2]);
  assert.strictEqual(plain.metadata.n, 3);
});

test('a hit maps back to its Model:id through metadata', () => {
  const hit = { id: 7052709461279881170n.toString(), metadata: { an5Id: 'u1', an5Model: 'User' } };
  assert.deepStrictEqual(resolveNBaseHit(hit, 'an5Id', 'an5Model'), { id: 'u1', model: 'User' });
  // A bare uint64 with no metadata has no AN5 row behind it.
  assert.strictEqual(resolveNBaseHit({ id: 7052709461279881170n.toString() }, 'an5Id', 'an5Model'), null);
  // Ids written outside an5 keep the legacy `Model:id` shape.
  assert.deepStrictEqual(resolveNBaseHit({ id: 'User:u9' }, 'an5Id', 'an5Model'), { id: 'u9', model: 'User' });
});

// ─── REST client ──────────────────────────────────────────────────────────────

console.log('\nREST client:');

async function main() {
  await atest('health() hits /health', async () => {
    const { nbase, calls } = client({ 'GET /health': { body: { status: 'ok', version: '0.1.10' } } });
    const health = await nbase.health();
    assert.strictEqual(health.status, 'ok');
    assert.strictEqual(health.version, '0.1.10');
    assert.ok(calls.some((c) => c.key === 'GET /health'));
  });

  await atest('addVectors() posts one vector as an array of uint64 ids', async () => {
    const { nbase, calls } = client({ 'POST /api/vectors': { body: { success: true, added: 1 } } });
    const result = await nbase.addVectors([{ id: 'User:u1', vector: [1, 2, 3] }]);
    assert.strictEqual(result.count, 1);
    assert.ok(Array.isArray(calls[0].body.vectors));
    assert.strictEqual(calls[0].body.vectors.length, 1);
    assert.strictEqual(calls[0].body.vectors[0].id, toNBaseId('User:u1'));
    assert.deepStrictEqual(calls[0].body.vectors[0].vector, [1, 2, 3]);
    assert.deepStrictEqual(result.ids, [toNBaseId('User:u1')]);
  });

  await atest('addVectors() posts a bulk array for many vectors', async () => {
    const { nbase, calls } = client({ 'POST /api/vectors': { body: { success: true, added: 2 } } });
    await nbase.addVectors([
      { id: 'User:u1', vector: [1, 2] },
      { id: 'User:u2', vector: [3, 4] },
    ]);
    assert.ok(Array.isArray(calls[0].body.vectors));
    assert.strictEqual(calls[0].body.vectors.length, 2);
    assert.deepStrictEqual(calls[0].body.vectors.map((v) => v.id), [toNBaseId('User:u1'), toNBaseId('User:u2')]);
  });

  await atest('addVectors() answers an empty batch without a request', async () => {
    const { nbase, calls } = client({ 'POST /api/vectors': { body: { success: true, added: 0 } } });
    const result = await nbase.addVectors([]);
    assert.strictEqual(result.count, 0);
    assert.strictEqual(calls.length, 0);
  });

  await atest('search() sends query/metric/mode and reads `distance`', async () => {
    const { nbase, calls } = client({
      'POST /api/search': {
        // A raw body keeps the fixture's 64-bit id exact; JSON.stringify would
        // round it to 7052709461279881000 before the stub ever saw it.
        raw: '{"results":[{"id":7052709461279881170,"distance":0.1},{"id":8,"distance":0.4}],"count":2}',
      },
    });
    const results = await nbase.search([1, 2, 3], { k: 2, distanceMetric: 'cosine', method: 'hnsw' });
    assert.strictEqual(results.length, 2);
    assert.strictEqual(results[0].distance, 0.1);
    assert.strictEqual(results[0].dist, undefined, 'the pre-1.x alias is gone');
    assert.deepStrictEqual(calls[0].body.query, [1, 2, 3]);
    assert.strictEqual(calls[0].body.k, 2);
    assert.strictEqual(calls[0].body.metric, 'cosine');
    assert.strictEqual(calls[0].body.mode, 'hnsw');
    assert.strictEqual(calls[0].body.distanceMetric, undefined, 'the pre-1.x field is not sent');
    assert.strictEqual(calls[0].body.method, undefined, 'the pre-1.x field is not sent');
    // Ids past 2^53 are handed back as decimal strings instead of rounded doubles.
    assert.strictEqual(results[0].id, '7052709461279881170');
  });

  await atest('search() maps the clustered hint onto nbase auto mode', async () => {
    const { nbase, calls } = client({ 'POST /api/search': { body: { results: [] } } });
    await nbase.search([1], { method: 'clustered', distanceMetric: 'dot' });
    assert.strictEqual(calls[0].body.mode, 'auto');
    assert.strictEqual(calls[0].body.metric, 'dot');
  });

  await atest('search() passes filters and include flags through', async () => {
    const { nbase, calls } = client({ 'POST /api/search': { body: { results: [] } } });
    await nbase.search([1], { filters: { an5Model: 'User' }, includeVectors: true, skipCache: true });
    assert.deepStrictEqual(calls[0].body.filters, { an5Model: 'User' });
    assert.strictEqual(calls[0].body.includeVectors, true);
    assert.strictEqual(calls[0].body.skipCache, true);
  });

  await atest('get() returns undefined for a missing id', async () => {
    const { nbase, calls } = client({ 'GET /api/vectors/7': { status: 404, body: { error: 'not found' } } });
    assert.strictEqual(await nbase.get(7), undefined);
    assert.ok(calls.some((c) => c.key === 'GET /api/vectors/7'), 'the numeric id is used verbatim');
  });

  await atest('delete() and updateMetadata() hash the AN5 id onto the route', async () => {
    const wire = toNBaseId('User:u1');
    const { nbase, calls } = client({
      [`DELETE /api/vectors/${wire}`]: { body: { success: true } },
      [`PATCH /api/vectors/${wire}/metadata`]: { body: { success: true } },
    });
    await nbase.delete('User:u1');
    await nbase.updateMetadata('User:u1', { label: 'vip' });
    assert.ok(calls.some((c) => c.key === `DELETE /api/vectors/${wire}`));
    assert.ok(calls.some((c) => c.key === `PATCH /api/vectors/${wire}/metadata`));
    assert.ok(!calls.some((c) => c.key.includes('User')), 'the AN5 id never reaches the wire');
  });

  await atest('an unhealthy server reports its reason instead of throwing', async () => {
    const { nbase } = client({
      'GET /health': { status: 503, body: { error: 'database stats unavailable' } },
    });
    const health = await nbase.health();
    assert.strictEqual(health.status, 'error');
    assert.strictEqual(health.error, 'database stats unavailable');
  });

  await atest('an HTTP error is surfaced with the server message', async () => {
    const { nbase } = client({ 'POST /api/search': { status: 400, body: { error: 'query vector array is required' } } });
    await assert.rejects(() => nbase.search([]), (err) => {
      assert.ok(err instanceof NBaseError);
      assert.ok(err.message.includes('query vector array is required'));
      return true;
    });
  });

  await atest('an unreachable server reports the base URL', async () => {
    const nbase = new NBaseVectorClient({
      url: 'http://nope:1307',
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    });
    await assert.rejects(() => nbase.health(), (err) => {
      assert.ok(err instanceof NBaseError);
      assert.ok(err.message.includes('http://nope:1307'));
      return true;
    });
  });

  await atest('the bearer token is sent when configured', async () => {
    const { impl, calls } = stubFetch({ 'GET /health': { body: { status: 'ok' } } });
    let seen = null;
    const nbase = new NBaseVectorClient({
      url: 'http://localhost:1307',
      token: 'secret',
      fetchImpl: (url, init) => { seen = init.headers; return impl(url, init); },
    });
    await nbase.health();
    assert.strictEqual(seen.authorization, 'Bearer secret');
  });

  // ─── Adapter integration ───

  /**
   * A NBase-configured adapter gets its vector backend from the connection
   * string. The fetch implementation is swapped in afterwards so the suite
   * never opens a socket.
   */
  function attachNBase(db, fetchImpl, url = 'http://localhost:1307') {
    const { parseNBaseConnectionString, createNBaseVectorClient } = require(path.join(root, 'dist', 'nbase', 'index.js'));
    const config = { ...parseNBaseConnectionString(`nbase://${url.replace('http://', '')}`), fetchImpl };
    db._nbaseConfig = config;
    db._nbase = createNBaseVectorClient(config);
  }

  atest('a nbase:// connection string configures a vector-only adapter', async () => {
    const { impl, calls } = stubFetch({
      'GET /health': { body: { status: 'ok' } },
      'POST /api/search': {
        raw: '{"results":[{"id":7052709461279881170,"distance":0.2,"metadata":{"an5Id":"u1","an5Model":"User"}}]}',
      },
    });
    const db = createAn5Adapter({ connectionString: 'nbase://localhost:1307' });
    db._nbaseConfig = require(path.join(root, 'dist', 'nbase', 'index.js')).parseNBaseConnectionString('nbase://localhost:1307');
    attachNBase(db, impl);
    assert.ok(db.nbaseOnly, 'adapter should be marked vector-only');

    await db.$connect();
    assert.ok(calls.some((c) => c.key === 'GET /health'), 'connect should probe NBase');

    const hits = await db.table('User').vectorSearch({ vector: [1, 2, 3], take: 1 });
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].distance, 0.2);
    // With no relational table the id and metadata are the result.
    assert.strictEqual(hits[0].an5Id, 'u1');
    assert.strictEqual(hits[0].an5Model, 'User');
    assert.strictEqual(hits[0].id, 'User:u1');
  });

  atest('a database connection string plus nbase:// runs search in NBase', async () => {
    const { impl, calls } = stubFetch({
      'POST /api/search': {
        body: {
          results: [
            { id: toNBaseId('User:u1'), distance: 0.2, metadata: { an5Id: 'u1', an5Model: 'User' } },
          ],
        },
      },
    });
    const { engine, execCalls } = fakeEngine((query, params) => {
      const id = String(params?.nbase_id_0 ?? '');
      return [{ id, email: 'alice@example.com', __an5_nbase_key: id }];
    });
    const db = createAn5Adapter({
      connectionString: 'sqlserver://localhost:1433;database=test',
      nbase: 'nbase://localhost:1307',
      engine,
    });
    // Swap the fetch implementation for the stub.
    const nbase = db.nbaseClient();
    assert.ok(nbase, 'nbase:// string should configure the vector backend');
    assert.strictEqual(nbase.config.url, 'http://localhost:1307');
    db._nbase = Object.create(Object.getPrototypeOf(nbase.client));
    Object.assign(db._nbase, nbase.client, { config: { ...nbase.client.config, fetchImpl: impl } });

    const rows = await db.table('User').vectorSearch({ vector: [1, 0, 0], take: 1 });
    assert.ok(calls.some((c) => c.key === 'POST /api/search'));
    assert.ok(execCalls.length === 1, 'rows come from the database');
    assert.strictEqual(rows[0].email, 'alice@example.com');
    assert.strictEqual(rows[0].distance, 0.2);
  });

  atest('$nbaseHealth reports the endpoint and its state', async () => {
    const { impl } = stubFetch({ 'GET /health': { body: { status: 'ok' } } });
    const db = createAn5Adapter({ connectionString: 'nbase://localhost:1307' });
    attachNBase(db, impl);
    const health = await db.$nbaseHealth();
    assert.strictEqual(health.connected, true);
    assert.strictEqual(health.endpoint, 'http://localhost:1307');
  });
  // ─── Adapter integration ───

  console.log('\nAdapter integration:');

  setAdapterMetadata({
    modelToTable: { User: '[dbo].[users]' },
    modelFields: { User: { id: { ts: 'string', sql: 'NVARCHAR(1000)' }, email: { ts: 'string', sql: 'NVARCHAR(255)' } } },
    relationMap: {},
  });

  /**
   * A QueryEngine stub. The adapter delegates every query to the engine, so
   * this is where SQL is captured, and it also supplies the dialect.
   */
  function fakeEngine(rowsFor) {
    const execCalls = [];
    return {
      execCalls,
      engine: {
        dialect: 'mssql',
        exec: async (query, params) => {
          execCalls.push({ query, params });
          return rowsFor(query, params);
        },
        executeRaw: async () => 1,
        connect: async () => {},
        disconnect: async () => {},
        beginTransaction: async () => { throw new Error('not used'); },
      },
    };
  }

  /** Adapter with a stubbed SQL engine and a stubbed NBase instance. */
  function setupAdapter(nbaseRoutes) {
    const { impl, calls } = stubFetch(nbaseRoutes);
    const { engine, execCalls } = fakeEngine((query, params) => {
      // Return one row per id the query asked for.
      return Object.keys(params ?? {})
        .filter((k) => k.startsWith('nbase_id_'))
        .map((k) => {
          const id = String(params[k]);
          return { id, email: id.endsWith('u1') ? 'alice@example.com' : 'bob@example.com', __an5_nbase_key: id };
        });
    });
    const db = createAn5Adapter({ connectionString: 'sqlserver://localhost:1433;database=test', engine });
    attachNBase(db, impl);
    return { db, nbaseCalls: calls, execCalls };
  }

  await atest('vectorSearch queries NBase and hydrates rows from the table', async () => {
    const { db, nbaseCalls, execCalls } = setupAdapter({
      'POST /api/search': {
        body: {
          results: [
            { id: 'User:u1', distance: 0.12, metadata: { an5Id: 'u1', an5Model: 'User' } },
            { id: 'User:u2', distance: 0.34, metadata: { an5Id: 'u2', an5Model: 'User' } },
          ],
        },
      },
    });

    const rows = await db.table('User').vectorSearch({ vector: [1, 0, 0], take: 2 });

    assert.ok(nbaseCalls.some((c) => c.key === 'POST /api/search'), 'NBase should receive the search');
    assert.strictEqual(execCalls.length, 1, 'rows should be read from the relational table');
    assert.ok(execCalls[0].query.includes('FROM [dbo].[users]'), execCalls[0].query);
    assert.ok(execCalls[0].query.includes('IN ('));

    assert.strictEqual(rows.length, 2);
    assert.strictEqual(rows[0].email, 'alice@example.com');
    assert.strictEqual(rows[0].distance, 0.12);
    assert.strictEqual(rows[1].distance, 0.34);
    assert.ok(!('__an5_nbase_key' in rows[0]), 'internal key column must not leak');
  });

  await atest('a dot-product request is ranked by nbase\'s dot metric', async () => {
    const { db, nbaseCalls } = setupAdapter({
      'POST /api/search': { body: { results: [{ id: 'User:u1', distance: 0.5, metadata: { an5Id: 'u1' } }] } },
    });
    await db.table('User').vectorSearch({ vector: [1, 0], distanceMetric: 'dot' });
    const search = nbaseCalls.find((c) => c.key === 'POST /api/search');
    assert.strictEqual(search.body.metric, 'dot');
  });

  await atest('a NBase outage falls back to the database instead of failing', async () => {
    const { engine, execCalls } = fakeEngine(() => []);
    const db = createAn5Adapter({ connectionString: 'sqlserver://localhost:1433;database=test', engine });
    attachNBase(db, async () => { throw new Error('ECONNREFUSED'); }, 'http://down:1307');

    const rows = await db.table('User').vectorSearch({ vector: [1, 0], take: 3 });
    assert.ok(Array.isArray(rows));
    assert.ok(execCalls.length > 0, 'should have fallen back to SQL');
    assert.ok(execCalls[0].query.includes('VECTOR_DISTANCE'), execCalls[0].query);
  });

  await atest('no NBase configured keeps the existing native path', async () => {
    const { engine, execCalls } = fakeEngine(() => []);
    const db = createAn5Adapter({ connectionString: 'sqlserver://localhost:1433;database=test', engine });
    await db.table('User').vectorSearch({ vector: [1, 0], take: 3 });
    assert.ok(execCalls[0].query.includes('VECTOR_DISTANCE'));
  });

  await atest('indexVectorsInNBase pushes embeddings with the row id in metadata', async () => {
    const { impl, calls } = stubFetch({ 'POST /api/vectors': { body: { success: true, count: 2 } } });
    const { engine } = fakeEngine(() => [
      { id: 'u1', email: 'alice@example.com', embedding: JSON.stringify([1, 2]) },
      { id: 'u2', email: 'bob@example.com', embedding: JSON.stringify([3, 4]) },
    ]);
    const db = createAn5Adapter({ connectionString: 'sqlserver://localhost:1433;database=test', engine });
    attachNBase(db, impl);
    const nbaseCalls = calls;

    const result = await db.table('User').indexVectorsInNBase({ vectorField: 'embedding' });
    assert.strictEqual(result.indexed, 2);

    const payload = nbaseCalls.find((c) => c.key === 'POST /api/vectors').body.vectors;
    // The wire id is the uint64 hash; the AN5 id travels in the metadata.
    assert.strictEqual(payload[0].id, toNBaseId('User:u1'));
    assert.deepStrictEqual(payload[0].vector, [1, 2]);
    assert.strictEqual(payload[0].metadata.an5Id, 'u1');
    assert.strictEqual(payload[0].metadata.an5Model, 'User');
    assert.strictEqual(payload[1].id, toNBaseId('User:u2'));
  });

  await atest('indexVectorsInNBase explains itself when NBase is missing', async () => {
    const { engine } = fakeEngine(() => []);
    const db = createAn5Adapter({ connectionString: 'sqlserver://localhost:1433', engine });
    await assert.rejects(() => db.table('User').indexVectorsInNBase(), /No NBase instance configured/);
  });

  // ─── Full NBase SDK parity ──────────────────────────────────────────────────

  console.log('\nFull NBase SDK parity:');

  test('parseNBaseConnectionString accepts collection and namespace params', () => {
    assert.strictEqual(parseNBaseConnectionString('nbase://localhost:1307?collection=docs_v2').collection, 'docs_v2');
    assert.strictEqual(parseNBaseConnectionString('nbase://localhost:1307?namespace=ns_1').collection, 'ns_1');
  });

  test('preserveIdPrecision protects uint64 src/dst relationship ids', () => {
    const raw = '{"src":9007199254740993,"dst":9007199254740995,"id":7}';
    const parsed = JSON.parse(preserveIdPrecision(raw));
    assert.strictEqual(parsed.src, '9007199254740993');
    assert.strictEqual(parsed.dst, '9007199254740995');
    assert.strictEqual(parsed.id, 7);
  });

  await atest('rejects HTTP redirects and reserved metadata keys', async () => {
    let seenRedirect = null;
    const { impl } = stubFetch({ 'GET /health': { body: { status: 'ok' } } });
    const nbase = new NBaseVectorClient({
      url: 'http://localhost:1307',
      token: 'tok',
      fetchImpl: (url, init) => { seenRedirect = init.redirect; return impl(url, init); },
    });
    await nbase.health();
    assert.strictEqual(seenRedirect, 'error');
    await assert.rejects(() => nbase.upsert('u1', [1, 2], { metadata: { constructor: 'bad' } }), /reserved key/);
    await assert.rejects(() => nbase.deleteByFilter({}), /must not be empty/);
    assert.throws(() => nbase.collection('bad/name'), /Collection name must match/);
  });

  await atest('multi-collection management and scoped request routing', async () => {
    const { nbase, calls } = client({
      'GET /api/collections': { body: { collections: [{ name: 'qwen3', dim: 4 }] } },
      'POST /api/collections': { body: { name: 'qwen3', dim: 4, metric: 'cosine' } },
      'GET /api/collections/qwen3': { body: { name: 'qwen3', dim: 4 } },
      'DELETE /api/collections/qwen3': { body: { deleted: true } },
      'GET /api/collections/qwen3/stats': { body: { active_vectors: 2 } },
      'GET /health': { body: { status: 'ok' } },
      'POST /api/collections/qwen3/vectors/upsert': { body: { success: true } },
    });
    await nbase.listCollections();
    await nbase.createCollection({ name: 'qwen3', dim: 4, metric: 'cosine', cacheSize: 64 });
    await nbase.getCollection('qwen3');
    const scoped = nbase.collection('qwen3');
    assert.strictEqual(scoped.activeCollection, 'qwen3');
    await scoped.health();
    await scoped.stats();
    await scoped.upsert('User:1', [1, 2, 3, 4], { metadata: { tag: 'a' }, text: 'hello' });
    await nbase.deleteCollection('qwen3');
    assert.ok(calls.some((c) => c.key === 'GET /health'), 'health stays unscoped');
    assert.ok(calls.some((c) => c.key === 'GET /api/collections/qwen3/stats'), 'stats is scoped');
    assert.ok(calls.some((c) => c.key === 'POST /api/collections/qwen3/vectors/upsert'), 'writes are scoped');
  });

  await atest('batch CRUD, patch, metadata, and text helpers hit exact SDK routes', async () => {
    const wire1 = toNBaseId('Doc:1');
    const { nbase, calls } = client({
      'POST /api/vectors/upsert': { body: { success: true } },
      'PATCH /api/vectors/patch': { body: { updated: 1 } },
      'POST /api/vectors/get': { body: { results: [] } },
      'POST /api/vectors/exists': { body: { exists: [true] } },
      'POST /api/vectors/delete': { body: { deleted: 1 } },
      'GET /api/vectors/count': { body: { count: 3 } },
      'POST /api/vectors/count': { body: { count: 1 } },
      [`GET /api/vectors/${wire1}/metadata`]: { body: { tag: 'v1' } },
      'POST /api/vectors/metadata': { body: { success: true } },
      'POST /api/vectors/metadata/get': { body: { items: [] } },
      'POST /api/vectors/metadata/delete': { body: { deleted: 1 } },
      [`DELETE /api/vectors/${wire1}/metadata`]: { body: { deleted: true } },
      [`GET /api/vectors/${wire1}/text`]: { body: { text: 'hello' } },
      'POST /api/vectors/text': { body: { success: true } },
      'POST /api/vectors/text/get': { body: { items: [] } },
      'POST /api/vectors/text/delete': { body: { deleted: 1 } },
      [`DELETE /api/vectors/${wire1}/text`]: { body: { deleted: true } },
    });
    await nbase.addMany([{ id: 'Doc:1', vector: [1, 0], text: 'hi' }], { upsert: true, threads: 2 });
    await nbase.patch('Doc:1', { metadata: { tag: 'v2' }, replaceMetadata: true });
    await nbase.getMany(['Doc:1'], { includeText: true });
    await nbase.existsMany(['Doc:1']);
    await nbase.deleteMany(['Doc:1']);
    await nbase.deleteByFilter([{ key: 'tag', op: 'eq', value: 'old' }]);
    assert.strictEqual((await nbase.count()).count, 3);
    assert.strictEqual((await nbase.count({ tag: 'v2' })).count, 1);
    await nbase.getMetadata('Doc:1');
    await nbase.setMetadata('Doc:1', { tag: 'v2' });
    await nbase.getMetadataMany(['Doc:1']);
    await nbase.deleteMetadataMany(['Doc:1']);
    await nbase.deleteMetadata('Doc:1');
    await nbase.getText('Doc:1');
    await nbase.setText('Doc:1', 'searchable text');
    await nbase.getTextMany(['Doc:1']);
    await nbase.deleteTextMany(['Doc:1']);
    await nbase.deleteText('Doc:1');
    assert.ok(calls.some((c) => c.key === 'PATCH /api/vectors/patch' && c.body.items[0].replaceMetadata === true));
    assert.ok(calls.some((c) => c.key === 'POST /api/vectors/delete' && Array.isArray(c.body.filters)));
  });

  await atest('search suite (batch, metadata, similar, radius, text, hybrid, graph, distance, rerank)', async () => {
    const { nbase, calls } = client({
      'POST /api/search/batch': { body: { results: [] } },
      'POST /api/search/metadata': { body: { results: [] } },
      'POST /api/search/similar': { body: { results: [] } },
      'POST /api/search/radius': { body: { results: [{ id: 1, distance: 0.1 }] } },
      'POST /api/search/radius/batch': { body: { results: [] } },
      'POST /api/search/text': { body: { results: [{ id: 2, distance: 0.2, text: 'doc' }] } },
      'POST /api/search/text/batch': { body: { results: [] } },
      'POST /api/search/hybrid': { body: { results: [{ id: 3, distance: 0.05 }] } },
      'POST /api/search/hybrid/batch': { body: { results: [] } },
      'POST /api/search/relationships': { body: { relationships: [] } },
      'POST /api/search/communities': { body: { communities: [] } },
      'POST /api/distance': { body: { distances: [0.0] } },
      'POST /api/rerank': { body: { results: [] } },
    });
    await nbase.searchBatch([[1, 0]], { k: 2 });
    await nbase.searchMetadata({ kind: 'doc' }, { limit: 10, includeText: true });
    await nbase.searchSimilar(['Doc:1'], { k: 3 });
    assert.strictEqual((await nbase.searchRadius([1, 0], 0.5)).length, 1);
    await nbase.searchRadiusBatch([[1, 0]], 0.5);
    assert.strictEqual((await nbase.searchText('hello', { k: 2 }))[0].text, 'doc');
    await nbase.searchTextBatch(['hello'], { k: 2 });
    assert.strictEqual((await nbase.searchHybrid([1, 0], 'hello', { alpha: 0.5, rrfK: 60 }))[0].distance, 0.05);
    await nbase.searchHybridBatch([{ query: [1, 0], text: 'hello' }], { k: 2 });
    await nbase.searchRelationships({ limit: 5 });
    await nbase.searchCommunities({ limit: 5 });
    assert.deepStrictEqual((await nbase.distance([1, 0], [[1, 0]], { metric: 'cosine' })).distances, [0.0]);
    await nbase.rerank([{ id: 'Doc:1', distance: 0.2 }], { method: 'diversity', lambda: 0.5, k: 1 });
    assert.ok(calls.some((c) => c.key === 'POST /api/search/hybrid' && c.body.text === 'hello'));
    assert.ok(calls.some((c) => c.key === 'POST /api/rerank' && c.body.method === 'diversity'));
  });

  await atest('admin, cache, NDJSON export/import, and agent memory / MCP helpers', async () => {
    const wireMem = toNBaseId('mem:1');
    const ndjsonLine = '{"id":9007199254740993,"vector":[1,0],"text":"edge"}';
    const { nbase, calls } = client({
      'POST /api/admin/save': { body: { ok: true } },
      'POST /api/admin/checkpoint': { body: { ok: true } },
      'POST /api/admin/compact': { body: { ok: true } },
      'POST /api/admin/rebuild': { body: { ok: true } },
      'POST /api/admin/cache': { body: { ok: true } },
      'POST /api/vectors/export': { raw: ndjsonLine + '\n' },
      'POST /api/vectors/import?upsert=true&threads=2': { body: { success: true, imported: 1 } },
      'POST /api/vectors/upsert': { body: { success: true } },
      'POST /api/search/hybrid': { body: { results: [{ id: 1, distance: 0.1, text: 'fact' }] } },
      'POST /api/search/text': { body: { results: [{ id: 1, distance: 0.2, text: 'fact' }] } },
      'POST /api/search/metadata': { body: { results: [] } },
      [`DELETE /api/vectors/${wireMem}`]: { body: { deleted: true } },
    });
    await nbase.save();
    await nbase.checkpoint();
    await nbase.compact();
    await nbase.rebuild();
    await nbase.setCacheCapacity(128);
    await nbase.clearCache();
    const exported = await nbase.exportVectors({ includeText: true });
    assert.strictEqual(exported[0].id, '9007199254740993');
    const imp = await nbase.importVectors([{ id: 'mem:1', vector: [1, 0], text: 'edge' }], { upsert: true, threads: 2 });
    assert.strictEqual(imp.imported, 1);
    await nbase.remember('mem:1', 'fact', { vector: [1, 0], category: 'prefs', agentId: 'a1' });
    await nbase.recall('fact', { vector: [1, 0], category: 'prefs', agentId: 'a1' });
    await nbase.recall('fact', { category: 'prefs', agentId: 'a1' });
    await nbase.listMemories({ category: 'prefs', agentId: 'a1' });
    await nbase.forget('mem:1');
    const mcp = nbase.mcpConfig({ serverName: 'local-nbase' });
    assert.deepStrictEqual(mcp.mcpServers['local-nbase'], { command: 'nbase-mcp', args: ['--url', 'http://localhost:1307'] });
    assert.ok(calls.some((c) => c.key === 'POST /api/vectors/upsert' && c.body.metadata.kind === 'agent_memory'));
    assert.ok(calls.some((c) => c.key === 'POST /api/admin/cache' && c.body.max_entries === 128));
  });

  await atest('AdapterTableClient forwards NBase collection, hybrid text, rerank, and textField upsert options', async () => {
    const { db, nbaseCalls, execCalls } = setupAdapter({
      'POST /api/collections/kb_v2/search/hybrid': {
        body: { results: [{ id: 'User:u1', distance: 0.08, metadata: { an5Id: 'u1', an5Model: 'User' } }] },
      },
      'POST /api/collections/kb_v2/vectors/upsert': {
        body: { success: true, added: 1 },
      },
    });

    const rows = await db.table('User').vectorSearch({
      vector: [1, 0],
      text: 'alice profile',
      collection: 'kb_v2',
      take: 2,
      rerank: true,
      rerankingMethod: 'diversity',
      rerankLambda: 0.6,
      alpha: 0.5,
      rrfK: 60,
    });
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].email, 'alice@example.com');
    const hybridCall = nbaseCalls.find((c) => c.key === 'POST /api/collections/kb_v2/search/hybrid');
    assert.ok(hybridCall, 'vectorSearch should route hybrid query to scoped collection');
    assert.strictEqual(hybridCall.body.text, 'alice profile');
    assert.strictEqual(hybridCall.body.rerank, true);
    assert.strictEqual(hybridCall.body.rerankingMethod, 'diversity');
    assert.strictEqual(hybridCall.body.rerankLambda, 0.6);

    const { impl, calls: idxCalls } = stubFetch({
      'POST /api/collections/kb_v2/vectors/upsert': { body: { success: true, added: 1 } },
    });
    const { engine: idxEngine } = fakeEngine(() => [
      { id: 'u1', email: 'alice@example.com', bio: 'engineer', embedding: JSON.stringify([1, 0]) },
    ]);
    const idxDb = createAn5Adapter({ connectionString: 'sqlserver://localhost:1433;database=test', engine: idxEngine });
    attachNBase(idxDb, impl);
    const indexed = await idxDb.table('User').indexVectors({
      vectorField: 'embedding',
      textField: 'bio',
      collection: 'kb_v2',
      upsert: true,
    });
    assert.strictEqual(indexed.indexed, 1);
    const upsertCall = idxCalls.find((c) => c.key === 'POST /api/collections/kb_v2/vectors/upsert');
    assert.ok(upsertCall, 'indexVectors should scope to kb_v2 and upsert when requested');
    assert.strictEqual(upsertCall.body.vectors[0].text, 'engineer');
    assert.ok(execCalls.length >= 1);
  });

  await atest('upstream GitHub SDK parity: collectionExists, ensureCollection, cacheSize, default guard, and add()', async () => {
    const { nbase, calls } = client({
      'GET /api/collections/existing': { body: { name: 'existing', dim: 4, metric: 'cosine' } },
      'GET /api/collections/missing': { status: 404, body: { error: 'Not found' } },
      'POST /api/collections': { body: { name: 'missing', dim: 4, metric: 'cosine', cacheSize: 16 } },
      'GET /api/collections/broken': { status: 500, body: { error: 'Boom' } },
      'POST /api/vectors': { body: { added: 1 } },
    });
    await assert.rejects(() => nbase.deleteCollection('default'), /Cannot delete the default collection/);
    await assert.rejects(() => nbase.createCollection({ name: 'bad_cache', dim: 4, cacheSize: -1 }), /non-negative integer/);
    await assert.rejects(() => nbase.createCollection({ name: 'bad_cache2', dim: 4, cacheSize: 1.5 }), /non-negative integer/);
    assert.strictEqual(await nbase.collectionExists('existing'), true);
    assert.strictEqual(await nbase.collectionExists('missing'), false);
    await assert.rejects(() => nbase.collectionExists('broken'), /Boom/);
    const existing = await nbase.ensureCollection({ name: 'existing', dim: 4 });
    assert.strictEqual(existing.name, 'existing');
    const created = await nbase.ensureCollection({ name: 'missing', dim: 4, metric: 'cosine', cacheSize: 16 });
    assert.strictEqual(created.name, 'missing');
    await nbase.add('Doc:9', [1, 2, 3, 4], { metadata: { src: 'gh' }, text: 'github sdk' });
    const addCall = calls.find((c) => c.key === 'POST /api/vectors');
    assert.ok(addCall, 'add() should POST /api/vectors');
    assert.strictEqual(addCall.body.vectors[0].text, 'github sdk');
  });

  test('vendored NBase GitHub SDK manifest and SHA-256 checksums are valid', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { execFileSync } = require('node:child_process');
    const manifestPath = path.join(__dirname, '../typescript/src/nbase/upstream.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.strictEqual(manifest.repo, 'N2FlowJS/nbase');
    assert.strictEqual(manifest.sdkPath, 'sdk/nodejs');
    assert.match(manifest.commitSha, /^[0-9a-f]{40}$/);
    const out = execFileSync(
      process.execPath,
      [path.join(__dirname, '../scripts/sync-nbase-sdk.js'), '--check', '--offline'],
      { encoding: 'utf8' },
    );
    assert.match(out, /NBase SDK vendor OK/);
  });

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
