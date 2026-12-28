const assert = require('assert');
const { test } = require('node:test');
const sql = require('mssql');
const { transformPostgresParams } = require('../dist/postgres/engine.js');
const { MssqlEngine, parseMssqlConnectionString } = require('../dist/mssql/engine.js');

// ─── transformPostgresParams ───────────────────────────────────────────────────────

test('transformPostgresParams reuses parameter indexes for repeated @name tokens', () => {
  const result = transformPostgresParams(
    'SELECT * FROM users WHERE email = @email OR backup_email = @email AND active = @active',
    { email: 'ada@example.com', active: true },
  );
  assert.strictEqual(
    result.text,
    'SELECT * FROM users WHERE email = $1 OR backup_email = $1 AND active = $2',
  );
  assert.deepStrictEqual(result.values, ['ada@example.com', true]);
});

test('transformPostgresParams ignores @name inside single-quoted literals including escaped quotes', () => {
  const result = transformPostgresParams(
    "SELECT '@name', 'it''s @name', @name FROM users",
    { name: 'Ada' },
  );
  assert.strictEqual(
    result.text,
    "SELECT '@name', 'it''s @name', $1 FROM users",
  );
  assert.deepStrictEqual(result.values, ['Ada']);
});

test('transformPostgresParams ignores @name inside -- line comments and /* */ block comments', () => {
  const query = [
    'SELECT @id -- ignore @id and @other',
    '/* also ignore @id',
    '   and @other */',
    'FROM items WHERE id = @id',
  ].join('\n');
  const result = transformPostgresParams(query, { id: 42, other: 'unused' });
  assert.strictEqual(
    result.text,
    [
      'SELECT $1 -- ignore @id and @other',
      '/* also ignore @id',
      '   and @other */',
      'FROM items WHERE id = $1',
    ].join('\n'),
  );
  assert.deepStrictEqual(result.values, [42]);
});

test('transformPostgresParams ignores @name inside dollar-quoted blocks', () => {
  const query = "SELECT $$keep @name literally$$, $tag$also @name$tag$, @name";
  const result = transformPostgresParams(query, { name: 'Ada' });
  assert.strictEqual(
    result.text,
    "SELECT $$keep @name literally$$, $tag$also @name$tag$, $1",
  );
  assert.deepStrictEqual(result.values, ['Ada']);
});

test('transformPostgresParams handles ::jsonb casts cleanly', () => {
  const result = transformPostgresParams(
    'INSERT INTO docs (data) VALUES (@payload::jsonb) RETURNING data->@key',
    { payload: '{"ok":true}', key: 'ok' },
  );
  assert.strictEqual(
    result.text,
    'INSERT INTO docs (data) VALUES ($1::jsonb) RETURNING data->$2',
  );
  assert.deepStrictEqual(result.values, ['{"ok":true}', 'ok']);
});

test('transformPostgresParams preserves unknown @missing tokens and @@ prefixes', () => {
  const result = transformPostgresParams(
    'SELECT @known, @missing, @@version WHERE id = @known',
    { known: 'value' },
  );
  assert.strictEqual(
    result.text,
    'SELECT $1, @missing, @@version WHERE id = $1',
  );
  assert.deepStrictEqual(result.values, ['value']);
});

test('transformPostgresParams maps undefined parameter values to null', () => {
  const result = transformPostgresParams(
    'INSERT INTO logs (msg) VALUES (@msg)',
    { msg: undefined },
  );
  assert.strictEqual(result.text, 'INSERT INTO logs (msg) VALUES ($1)');
  assert.deepStrictEqual(result.values, [null]);
});

test('transformPostgresParams safely handles Object.prototype parameter names', () => {
  const result = transformPostgresParams(
    'SELECT @toString, @constructor, @toString',
    { toString: 'alpha', constructor: 'beta' },
  );
  assert.strictEqual(result.text, 'SELECT $1, $2, $1');
  assert.deepStrictEqual(result.values, ['alpha', 'beta']);
});

test('parseMssqlConnectionString preserves unbracketed and bracketed IPv6 servers', () => {
  const unbracketed = parseMssqlConnectionString('Server=::1;Database=app;User Id=sa;Password=pw');
  assert.strictEqual(unbracketed.server, '::1');
  assert.strictEqual(unbracketed.port, 1433);

  const bracketed = parseMssqlConnectionString('Server=[::1]:1435;Database=app;User Id=sa;Password=pw');
  assert.strictEqual(bracketed.server, '::1');
  assert.strictEqual(bracketed.port, 1435);
});

// ─── MssqlEngine.beginTransaction ──────────────────────────────────────────────────

function withFakeMssqlTransaction(factory, fn) {
  const OriginalTransaction = sql.Transaction;
  sql.Transaction = factory;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      sql.Transaction = OriginalTransaction;
    });
}

function createFakeMssqlEngine() {
  const engine = Object.create(MssqlEngine.prototype);
  engine.dialect = 'mssql';
  engine.pool = Promise.resolve({});
  return engine;
}

test('MssqlEngine.beginTransaction attempts rollback cleanup and rethrows when begin fails', async () => {
  let rollbackCalls = 0;
  await withFakeMssqlTransaction(
    class FakeTransaction {
      async begin() {
        throw new Error('begin boom');
      }
      async commit() {}
      async rollback() {
        rollbackCalls++;
        throw new Error('cleanup noise');
      }
    },
    async () => {
      const engine = createFakeMssqlEngine();
      await assert.rejects(() => engine.beginTransaction(), /begin boom/);
      assert.strictEqual(rollbackCalls, 1);
    },
  );
});

test('MssqlEngine.beginTransaction guards double commit and skips rollback after commit', async () => {
  let commitCalls = 0;
  let rollbackCalls = 0;
  await withFakeMssqlTransaction(
    class FakeTransaction {
      async begin() {}
      async commit() {
        commitCalls++;
      }
      async rollback() {
        rollbackCalls++;
      }
    },
    async () => {
      const engine = createFakeMssqlEngine();
      const tx = await engine.beginTransaction();
      await tx.commit();
      await tx.commit();
      await tx.rollback();
      assert.strictEqual(commitCalls, 1);
      assert.strictEqual(rollbackCalls, 0);
    },
  );
});

test('MssqlEngine.beginTransaction preserves commit error and skips rollback afterward', async () => {
  let commitCalls = 0;
  let rollbackCalls = 0;
  await withFakeMssqlTransaction(
    class FakeTransaction {
      async begin() {}
      async commit() {
        commitCalls++;
        throw new Error('commit failed');
      }
      async rollback() {
        rollbackCalls++;
      }
    },
    async () => {
      const engine = createFakeMssqlEngine();
      const tx = await engine.beginTransaction();
      await assert.rejects(() => tx.commit(), /commit failed/);
      await tx.rollback();
      assert.strictEqual(commitCalls, 1);
      assert.strictEqual(rollbackCalls, 0);
    },
  );
});

test('MssqlEngine.beginTransaction guards double rollback and skips commit after rollback', async () => {
  let commitCalls = 0;
  let rollbackCalls = 0;
  await withFakeMssqlTransaction(
    class FakeTransaction {
      async begin() {}
      async commit() {
        commitCalls++;
      }
      async rollback() {
        rollbackCalls++;
      }
    },
    async () => {
      const engine = createFakeMssqlEngine();
      const tx = await engine.beginTransaction();
      await tx.rollback();
      await tx.rollback();
      await tx.commit();
      assert.strictEqual(rollbackCalls, 1);
      assert.strictEqual(commitCalls, 0);
    },
  );
});
