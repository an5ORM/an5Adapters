const assert = require('assert');
const { test } = require('node:test');
const sql = require('mssql');
const { PostgresEngine, transformPostgresParams } = require('../dist/postgres/engine.js');
const { MysqlEngine } = require('../dist/mysql/engine.js');
const { MssqlEngine, parseMssqlConnectionString } = require('../dist/mssql/engine.js');
const {
  An5Adapter,
  executorFromAdapter,
  normalizeTransactionOptions,
} = require('../dist/index.js');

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

// ─── Transaction IsolationLevel & Timeout ─────────────────────────────────────────

test('normalizeTransactionOptions validates isolationLevel, timeout, and dialect support', () => {
  assert.deepStrictEqual(normalizeTransactionOptions(undefined, 'postgres'), {});
  assert.deepStrictEqual(normalizeTransactionOptions({ isolationLevel: 'READ_COMMITTED', timeout: 250 }, 'postgres'), {
    isolationLevel: 'ReadCommitted',
    isolationSql: 'READ COMMITTED',
    timeoutMs: 250,
  });
  assert.deepStrictEqual(normalizeTransactionOptions({ isolationLevel: 'snapshot', timeout: 1.2 }, 'mssql'), {
    isolationLevel: 'Snapshot',
    isolationSql: 'SNAPSHOT',
    timeoutMs: 2,
  });

  assert.throws(() => normalizeTransactionOptions('bad', 'postgres'), /must be an object/);
  assert.throws(() => normalizeTransactionOptions({ isolationLevel: 'Bogus' }, 'postgres'), /Unsupported transaction isolationLevel/);
  assert.throws(() => normalizeTransactionOptions({ timeout: 0 }, 'postgres'), /positive finite number/);
  assert.throws(() => normalizeTransactionOptions({ timeout: Number.NaN }, 'postgres'), /positive finite number/);
  assert.throws(() => normalizeTransactionOptions({ isolationLevel: 'Snapshot' }, 'postgres'), /do not support Snapshot/);
  assert.throws(() => normalizeTransactionOptions({ isolationLevel: 'Snapshot' }, 'mysql'), /do not support Snapshot/);
  assert.throws(() => normalizeTransactionOptions({ isolationLevel: 'ReadCommitted' }, 'sqlite'), /SQLite only supports Serializable and ReadUncommitted/);
  assert.throws(() => normalizeTransactionOptions({ isolationLevel: 'RepeatableRead' }, 'sqlite'), /SQLite only supports Serializable and ReadUncommitted/);
  assert.throws(() => normalizeTransactionOptions({ isolationLevel: 'ReadCommitted' }, 'googlesheets'), /Google Sheets adapter/);
});

test('PostgresEngine.beginTransaction sets transaction-local isolationLevel and statement_timeout', async () => {
  const queries = [];
  let releasedErr;
  const fakeClient = {
    query: async (text) => {
      queries.push(text);
      return { rows: [], rowCount: 0 };
    },
    release: (err) => {
      releasedErr = err;
    },
  };
  const engine = Object.create(PostgresEngine.prototype);
  engine.dialect = 'postgres';
  engine.pool = { connect: async () => fakeClient };

  const tx = await engine.beginTransaction({ isolationLevel: 'Serializable', timeout: 450 });
  assert.deepStrictEqual(queries, [
    'BEGIN',
    'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE',
    'SET LOCAL statement_timeout = 450',
  ]);
  await tx.commit();
  assert.strictEqual(queries[queries.length - 1], 'COMMIT');
  assert.strictEqual(releasedErr, undefined);
});

