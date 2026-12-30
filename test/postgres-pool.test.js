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

test('buildPostgresPoolConfig parses space-delimited libpq keyword strings and quoted passwords', () => {
  const libpq = buildPostgresPoolConfig({
    connectionString: "host=db.internal port=5432 dbname=an5_app user=alice password='p w;1' sslmode=verify-full connect_timeout=7",
    poolMax: 12,
  });
  assert.strictEqual(libpq.host, 'db.internal');
  assert.strictEqual(libpq.port, 5432);
  assert.strictEqual(libpq.database, 'an5_app');
  assert.strictEqual(libpq.user, 'alice');
  assert.strictEqual(libpq.password, 'p w;1');
  assert.deepStrictEqual(libpq.ssl, { rejectUnauthorized: true });
  assert.strictEqual(libpq.connectionTimeoutMillis, 7000);
  assert.strictEqual(libpq.max, 12);

  const adoQuoted = buildPostgresPoolConfig({
    connectionString: 'Host=pg.internal;Port=5433;DbName=app;User ID=bob;Password="semi;pass";SSL Mode=Require',
  });
  assert.strictEqual(adoQuoted.host, 'pg.internal');
  assert.strictEqual(adoQuoted.port, 5433);
  assert.strictEqual(adoQuoted.database, 'app');
  assert.strictEqual(adoQuoted.user, 'bob');
  assert.strictEqual(adoQuoted.password, 'semi;pass');
  assert.deepStrictEqual(adoQuoted.ssl, { rejectUnauthorized: false });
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

test('Postgres adapter encodes VECTOR(n) writes as JSON literals and decodes returned vectors while keeping TEXT[] untouched', async () => {
  const { An5Adapter, setAdapterMetadata, isVectorField } = require('../dist/index.js');
  assert.strictEqual(isVectorField({ ts: 'number[] | string', sql: 'VECTOR(3)' }), true);
  assert.strictEqual(isVectorField({ ts: 'string[]', sql: 'TEXT[]' }), false);

  const recorded = [];
  const fakeEngine = {
    dialect: 'postgres',
    vectorSupport: null,
    exec: async (sql, params) => {
      recorded.push({ kind: 'exec', sql, params });
      return [{ id: 1, tags: ['a', 'b'], embedding: '[0.25,-0.5,3]', distance: 0.05 }];
    },
    executeRaw: async (sql, params) => {
      recorded.push({ kind: 'raw', sql, params });
      return 1;
    },
  };

  setAdapterMetadata({
    modelToTable: { PgVectorDoc: 'pg_vector_docs' },
    modelFields: {
      PgVectorDoc: {
        id: { ts: 'number', sql: 'INTEGER', isId: true },
        tags: { ts: 'string[]', sql: 'TEXT[]' },
        embedding: { ts: 'number[] | string', sql: 'VECTOR(3)' },
      },
    },
  });

  const adapter = Object.create(An5Adapter.prototype);
  adapter.dialect = 'postgres';
  adapter._engine = fakeEngine;
  adapter._engineConfig = {};
  const docs = adapter.table('PgVectorDoc');

  const created = await docs.create({ data: { tags: ['a', 'b'], embedding: [0.25, -0.5, 3] } });
  assert.match(recorded[0].sql, /INSERT INTO "pg_vector_docs"/);
  assert.deepStrictEqual(recorded[0].params.c_tags, ['a', 'b']);
  assert.strictEqual(recorded[0].params.c_embedding, '[0.25,-0.5,3]');
  assert.deepStrictEqual(created.embedding, [0.25, -0.5, 3]);

  await docs.update({ where: { id: 1 }, data: { embedding: [1, 0, 0] } });
  assert.strictEqual(recorded[1].params.s_embedding, '[1,0,0]');

  const searched = await docs.vectorSearch({ vector: [1, 0, 0], take: 2 });
  assert.deepStrictEqual(searched[0].embedding, [0.25, -0.5, 3]);

  await assert.rejects(() => docs.create({ data: { embedding: [1, Number.NaN, 0] } }), /finite numbers/);
  await assert.rejects(() => docs.vectorSearch({ vector: [1, Number.POSITIVE_INFINITY, 0] }), /finite numbers/);
});

test('Postgres createMany skipDuplicates batches with ON CONFLICT DO NOTHING and uses SAVEPOINT inside $transaction fallback', async () => {
  const { An5Adapter, setAdapterMetadata } = require('../dist/index.js');
  const seen = [];
  const dupErr = Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });

  const txHandle = {
    exec: async (sql, params) => {
      seen.push({ kind: 'exec', sql, params });
      if (params && params.c_id === 'dup') throw dupErr;
      if (sql.startsWith('INSERT INTO')) return [{ id: params?.c_id || 'ok' }];
      return [];
    },
    executeRaw: async (sql, params) => {
      seen.push({ kind: 'executeRaw', sql, params });
      if (sql.includes('ON CONFLICT DO NOTHING')) return 1;
      return 0;
    },
    commit: async () => {},
    rollback: async () => {},
  };

  setAdapterMetadata({
    modelToTable: { PgDedup: 'pg_dedups' },
    modelFields: {
      PgDedup: {
        id: { ts: 'string', sql: 'VARCHAR(64)', isId: true },
        note: { ts: 'string', sql: 'TEXT' },
      },
    },
  });

  try {
    const adapter = Object.create(An5Adapter.prototype);
    adapter.dialect = 'postgres';
    adapter._engine = { dialect: 'postgres', vectorSupport: null, beginTransaction: async () => txHandle };
    adapter._engineConfig = {};

    await adapter.$transaction(async (tx) => {
      // Homogeneous batch inside transaction emits ON CONFLICT DO NOTHING and avoids 25P02.
      const batchRes = await tx.table('PgDedup').createMany({
        data: [
          { id: 'dup', note: 'first' },
          { id: 'ok', note: 'second' },
        ],
        skipDuplicates: true,
      });
      assert.deepStrictEqual(batchRes, { count: 1 });
      assert.match(seen.at(-1).sql, /^INSERT INTO "pg_dedups" \("id", "note"\) VALUES .* ON CONFLICT DO NOTHING$/);

      // Heterogeneous rows inside transaction use SAVEPOINT / ROLLBACK TO SAVEPOINT / RELEASE SAVEPOINT.
      seen.length = 0;
      const mixedRes = await tx.table('PgDedup').createMany({
        data: [
          { id: 'dup', note: 'one' },
          { id: 'ok' },
        ],
        skipDuplicates: true,
      });
      assert.deepStrictEqual(mixedRes, { count: 1 });
      const savepointOps = seen.filter((s) => s.kind === 'executeRaw').map((s) => s.sql);
      assert.deepStrictEqual(savepointOps, [
        'SAVEPOINT an5_skip_dup',
        'ROLLBACK TO SAVEPOINT an5_skip_dup',
        'RELEASE SAVEPOINT an5_skip_dup',
        'SAVEPOINT an5_skip_dup',
        'RELEASE SAVEPOINT an5_skip_dup',
      ]);
    });
  } finally {
    setAdapterMetadata({});
  }
});

