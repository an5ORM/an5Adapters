const assert = require('assert');
const { test } = require('node:test');
const { MysqlEngine } = require('../dist/mysql/engine.js');

function createFakeMysqlEngine(conn) {
  const engine = Object.create(MysqlEngine.prototype);
  engine.dialect = 'mysql';
  engine.pool = {
    getConnection: async () => conn,
  };
  return engine;
}

test('MysqlEngine.beginTransaction destroys connection when begin fails', async () => {
  let released = 0;
  let destroyed = 0;
  const engine = createFakeMysqlEngine({
    beginTransaction: async () => { throw new Error('mysql begin boom'); },
    release: () => { released++; },
    destroy: () => { destroyed++; },
  });

  await assert.rejects(() => engine.beginTransaction(), /mysql begin boom/);
  assert.strictEqual(released, 0);
  assert.strictEqual(destroyed, 1);
});

test('MysqlEngine.beginTransaction releases connection once when commit fails', async () => {
  let released = 0;
  let destroyed = 0;
  const engine = createFakeMysqlEngine({
    beginTransaction: async () => {},
    query: async () => [{ affectedRows: 0 }],
    commit: async () => { throw new Error('commit failed'); },
    rollback: async () => {},
    release: () => { released++; },
    destroy: () => { destroyed++; },
  });

  const tx = await engine.beginTransaction();
  await assert.rejects(() => tx.commit(), /commit failed/);
  await tx.rollback().catch(() => {});
  assert.strictEqual(released, 1);
  assert.strictEqual(destroyed, 0);
});

test('MysqlEngine.beginTransaction destroys connection when rollback fails and guards double release', async () => {
  let released = 0;
  let destroyed = 0;
  const engine = createFakeMysqlEngine({
    beginTransaction: async () => {},
    query: async () => [{ affectedRows: 0 }],
    commit: async () => {},
    rollback: async () => { throw new Error('socket lost'); },
    release: () => { released++; },
    destroy: () => { destroyed++; },
  });

  const tx = await engine.beginTransaction();
  await assert.rejects(() => tx.rollback(), /socket lost/);
  await assert.rejects(() => tx.rollback(), /socket lost/);
  assert.strictEqual(released, 0);
  assert.strictEqual(destroyed, 1);
});

test('MysqlEngine.disconnect is idempotent and buildMysqlPoolOptions validates poolMin', async () => {
  const { buildMysqlPoolOptions } = require('../dist/mysql/engine.js');
  assert.throws(
    () => buildMysqlPoolOptions({ connectionString: 'mysql://localhost/app', poolMin: -1 }),
    /non-negative integer/,
  );
  assert.throws(
    () => buildMysqlPoolOptions({ connectionString: 'mysql://localhost/app', poolMin: 6, poolMax: 3 }),
    /poolMax must be >= poolMin/,
  );

  let endCalls = 0;
  const engine = Object.create(MysqlEngine.prototype);
  engine.dialect = 'mysql';
  engine.pool = {
    end: async () => {
      endCalls++;
      if (endCalls > 1) throw new Error('Pool is closed.');
    },
  };
  await engine.disconnect();
  await engine.disconnect();
  assert.strictEqual(endCalls, 1);
});
