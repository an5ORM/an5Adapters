const assert = require('assert');
const { test } = require('node:test');
const { PostgresEngine, buildPostgresPoolConfig } = require('../dist/postgres/engine.js');

function createFakeEngine(client) {
  const engine = Object.create(PostgresEngine.prototype);
  engine.dialect = 'postgres';
  engine.pool = {
    connect: async () => client,
  };
  return engine;
}

test('buildPostgresPoolConfig forwards connectionTimeout for URI strings', () => {
  const cfg = buildPostgresPoolConfig({
    connectionString: 'postgres://user:pass@localhost:5432/app',
    poolMax: 15,
    connectionTimeout: 4500,
  });
  assert.strictEqual(cfg.connectionString, 'postgres://user:pass@localhost:5432/app');
  assert.strictEqual(cfg.max, 15);
  assert.strictEqual(cfg.connectionTimeoutMillis, 4500);
});

test('buildPostgresPoolConfig parses unbracketed and bracketed IPv6 ADO hosts cleanly', () => {
  const unbracketed = buildPostgresPoolConfig({
    connectionString: 'Host=::1;Port=5432;Database=app;Username=postgres',
  });
  assert.strictEqual(unbracketed.host, '::1');
  assert.strictEqual(unbracketed.port, 5432);

  const v6Long = buildPostgresPoolConfig({
    connectionString: 'Host=2001:db8::1;Database=app',
  });
  assert.strictEqual(v6Long.host, '2001:db8::1');
  assert.strictEqual(v6Long.port, undefined);

  const bracketed = buildPostgresPoolConfig({
    connectionString: 'Host=[::1]:5433;Database=app',
  });
  assert.strictEqual(bracketed.host, '::1');
  assert.strictEqual(bracketed.port, 5433);
});

test('beginTransaction releases client when BEGIN fails', async () => {
  const releases = [];
  const engine = createFakeEngine({
    query: async (sql) => {
      if (sql === 'BEGIN') throw new Error('begin boom');
    },
    release: (err) => releases.push(err),
  });

  await assert.rejects(() => engine.beginTransaction(), /begin boom/);
  assert.strictEqual(releases.length, 1);
  assert.match(releases[0].message, /begin boom/);
});

test('beginTransaction releases client once when COMMIT fails', async () => {
  const releases = [];
  const engine = createFakeEngine({
    query: async (sql) => {
      if (sql === 'COMMIT') throw new Error('deferred constraint failure');
      return { rows: [], rowCount: 0 };
    },
    release: (err) => releases.push(err),
  });

  const tx = await engine.beginTransaction();
  await assert.rejects(() => tx.commit(), /deferred constraint failure/);
  await tx.rollback().catch(() => {});
  assert.strictEqual(releases.length, 1);
  assert.strictEqual(releases[0], undefined);
});

test('beginTransaction destroys client when ROLLBACK fails and guards double release', async () => {
  const releases = [];
  const engine = createFakeEngine({
    query: async (sql) => {
      if (sql === 'ROLLBACK') throw new Error('socket closed');
      return { rows: [], rowCount: 0 };
    },
    release: (err) => releases.push(err),
  });

  const tx = await engine.beginTransaction();
  await assert.rejects(() => tx.rollback(), /socket closed/);
  await assert.rejects(() => tx.rollback(), /socket closed/);
  assert.strictEqual(releases.length, 1);
  assert.match(releases[0].message, /socket closed/);
});

test('An5Adapter.$transaction preserves original error when rollback throws', async () => {
  const { An5Adapter } = require('../dist/index.js');
  const fakeEngine = {
    dialect: 'postgres',
    vectorSupport: null,
    beginTransaction: async () => ({
      exec: async () => [],
      executeRaw: async () => 0,
      commit: async () => {},
      rollback: async () => { throw new Error('rollback socket dead'); },
    }),
  };
  const adapter = Object.create(An5Adapter.prototype);
  adapter.dialect = 'postgres';
  adapter._engine = fakeEngine;

  await assert.rejects(
    () => adapter.$transaction(async () => { throw new Error('application constraint failure'); }),
    /application constraint failure/
  );
});

test('Postgres vectorSearch filters IS NOT NULL with parenthesized where and handles take <= 0', async () => {
  const { An5Adapter, setAdapterMetadata } = require('../dist/index.js');
  const queries = [];
  const fakeEngine = {
    dialect: 'postgres',
    vectorSupport: null,
    exec: async (sql, params) => {
      queries.push({ sql, params });
      return [{ id: '1', distance: 0.1 }];
    },
    executeRaw: async () => 0,
  };
  setAdapterMetadata({
    modelToTable: { VecDoc: 'vec_docs' },
    modelFields: { VecDoc: { id: { ts: 'string' }, embedding: { ts: 'number[]' } } },
  });
  const adapter = Object.create(An5Adapter.prototype);
  adapter.dialect = 'postgres';
  adapter._engine = fakeEngine;

  const docs = adapter.table('VecDoc');
  assert.deepStrictEqual(await docs.vectorSearch({ vector: [1, 0], take: 0 }), []);
  assert.strictEqual(queries.length, 0);

  const rows = await docs.vectorSearch({
    vector: [1, 0],
    where: { OR: [{ id: '1' }, { id: '2' }] },
    take: 5,
  });
  assert.strictEqual(rows.length, 1);
  assert.match(queries[0].sql, /WHERE "embedding" IS NOT NULL AND \(\("id" = @or_0_id OR "id" = @or_1_id\)\)/);
});

test('An5AdapterTx exposes view() inside $transaction and vectorStrategy reads _engine', async () => {
  const { An5Adapter, setAdapterMetadata } = require('../dist/index.js');
  const seenSql = [];
  const txHandle = {
    exec: async (sql) => {
      seenSql.push(sql);
      return [{ id: '1' }];
    },
    executeRaw: async () => 0,
    commit: async () => {},
    rollback: async () => {},
  };
  const fakeEngine = {
    dialect: 'sqlite',
    vectorSupport: { options: { vectorStrategy: 'udf' } },
    beginTransaction: async () => txHandle,
  };
  setAdapterMetadata({
    modelToTable: { activeUserView: 'active_users_v' },
    modelFields: { activeUserView: { id: { ts: 'string' } } },
  });
  const adapter = Object.create(An5Adapter.prototype);
  adapter.dialect = 'sqlite';
  adapter._engine = fakeEngine;
  adapter._engineConfig = {};

  assert.strictEqual(adapter.vectorStrategy, 'udf');

  const viewRows = await adapter.$transaction(async (tx) => tx.view('activeUserView').findMany());
  assert.deepStrictEqual(viewRows, [{ id: '1' }]);
  assert.match(seenSql[0], /FROM \[active_users_v\]/);
});