test('Postgres update and upsert reject empty filters and recover from concurrent duplicate create via SAVEPOINT', async () => {
  const { An5Adapter, setAdapterMetadata } = require('../dist/index.js');
  const dupErr = Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
  const events = [];
  let rowNote = null;

  const txHandle = {
    exec: async (sql, params) => {
      events.push({ kind: 'exec', sql, params });
      if (sql.startsWith('SELECT') && rowNote !== null) {
        return [{ id: 'u1', note: rowNote }];
      }
      if (sql.startsWith('INSERT INTO')) {
        // First INSERT simulates a concurrent insert race before our SELECT saw it.
        if (rowNote === null) {
          rowNote = 'raced-in';
          throw dupErr;
        }
        return [{ id: 'u1', note: params?.c_note }];
      }
      return [];
    },
    executeRaw: async (sql, params) => {
      events.push({ kind: 'executeRaw', sql, params });
      if (sql.startsWith('UPDATE')) {
        rowNote = params?.s_note ?? rowNote;
        return 1;
      }
      return 0;
    },
    commit: async () => {},
    rollback: async () => {},
  };

  setAdapterMetadata({
    modelToTable: { PgUpsert: 'pg_upserts' },
    modelFields: {
      PgUpsert: {
        id: { ts: 'string', sql: 'VARCHAR(64)', isId: true },
        note: { ts: 'string', sql: 'TEXT' },
      },
    },
  });

  try {
    const adapter = Object.create(An5Adapter.prototype);
    adapter.dialect = 'postgres';
    adapter._engine = { dialect: 'postgres', vectorSupport: null, beginTransaction: async () => txHandle };
    adapter._engineConfig = {};

    const table = adapter.table('PgUpsert');
    await assert.rejects(() => table.update({ where: {}, data: { note: 'x' } }), /update requires a non-empty where filter/);
    await assert.rejects(() => table.upsert({ where: { id: undefined }, create: { id: 'u1', note: 'a' }, update: { note: 'b' } }), /upsert requires a non-empty where filter/);

    const result = await adapter.$transaction(async (tx) => tx.table('PgUpsert').upsert({
      where: { id: 'u1' },
      create: { id: 'u1', note: 'created' },
      update: { note: 'updated-after-race' },
    }));
    assert.deepStrictEqual(result, { id: 'u1', note: 'updated-after-race' });
    const rawSql = events.filter((e) => e.kind === 'executeRaw').map((e) => e.sql);
    assert.deepStrictEqual(rawSql.slice(0, 3), [
      'SAVEPOINT an5_upsert',
      'ROLLBACK TO SAVEPOINT an5_upsert',
      'RELEASE SAVEPOINT an5_upsert',
    ]);
    assert.match(rawSql[3], /^UPDATE "pg_upserts" SET "note" = @s_note WHERE "id" = @w_id$/);
  } finally {
    setAdapterMetadata({});
  }
});

test('Postgres vectorSearch wraps native query in SAVEPOINT inside $transaction and falls back cleanly on missing pgvector', async () => {
  const { An5Adapter, setAdapterMetadata } = require('../dist/index.js');
  const events = [];
  let failWithNonVectorError = false;

  const txHandle = {
    exec: async (sql) => {
      events.push({ kind: 'exec', sql });
      if (sql.includes('<=>')) {
        if (failWithNonVectorError) {
          throw new Error('permission denied for relation pg_vec_docs');
        }
        throw new Error('operator does not exist: text <=> vector');
      }
      if (sql.includes('WHERE "id" = @id')) {
        return [{ id: 'v2', embedding: '[1, 0, 0]' }];
      }
      if (sql.startsWith('SELECT * FROM "pg_vec_docs"')) {
        return [
          { id: 'v1', embedding: '[0, 1, 0]' },
          { id: 'v2', embedding: '[1, 0, 0]' },
        ];
      }
      return [];
    },
    executeRaw: async (sql) => {
      events.push({ kind: 'executeRaw', sql });
      return 0;
    },
    commit: async () => {},
    rollback: async () => {},
  };

  setAdapterMetadata({
    modelToTable: { PgVecDoc: 'pg_vec_docs' },
    modelFields: {
      PgVecDoc: {
        id: { ts: 'string', sql: 'TEXT', isId: true },
        embedding: { ts: 'number[] | string', sql: 'VECTOR(3)' },
      },
    },
  });

  try {
    const adapter = Object.create(An5Adapter.prototype);
    adapter.dialect = 'postgres';
    adapter._engine = { dialect: 'postgres', vectorSupport: null, beginTransaction: async () => txHandle };
    adapter._engineConfig = {};

    const ranked = await adapter.$transaction(async (tx) => {
      const docs = tx.table('PgVecDoc');
      const hits = await docs.vectorSearch({ vector: [1, 0, 0], take: 1, vectorField: 'embedding' });
      const row = await docs.findFirst({ where: { id: 'v2' } });
      return { hits, row };
    });

    assert.strictEqual(ranked.hits.length, 1);
    assert.strictEqual(ranked.hits[0].id, 'v2');
    assert.ok(ranked.row && ranked.row.id === 'v2');
    assert.deepStrictEqual(
      events.filter((e) => e.kind === 'executeRaw').map((e) => e.sql),
      [
        'SAVEPOINT an5_vector_search',
        'ROLLBACK TO SAVEPOINT an5_vector_search',
        'RELEASE SAVEPOINT an5_vector_search',
      ]
    );

    events.length = 0;
    failWithNonVectorError = true;
    await assert.rejects(
      () => adapter.$transaction((tx) => tx.table('PgVecDoc').vectorSearch({ vector: [1, 0, 0], take: 1 })),
      /permission denied/
    );
    assert.deepStrictEqual(
      events.filter((e) => e.kind === 'executeRaw').map((e) => e.sql),
      [
        'SAVEPOINT an5_vector_search',
        'ROLLBACK TO SAVEPOINT an5_vector_search',
        'RELEASE SAVEPOINT an5_vector_search',
      ]
    );
  } finally {
    setAdapterMetadata({});
  }
});

