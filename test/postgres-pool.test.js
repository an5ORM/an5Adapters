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