test('PostgresEngine.beginTransaction rolls back and releases client if isolation setup fails', async () => {
  const queries = [];
  let releasedErr;
  const fakeClient = {
    query: async (text) => {
      queries.push(text);
      if (text.startsWith('SET TRANSACTION')) {
        throw new Error('isolation error');
      }
      return { rows: [], rowCount: 0 };
    },
    release: (err) => {
      releasedErr = err;
    },
  };
  const engine = Object.create(PostgresEngine.prototype);
  engine.dialect = 'postgres';
  engine.pool = { connect: async () => fakeClient };

  await assert.rejects(() => engine.beginTransaction({ isolationLevel: 'RepeatableRead' }), /isolation error/);
  assert.deepStrictEqual(queries, [
    'BEGIN',
    'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ',
    'ROLLBACK',
  ]);
  assert.ok(releasedErr instanceof Error && releasedErr.message === 'isolation error');
});

test('MysqlEngine.beginTransaction sets isolation before BEGIN and applies query timeout', async () => {
  const events = [];
  const fakeConn = {
    query: async (spec, values) => {
      events.push({ op: 'query', spec, values });
      return [[], { affectedRows: 0 }];
    },
    beginTransaction: async () => {
      events.push({ op: 'begin' });
    },
    commit: async () => {
      events.push({ op: 'commit' });
    },
    rollback: async () => {
      events.push({ op: 'rollback' });
    },
    release: () => {
      events.push({ op: 'release' });
    },
    destroy: () => {
      events.push({ op: 'destroy' });
    },
  };
  const engine = Object.create(MysqlEngine.prototype);
  engine.dialect = 'mysql';
  engine.pool = { getConnection: async () => fakeConn };

  const tx = await engine.beginTransaction({ isolationLevel: 'RepeatableRead', timeout: 350 });
  await tx.exec('SELECT 1');
  await tx.commit();

  assert.strictEqual(events[0].op, 'query');
  assert.strictEqual(events[0].spec, 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  assert.strictEqual(events[1].op, 'begin');
  assert.deepStrictEqual(events[2].spec, { sql: 'SELECT 1', timeout: 350 });
  assert.strictEqual(events[3].op, 'commit');
  assert.strictEqual(events[4].op, 'release');
});

test('MssqlEngine.beginTransaction forwards mapped sql.ISOLATION_LEVEL to tx.begin()', async () => {
  const beginArgs = [];
  await withFakeMssqlTransaction(
    class FakeTransaction {
      async begin(level) {
        beginArgs.push(level);
      }
      async commit() {}
      async rollback() {}
    },
    async () => {
      const engine = createFakeMssqlEngine();
      const tx = await engine.beginTransaction({ isolationLevel: 'Snapshot' });
      await tx.commit();
      assert.deepStrictEqual(beginArgs, [sql.ISOLATION_LEVEL.SNAPSHOT]);
    },
  );
});

test('Sqlite An5Adapter enforces ReadUncommitted PRAGMA inside $transaction and restores after commit/rollback', async () => {
  const adapter = new An5Adapter({ connectionString: 'sqlite::memory:' });
  await adapter.$connect();
  try {
    await adapter.$executeRaw('CREATE TABLE items (id TEXT PRIMARY KEY)');

    const duringTx = await adapter.$transaction(
      async (tx) => {
        const rows = await tx.exec('PRAGMA read_uncommitted');
        return Number(Object.values(rows[0])[0]);
      },
      { isolationLevel: 'ReadUncommitted' },
    );
    assert.strictEqual(duringTx, 1);

    const afterCommit = await adapter.exec('PRAGMA read_uncommitted');
    assert.strictEqual(Number(Object.values(afterCommit[0])[0]), 0);

    await assert.rejects(
      () => adapter.$transaction(async () => { throw new Error('boom'); }, { isolationLevel: 'ReadUncommitted' }),
      /boom/,
    );
    const afterRollback = await adapter.exec('PRAGMA read_uncommitted');
    assert.strictEqual(Number(Object.values(afterRollback[0])[0]), 0);

    const interactiveTx = await adapter.$begin({ isolationLevel: 'ReadUncommitted' });
    const interactiveRows = await interactiveTx.exec('PRAGMA read_uncommitted');
    assert.strictEqual(Number(Object.values(interactiveRows[0])[0]), 1);
    await interactiveTx.$commit();
    const afterInteractive = await adapter.exec('PRAGMA read_uncommitted');
    assert.strictEqual(Number(Object.values(afterInteractive[0])[0]), 0);
  } finally {
    await adapter.$disconnect();
  }
});

test('An5Adapter.$transaction enforces callback timeout, aborts tx handle, and rolls back', async () => {
  const adapter = new An5Adapter({ connectionString: 'sqlite::memory:' });
  await adapter.$connect();
  try {
    await adapter.$executeRaw('CREATE TABLE items (id TEXT PRIMARY KEY)');
    let capturedTx = null;
    await assert.rejects(
      () => adapter.$transaction(
        async (tx) => {
          capturedTx = tx;
          await tx.$executeRaw('INSERT INTO items (id) VALUES (?)', 'should_rollback');
          await new Promise((resolve) => setTimeout(resolve, 120));
        },
        { timeout: 25 },
      ),
      /Transaction timed out after 25ms/,
    );

    const rows = await adapter.exec('SELECT id FROM items');
    assert.deepStrictEqual(rows, []);
    await assert.rejects(() => capturedTx.exec('SELECT 1'), /Transaction timed out after 25ms/);

    const executor = executorFromAdapter(adapter);
    let observedIso;
    await executor.transaction(
      async (txExec) => {
        const res = await txExec('PRAGMA read_uncommitted');
        observedIso = Number(Object.values(res[0])[0]);
      },
      { isolationLevel: 'ReadUncommitted' },
    );
    assert.strictEqual(observedIso, 1);
  } finally {
    await adapter.$disconnect();
  }
});

// ─── Nested Savepoint Transactions ($transaction & $begin on An5AdapterTx) ────────

test('An5AdapterTx.$transaction and $begin isolate nested failures with SQLite savepoints', async () => {
  const adapter = new An5Adapter({ connectionString: 'sqlite::memory:' });
  await adapter.$connect();
  try {
    await adapter.$executeRaw('CREATE TABLE sp_items (id TEXT PRIMARY KEY)');

    await adapter.$transaction(async (tx) => {
      await tx.$executeRaw('INSERT INTO sp_items (id) VALUES (?)', 'outer_1');

      // Caught inner failure rolls back only the inner savepoint.
      await assert.rejects(
        () => tx.$transaction(async (innerTx) => {
          await innerTx.$executeRaw('INSERT INTO sp_items (id) VALUES (?)', 'inner_rolled_back');
          await innerTx.$transaction(async (deepTx) => {
            await deepTx.$executeRaw('INSERT INTO sp_items (id) VALUES (?)', 'deep_also_rolled_back');
          });
          throw new Error('inner failed');
        }),
        /inner failed/,
      );

      // Successful nested savepoint persists alongside outer transaction.
      await tx.$transaction(async (innerTx) => {
        await innerTx.$executeRaw('INSERT INTO sp_items (id) VALUES (?)', 'inner_committed');
        await assert.rejects(
          () => innerTx.$transaction(async () => {}, { isolationLevel: 'Serializable' }),
          /cannot change transaction isolationLevel/,
        );
      });

      // Interactive nested $begin() / $commit() / $rollback() savepoints.
      const spOk = await tx.$begin();
      await spOk.$executeRaw('INSERT INTO sp_items (id) VALUES (?)', 'sp_interactive_ok');
      await spOk.$commit();
      await assert.rejects(() => spOk.exec('SELECT 1'), /Transaction is already closed/);

      const spFail = await tx.$begin();
      await spFail.$executeRaw('INSERT INTO sp_items (id) VALUES (?)', 'sp_interactive_rb');
      await spFail.$rollback();

      // Nested savepoint timeout rolls back only inner savepoint and keeps outer open.
      await assert.rejects(
        () => tx.$transaction(
          async (innerTx) => {
            await innerTx.$executeRaw('INSERT INTO sp_items (id) VALUES (?)', 'inner_timeout_rb');
            await new Promise((resolve) => setTimeout(resolve, 100));
          },
          { timeout: 25 },
        ),
        /Transaction timed out after 25ms/,
      );

      // Nested executorFromAdapter preserves savepoint support too.
      const innerExec = executorFromAdapter(tx);
      await assert.rejects(
        () => innerExec.transaction(async (execTx) => {
          await execTx.executeRaw('INSERT INTO sp_items (id) VALUES (?)', ['exec_rb']);
          throw new Error('exec inner fail');
        }),
        /exec inner fail/,
      );

      await tx.$executeRaw('INSERT INTO sp_items (id) VALUES (?)', 'outer_2');
    });

    const rows = await adapter.exec('SELECT id FROM sp_items ORDER BY id ASC');
    assert.deepStrictEqual(
      rows.map((r) => r.id),
      ['inner_committed', 'outer_1', 'outer_2', 'sp_interactive_ok'],
    );

    // Outer rollback also discards committed inner savepoints, and closes unclosed child handles.
    let danglingChild = null;
    await assert.rejects(
      () => adapter.$transaction(async (tx) => {
        danglingChild = await tx.$begin();
        await danglingChild.$executeRaw('INSERT INTO sp_items (id) VALUES (?)', 'outer_aborts_inner');
        await danglingChild.$commit();
        throw new Error('outer rollback');
      }),
      /outer rollback/,
    );
    await assert.rejects(() => danglingChild.exec('SELECT 1'), /Transaction is already closed/);
    const afterOuterRb = await adapter.exec('SELECT id FROM sp_items ORDER BY id ASC');
    assert.strictEqual(afterOuterRb.length, 4);
  } finally {
    await adapter.$disconnect();
  }
});

test('An5AdapterTx savepoint SQL uses SAVEPOINT/RELEASE for postgres/mysql and SAVE/ROLLBACK TRANSACTION for mssql', async () => {
  const makeFakeAdapter = (dialect) => {
    const queries = [];
    const adapter = new An5Adapter({
      engine: {
        dialect,
        exec: async () => [],
        executeRaw: async () => 0,
        connect: async () => {},
        disconnect: async () => {},
        beginTransaction: async () => ({
          exec: async (q) => { queries.push(q); return []; },
          executeRaw: async (q) => { queries.push(q); return 0; },
          commit: async () => { queries.push('COMMIT'); },
          rollback: async () => { queries.push('ROLLBACK'); },
        }),
      },
    });
    return { adapter, queries };
  };

  for (const dialect of ['postgres', 'mysql']) {
    const { adapter, queries } = makeFakeAdapter(dialect);
    await adapter.$transaction(async (tx) => {
      await tx.$transaction(async () => {});
      await tx.$transaction(async () => { throw new Error('abort inner'); }).catch(() => {});
    });
    assert.deepStrictEqual(queries, [
      'SAVEPOINT an5_sp_1',
      'RELEASE SAVEPOINT an5_sp_1',
      'SAVEPOINT an5_sp_2',
      'ROLLBACK TO SAVEPOINT an5_sp_2',
      'RELEASE SAVEPOINT an5_sp_2',
      'COMMIT',
    ]);
  }

  const mssql = makeFakeAdapter('mssql');
  await mssql.adapter.$transaction(async (tx) => {
    await tx.$transaction(async () => {});
    await tx.$transaction(async () => { throw new Error('abort inner'); }).catch(() => {});
  });
  assert.deepStrictEqual(mssql.queries, [
    'SAVE TRANSACTION an5_sp_1',
    'SAVE TRANSACTION an5_sp_2',
    'ROLLBACK TRANSACTION an5_sp_2',
    'COMMIT',
  ]);
});