test('TypeScript adapter serializes and decodes JSON/JSONB objects, arrays, booleans, and { set } updates across PostgreSQL and SQLite', async () => {
  const { An5Adapter, setAdapterMetadata } = require('../dist/index.js');
  setAdapterMetadata({
    modelToTable: { JsonDoc: '"json_docs"' },
    modelFields: {
      JsonDoc: {
        id: { ts: 'string', sql: 'TEXT', isId: true },
        payload: { ts: 'any', sql: 'JSONB' },
        tags: { ts: 'any?', sql: 'JSON' },
      },
    },
  });

  try {
    const writes = [];
    const pgAdapter = new An5Adapter({ connectionString: 'postgres://u:p@localhost:5432/app' });
    pgAdapter._engine = {
      dialect: 'postgres',
      exec: async (sql, params) => {
        writes.push({ sql, params });
        if (sql.includes('INSERT')) {
          return [{ id: params.c_id, payload: params.c_payload, tags: params.c_tags }];
        }
        return [{ id: 'j1', payload: '{"role":"admin","active":true}', tags: '["pg","jsonb"]' }];
      },
      executeRaw: async (sql, params) => {
        writes.push({ sql, params });
        return 1;
      },
      connect: async () => {},
      disconnect: async () => {},
      beginTransaction: async () => { throw new Error('unused'); },
    };

    const created = await pgAdapter.table('JsonDoc').create({
      data: { id: 'j1', payload: { role: 'admin', active: true }, tags: ['pg', 'jsonb'] },
    });
    assert.strictEqual(typeof writes[0].params.c_payload, 'string');
    assert.strictEqual(writes[0].params.c_payload, '{"role":"admin","active":true}');
    assert.strictEqual(writes[0].params.c_tags, '["pg","jsonb"]');
    assert.deepStrictEqual(created.payload, { role: 'admin', active: true });
    assert.deepStrictEqual(created.tags, ['pg', 'jsonb']);

    await pgAdapter.table('JsonDoc').update({
      where: { id: 'j1' },
      data: { payload: { set: ['updated', 2] }, tags: true },
    });
    const updateWrite = writes.find((w) => w.sql.startsWith('UPDATE '));
    assert.ok(updateWrite);
    assert.strictEqual(updateWrite.params.s_payload_set, '["updated",2]');
    assert.strictEqual(updateWrite.params.s_tags, 'true');

    await pgAdapter.table('JsonDoc').updateMany({
      where: { id: 'j1' },
      data: { tags: { set: { nested: [1, 2] } } },
    });
    const updateManyWrite = writes.filter((w) => w.sql.startsWith('UPDATE '))[1];
    assert.ok(updateManyWrite);
    assert.strictEqual(updateManyWrite.params.s_tags_set, '{"nested":[1,2]}');

    const sqliteDb = new An5Adapter({ connectionString: ':memory:' });
    await sqliteDb.$connect();
    await sqliteDb._executeRaw('CREATE TABLE json_docs (id TEXT PRIMARY KEY, payload JSON NOT NULL, tags JSON)');
    const sqliteRow = await sqliteDb.table('JsonDoc').create({
      data: { id: 's1', payload: { nested: [1, 2] }, tags: ['sqlite', 'json'] },
    });
    assert.deepStrictEqual(sqliteRow.payload, { nested: [1, 2] });
    assert.deepStrictEqual(sqliteRow.tags, ['sqlite', 'json']);
    const sqliteFound = await sqliteDb.table('JsonDoc').findMany({ orderBy: { id: 'asc' } });
    assert.deepStrictEqual(sqliteFound[0].payload, { nested: [1, 2] });
    await sqliteDb.$disconnect();
  } finally {
    setAdapterMetadata({});
  }
});

test('TypeScript adapter quotes camelCase aggregate and groupBy aliases for PostgreSQL', async () => {
  const { An5Adapter, setAdapterMetadata } = require('../dist/index.js');
  setAdapterMetadata({
    modelToTable: { OrderLine: '"order_lines"' },
    modelFields: {
      OrderLine: {
        id: { ts: 'string', sql: 'TEXT', isId: true },
        groupTag: { ts: 'string', sql: 'TEXT' },
        totalAmount: { ts: 'number', sql: 'INT' },
        optionalNote: { ts: 'string?', sql: 'TEXT' },
      },
    },
  });

  try {
    const queries = [];
    const pgAdapter = new An5Adapter({ connectionString: 'postgres://u:p@localhost:5432/app' });
    pgAdapter._engine = {
      dialect: 'postgres',
      exec: async (sql) => {
        queries.push(sql);
        if (sql.includes('GROUP BY')) {
          assert.match(sql, /AS "_count"/);
          assert.match(sql, /COUNT\("optionalNote"\) AS "_count_optionalNote"/);
          assert.match(sql, /SUM\("totalAmount"\) AS "_sum_totalAmount"/);
          assert.match(sql, /AVG\("totalAmount"\) AS "_avg_totalAmount"/);
          assert.match(sql, /MIN\("totalAmount"\) AS "_min_totalAmount"/);
          assert.match(sql, /MAX\("totalAmount"\) AS "_max_totalAmount"/);
          return [
            {
              groupTag: 'vip',
              _count: '2',
              _count_optionalNote: '1',
              _sum_totalAmount: '150',
              _avg_totalAmount: '75.0',
              _min_totalAmount: 50,
              _max_totalAmount: 100,
            },
          ];
        }
        assert.match(sql, /AS "cnt_all"/);
        assert.match(sql, /COUNT\("optionalNote"\) AS "cnt_optionalNote"/);
        assert.match(sql, /SUM\("totalAmount"\) AS "sum_totalAmount"/);
        assert.match(sql, /AVG\("totalAmount"\) AS "avg_totalAmount"/);
        assert.match(sql, /MIN\("totalAmount"\) AS "min_totalAmount"/);
        assert.match(sql, /MAX\("totalAmount"\) AS "max_totalAmount"/);
        return [
          {
            cnt_all: '2',
            cnt_optionalNote: '1',
            sum_totalAmount: '150',
            avg_totalAmount: '75.0',
            min_totalAmount: 50,
            max_totalAmount: 100,
          },
        ];
      },
      executeRaw: async () => 1,
      connect: async () => {},
      disconnect: async () => {},
      beginTransaction: async () => { throw new Error('unused'); },
    };

    const agg = await pgAdapter.table('OrderLine').aggregate({
      _count: { _all: true, optionalNote: true },
      _sum: { totalAmount: true },
      _avg: { totalAmount: true },
      _min: { totalAmount: true },
      _max: { totalAmount: true },
    });
    assert.deepStrictEqual(agg, {
      _count: { _all: 2, optionalNote: 1 },
      _sum: { totalAmount: 150 },
      _avg: { totalAmount: 75 },
      _min: { totalAmount: 50 },
      _max: { totalAmount: 100 },
    });

    const grouped = await pgAdapter.table('OrderLine').groupBy({
      by: ['groupTag'],
      _count: { _all: true, optionalNote: true },
      _sum: { totalAmount: true },
      _avg: { totalAmount: true },
      _min: { totalAmount: true },
      _max: { totalAmount: true },
      having: { _sum: { totalAmount: { gte: 100 } } },
    });
    assert.strictEqual(grouped.length, 1);
    assert.strictEqual(grouped[0].groupTag, 'vip');
    assert.deepStrictEqual(grouped[0]._count, { _all: 2, optionalNote: 1 });
    assert.deepStrictEqual(grouped[0]._sum, { totalAmount: 150 });
    assert.deepStrictEqual(grouped[0]._avg, { totalAmount: 75 });
    assert.deepStrictEqual(grouped[0]._min, { totalAmount: 50 });
    assert.deepStrictEqual(grouped[0]._max, { totalAmount: 100 });
    assert.strictEqual(queries.length, 2);
  } finally {
    setAdapterMetadata({});
  }
});

test('Postgres TableClient.update preserves return record when where columns or PK change', async () => {
  const { An5Adapter, setAdapterMetadata } = require('../dist/index.js');

  setAdapterMetadata({
    modelToTable: { PgAccount: 'pg_accounts' },
    modelFields: {
      PgAccount: {
        id: { ts: 'string', sql: 'VARCHAR(64)', isId: true },
        email: { ts: 'string', sql: 'TEXT' },
        version: { ts: 'number', sql: 'INT' },
      },
    },
  });

  try {
    let row = { id: 'acc-1', email: 'old@example.com', version: 1 };
    const sqlLog = [];
    const pgAdapter = Object.create(An5Adapter.prototype);
    pgAdapter.dialect = 'postgres';
    pgAdapter._engine = {
      dialect: 'postgres',
      vectorSupport: null,
      exec: async (sql, params) => {
        sqlLog.push({ op: 'exec', sql, params });
        if (params?.email === row.email || params?.id === row.id) {
          return [{ ...row }];
        }
        return [];
      },
      executeRaw: async (sql, params) => {
        sqlLog.push({ op: 'executeRaw', sql, params });
        if (sql.startsWith('UPDATE ')) {
          if (params?.w_email !== undefined && params.w_email !== row.email) return 0;
          if (params?.w_id !== undefined && params.w_id !== row.id) return 0;
          if (params?.s_email_set !== undefined) row = { ...row, email: params.s_email_set };
          else if (params?.s_email !== undefined) row = { ...row, email: params.s_email };
          if (params?.s_id !== undefined) row = { ...row, id: params.s_id };
          if (params?.s_version_inc !== undefined) row = { ...row, version: row.version + params.s_version_inc };
          return 1;
        }
        return 0;
      },
      connect: async () => {},
      disconnect: async () => {},
      beginTransaction: async () => { throw new Error('unused'); },
    };

    const accounts = pgAdapter.table('PgAccount');
    const updatedEmail = await accounts.update({
      where: { email: 'old@example.com' },
      data: { email: { set: 'new@example.com' }, version: { increment: 1 } },
    });
    assert.deepStrictEqual(updatedEmail, { id: 'acc-1', email: 'new@example.com', version: 2 });

    const updatedPk = await accounts.update({
      where: { id: 'acc-1' },
      data: { id: 'acc-2' },
      select: { id: true, email: true },
    });
    assert.deepStrictEqual(updatedPk, { id: 'acc-2', email: 'new@example.com' });

    const noPreSelectCount = sqlLog.length;
    const fastPath = await accounts.update({
      where: { id: 'acc-2' },
      data: { version: { increment: 1 } },
    });
    assert.deepStrictEqual(fastPath, { id: 'acc-2', email: 'new@example.com', version: 3 });
    assert.strictEqual(sqlLog.length - noPreSelectCount, 2);
  } finally {
    setAdapterMetadata({});
  }
});

test('Postgres TableClient aggregate and groupBy accept string and array field selectors alongside maps', async () => {
  const { An5Adapter, setAdapterMetadata } = require('../dist/index.js');
  setAdapterMetadata({
    modelToTable: { OrderLine: 'order_lines' },
    modelFields: {
      OrderLine: {
        id: { ts: 'string', sql: 'VARCHAR(64)', isId: true },
        groupTag: { ts: 'string', sql: 'TEXT' },
        optionalNote: { ts: 'string', sql: 'TEXT' },
        totalAmount: { ts: 'number', sql: 'NUMERIC(10, 2)' },
      },
    },
  });

  try {
    const queries = [];
    const pgAdapter = Object.create(An5Adapter.prototype);
    pgAdapter.dialect = 'postgres';
    pgAdapter._engine = {
      dialect: 'postgres',
      vectorSupport: null,
      exec: async (sql) => {
        queries.push(sql);
        if (!sql.includes('GROUP BY')) {
          return [{
            cnt_all: '2',
            cnt_optionalNote: '1',
            sum_totalAmount: '150.00',
            avg_totalAmount: '75.00',
          }];
        }
        return [{
          groupTag: 'vip',
          _count: '2',
          _count_optionalNote: '1',
          _sum_totalAmount: '150',
          _max_totalAmount: 100,
        }];
      },
      executeRaw: async () => 0,
      connect: async () => {},
      disconnect: async () => {},
      beginTransaction: async () => { throw new Error('unused'); },
    };

    const orders = pgAdapter.table('OrderLine');
    const agg = await orders.aggregate({
      _count: ['_all', 'optionalNote'],
      _sum: ['totalAmount'],
      _avg: 'totalAmount',
    });
    assert.match(queries[0], /COUNT\("optionalNote"\) AS "cnt_optionalNote"/);
    assert.match(queries[0], /SUM\("totalAmount"\) AS "sum_totalAmount"/);
    assert.match(queries[0], /AVG\("totalAmount"\) AS "avg_totalAmount"/);
    assert.deepStrictEqual(agg, {
      _count: { _all: 2, optionalNote: 1 },
      _sum: { totalAmount: 150 },
      _avg: { totalAmount: 75 },
    });

    const grouped = await orders.groupBy({
      by: 'groupTag',
      _count: ['_all', 'optionalNote'],
      _sum: ['totalAmount'],
      _max: 'totalAmount',
    });
    assert.match(queries[1], /COUNT\("optionalNote"\) AS "_count_optionalNote"/);
    assert.match(queries[1], /SUM\("totalAmount"\) AS "_sum_totalAmount"/);
    assert.match(queries[1], /MAX\("totalAmount"\) AS "_max_totalAmount"/);
    assert.deepStrictEqual(grouped[0]._count, { _all: 2, optionalNote: 1 });
    assert.deepStrictEqual(grouped[0]._sum, { totalAmount: 150 });
    assert.deepStrictEqual(grouped[0]._max, { totalAmount: 100 });
  } finally {
    setAdapterMetadata({});
  }
});

test('Postgres TableClient vectorSearch pushes maxDistance to SQL and decodes hydrated NBase/VectorStore rows', async () => {
  const { An5Adapter, setAdapterMetadata } = require('../dist/index.js');
  setAdapterMetadata({
    modelToTable: { PgVecItem: 'pg_vec_items' },
    modelFields: {
      PgVecItem: {
        id: { ts: 'string', sql: 'VARCHAR(64)', isId: true },
        meta: { ts: 'any', sql: 'JSONB' },
        embedding: { ts: 'number[] | string', sql: 'VECTOR(3)' },
      },
    },
  });

  try {
    const seen = [];
    const pgAdapter = Object.create(An5Adapter.prototype);
    pgAdapter.dialect = 'postgres';
    pgAdapter._engine = {
      dialect: 'postgres',
      vectorSupport: null,
      exec: async (sql, params) => {
        seen.push({ sql, params });
        if (sql.includes('__an5_vec_key')) {
          return [{ id: 'v1', meta: '{"tag":"alpha"}', embedding: '[1,0,0]', __an5_vec_key: 'v1' }];
        }
        if (sql.includes('__an5_nbase_key')) {
          return [{ id: 'v1', meta: '{"tag":"nbase"}', embedding: '[1,0,0]', __an5_nbase_key: 'v1' }];
        }
        return [{ id: 'v1', meta: '{"tag":"alpha"}', embedding: '[1,0,0]', distance: 0.02 }];
      },
      executeRaw: async () => 0,
    };

    const items = pgAdapter.table('PgVecItem');
    const cosineHits = await items.vectorSearch({
      vector: [1, 0, 0],
      take: 3,
      distanceMetric: 'cosine',
      maxDistance: 0.25,
    });
    assert.match(seen[0].sql, /WHERE "embedding" IS NOT NULL AND \("embedding" <=> @query_vector::vector\) <= @max_distance ORDER BY distance ASC LIMIT 3/);
    assert.strictEqual(seen[0].params.max_distance, 0.25);
    assert.deepStrictEqual(cosineHits[0].meta, { tag: 'alpha' });
    assert.deepStrictEqual(cosineHits[0].embedding, [1, 0, 0]);

    await items.vectorSearch({
      vector: [1, 0, 0],
      take: 2,
      distanceMetric: 'dot',
      maxDistance: -0.75,
    });
    assert.match(seen[1].sql, /\("embedding" <#> @query_vector::vector\) <= @max_distance/);
    assert.strictEqual(seen[1].params.max_distance, -0.75);

    await assert.rejects(() => items.vectorSearch({ vector: [1, 0, 0], maxDistance: Number.NaN }), /finite number/);
    await assert.rejects(() => items.vectorSearch({ vector: [1, 0, 0], maxDistance: true }), /finite number/);

    // External VectorStoreProvider: maxDistance pre-filters hits and decodeVectorFields decodes JSONB/VECTOR columns
    pgAdapter.vectorStore = () => ({
      provider: 'qdrant',
      idField: 'an5Id',
      modelField: 'an5Model',
      search: async () => [
        { id: 'PgVecItem:v1', distance: 0.1, metadata: { an5Id: 'v1', an5Model: 'PgVecItem' } },
        { id: 'PgVecItem:v2', distance: 0.8, metadata: { an5Id: 'v2', an5Model: 'PgVecItem' } },
      ],
    });
    seen.length = 0;
    const extHits = await items.vectorSearch({ vector: [1, 0, 0], take: 5, maxDistance: 0.3 });
    assert.strictEqual(extHits.length, 1);
    assert.deepStrictEqual(seen[0].params, { vec_id_0: 'v1' });
    assert.deepStrictEqual(extHits[0].meta, { tag: 'alpha' });
    assert.deepStrictEqual(extHits[0].embedding, [1, 0, 0]);
  } finally {
    setAdapterMetadata({});
  }
});

test('AdapterTableClient.findMany and findFirst support distinct with ROW_NUMBER across dialects', async () => {
  const { An5Adapter, setAdapterMetadata } = require('../dist/index.js');
  setAdapterMetadata({
    modelToTable: { Event: 'events' },
    modelFields: {
      Event: {
        id: { ts: 'string', sql: 'TEXT', isId: true },
        category: { ts: 'string', sql: 'TEXT' },
        status: { ts: 'string', sql: 'TEXT' },
        score: { ts: 'number', sql: 'INT' },
      },
    },
  });

  try {
    const pgQueries = [];
    const pg = Object.create(An5Adapter.prototype);
    pg.dialect = 'postgres';
    pg._engine = {
      dialect: 'postgres',
      vectorSupport: null,
      exec: async (sql, params) => {
        pgQueries.push({ sql, params });
        return [{ id: 'e2', category: 'news', status: 'open', score: 90, __an5_rn: 1 }];
      },
      executeRaw: async () => 0,
    };

    const pgEvents = pg.table('Event');
    const rows = await pgEvents.findMany({
      where: { status: 'open' },
      distinct: ['category', 'category'],
      orderBy: [{ score: 'desc' }],
      skip: 1,
      take: 2,
    });
    assert.deepStrictEqual(rows, [{ id: 'e2', category: 'news', status: 'open', score: 90 }]);
    assert.match(
      pgQueries[0].sql,
      /^SELECT \* FROM \(SELECT \*, ROW_NUMBER\(\) OVER \(PARTITION BY "category" ORDER BY "score" DESC\) AS "__an5_rn" FROM "events" WHERE "status" = @status\) AS "__an5_distinct" WHERE "__an5_rn" = 1 ORDER BY "score" DESC LIMIT 2 OFFSET 1$/,
    );

    const firstDistinct = await pgEvents.findFirst({ distinct: 'category' });
    assert.strictEqual(firstDistinct.id, 'e2');
    assert.match(
      pgQueries[1].sql,
      /ROW_NUMBER\(\) OVER \(PARTITION BY "category"\) AS "__an5_rn"/,
    );

    const msQueries = [];
    const ms = Object.create(An5Adapter.prototype);
    ms.dialect = 'mssql';
    ms._engine = {
      dialect: 'mssql',
      vectorSupport: null,
      exec: async (sql, params) => {
        msQueries.push({ sql, params });
        return [{ id: 'e1' }];
      },
      executeRaw: async () => 0,
    };
    await ms.table('Event').findMany({ distinct: 'category', select: { id: true } });
    assert.match(
      msQueries[0].sql,
      /ROW_NUMBER\(\) OVER \(PARTITION BY \[category\] ORDER BY \(SELECT NULL\)\) AS \[__an5_rn\]/,
    );

    await assert.rejects(() => pgEvents.findMany({ distinct: '' }), /non-empty field name/);
    await assert.rejects(() => pgEvents.findMany({ distinct: ['missingField'] }), /Unknown distinct field/);
  } finally {
    setAdapterMetadata({});
  }
});

test('AdapterTableClient supports omit projection with SQL pruning, join-key preservation, writes, and validation', async () => {
  const { An5Adapter, setAdapterMetadata } = require('../dist/index.js');
  const pgQueries = [];

  setAdapterMetadata({
    modelToTable: { Account: 'accounts', Post: 'posts' },
    modelFields: {
      Account: {
        id: { ts: 'string', sql: 'VARCHAR(64)', isId: true },
        email: { ts: 'string', sql: 'TEXT' },
        secretHash: { ts: 'string', sql: 'TEXT' },
      },
      Post: {
        id: { ts: 'string', sql: 'VARCHAR(64)', isId: true },
        authorId: { ts: 'string', sql: 'VARCHAR(64)' },
        title: { ts: 'string', sql: 'TEXT' },
        internalNote: { ts: 'string', sql: 'TEXT' },
      },
    },
    relationMap: {
      Account: {
        posts: { modelName: 'Post', relationType: 'many', foreignKey: 'authorId', localKey: 'id' },
      },
    },
  });

  try {
    const pg = Object.create(An5Adapter.prototype);
    pg.dialect = 'postgres';
    pg._engine = {
      dialect: 'postgres',
      vectorSupport: null,
      exec: async (sql, params) => {
        pgQueries.push({ sql, params });
        if (sql.includes('FROM "posts"')) {
          return [{ id: 'p1', authorId: 'a1', title: 'Hello', internalNote: 'private' }];
        }
        if (sql.startsWith('INSERT INTO "accounts"')) {
          return [{ id: 'a2', email: 'b@example.com', secretHash: 'h2' }];
        }
        return [{ id: 'a1', email: 'a@example.com' }];
      },
      executeRaw: async (sql, params) => {
        pgQueries.push({ sql, params });
        return 1;
      },
    };

    const accounts = pg.table('Account');
    const safeRows = await accounts.findMany({ omit: { secretHash: true } });
    assert.deepStrictEqual(safeRows, [{ id: 'a1', email: 'a@example.com' }]);
    assert.match(pgQueries[0].sql, /^SELECT "id", "email" FROM "accounts"$/);

    // Join key (`id`) stays in SQL when omitted so `include` resolves, then gets stripped from final row.
    const withIncludedPosts = await accounts.findMany({
      omit: { id: true, secretHash: true },
      include: { posts: { omit: { internalNote: true } } },
    });
    assert.match(pgQueries[1].sql, /^SELECT "id", "email" FROM "accounts"$/);
    assert.deepStrictEqual(withIncludedPosts, [{
      email: 'a@example.com',
      posts: [{ id: 'p1', authorId: 'a1', title: 'Hello' }],
    }]);

    const created = await accounts.create({
      data: { id: 'a2', email: 'b@example.com', secretHash: 'h2' },
      omit: { secretHash: true },
    });
    assert.deepStrictEqual(created, { id: 'a1', email: 'a@example.com' });

    const deleted = await accounts.delete({
      where: { id: 'a1' },
      omit: { secretHash: true },
    });
    assert.deepStrictEqual(deleted, { id: 'a1', email: 'a@example.com' });

    await assert.rejects(
      () => accounts.findMany({ select: { id: true }, omit: { secretHash: true } }),
      /Cannot use both select and omit/,
    );
    await assert.rejects(
      () => accounts.create({ data: { id: 'a3' }, select: { id: true }, omit: { secretHash: true } }),
      /Cannot use both select and omit/,
    );
    await assert.rejects(
      () => accounts.findMany({ omit: { missingField: true } }),
      /Unknown omit field/,
    );
    await assert.rejects(
      () => accounts.findMany({ omit: { secretHash: 'yes' } }),
      /must be a boolean/,
    );
  } finally {
    setAdapterMetadata({});
  }
});

test('findFirstOrThrow and findUniqueOrThrow return rows or throw An5NotFoundError (P2025)', async () => {
  const { An5Adapter, An5NotFoundError, setAdapterMetadata } = require('../dist/index.js');
  const { An5NotFoundError: BrowserNotFoundError } = require('../dist/browser.js');
  assert.strictEqual(An5NotFoundError, BrowserNotFoundError);

  setAdapterMetadata({
    modelToTable: { Account: 'accounts' },
    modelFields: {
      Account: {
        id: { ts: 'string', sql: 'VARCHAR(64)', isId: true },
        email: { ts: 'string', sql: 'TEXT' },
      },
    },
  });

  try {
    let returnRows = [{ id: 'a1', email: 'a@example.com' }];
    const pg = Object.create(An5Adapter.prototype);
    pg.dialect = 'postgres';
    pg._engine = {
      dialect: 'postgres',
      vectorSupport: null,
      exec: async () => returnRows,
      executeRaw: async () => 0,
    };

    const accounts = pg.table('Account');
    const viewAccounts = pg.view('Account');
    assert.deepStrictEqual(await accounts.findFirstOrThrow({ where: { id: 'a1' } }), { id: 'a1', email: 'a@example.com' });
    assert.deepStrictEqual(await viewAccounts.findUniqueOrThrow({ where: { id: 'a1' } }), { id: 'a1', email: 'a@example.com' });

    returnRows = [];
    await assert.rejects(
      () => accounts.findFirstOrThrow({ where: { id: 'missing' } }),
      (err) => err instanceof An5NotFoundError && err.code === 'P2025' && err.modelName === 'Account' && err.meta?.modelName === 'Account',
    );
    await assert.rejects(
      () => viewAccounts.findUniqueOrThrow({ where: { id: 'missing' } }),
      (err) => err instanceof An5NotFoundError && err.code === 'P2025' && err.modelName === 'Account',
    );
  } finally {
    setAdapterMetadata({});
  }
});

test('AdapterTableClient builds cross-dialect cursor window SQL cleanly for forward, backward, distinct, and omit queries', async () => {
  const { An5Adapter, setAdapterMetadata } = require('../dist/index.js');
  const captured = [];

  setAdapterMetadata({
    modelToTable: { Item: 'items' },
    modelFields: {
      Item: {
        id: { ts: 'string', sql: 'VARCHAR(64)', isId: true },
        grp: { ts: 'string', sql: 'TEXT' },
        score: { ts: 'number', sql: 'INT' },
      },
    },
  });

  try {
    const pg = Object.create(An5Adapter.prototype);
    pg.dialect = 'postgres';
    pg._engine = {
      dialect: 'postgres',
      vectorSupport: null,
      exec: async (sql, params) => {
        captured.push({ dialect: 'postgres', sql, params });
        return [{ id: 'i4', grp: 'b', score: 40, __an5_c_ord: 4, __an5_c_pos: 3 }];
      },
      executeRaw: async () => 0,
    };

    const pgItems = pg.table('Item');
    const forward = await pgItems.findMany({
      where: { score: { gte: 10 } },
      cursor: { id: 'i3' },
      skip: 1,
      take: 2,
      omit: { grp: true },
    });
    assert.deepStrictEqual(forward, [{ id: 'i4', score: 40 }]);
    assert.deepStrictEqual(Object.keys(captured[0].params), ['cur_id', 'score_gte']);
    assert.match(
      captured[0].sql,
      /^SELECT "id", "score" FROM \(SELECT \*, MIN\(CASE WHEN "id" = @cur_id THEN "__an5_c_ord" END\) OVER \(\) AS "__an5_c_pos" FROM \(SELECT \*, ROW_NUMBER\(\) OVER \(ORDER BY "id" ASC\) AS "__an5_c_ord" FROM "items" WHERE "score" >= @score_gte\) AS "__an5_c_src"\) AS "__an5_c_win" WHERE "__an5_c_pos" IS NOT NULL AND "__an5_c_ord" >= "__an5_c_pos" \+ 1 AND "__an5_c_ord" < "__an5_c_pos" \+ 3 ORDER BY "__an5_c_ord" ASC$/,
    );

    const ms = Object.create(An5Adapter.prototype);
    ms.dialect = 'mssql';
    ms._engine = {
      dialect: 'mssql',
      vectorSupport: null,
      exec: async (sql, params) => {
        captured.push({ dialect: 'mssql', sql, params });
        return [{ id: 'i1', grp: 'a', score: 10, __an5_rn: 1, __an5_c_ord: 1, __an5_c_pos: 3 }];
      },
      executeRaw: async () => 0,
    };
    const backward = await ms.table('Item').findMany({
      distinct: 'grp',
      cursor: { id: 'i3' },
      orderBy: [{ score: 'asc' }, { id: 'asc' }],
      skip: 1,
      take: -2,
    });
    assert.deepStrictEqual(backward, [{ id: 'i1', grp: 'a', score: 10 }]);
    assert.match(
      captured[1].sql,
      /ROW_NUMBER\(\) OVER \(PARTITION BY \[grp\] ORDER BY \[score\] ASC, \[id\] ASC\).*\[__an5_c_ord\] >= \[__an5_c_pos\] - 2 AND \[__an5_c_ord\] <= \[__an5_c_pos\] - 1/,
    );

    assert.deepStrictEqual(await pgItems.findMany({ cursor: { id: 'i3' }, take: 0 }), []);
    await assert.rejects(() => pgItems.findMany({ cursor: {} }), /non-empty filter/);
    await assert.rejects(() => pgItems.findMany({ cursor: { unknownCol: 'x' } }), /Unknown field/);
    await assert.rejects(() => pgItems.findMany({ cursor: { id: 'i1' }, skip: -1 }), /non-negative integer/);
    await assert.rejects(() => pgItems.findMany({ cursor: { id: 'i1' }, take: 1.5 }), /must be an integer/);
  } finally {
    setAdapterMetadata({});
  }
});

test('AdapterTableClient builds createManyAndReturn and updateManyAndReturn queries across PostgreSQL, MSSQL, MySQL, and ViewClient', async () => {
  const { An5Adapter, setAdapterMetadata } = require('../dist/index.js');
  const events = [];

  setAdapterMetadata({
    modelToTable: { Account: 'accounts' },
    modelFields: {
      Account: {
        id: { ts: 'string', sql: 'VARCHAR(64)', isId: true },
        tier: { ts: 'string', sql: 'TEXT' },
        secret: { ts: 'string', sql: 'TEXT' },
      },
    },
  });

  try {
    const pg = Object.create(An5Adapter.prototype);
    pg.dialect = 'postgres';
    pg._engine = {
      dialect: 'postgres',
      vectorSupport: null,
      exec: async (sql, params) => {
        events.push({ dialect: 'postgres', op: 'exec', sql, params });
        if (sql.startsWith('INSERT')) {
          return [{ id: 'a1', tier: 'pro', secret: 's1' }];
        }
        return [{ id: 'a1', tier: 'vip', secret: 's1' }];
      },
      executeRaw: async () => 1,
    };

    const pgAccounts = pg.table('Account');
    const pgCreated = await pgAccounts.createManyAndReturn({
      data: [
        { id: 'a1', tier: 'pro', secret: 's1' },
        { id: 'a1', tier: 'pro', secret: 's2' },
      ],
      skipDuplicates: true,
      omit: { secret: true },
    });
    assert.deepStrictEqual(pgCreated, [{ id: 'a1', tier: 'pro' }]);
    assert.match(events[0].sql, /^INSERT INTO "accounts" \("id", "tier", "secret"\) VALUES \(@r0_id, @r0_tier, @r0_secret\), \(@r1_id, @r1_tier, @r1_secret\) ON CONFLICT DO NOTHING RETURNING \*$/);

    const pgUpdated = await pgAccounts.updateManyAndReturn({
      where: { tier: 'pro' },
      data: { tier: 'vip' },
      select: { id: true, tier: true },
    });
    assert.deepStrictEqual(pgUpdated, [{ id: 'a1', tier: 'vip' }]);
    assert.match(events[1].sql, /^UPDATE "accounts" SET "tier" = @s_tier WHERE "tier" = @w_tier RETURNING \*$/);

    let msTier = 'starter';
    const ms = Object.create(An5Adapter.prototype);
    ms.dialect = 'mssql';
    ms._engine = {
      dialect: 'mssql',
      vectorSupport: null,
      exec: async (sql) => {
        events.push({ dialect: 'mssql', op: 'exec', sql });
        if (sql.includes('OUTPUT INSERTED.*')) {
          throw new Error("The target table 'accounts' of the DML statement cannot have any enabled triggers if the statement contains an OUTPUT clause without an INTO clause.");
        }
        return [{ id: 'a2', tier: msTier, secret: 'sec2' }];
      },
      executeRaw: async (sql) => {
        events.push({ dialect: 'mssql', op: 'execRaw', sql });
        msTier = 'pro';
        return 1;
      },
    };
    const msUpdated = await ms.table('Account').updateManyAndReturn({
      where: { id: 'a2' },
      data: { tier: 'pro' },
      omit: { secret: true },
    });
    assert.deepStrictEqual(msUpdated, [{ id: 'a2', tier: 'pro' }]);
    assert.ok(events.some((e) => e.dialect === 'mssql' && e.op === 'exec' && e.sql.includes('OUTPUT INSERTED.*')));
    assert.ok(events.some((e) => e.dialect === 'mssql' && e.op === 'execRaw' && e.sql.startsWith('UPDATE [accounts] SET [tier] =')));

    const my = Object.create(An5Adapter.prototype);
    my.dialect = 'mysql';
    my._engine = {
      dialect: 'mysql',
      vectorSupport: null,
      exec: async (sql) => {
        events.push({ dialect: 'mysql', op: 'exec', sql });
        return [{ id: 'm1', tier: 'vip', secret: 'sec' }];
      },
      executeRaw: async (sql) => {
        events.push({ dialect: 'mysql', op: 'execRaw', sql });
        return 1;
      },
    };
    const myUpdated = await my.table('Account').updateManyAndReturn({
      where: { tier: 'pro' },
      data: { tier: 'vip' },
      omit: { secret: true },
    });
    assert.deepStrictEqual(myUpdated, [{ id: 'm1', tier: 'vip' }]);
    assert.ok(events.some((e) => e.dialect === 'mysql' && e.op === 'execRaw' && e.sql.startsWith('UPDATE `accounts` SET `tier` =')));

    await assert.rejects(() => pg.view('Account').createManyAndReturn({ data: [] }), /read-only/);
    await assert.rejects(() => pg.view('Account').updateManyAndReturn({ data: { tier: 'x' } }), /read-only/);
  } finally {
    setAdapterMetadata({});
  }
});

test('PostgresEngine and buildPostgresPoolConfig validate poolMin, handle idle pool errors safely, and support idempotent disconnect', async () => {
  const { EventEmitter } = require('node:events');
  const { An5Adapter, An5DatabaseError } = require('../dist/index.js');

  const cfg = buildPostgresPoolConfig({
    connectionString: 'postgres://user:pass@localhost:5432/app',
    poolMin: 2,
    poolMax: 10,
  });
  assert.strictEqual(cfg.min, 2);
  assert.strictEqual(cfg.max, 10);

  assert.throws(
    () => buildPostgresPoolConfig({ connectionString: 'postgres://localhost/app', poolMin: -1 }),
    /non-negative integer/,
  );
  assert.throws(
    () => buildPostgresPoolConfig({ connectionString: 'postgres://localhost/app', poolMin: 8, poolMax: 4 }),
    /poolMax must be >= poolMin/,
  );

  let endCalls = 0;
  const fakePool = new EventEmitter();
  fakePool.query = async () => ({ rows: [{ ok: 1 }], rowCount: 1 });
  fakePool.connect = async () => ({ release: () => {} });
  fakePool.end = async () => {
    endCalls++;
    if (endCalls > 1) throw new Error('Called end on pool more than once');
  };

  const idleErrors = [];
  const adapterErrors = [];
  const adapter = new An5Adapter({ connectionString: 'postgres://localhost/app' });
  adapter.$on('error', (ev) => adapterErrors.push(ev));

  const engine = Object.create(PostgresEngine.prototype);
  engine.dialect = 'postgres';
  engine.pool = null;
  engine.poolConfig = cfg;
  engine.onPoolError = (err) => {
    idleErrors.push(err);
    adapter.$emit('error', { timestamp: new Date(), query: '', duration: 0, dialect: 'postgres', error: err, message: err.message });
  };
  fakePool.on('error', (err) => engine.onPoolError?.(err));
  engine.pool = fakePool;

  await engine.connect();
  fakePool.emit('error', Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }));
  assert.strictEqual(idleErrors.length, 1);
  assert.strictEqual(adapterErrors.length, 1);
  assert.match(idleErrors[0].message, /administrator command/);
  assert.ok(An5DatabaseError);

  await engine.disconnect();
  await engine.disconnect();
  assert.strictEqual(endCalls, 1);

  // Disconnecting a never-connected An5Adapter does not open SQLite files or pools.
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const neverDbPath = path.join(os.tmpdir(), `an5-never-connected-${Date.now()}.sqlite`);
  const lazyAdapter = new An5Adapter({ connectionString: `sqlite:${neverDbPath}` });
  await lazyAdapter.$disconnect();
  await lazyAdapter.$disconnect();
  assert.strictEqual(fs.existsSync(neverDbPath), false);
});
