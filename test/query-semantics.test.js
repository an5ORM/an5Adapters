const assert = require('node:assert/strict');
const { test: nodeTest } = require('node:test');
let DatabaseSync;
try { ({ DatabaseSync } = require('node:sqlite')); } catch (error) {
  if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error;
}
const test = (name, fn) => nodeTest(name, { skip: !DatabaseSync && 'SQLite regression tests require Node.js 22.13+' }, fn);
const { parseWhere, buildHaving, preparePositionalRawQuery, quote, quoteTable } = require('../dist/base/sql.js');
const { createAn5Adapter } = require('../dist/an5Adapter.js');
const { matchWhere, matchHaving } = require('../dist/googlesheets/helpers.js');
const { SheetsTableClient } = require('../dist/googlesheets/tableClient.js');
const { substParams } = require('../dist/googlesheets/sqlExecutor.js');
const { transformPostgresParams } = require('../dist/postgres/engine.js');
const { transformMysqlParams } = require('../dist/mysql/engine.js');

const rows = [{ id: 1, score: 0 }, { id: 2, score: 10 }, { id: 3, score: 20 }];
function query(where, ctx) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE users (id INTEGER, score INTEGER);
      INSERT INTO users VALUES (1, 0), (2, 10), (3, 20);
      CREATE TABLE posts (id INTEGER, userId INTEGER, score INTEGER);
      INSERT INTO posts VALUES (1, 1, 10), (2, 1, 20), (3, 2, 10);`);
    const params = {};
    const sql = parseWhere('User', where, params, 'sqlite', '', ctx);
    return db.prepare(`SELECT id FROM users${sql ? ` WHERE ${sql}` : ''} ORDER BY id`).all(params).map(row => row.id);
  } finally { db.close(); }
}
const relation = { modelName: 'Post', relationType: 'many', foreignKey: 'userId', localKey: 'id' };
const ctx = {
  modelToTable: { User: 'users', Post: 'posts' }, selfRef: '[users]',
  relationMap: { User: { posts: relation, other_posts: relation, profile: { ...relation, relationType: 'one' } } },
};

for (const [name, where, expected] of [
  ['empty OR matches no rows', { OR: [] }, []],
  ['OR containing an empty condition matches all rows', { OR: [{}, { id: 1 }] }, [1, 2, 3]],
  ['NOT an empty condition matches no rows', { NOT: {} }, []],
  ['empty NOT array matches all rows', { NOT: [] }, [1, 2, 3]],
  ['NOT array excludes each condition', { NOT: [{ score: 0 }, { score: 10 }] }, [3]],
  ['nested scalar NOT is supported', { score: { not: { gte: 10 } } }, [1]],
  ['AND object is supported', { AND: { score: { gte: 10 } } }, [2, 3]],
  ['undefined optional filters are omitted', { score: undefined }, [1, 2, 3]],
]) {
  test(name, () => {
    assert.deepEqual(query(where), expected);
    assert.deepEqual(rows.filter(row => matchWhere(row, where)).map(row => row.id), expected);
  });
}
test('underscored sheet fields preserve falsy filter operands', () => {
  for (const filter of [{ equals: 0 }, { gte: 0 }, { not: null }]) {
    assert.equal(matchWhere({ total_score: -1 }, { total_score: filter }), filter.not === null);
  }
});
test('relation quantifiers keep separate parameter values', () => {
  assert.deepEqual(query({ posts: { some: { score: 10 }, none: { score: 20 } } }, ctx), [2]);
});
test('two relations targeting the same model keep separate parameter values', () => {
  assert.deepEqual(query({ posts: { some: { score: 10 } }, other_posts: { some: { score: 20 } } }, ctx), [1]);
});
test('to-one null means absence and isNot null means presence', () => {
  assert.deepEqual(query({ profile: { is: null } }, ctx), [3]);
  assert.deepEqual(query({ profile: { isNot: null } }, ctx), [1, 2]);
});
test('nested self-relations correlate with the current parent alias', () => {
  const selfCtx = { modelToTable: { User: 'users' }, selfRef: '[users]', relationMap: {
    User: { peers: { modelName: 'User', relationType: 'many', foreignKey: 'score', localKey: 'score' } },
  } };
  assert.deepEqual(query({ peers: { some: { peers: { some: { id: 2 } } } } }, selfCtx), [2]);
});

test('empty string filters match empty cells consistently', () => {
  for (const operator of ['contains', 'startsWith', 'endsWith']) {
    assert.equal(matchWhere({ title: '' }, { title: { [operator]: '' } }), true);
    assert.equal(matchWhere({ title: null }, { title: { [operator]: '' } }), false);
  }
});

const contract = require('./fixtures/query-semantics.json');
for (const entry of contract.cases) {
  test(`shared contract: ${entry.name}`, () => {
    assert.deepEqual(query(entry.where), entry.ids);
    assert.deepEqual(contract.rows.filter(row => matchWhere(row, entry.where)).map(row => row.id), entry.ids);
  });
}

nodeTest('scalar and operator filters allocate distinct parameter names', () => {
  for (const dialect of ['mssql', 'postgres', 'mysql', 'sqlite']) {
    const params = {};
    const sql = parseWhere('User', { score: { equals: 10 }, score_eq: 20 }, params, dialect);
    assert.deepEqual(Object.values(params), [10, 20]);
    assert.match(sql, /@score_eq_1/);
  }
});

nodeTest('logical filters cannot overwrite scalar parameters', () => {
  const params = {};
  parseWhere('User', { AND: { id: 1 }, and_0_id: 2 }, params, 'sqlite');
  assert.deepEqual(Object.values(params), [1, 2]);
});

test('colliding filter names preserve SQL query results', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE items (score INTEGER, score_eq INTEGER); INSERT INTO items VALUES (10, 20), (20, 20)');
    const params = {};
    const sql = parseWhere('Item', { score: { equals: 10 }, score_eq: 20 }, params, 'sqlite');
    assert.deepEqual(db.prepare(`SELECT score FROM items WHERE ${sql}`).all(params).map(row => row.score), [10]);
  } finally { db.close(); }
});

nodeTest('nested NOT preserves parameters already bound by sibling filters', () => {
  const params = {};
  parseWhere('User', { score_not_score_eq: 20, score: { not: { equals: 10 } } }, params, 'sqlite');
  assert.deepEqual(Object.values(params), [20, 10]);
});

const { AdapterTableClient } = require('../dist/an5Adapter.js');
for (const [dialect, limit] of [['sqlite', '-1'], ['mysql', '18446744073709551615'], ['postgres', 'ALL']]) {
  nodeTest(`${dialect} supports offset-only pagination for rows and groups`, async () => {
    const queries = [];
    const table = new AdapterTableClient({ dialect, exec: async sql => { queries.push(sql); return []; } }, 'items');
    await table.findMany({ skip: 2, orderBy: { id: 'asc' } });
    await table.groupBy({ by: ['id'], skip: 2 });
    for (const sql of queries) assert.ok(sql.endsWith(`LIMIT ${limit} OFFSET 2`), sql);
    queries.length = 0;
    await table.findMany({ skip: 2, take: 3 });
    await table.groupBy({ by: ['id'], skip: 2, take: 3 });
    for (const sql of queries) assert.ok(sql.endsWith('LIMIT 3 OFFSET 2'), sql);
  });
}

test('SQLite offset-only pagination returns remaining rows and groups', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE items (id INTEGER); INSERT INTO items VALUES (1), (2), (2), (3)');
    const table = new AdapterTableClient({ dialect: 'sqlite', exec: async (sql, params) => db.prepare(sql).all(params) }, 'items');
    assert.deepEqual((await table.findMany({ skip: 2, orderBy: { id: 'asc' } })).map(row => row.id), [2, 3]);
    assert.deepEqual((await table.groupBy({ by: ['id'], skip: 1 })).map(row => [row.id, row._count]), [[2, 2], [3, 1]]);
    assert.deepEqual(await table.findMany({ skip: 20 }), []);
    assert.deepEqual(await table.groupBy({ by: ['id'], skip: 20 }), []);
  } finally { db.close(); }
});


test('createMany preserves mixed columns and omitted database defaults', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT DEFAULT 'default', score INTEGER)");
    const table = new AdapterTableClient({
      dialect: 'sqlite',
      exec: async (sql, params) => {
        const stmt = db.prepare(sql);
        if (sql.startsWith('SELECT')) return stmt.all(params);
        stmt.run(params); return [];
      },
      _executeRaw: async (sql, params) => db.prepare(sql).run(params).changes,
    }, 'items');
    assert.deepEqual(await table.createMany({ data: [
      { id: 1, label: 'first' },
      { id: 2, score: 20 },
      { id: 3, label: undefined, score: 30 },
      { id: 4, label: null },
    ] }), { count: 4 });
    assert.deepEqual(db.prepare('SELECT * FROM items ORDER BY id').all().map(row => ({ ...row })), [
      { id: 1, label: 'first', score: null },
      { id: 2, label: 'default', score: 20 },
      { id: 3, label: 'default', score: 30 },
      { id: 4, label: null, score: null },
    ]);
  } finally { db.close(); }
});

nodeTest('createMany propagates bulk errors without retrying individual writes', async () => {
  const failure = new Error('database unavailable');
  let bulkCalls = 0, rowCalls = 0;
  const table = new AdapterTableClient({ dialect: 'sqlite',
    _executeRaw: async () => { bulkCalls++; throw failure; },
    exec: async () => { rowCalls++; return []; },
  }, 'items');
  await assert.rejects(table.createMany({ data: [{ id: 1 }, { id: 2 }] }), error => error === failure);
  assert.equal(bulkCalls, 1);
  assert.equal(rowCalls, 0);
});

nodeTest('createMany retains bulk insertion for identical column sets in different orders', async () => {
  let bulkCalls = 0;
  const table = new AdapterTableClient({ dialect: 'sqlite',
    _executeRaw: async () => { bulkCalls++; return 2; },
    exec: async () => { throw new Error('unexpected individual insertion'); },
  }, 'items');
  assert.deepEqual(await table.createMany({ data: [{ id: 1, score: 10 }, { score: 20, id: 2 }] }), { count: 2 });
  assert.equal(bulkCalls, 1);
});

test('failed homogeneous createMany does not insert a partial retry', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY); INSERT INTO items VALUES (2)');
    const table = new AdapterTableClient({ dialect: 'sqlite',
      _executeRaw: async (sql, params) => db.prepare(sql).run(params).changes,
      exec: async (sql, params) => {
        const stmt = db.prepare(sql);
        if (sql.startsWith('SELECT')) return stmt.all(params);
        stmt.run(params); return [];
      },
    }, 'items');
    await assert.rejects(table.createMany({ data: [{ id: 1 }, { id: 2 }] }), /UNIQUE constraint/);
    assert.deepEqual(db.prepare('SELECT id FROM items').all().map(row => row.id), [2]);
  } finally { db.close(); }
});


for (const [dialect, duplicate, other] of [
  ['postgres', { code: '23505' }, { code: '23503' }],
  ['mysql', { code: 'ER_DUP_ENTRY', errno: 1062 }, { code: 'ER_BAD_NULL_ERROR', errno: 1048 }],
  ['sqlite', { code: 'SQLITE_CONSTRAINT_UNIQUE' }, { code: 'SQLITE_CONSTRAINT_NOTNULL' }],
  ['sqlite', { code: 'SQLITE_CONSTRAINT_PRIMARYKEY' }, { code: 'SQLITE_CONSTRAINT_FOREIGNKEY' }],
  ['sqlite', { code: 'ERR_SQLITE_ERROR', errcode: 2067 }, { code: 'ERR_SQLITE_ERROR', errcode: 1299 }],
  ['sqlite', { code: 'ERR_SQLITE_ERROR', errcode: 1555 }, { code: 'ERR_SQLITE_ERROR', errcode: 787 }],
  ['mssql', { number: 2627 }, { number: 547 }],
  ['mssql', { originalError: { info: { number: 2601 } } }, { number: 515 }],
]) {
  nodeTest(`skipDuplicates only ignores unique violations: ${dialect} ${JSON.stringify(duplicate)}`, async () => {
    const table = new AdapterTableClient({ dialect }, 'items');
    let calls = 0;
    table.create = async () => { if (++calls === 1) throw duplicate; return { id: 2 }; };
    assert.deepEqual(await table.createMany({ data: [{ id: 1 }, { id: 2 }], skipDuplicates: true }), { count: 1 });
    table.create = async () => { throw other; };
    await assert.rejects(table.createMany({ data: [{ id: 1 }], skipDuplicates: true }), error => error === other);
    table.create = async () => { throw duplicate; };
    await assert.rejects(table.createMany({ data: [{}] }), error => error === duplicate);
  });
}

nodeTest('skipDuplicates propagates connection errors even with a duplicate-looking message', async () => {
  const error = Object.assign(new Error('duplicate key: connection unavailable'), { code: 'ECONNRESET' });
  const table = new AdapterTableClient({ dialect: 'postgres' }, 'items');
  table.create = async () => { throw error; };
  await assert.rejects(table.createMany({ data: [{ id: 1 }], skipDuplicates: true }), e => e === error);
});

test('SQLite skipDuplicates skips duplicates and propagates NOT NULL violations', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL UNIQUE); INSERT INTO items VALUES (1, 'first')");
    const table = new AdapterTableClient({ dialect: 'sqlite', exec: async (sql, params) => {
      const stmt = db.prepare(sql);
      if (sql.startsWith('SELECT')) return stmt.all(params);
      stmt.run(params); return [];
    } }, 'items');
    assert.deepEqual(await table.createMany({ data: [
      { id: 1, label: 'other' }, { id: 2, label: 'first' }, { id: 3, label: 'third' },
    ], skipDuplicates: true }), { count: 1 });
    await assert.rejects(table.createMany({ data: [{ id: 4, label: null }], skipDuplicates: true }), /NOT NULL/);
    assert.deepEqual(db.prepare('SELECT id FROM items ORDER BY id').all().map(row => row.id), [1, 3]);
  } finally { db.close(); }
});


nodeTest('Sheets createMany propagates append failures without retrying individual rows', async () => {
  const { SheetsTableClient } = require('../dist/googlesheets/tableClient.js');
  const failure = new Error('append request timed out');
  let appends = 0;
  const table = new SheetsTableClient({ appendRange: async () => { appends++; throw failure; } }, 'items');
  table.getOrCreateHeaders = async () => ['id'];
  table.create = async () => { throw new Error('unexpected individual retry'); };
  await assert.rejects(table.createMany({ data: [{ id: 1 }, { id: 2 }], skipDuplicates: true }), e => e === failure);
  assert.equal(appends, 1);
});

nodeTest('primary-key resolution prefers explicit metadata over id-like names', () => {
  const { resolveIdField } = require('../dist/base/metadata.js');
  assert.equal(resolveIdField({ ownerId: { ts: 'string' }, id: { ts: 'string' }, key: { ts: 'string', isId: true } }), 'key');
  assert.equal(resolveIdField({ id: 'string', ownerId: 'string' }), 'id');
  assert.equal(resolveIdField({ ownerId: 'string' }), 'ownerId');
  assert.equal(resolveIdField({ label: 'string' }), undefined);
});

test('create generates the custom primary key and preserves the foreign key', async () => {
  const { setAdapterMetadata } = require('../dist/base/metadata.js');
  const db = new DatabaseSync(':memory:');
  setAdapterMetadata({ modelFields: { items: {
    ownerId: { ts: 'string' }, key: { ts: 'string', isId: true }, label: { ts: 'string' },
  } } });
  try {
    db.exec('CREATE TABLE items (key TEXT PRIMARY KEY NOT NULL, ownerId TEXT, label TEXT)');
    const table = new AdapterTableClient({ dialect: 'sqlite', exec: async (sql, params) => {
      const stmt = db.prepare(sql);
      if (sql.startsWith('SELECT')) return stmt.all(params);
      stmt.run(params); return [];
    } }, 'items');
    const first = await table.create({ data: { ownerId: 'owner', label: 'first' } });
    const second = await table.create({ data: { ownerId: 'owner', label: 'second' } });
    assert.match(first.key, /^[0-9a-f-]{36}$/i);
    assert.notEqual(second.key, first.key);
    assert.equal(second.label, 'second');
    assert.equal(second.ownerId, 'owner');
    assert.deepEqual(await table.createMany({ data: [
      { ownerId: 'owner', label: 'bulk-first' }, { ownerId: 'owner', label: 'bulk-second' },
    ] }), { count: 2 });
    const keys = db.prepare('SELECT key FROM items').all().map(row => row.key);
    assert.equal(keys.length, 4);
    assert.equal(new Set(keys).size, 4);
    for (const key of keys) assert.match(key, /^[0-9a-f-]{36}$/i);
  } finally { db.close(); setAdapterMetadata({}); }
});

nodeTest('Sheets create and createMany assign schema primary keys rather than foreign keys', async () => {
  const { setAdapterMetadata } = require('../dist/base/metadata.js');
  const { SheetsTableClient } = require('../dist/googlesheets/tableClient.js');
  setAdapterMetadata({ modelFields: { items: { ownerId: { ts: 'string' }, key: { ts: 'string', isId: true } } } });
  const appended = [];
  try {
    const table = new SheetsTableClient({ appendRange: async (range, rows) => { appended.push(...rows); } }, 'items');
    table.getOrCreateHeaders = async () => ['ownerId', 'key'];
    const created = await table.create({ data: { ownerId: 'owner' } });
    assert.match(created.key, /^[0-9a-f-]{36}$/i);
    await table.createMany({ data: [{ ownerId: 'owner' }, { ownerId: 'owner', key: 'explicit' }] });
    assert.equal(appended.length, 3);
    assert.equal(appended[1][0], 'owner');
    assert.match(appended[1][1], /^[0-9a-f-]{36}$/i);
    assert.deepEqual(appended[2], ['owner', 'explicit']);
  } finally { setAdapterMetadata({}); }
});

nodeTest('Sheets createMany creates headers for auto-generated parameterized string IDs and supports numeric sequence + select', async () => {
  const { setAdapterMetadata } = require('../dist/base/metadata.js');
  const { SheetsTableClient } = require('../dist/googlesheets/tableClient.js');

  function makeMemorySheetsAdapter(sheetTitle) {
    let rows = [];
    const fakeApi = {
      spreadsheets: {
        values: {
          get: async ({ range }) => {
            if (range.endsWith('!A1:ZZ1')) {
              return { data: { values: rows.length > 0 ? [rows[0]] : [] } };
            }
            return { data: { values: rows } };
          },
          update: async ({ values: _unused, requestBody }) => {
            if (rows.length === 0) rows.push(requestBody.values[0]);
            else rows[0] = requestBody.values[0];
          },
          batchUpdate: async ({ requestBody }) => {
            for (const entry of requestBody.data) {
              const idx = Number(String(entry.range).split('!A')[1]) - 1;
              rows[idx] = entry.values[0];
            }
          },
        },
        batchUpdate: async ({ requestBody }) => {
          for (const req of requestBody.requests) {
            if (req.deleteDimension) {
              rows.splice(req.deleteDimension.range.startIndex, 1);
            }
          }
        },
      },
    };
    return {
      config: { spreadsheetId: 'mem-sheet' },
      rows: () => rows,
      invalidateCache: () => {},
      getSheetMeta: async (name) => (name === sheetTitle ? { sheetId: 1, title: sheetTitle } : null),
      getSheets: async () => fakeApi,
      appendRange: async (_range, values) => {
        for (const v of values) rows.push(v);
      },
      writeRange: async (range, values) => {
        const idx = Number(String(range).split('!A')[1]) - 1;
        rows[idx] = values[0];
      },
    };
  }

  // 1. Parameterized NVARCHAR(64) PK: createMany must include generated 'token' column in sheet headers
  setAdapterMetadata({
    modelFields: {
      Sessions: {
        title: { ts: 'string', sql: 'NVARCHAR(100)' },
        token: { sql: 'NVARCHAR(64)', isId: true },
      },
    },
  });
  try {
    const strAdapter = makeMemorySheetsAdapter('Sessions');
    const sessions = new SheetsTableClient(strAdapter, 'Sessions');
    const batch = await sessions.createMany({ data: [{ title: 'first' }, { title: 'second' }] });
    assert.deepEqual(batch, { count: 2 });
    const storedStr = strAdapter.rows();
    assert.deepEqual(storedStr[0], ['title', 'token']);
    assert.match(storedStr[1][1], /^[0-9a-f-]{36}$/i);
    assert.match(storedStr[2][1], /^[0-9a-f-]{36}$/i);
    assert.notEqual(storedStr[1][1], storedStr[2][1]);
  } finally { setAdapterMetadata({}); }

  // 2. Numeric INTEGER PK: empty create({}), sequential batch with explicit override, and select projection across writes
  setAdapterMetadata({
    modelFields: {
      Counters: {
        seq: { ts: 'number', sql: 'INTEGER', isId: true },
        label: { ts: 'string', sql: 'TEXT' },
      },
    },
  });
  try {
    const numAdapter = makeMemorySheetsAdapter('Counters');
    const counters = new SheetsTableClient(numAdapter, 'Counters');
    const emptyCreated = await counters.create({ data: {} });
    assert.equal(emptyCreated.seq, 1);

    await counters.createMany({ data: [{ label: 'second' }, { seq: 10, label: 'explicit' }, { label: 'eleventh' }] });
    const all = await counters.findMany();
    assert.deepEqual(all.map(r => r.seq), [1, 2, 10, 11]);

    const projectedCreate = await counters.create({ data: { label: 'projected' }, select: { seq: true } });
    assert.deepEqual(projectedCreate, { seq: 12 });

    const projectedUpdate = await counters.update({ where: { seq: 2 }, data: { label: 'renamed' }, select: { seq: true, label: true } });
    assert.deepEqual(projectedUpdate, { seq: 2, label: 'renamed' });

    const found = await counters.findUnique({ where: { seq: 2 }, select: { label: true } });
    assert.deepEqual(found, { label: 'renamed' });

    const projectedUpsert = await counters.upsert({ where: { seq: 99 }, create: { seq: 99, label: 'ninety-nine' }, update: { label: 'updated' }, select: { seq: true } });
    assert.deepEqual(projectedUpsert, { seq: 99 });

    const projectedDelete = await counters.delete({ where: { seq: 99 }, select: { label: true } });
    assert.deepEqual(projectedDelete, { label: 'ninety-nine' });
  } finally { setAdapterMetadata({}); }
});


for (const [operation, suffix, operand, expected] of [
  ['increment', 'inc', 2, 12], ['decrement', 'dec', 2, 8],
  ['multiply', 'mul', 3, 30], ['divide', 'div', 2, 5], ['set', 'set', 7, 7],
]) {
  test(`updateMany keeps ${operation} operands separate from similarly named fields`, async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE TABLE items (id INTEGER, score INTEGER, score_${suffix} INTEGER); INSERT INTO items VALUES (1, 10, 0), (2, 20, 0)`);
      const table = new AdapterTableClient({ dialect: 'sqlite',
        _executeRaw: async (sql, params) => db.prepare(sql).run(params).changes,
      }, 'items');
      for (const reverse of [false, true]) {
        db.exec(`UPDATE items SET score = 10, score_${suffix} = 0 WHERE id = 1`);
        const entries = [['score', { [operation]: operand }], [`score_${suffix}`, 100]];
        const data = Object.fromEntries(reverse ? entries.reverse() : entries);
        assert.deepEqual(await table.updateMany({ where: { id: 1 }, data }), { count: 1 });
        const row = db.prepare('SELECT * FROM items WHERE id = 1').get();
        assert.equal(row.score, expected);
        assert.equal(row[`score_${suffix}`], 100);
      }
      assert.equal(db.prepare('SELECT score FROM items WHERE id = 2').get().score, 20);
    } finally { db.close(); }
  });
}

test('update keeps distinct values when field names sanitize to the same parameter name', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, "a-b" INTEGER, a_b INTEGER); INSERT INTO items VALUES (1, 0, 0)');
    const table = new AdapterTableClient({ dialect: 'sqlite',
      exec: async (sql, params) => db.prepare(sql).all(params),
      _executeRaw: async (sql, params) => db.prepare(sql).run(params).changes,
    }, 'items');
    const row = await table.update({ where: { id: 1 }, data: { 'a-b': 10, a_b: 20 }, select: { 'a-b': true, a_b: true } });
    assert.deepEqual(row, { 'a-b': 10, a_b: 20 });
  } finally { db.close(); }
});

for (const dialect of ['sqlite', 'postgres', 'mysql', 'mssql']) {
  nodeTest(`${dialect} update parameters preserve filter and assignment values`, async () => {
    const table = new AdapterTableClient({ dialect,
      _executeRaw: async (sql, params) => {
        assert.deepEqual(Object.values(params), [1, 2, 100, 10, 20]);
        const names = [...sql.matchAll(/@(\w+)/g)].map(match => match[1]);
        assert.equal(new Set(names).size, 5);
        for (const name of names) assert.ok(Object.hasOwn(params, name));
        return 1;
      },
    }, 'items');
    assert.deepEqual(await table.updateMany({ where: { id: 1 }, data: {
      score: { increment: 2 }, score_inc: 100, 'a-b': 10, a_b: 20,
    } }), { count: 1 });
  });
}

nodeTest('parseWhere rejects malformed clauses, unknown operators, and unknown fields', () => {
  const fieldsCtx = {
    ...ctx,
    modelFields: {
      User: { id: { ts: 'number' }, score: { ts: 'number' }, total_score: { ts: 'number' } },
      Post: { id: { ts: 'number' }, userId: { ts: 'number' }, score: { ts: 'number' } },
    },
  };
  assert.throws(() => parseWhere('User', 'bad', {}, 'sqlite'), /plain object/);
  assert.throws(() => parseWhere('User', ['bad'], {}, 'sqlite'), /plain object/);
  assert.throws(() => parseWhere('User', { OR: { id: 1 } }, {}, 'sqlite'), /OR filter must be an array/);
  assert.throws(() => parseWhere('User', { OR: ['bad'] }, {}, 'sqlite'), /OR filter entries/);
  assert.throws(() => parseWhere('User', { AND: 'bad' }, {}, 'sqlite'), /AND filter/);
  assert.throws(() => parseWhere('User', { NOT: 123 }, {}, 'sqlite'), /NOT filter/);
  assert.throws(() => parseWhere('User', { score: [1, 2] }, {}, 'sqlite'), /use \{ in:/);
  assert.throws(() => parseWhere('User', { score: { bogus: 1 } }, {}, 'sqlite', '', fieldsCtx), /Unknown filter operator 'bogus'/);
  assert.throws(() => parseWhere('User', { score: { some: {} } }, {}, 'sqlite', '', fieldsCtx), /Relation filter operator 'some' cannot be used on scalar field 'score'/);
  assert.throws(() => parseWhere('User', { score: { is: null } }, {}, 'sqlite', '', fieldsCtx), /Relation filter operator 'is' cannot be used on scalar field 'score'/);
  assert.throws(() => parseWhere('User', { score: { contains: 'a', mode: 'fuzzy' } }, {}, 'sqlite'), /Invalid filter mode 'fuzzy'/);
  assert.throws(() => parseWhere('User', { score: { in: 10 } }, {}, 'sqlite'), /must be an array/);
  assert.throws(() => parseWhere('User', { score: { notIn: 'x' } }, {}, 'sqlite'), /must be an array/);
  assert.throws(() => parseWhere('User', { score: { contains: 123 } }, {}, 'sqlite'), /must be a string/);
  assert.throws(() => parseWhere('User', { score: { not: [1, 2] } }, {}, 'sqlite'), /use 'notIn' instead/);
  assert.throws(() => parseWhere('User', { posts: { is: { score: 10 } } }, {}, 'sqlite', '', fieldsCtx), /Unsupported relation filter operator 'is'/);
  assert.throws(() => parseWhere('User', { posts: { bogus: {} } }, {}, 'sqlite', '', fieldsCtx), /Unsupported relation filter operator 'bogus'/);
  assert.throws(() => parseWhere('User', { posts: { some: null } }, {}, 'sqlite', '', fieldsCtx), /must be a plain object/);
  assert.throws(() => parseWhere('User', { posts: 'bad' }, {}, 'sqlite', '', fieldsCtx), /must be a plain object/);
  assert.throws(() => parseWhere('User', { profile: { some: { score: 10 } } }, {}, 'sqlite', '', fieldsCtx), /Unsupported relation filter operator 'some'/);
  assert.throws(() => parseWhere('User', { profile: { bogus: {} } }, {}, 'sqlite', '', fieldsCtx), /Unsupported relation filter operator 'bogus'/);
  assert.throws(() => parseWhere('User', { profile: { is: 'bad' } }, {}, 'sqlite', '', fieldsCtx), /plain object or null/);
  assert.throws(() => parseWhere('User', { profile: { isNot: null, is_not: null } }, {}, 'sqlite', '', fieldsCtx), /Duplicate relation filter operator/);
  assert.throws(() => parseWhere('User', { missingCol: 1 }, {}, 'sqlite', '', fieldsCtx), /Unknown field 'missingCol'/);
  // Undocumented underscored fields must not flatten bogus operators into compound keys.
  assert.throws(() => parseWhere('User', { total_score: { bogus: 1 } }, {}, 'sqlite', '', fieldsCtx), /Unknown filter operator 'bogus' on field 'total_score'/);
  assert.throws(() => parseWhere('User', { total_score: { bogus: 1 } }, {}, 'sqlite'), /Unknown filter operator 'bogus' on field 'total_score'/);
  assert.throws(() => parseWhere('User', { other_posts: { is: {} } }, {}, 'sqlite', '', fieldsCtx), /Unsupported relation filter operator 'is'/);
});

test('parseWhere supports mode insensitive across operators on SQLite and ILIKE on Postgres', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE names (id INTEGER, email TEXT);
      INSERT INTO names VALUES (1, 'Alice@Example.com'), (2, 'bob@example.com'), (3, NULL);`);
    const q = (where) => {
      const params = {};
      const sql = parseWhere('Name', where, params, 'sqlite');
      return db.prepare(`SELECT id FROM names${sql ? ` WHERE ${sql}` : ''} ORDER BY id`).all(params).map(r => r.id);
    };
    assert.deepEqual(q({ email: { equals: 'alice@example.com', mode: 'insensitive' } }), [1]);
    assert.deepEqual(q({ email: { contains: 'ALICE', mode: 'insensitive' } }), [1]);
    assert.deepEqual(q({ email: { startsWith: 'BOB', mode: 'insensitive' } }), [2]);
    assert.deepEqual(q({ email: { endsWith: 'EXAMPLE.COM', mode: 'insensitive' } }), [1, 2]);
    assert.deepEqual(q({ email: { not: 'alice@example.com', mode: 'insensitive' } }), [2]);
    assert.deepEqual(q({ email: { in: ['ALICE@EXAMPLE.COM'], mode: 'insensitive' } }), [1]);
    assert.deepEqual(q({ email: { notIn: ['BOB@EXAMPLE.COM'], mode: 'insensitive' } }), [1]);
  } finally { db.close(); }

  const pgParams = {};
  const pgSql = parseWhere('Name', { email: { contains: 'Alice', mode: 'insensitive' } }, pgParams, 'postgres');
  assert.match(pgSql, /ILIKE/);
  assert.equal(pgParams.email_co, '%Alice%');
});

test('parseWhere supports is_not alias and distinct per-operator aliases on the same relation', () => {
  assert.deepEqual(query({ profile: { is_not: null } }, ctx), [1, 2]);
  assert.deepEqual(query({ profile: { is_not: { score: 20 } } }, ctx), [2, 3]);
  assert.deepEqual(query({ posts: { some: { score: 10 }, every: { score: { gte: 10 } } } }, ctx), [1, 2]);
  assert.deepEqual(query({ profile: { is: { score: 10 }, isNot: { id: 999 } } }, ctx), [1, 2]);
});

nodeTest('Google Sheets matchWhere rejects malformed filters and supports mode insensitive cleanly', () => {
  const sample = [{ id: 1, title: 'Alice', total_score: 5 }, { id: 2, title: '', total_score: 10 }, { id: 3, title: null, total_score: 0 }];
  assert.throws(() => matchWhere(sample[0], 'bad'), /plain object/);
  assert.throws(() => matchWhere(sample[0], { OR: { id: 1 } }), /OR filter must be an array/);
  assert.throws(() => matchWhere(sample[0], { AND: 'bad' }), /AND filter/);
  assert.throws(() => matchWhere(sample[0], { NOT: 1 }), /NOT filter/);
  assert.throws(() => matchWhere(sample[0], { title: ['a'] }), /use \{ in:/);
  assert.throws(() => matchWhere(sample[0], { title: { bogus: 'x' } }), /Unknown filter operator 'bogus'/);
  assert.throws(() => matchWhere(sample[0], { total_score: { bogus: 1 } }), /Unknown filter operator 'bogus' on field 'total_score'/);
  assert.throws(() => matchWhere(sample[0], { title: { some: {} } }), /Relation filter operator 'some'/);
  assert.throws(() => matchWhere(sample[0], { title: { contains: 'a', mode: 'fuzzy' } }), /Invalid filter mode 'fuzzy'/);
  assert.throws(() => matchWhere(sample[0], { title: { in: 'a' } }), /must be an array/);
  assert.throws(() => matchWhere(sample[0], { title: { notIn: 'a' } }), /must be an array/);
  assert.throws(() => matchWhere(sample[0], { title: { contains: 1 } }), /must be a string/);
  assert.throws(() => matchWhere(sample[0], { title: { not: ['a'] } }), /use 'notIn' instead/);

  assert.deepEqual(sample.filter(r => matchWhere(r, { title: { equals: null, mode: 'insensitive' } })).map(r => r.id), [3]);
  assert.deepEqual(sample.filter(r => matchWhere(r, { title: { equals: 'ALICE', mode: 'insensitive' } })).map(r => r.id), [1]);
  assert.deepEqual(sample.filter(r => matchWhere(r, { title: { in: ['alice'], mode: 'insensitive' } })).map(r => r.id), [1]);
});

test('groupBy supports having aggregate and grouped scalar filters on SQLite plus per-field _count', async () => {
  const { setAdapterMetadata } = require('../dist/base/metadata.js');
  const db = new DatabaseSync(':memory:');
  setAdapterMetadata({
    modelToTable: { Order: 'orders' },
    modelFields: {
      Order: {
        id: { ts: 'number', isId: true },
        status: { ts: 'string' },
        total: { ts: 'number' },
        note: { ts: 'string?' },
      },
    },
  });
  try {
    db.exec(`CREATE TABLE orders (id INTEGER PRIMARY KEY, status TEXT, total INTEGER, note TEXT NULL);
      INSERT INTO orders VALUES
        (1, 'Paid', 100, 'vip'),
        (2, 'Paid', 200, NULL),
        (3, 'Open', 50, 'hold'),
        (4, 'Open', 60, 'hold'),
        (5, 'Void', 10, NULL);`);
    const table = new AdapterTableClient({ dialect: 'sqlite', exec: async (sql, params) => db.prepare(sql).all(params) }, 'Order');

    const byTotal = await table.groupBy({
      by: 'status',
      _count: { _all: true, note: true },
      _sum: { total: true },
      _avg: { total: true },
      _min: { total: true },
      _max: { total: true },
      having: { _sum: { total: { gte: 110 } }, _count: { note: { gte: 1 } } },
      orderBy: { status: 'asc' },
    });
    assert.deepEqual(byTotal.map(r => ({
      status: r.status,
      all: r._count._all,
      note: r._count.note,
      sum: r._sum.total,
      avg: r._avg.total,
      min: r._min.total,
      max: r._max.total,
    })), [
      { status: 'Open', all: 2, note: 2, sum: 110, avg: 55, min: 50, max: 60 },
      { status: 'Paid', all: 2, note: 1, sum: 300, avg: 150, min: 100, max: 200 },
    ]);

    const combinedHaving = await table.groupBy({
      by: ['status'],
      where: { total: { gte: 10 } },
      _count: true,
      having: {
        OR: [
          { status: { equals: 'void', mode: 'insensitive' } },
          { AND: [{ _avg: { total: { gt: 100 } } }, { NOT: { _min: { total: { lt: 50 } } } }] },
        ],
      },
      orderBy: { status: 'asc' },
    });
    assert.deepEqual(combinedHaving.map(r => [r.status, r._count]), [['Paid', 2], ['Void', 1]]);

    await assert.rejects(() => table.groupBy({ by: ['status'], having: { total: { gt: 10 } } }), /must be included in groupBy/);
    await assert.rejects(() => table.groupBy({ by: ['status'], having: { _sum: { _all: 1 } } }), /does not support '_all'/);
    await assert.rejects(() => table.groupBy({ by: ['status'], having: { _unknown: { total: 1 } } }), /Unknown having aggregate key/);
    await assert.rejects(() => table.groupBy({ by: ['status'], having: { _sum: { missingCol: 1 } } }), /Unknown field 'missingCol'/);
    await assert.rejects(() => table.groupBy({ by: ['status'], having: { _sum: { total: { bogus: 1 } } } }), /Unknown filter operator 'bogus'/);
    await assert.rejects(() => table.groupBy({ by: ['status'], having: { _sum: { total: { some: {} } } } }), /Relation filter operator 'some'/);
  } finally {
    setAdapterMetadata({});
    db.close();
  }
});

nodeTest('buildHaving quotes aggregate expressions per SQL dialect and rejects malformed clauses', () => {
  for (const [dialect, expected] of [
    ['postgres', 'SUM("total") >= @having__sum_total_gte'],
    ['mysql', 'SUM(`total`) >= @having__sum_total_gte'],
    ['mssql', 'SUM([total]) >= @having__sum_total_gte'],
    ['sqlite', 'SUM([total]) >= @having__sum_total_gte'],
  ]) {
    const params = {};
    const sql = buildHaving({ _sum: { total: { gte: 100 } }, _count: { _all: { not: { lt: 2 } } } }, params, dialect, ['status']);
    assert.ok(sql.includes(expected), sql);
    assert.ok(sql.includes('NOT (COUNT(*) < @having__count__all_not_lt)'), sql);
  }
  assert.throws(() => buildHaving('bad', {}, 'sqlite', ['status']), /plain object/);
  assert.throws(() => buildHaving({ OR: { _count: { _all: 1 } } }, {}, 'sqlite', ['status']), /OR filter must be an array/);
  assert.throws(() => buildHaving({ _sum: 'bad' }, {}, 'sqlite', ['status']), /plain object/);
  assert.equal(matchHaving([{ status: 'paid', total: 100 }], ['status'], { _sum: { total: { gte: 100 } } }), true);
});

nodeTest('SheetsTableClient.groupBy supports aggregates, having filters, ordering, and pagination', async () => {
  const sheetRows = [
    ['id', 'status', 'total', 'note'],
    ['1', 'a|b', '100', 'vip'],
    ['2', 'a|b', '200', ''],
    ['3', 'open', '40', 'hold'],
    ['4', 'void', '5', ''],
  ];
  const fakeAdapter = {
    config: { spreadsheetId: 'sheet-1' },
    getSheets: async () => ({
      spreadsheets: { values: { get: async () => ({ data: { values: sheetRows } }) } },
    }),
  };
  const client = new SheetsTableClient(fakeAdapter, 'Order');
  const rows = await client.groupBy({
    by: 'status',
    _count: { _all: true, note: true },
    _sum: { total: true },
    _avg: { total: true },
    _min: { total: true },
    _max: { total: true },
    having: { _sum: { total: { gte: 40 } } },
    orderBy: { status: 'asc' },
    skip: 0,
    take: 5,
  });
  assert.deepEqual(rows, [
    {
      status: 'a|b',
      _count: { _all: 2, note: 1 },
      _sum: { total: 300 },
      _avg: { total: 150 },
      _min: { total: 100 },
      _max: { total: 200 },
    },
    {
      status: 'open',
      _count: { _all: 1, note: 1 },
      _sum: { total: 40 },
      _avg: { total: 40 },
      _min: { total: 40 },
      _max: { total: 40 },
    },
  ]);

  const emptyGroupHaving = await client.groupBy({
    by: 'status',
    having: { OR: [] },
  });
  assert.deepEqual(emptyGroupHaving, []);

  await assert.rejects(() => client.groupBy({ by: 'status', having: { total: { gt: 10 } } }), /must be included in groupBy/);
  await assert.rejects(() => client.groupBy({ by: [] }), /groupBy requires 'by' fields/);
});

test('nested not inherits outer mode insensitive and respects inner mode default override', async () => {
  const { setAdapterMetadata } = require('../dist/base/metadata.js');
  const { AdapterTableClient } = require('../dist/an5Adapter.js');

  const pgParams = {};
  const pgSql = parseWhere('Order', { status: { not: { startsWith: 'pa' }, mode: 'insensitive' } }, pgParams, 'postgres');
  assert.equal(pgSql, 'NOT ("status" ILIKE @status_not_status_sw)');
  assert.deepEqual(pgParams, { status_not_status_sw: 'pa%' });

  const sqliteOverrideParams = {};
  const sqliteOverrideSql = parseWhere(
    'Order',
    { status: { not: { equals: 'PAID', mode: 'default' }, mode: 'insensitive' } },
    sqliteOverrideParams,
    'sqlite',
  );
  assert.equal(sqliteOverrideSql, 'NOT ([status] = @status_not_status_eq)');
  assert.deepEqual(sqliteOverrideParams, { status_not_status_eq: 'PAID' });

  const doubleNotParams = {};
  const doubleNotSql = parseWhere(
    'Order',
    { status: { not: { not: { equals: 'PAID' } }, mode: 'insensitive' } },
    doubleNotParams,
    'sqlite',
  );
  assert.equal(doubleNotSql, 'NOT (NOT (LOWER([status]) = LOWER(@status_not_status_not_eq)))');

  const havingPgParams = {};
  const havingPgSql = buildHaving(
    { _min: { status: { not: { startsWith: 'pa' }, mode: 'insensitive' } } },
    havingPgParams,
    'postgres',
    ['status'],
  );
  assert.equal(havingPgSql, 'NOT (MIN("status") ILIKE @having__min_status_not_sw)');

  // Google Sheets in-memory filter and having parity
  assert.equal(matchWhere({ status: 'Paid' }, { status: { not: { startsWith: 'pa' }, mode: 'insensitive' } }), false);
  assert.equal(matchWhere({ status: 'Open' }, { status: { not: { startsWith: 'pa' }, mode: 'insensitive' } }), true);
  assert.equal(matchWhere({ status: 'paid' }, { status: { not: { equals: 'PAID', mode: 'default' }, mode: 'insensitive' } }), true);
  assert.equal(matchWhere({ status: 'PAID' }, { status: { not: { equals: 'PAID', mode: 'default' }, mode: 'insensitive' } }), false);
  assert.equal(matchHaving([{ status: 'Paid' }], ['status'], { status: { not: { startsWith: 'pa' }, mode: 'insensitive' } }), false);

  // Live SQLite execution via AdapterTableClient
  const db = new DatabaseSync(':memory:');
  setAdapterMetadata({
    modelToTable: { Order: 'orders' },
    modelFields: { Order: { id: { ts: 'number', isId: true }, status: { ts: 'string' }, total: { ts: 'number' } } },
  });
  try {
    db.exec(`CREATE TABLE orders (id INTEGER PRIMARY KEY, status TEXT, total INTEGER);
      INSERT INTO orders VALUES (1, 'Paid', 100), (2, 'paid', 200), (3, 'Open', 50);`);
    const ordersTable = new AdapterTableClient({ dialect: 'sqlite', exec: async (sql, params) => db.prepare(sql).all(params) }, 'Order');

    const excludedPaid = await ordersTable.findMany({
      where: { status: { not: { in: ['paid', 'void'] }, mode: 'insensitive' } },
      orderBy: { id: 'asc' },
    });
    assert.deepEqual(excludedPaid.map(r => r.id), [3]);

    const keepLowercasePaid = await ordersTable.findMany({
      where: { status: { not: { equals: 'Paid', mode: 'default' }, mode: 'insensitive' } },
      orderBy: { id: 'asc' },
    });
    assert.deepEqual(keepLowercasePaid.map(r => r.id), [2, 3]);
  } finally {
    setAdapterMetadata({});
    db.close();
  }
});

nodeTest('quote and quoteTable normalize cross-dialect quoting, strip dbo on SQLite/MySQL, and escape unsafe inputs', () => {
  assert.equal(quote('`weird``tbl`', 'postgres'), '"weird`tbl"');
  assert.equal(quote('"a""b"', 'mssql'), '[a"b]');
  assert.equal(quote('[a]]b]', 'mysql'), '`a]b`');
  assert.equal(quote('"', 'postgres'), '""""');

  assert.equal(quoteTable('[dbo].[users]', 'mssql'), '[dbo].[users]');
  assert.equal(quoteTable('[dbo].[users]', 'postgres'), '"dbo"."users"');
  assert.equal(quoteTable('[dbo].[users]', 'mysql'), '`users`');
  assert.equal(quoteTable('[dbo].[users]', 'sqlite'), '[users]');
  assert.equal(quoteTable('dbo.users', 'mysql'), '`users`');
  assert.equal(quoteTable('dbo.users', 'sqlite'), '[users]');
  assert.equal(quoteTable('[main].[Catalog]', 'postgres'), '"main"."Catalog"');
  assert.equal(quoteTable('[odd].[na.me]', 'postgres'), '"odd"."na.me"');
  assert.equal(quoteTable('[odd].[na.me]', 'mysql'), '`odd`.`na.me`');
  assert.equal(quoteTable('"a""b"."c.d"', 'mssql'), '[a"b].[c.d]');
  assert.equal(quoteTable('[users]; DROP TABLE x--', 'mssql'), '[[users]]; DROP TABLE x--]');
});

test('AdapterTableClient strips dbo. on SQLite and preserves quoted dotted table names', async () => {
  const { setAdapterMetadata } = require('../dist/base/metadata.js');
  const { AdapterTableClient } = require('../dist/an5Adapter.js');
  const db = new DatabaseSync(':memory:');
  setAdapterMetadata({
    modelToTable: {
      User: '[dbo].[users]',
      Post: '[dbo].[posts]',
      Odd: '[odd].[na.me]',
    },
    modelFields: {
      User: { id: { ts: 'number', isId: true }, name: { ts: 'string' } },
      Post: { id: { ts: 'number', isId: true }, userId: { ts: 'number' }, published: { ts: 'boolean' } },
    },
    relationMap: {
      User: { posts: { modelName: 'Post', relationType: 'many', foreignKey: 'userId', localKey: 'id' } },
    },
  });
  try {
    db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE posts (id INTEGER PRIMARY KEY, userId INTEGER, published INTEGER);
      INSERT INTO users VALUES (1, 'Alice'), (2, 'Bob');
      INSERT INTO posts VALUES (10, 1, 1), (11, 2, 0);`);
    const engine = { dialect: 'sqlite', exec: async (sql, params) => db.prepare(sql).all(params) };
    const usersTable = new AdapterTableClient(engine, 'User');
    const oddTable = new AdapterTableClient(engine, 'Odd');

    assert.equal(usersTable.tableName, '[users]');
    assert.equal(usersTable.rawTableName, 'users');
    assert.equal(oddTable.tableName, '[odd].[na.me]');
    assert.equal(oddTable.rawTableName, 'na.me');

    const matched = await usersTable.findMany({
      where: { posts: { some: { published: 1 } } },
      orderBy: { id: 'asc' },
    });
    assert.deepEqual(matched.map(r => r.name), ['Alice']);
  } finally {
    setAdapterMetadata({});
    db.close();
  }
});

nodeTest('transformPostgresParams, transformMysqlParams, and substParams preserve literals, comments, identifiers, and @@vars', () => {
  const pgQuery =
    `SELECT 'alice@example.com' AS mail, 'it''s @ignored', "col@1", $tag$dollar @id$tag$ /* @c */ -- @line\nFROM users WHERE id = @id AND backup_id = @id AND @missing = 1`;
  const pgResult = transformPostgresParams(pgQuery, { id: 7, example: 'bad', c: 'bad' });
  assert.equal(
    pgResult.text,
    `SELECT 'alice@example.com' AS mail, 'it''s @ignored', "col@1", $tag$dollar @id$tag$ /* @c */ -- @line\nFROM users WHERE id = $1 AND backup_id = $1 AND @missing = 1`,
  );
  assert.deepEqual(pgResult.values, [7]);

  const mysqlQuery =
    "SELECT @@version, @row_num := @row_num + 1, 'alice@example.com', 'it\\'s @ignored', `col@1` FROM users WHERE id = @id AND name = @name";
  const mysqlResult = transformMysqlParams(mysqlQuery, { id: 9, name: undefined, example: 'bad', ignored: 'bad' });
  assert.equal(
    mysqlResult.text,
    "SELECT @@version, @row_num := @row_num + 1, 'alice@example.com', 'it\\'s @ignored', `col@1` FROM users WHERE id = ? AND name = ?",
  );
  assert.deepEqual(mysqlResult.values, [9, null]);

  const sheetsResult = substParams(
    "SELECT * FROM [Users] WHERE email = 'alice@example.com' AND id = @id AND @unknown = 1",
    { id: 42, example: 'bad' },
  );
  assert.equal(
    sheetsResult.text,
    "SELECT * FROM [Users] WHERE email = 'alice@example.com' AND id = ?0 AND @unknown = 1",
  );
  assert.deepEqual(sheetsResult.values, [42]);
});

nodeTest('AdapterTableClient.create retrieves DB-generated integer PKs and attaches nested relations on SQLite', async () => {
  const { setAdapterMetadata } = require('../dist/base/metadata.js');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL DEFAULT 'anon');
      CREATE TABLE orders (id INTEGER PRIMARY KEY AUTOINCREMENT, userId INTEGER NOT NULL, label TEXT NOT NULL);
    `);
    setAdapterMetadata({
      modelToTable: { User: 'users', Order: 'orders' },
      modelFields: {
        User: { id: { ts: 'number', isId: true }, name: { ts: 'string' } },
        Order: { id: { ts: 'number', isId: true }, userId: { ts: 'number' }, label: { ts: 'string' } },
      },
      relationMap: {
        User: { orders: { modelName: 'Order', relationType: 'many', foreignKey: 'userId', localKey: 'id' } },
      },
    });
    const fakeAdapter = {
      dialect: 'sqlite',
      exec: async (query, params) => {
        const sql = query.replace(/@(\w+)/g, ':$1');
        const bound = {};
        if (params) {
          for (const [k, v] of Object.entries(params)) bound[k] = v === undefined ? null : v;
        }
        const stmt = db.prepare(sql);
        if (/^\s*SELECT\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
          return stmt.all(bound);
        }
        stmt.run(bound);
        return [];
      },
      table(model) {
        return new AdapterTableClient(this, model);
      },
    };
    const users = fakeAdapter.table('User');

    const defaultRow = await users.create({ data: {} });
    assert.equal(Number(defaultRow.id), 1);
    assert.equal(defaultRow.name, 'anon');

    const firstDup = await users.create({ data: { name: 'Dup' } });
    assert.equal(Number(firstDup.id), 2);
    assert.equal(firstDup.name, 'Dup');

    const secondDup = await users.create({
      data: { name: 'Dup', orders: { create: [{ label: 'second-order' }] } },
      include: { orders: true },
    });
    assert.equal(Number(secondDup.id), 3);
    assert.equal(secondDup.name, 'Dup');
    assert.equal(secondDup.orders.length, 1);
    assert.equal(Number(secondDup.orders[0].userId), 3);

    const explicitId = await users.create({ data: { id: 99, name: 'Explicit' } });
    assert.equal(Number(explicitId.id), 99);
    assert.equal(explicitId.name, 'Explicit');
  } finally {
    setAdapterMetadata({});
    db.close();
  }
});

nodeTest('AdapterTableClient.create uses RETURNING *, OUTPUT INSERTED.*, insertId, trigger fallback, and DESC fallback per dialect', async () => {
  const { setAdapterMetadata } = require('../dist/base/metadata.js');
  try {
    setAdapterMetadata({
      modelToTable: { User: 'users' },
      modelFields: { User: { id: { ts: 'number', isId: true }, name: { ts: 'string' } } },
    });

    // PostgreSQL: RETURNING * avoids follow-up SELECT and handles DEFAULT VALUES
    const pgQueries = [];
    const pgClient = new AdapterTableClient({
      dialect: 'postgres',
      exec: async (query, params) => {
        pgQueries.push({ query, params });
        return [{ id: 7, name: params?.c_name ?? 'anon' }];
      },
    }, 'User');
    const pgCreated = await pgClient.create({ data: { name: 'Ada' } });
    assert.equal(pgCreated.id, 7);
    assert.equal(pgQueries.length, 1);
    assert.equal(pgQueries[0].query, 'INSERT INTO "users" ("name") VALUES (@c_name) RETURNING *');
    await pgClient.create({ data: {} });
    assert.equal(pgQueries[1].query, 'INSERT INTO "users" DEFAULT VALUES RETURNING *');

    // MSSQL: OUTPUT INSERTED.* succeeds directly, and falls back gracefully on trigger tables
    const mssqlQueries = [];
    const mssqlClient = new AdapterTableClient({
      dialect: 'mssql',
      exec: async (query) => {
        mssqlQueries.push(query);
        if (mssqlQueries.length === 1) return [{ id: 12, name: 'Grace' }];
        return [{ id: 13, name: 'anon' }];
      },
    }, 'User');
    const mssqlCreated = await mssqlClient.create({ data: { name: 'Grace' } });
    assert.equal(mssqlCreated.id, 12);
    assert.equal(mssqlQueries[0], 'INSERT INTO [users] ([name]) OUTPUT INSERTED.* VALUES (@c_name)');
    await mssqlClient.create({ data: {} });
    assert.equal(mssqlQueries[1], 'INSERT INTO [users] OUTPUT INSERTED.* DEFAULT VALUES');

    const triggerQueries = [];
    const mssqlTriggerClient = new AdapterTableClient({
      dialect: 'mssql',
      exec: async (query) => {
        triggerQueries.push(query);
        if (query.includes('OUTPUT INSERTED.*')) {
          throw new Error("The target table 'users' of the DML statement cannot have any enabled triggers if the statement contains an OUTPUT clause without an INTO clause.");
        }
        if (query.startsWith('SELECT')) {
          return [{ id: 15, name: 'Triggered' }];
        }
        return [];
      },
    }, 'User');
    const triggered = await mssqlTriggerClient.create({ data: { name: 'Triggered' } });
    assert.equal(triggered.id, 15);
    assert.equal(triggerQueries[1], 'INSERT INTO [users] ([name]) VALUES (@c_name)');
    assert.ok(triggerQueries[2].includes('ORDER BY [id] DESC'), triggerQueries[2]);

    // MySQL: uses ResultSetHeader.insertId when non-zero, and `() VALUES ()` for empty data
    const mysqlQueries = [];
    const mysqlClient = new AdapterTableClient({
      dialect: 'mysql',
      exec: async (query, params) => {
        mysqlQueries.push({ query, params });
        if (query.startsWith('INSERT')) {
          return { insertId: query.includes('() VALUES ()') ? 6 : 5, affectedRows: 1 };
        }
        return [{ id: Object.values(params)[0], name: 'Linus' }];
      },
    }, 'User');
    const mysqlCreated = await mysqlClient.create({ data: { name: 'Linus' } });
    assert.equal(mysqlCreated.id, 5);
    assert.ok(mysqlQueries[1].query.includes('WHERE `id` = @'), mysqlQueries[1].query);
    const mysqlEmpty = await mysqlClient.create({ data: {} });
    assert.equal(mysqlEmpty.id, 6);
    assert.equal(mysqlQueries[2].query, 'INSERT INTO `users` () VALUES ()');

    // Stub SQLite driver returning [] for non-SELECT inserts: fallback orders DESC by PK
    const stubQueries = [];
    const stubClient = new AdapterTableClient({
      dialect: 'sqlite',
      exec: async (query) => {
        stubQueries.push(query);
        if (query.startsWith('SELECT')) return [{ id: 2, name: 'Dup' }];
        return [];
      },
    }, 'User');
    const stubRow = await stubClient.create({ data: { name: 'Dup' } });
    assert.equal(stubRow.id, 2);
    assert.ok(stubQueries[1].includes('ORDER BY [id] DESC'), stubQueries[1]);
  } finally {
    setAdapterMetadata({});
  }
});

nodeTest('preparePositionalRawQuery preserves literals and supports repeated or reordered placeholders', () => {
  const pg = preparePositionalRawQuery(
    "SELECT * FROM items WHERE b = $2 AND a = $1 OR c = $1 AND note = '$1 $2' /* $1 */ -- $2\nAND tag = $$price $1$$",
    ['first', 'second'],
    'postgres',
  );
  assert.equal(
    pg.query,
    "SELECT * FROM items WHERE b = @p_1 AND a = @p_0 OR c = @p_0 AND note = '$1 $2' /* $1 */ -- $2\nAND tag = $$price $1$$",
  );
  assert.deepEqual(pg.params, { p_0: 'first', p_1: 'second' });

  const my = preparePositionalRawQuery(
    "SELECT * FROM items WHERE a = ? AND note = 'why\\'? ok?' AND b = ?",
    [1, 2],
    'mysql',
  );
  assert.equal(
    my.query,
    "SELECT * FROM items WHERE a = @p_0 AND note = 'why\\'? ok?' AND b = @p_1",
  );
  assert.deepEqual(my.params, { p_0: 1, p_1: 2 });

  const sq = preparePositionalRawQuery(
    "SELECT * FROM items WHERE a = ? AND note = 'what?' AND b = ?",
    ['x', 'y'],
    'sqlite',
  );
  assert.equal(sq.query, "SELECT * FROM items WHERE a = @p_0 AND note = 'what?' AND b = @p_1");
  assert.deepEqual(sq.params, { p_0: 'x', p_1: 'y' });
});

function makeSqliteMockEngine(sqliteDb) {
  const runSql = (sql, params = {}) => {
    const stmt = sqliteDb.prepare(sql);
    if (/^\s*(?:SELECT|WITH|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      return stmt.all(params);
    }
    stmt.run(params);
    return [];
  };
  return {
    dialect: 'sqlite',
    exec: async (sql, params) => runSql(sql, params),
    executeRaw: async (sql, params) => sqliteDb.prepare(sql).run(params || {}).changes,
    connect: async () => {},
    disconnect: async () => {},
    beginTransaction: async () => {
      sqliteDb.exec('BEGIN');
      let done = false;
      return {
        exec: async (sql, params) => runSql(sql, params),
        executeRaw: async (sql, params) => sqliteDb.prepare(sql).run(params || {}).changes,
        commit: async () => { if (!done) { sqliteDb.exec('COMMIT'); done = true; } },
        rollback: async () => { if (!done) { sqliteDb.exec('ROLLBACK'); done = true; } },
      };
    },
  };
}

test('An5Adapter and An5AdapterTx support positional raw queries on SQLite transactions', async () => {
  const sqliteDb = new DatabaseSync(':memory:');
  sqliteDb.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)');
  const db = createAn5Adapter({ engine: makeSqliteMockEngine(sqliteDb) });
  try {
    const inserted = await db.$executeRaw("INSERT INTO items (id, label) VALUES (?, 'ok?')", 1);
    assert.equal(inserted, 1);

    await db.$transaction(async (tx) => {
      const n = await tx.$executeRawUnsafe('INSERT INTO items (id, label) VALUES (?, ?)', 2, 'in-tx?');
      assert.equal(n, 1);
      const rows = await tx.$queryRawUnsafe("SELECT label FROM items WHERE id = ? OR label = 'other?'", 2);
      assert.deepEqual(rows.map(r => r.label), ['in-tx?']);
    });

    const interactiveTx = await db.$begin();
    await interactiveTx.$executeRaw('UPDATE items SET label = ? WHERE id = ?', 'updated', 1);
    await interactiveTx.$rollback();

    const finalRows = await db.$queryRawUnsafe('SELECT id, label FROM items WHERE id >= ? ORDER BY id', 1);
    assert.deepEqual(finalRows.map(r => ({ id: r.id, label: r.label })), [
      { id: 1, label: 'ok?' },
      { id: 2, label: 'in-tx?' },
    ]);
  } finally {
    sqliteDb.close();
  }
});

test('SQLite AdapterTableClient handles parameterized string PKs, upsert/delete include+select, and no-match update', async () => {
  const { setAdapterMetadata } = require('../dist/base/metadata.js');
  const db = new DatabaseSync(':memory:');
  setAdapterMetadata({
    modelToTable: { Author: 'authors', Book: 'books' },
    modelFields: {
      Author: { id: { sql: 'NVARCHAR(64)', isId: true }, name: { sql: 'TEXT' } },
      Book: { id: { ts: 'VARCHAR(36)?', isId: true }, title: { sql: 'TEXT' }, authorId: { sql: 'NVARCHAR(64)' } },
    },
    relationMap: {
      Author: { books: { modelName: 'Book', relationType: 'many', foreignKey: 'authorId', localKey: 'id' } },
      Book: { author: { modelName: 'Author', relationType: 'one', foreignKey: 'authorId', localKey: 'id' } },
    },
  });
  const adapter = createAn5Adapter({ engine: makeSqliteMockEngine(db) });
  try {
    db.exec('CREATE TABLE authors (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL); CREATE TABLE books (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, authorId TEXT)');
    const authors = adapter.table('Author');
    const books = adapter.table('Book');

    const ada = await authors.create({ data: { name: 'Ada' } });
    assert.match(ada.id, /^[0-9a-f-]{36}$/i);

    assert.deepEqual(await books.createMany({
      data: [{ title: 'Notes', authorId: ada.id }, { title: 'Engines', authorId: ada.id }],
    }), { count: 2 });
    const allBooks = await books.findMany();
    assert.equal(allBooks.length, 2);
    for (const b of allBooks) assert.match(b.id, /^[0-9a-f-]{36}$/i);

    const upsertedNew = await authors.upsert({
      where: { id: 'author-new' },
      create: { id: 'author-new', name: 'Grace' },
      update: { name: 'Grace Updated' },
      select: { name: true },
    });
    assert.deepEqual(upsertedNew, { name: 'Grace' });

    const upsertedExisting = await authors.upsert({
      where: { id: 'author-new' },
      create: { id: 'author-new', name: 'Grace' },
      update: { name: 'Grace Updated' },
      include: { books: true },
    });
    assert.equal(upsertedExisting.name, 'Grace Updated');
    assert.deepEqual(upsertedExisting.books, []);

    const missingUpdate = await authors.update({
      where: { id: 'missing-id' },
      data: { name: 'Nobody' },
      include: { books: true },
      select: { id: true, name: true },
    });
    assert.equal(missingUpdate, null);

    // Updating a column referenced in `where` must still return the updated row and run nested writes.
    const renamedGrace = await authors.update({
      where: { AND: [{ name: 'Grace Updated' }] },
      data: {
        name: 'Grace Hopper',
        books: { create: { title: 'Compilers' } },
      },
      include: { books: true },
    });
    assert.ok(renamedGrace, 'expected update modifying where-column to return the updated row');
    assert.equal(renamedGrace.id, 'author-new');
    assert.equal(renamedGrace.name, 'Grace Hopper');
    assert.deepEqual(renamedGrace.books.map(b => b.title), ['Compilers']);

    const missingFilteredUpdate = await authors.update({
      where: { name: 'Nonexistent Author' },
      data: { name: 'Never Applied' },
    });
    assert.equal(missingFilteredUpdate, null);

    const deletedAuthor = await authors.delete({
      where: { id: ada.id },
      include: { books: { orderBy: { title: 'asc' } } },
    });
    assert.equal(deletedAuthor.name, 'Ada');
    assert.deepEqual(deletedAuthor.books.map(b => b.title), ['Engines', 'Notes']);
    assert.equal(await authors.findFirst({ where: { id: ada.id } }), null);

    await assert.rejects(authors.delete({ where: {} }), /requires a non-empty where filter/);
  } finally {
    db.close();
    setAdapterMetadata({});
  }
});

nodeTest('SheetsTableClient supports relations (filters, include, _count, nested create), update ops, skipDuplicates, and non-empty where guards', async () => {
  const { setAdapterMetadata } = require('../dist/base/metadata.js');
  const { SheetsTableClient } = require('../dist/googlesheets/tableClient.js');

  function sheetNameFromRange(range) {
    const raw = String(range).split('!')[0] || '';
    return raw.startsWith("'") && raw.endsWith("'") ? raw.slice(1, -1).replace(/''/g, "'") : raw;
  }

  function makeMultiSheetAdapter() {
    const sheets = new Map([
      ['Users', []],
      ['Posts', []],
      ['Profiles', []],
    ]);
    let nextId = 1;
    const sheetIds = new Map([['Users', 1], ['Posts', 2], ['Profiles', 3]]);
    const api = {
      spreadsheets: {
        get: async () => ({
          data: {
            sheets: [...sheetIds.entries()].map(([title, sheetId]) => ({ properties: { title, sheetId } })),
          },
        }),
        batchUpdate: async ({ requestBody }) => {
          for (const req of requestBody.requests) {
            if (req.addSheet) {
              const title = req.addSheet.properties.title;
              if (!sheets.has(title)) {
                sheets.set(title, []);
                sheetIds.set(title, ++nextId + 10);
              }
            }
            if (req.deleteDimension) {
              const targetTitle = [...sheetIds.entries()].find(([, id]) => id === req.deleteDimension.range.sheetId)?.[0];
              if (targetTitle) {
                const rows = sheets.get(targetTitle) || [];
                const { startIndex, endIndex } = req.deleteDimension.range;
                rows.splice(startIndex, endIndex - startIndex);
              }
            }
          }
          return { data: {} };
        },
        values: {
          get: async ({ range }) => {
            const title = sheetNameFromRange(range);
            const rows = sheets.get(title) || [];
            if (String(range).endsWith('!A1:ZZ1')) {
              return { data: { values: rows.length > 0 ? [rows[0]] : [] } };
            }
            return { data: { values: rows } };
          },
          update: async ({ range, requestBody }) => {
            const title = sheetNameFromRange(range);
            const rows = sheets.get(title) || [];
            if (rows.length === 0) rows.push(requestBody.values[0]);
            else rows[0] = requestBody.values[0];
            sheets.set(title, rows);
          },
          batchUpdate: async ({ requestBody }) => {
            for (const entry of requestBody.data) {
              const title = sheetNameFromRange(entry.range);
              const idx = Number(String(entry.range).split('!A')[1]) - 1;
              const rows = sheets.get(title) || [];
              rows[idx] = entry.values[0];
            }
          },
        },
      },
    };
    return {
      config: { spreadsheetId: 'multi-sheet' },
      invalidateCache: () => {},
      getSheetMeta: async (name) => (sheetIds.has(name) ? { sheetId: sheetIds.get(name), title: name } : null),
      getSheets: async () => api,
      appendRange: async (range, values) => {
        const title = sheetNameFromRange(range);
        const rows = sheets.get(title) || [];
        for (const v of values) rows.push(v);
        sheets.set(title, rows);
      },
      writeRange: async (range, values) => {
        const title = sheetNameFromRange(range);
        const idx = Number(String(range).split('!A')[1]) - 1;
        const rows = sheets.get(title) || [];
        rows[idx] = values[0];
      },
      table(modelName) {
        return new SheetsTableClient(this, modelName);
      },
    };
  }

  setAdapterMetadata({
    modelToTable: { User: 'Users', Post: 'Posts', Profile: 'Profiles' },
    modelFields: {
      User: {
        id: { ts: 'string', sql: 'TEXT', isId: true },
        name: { ts: 'string', sql: 'TEXT' },
        score: { ts: 'number', sql: 'INTEGER' },
      },
      Post: {
        id: { ts: 'string', sql: 'TEXT', isId: true },
        title: { ts: 'string', sql: 'TEXT' },
        published: { ts: 'boolean', sql: 'BOOLEAN' },
        authorId: { ts: 'string', sql: 'TEXT' },
      },
      Profile: {
        id: { ts: 'string', sql: 'TEXT', isId: true },
        bio: { ts: 'string', sql: 'TEXT' },
        userId: { ts: 'string', sql: 'TEXT' },
      },
    },
    relationMap: {
      User: {
        posts: { modelName: 'Post', relationType: 'many', foreignKey: 'authorId', localKey: 'id' },
        profile: { modelName: 'Profile', relationType: 'one', foreignKey: 'userId', localKey: 'id' },
      },
      Post: {
        author: { modelName: 'User', relationType: 'one', foreignKey: 'authorId', localKey: 'id' },
      },
      Profile: {
        user: { modelName: 'User', relationType: 'one', foreignKey: 'userId', localKey: 'id' },
      },
    },
  });

  try {
    const adapter = makeMultiSheetAdapter();
    const users = adapter.table('User');
    const posts = adapter.table('Post');
    const profiles = adapter.table('Profile');

    // Nested create + include + select projection
    const alice = await users.create({
      data: {
        id: 'u1',
        name: 'Alice',
        score: 10,
        posts: {
          create: [
            { id: 'p1', title: 'Draft One', published: false },
            { id: 'p2', title: 'Published A', published: true },
            { id: 'p3', title: 'Published B', published: true },
          ],
        },
      },
      include: {
        posts: { orderBy: { title: 'asc' } },
        _count: { select: { posts: { where: { published: true } } } },
      },
    });
    assert.equal(alice.posts.length, 3);
    assert.equal(alice.posts[0].__row, undefined);
    assert.deepEqual(alice._count, { posts: 2 });

    await users.create({ data: { id: 'u2', name: 'Bob', score: 20 } });
    await users.create({ data: { id: 'u3', name: 'Cara', score: 30 } });
    await profiles.create({ data: { id: 'pr1', bio: 'Systems architect', userId: 'u1' } });
    await posts.createMany({
      data: [
        { id: 'p2', title: 'Duplicate should skip', published: false, authorId: 'u1' },
        { id: 'p4', title: 'Bob Post', published: true, authorId: 'u2' },
        { id: 'p4', title: 'Intra-batch dup', published: false, authorId: 'u2' },
        { id: 'p5', title: 'Orphan Post', published: true, authorId: null },
      ],
      skipDuplicates: true,
    });
    assert.equal(await posts.count(), 5);
    assert.deepEqual(
      await posts.createMany({ data: [{ id: 'p1', title: 'Again' }], skipDuplicates: true }),
      { count: 0 },
    );

    // Relation filters: some / every / none / to-one is / multi-hop / strict validation
    const somePublished = await users.findMany({
      where: { posts: { some: { published: true } } },
      orderBy: { name: 'asc' },
    });
    assert.deepEqual(somePublished.map(u => u.name), ['Alice', 'Bob']);

    const everyPublished = await users.findMany({
      where: { posts: { every: { published: true } } },
      orderBy: { name: 'asc' },
    });
    assert.deepEqual(everyPublished.map(u => u.name), ['Bob', 'Cara']);

    const noneDraft = await users.findMany({
      where: { posts: { none: { published: false } } },
      orderBy: { name: 'asc' },
    });
    assert.deepEqual(noneDraft.map(u => u.name), ['Bob', 'Cara']);

    const sysUsers = await users.findMany({
      where: { profile: { is: { bio: { contains: 'systems', mode: 'insensitive' } } } },
    });
    assert.deepEqual(sysUsers.map(u => u.id), ['u1']);

    const multiHop = await users.findMany({
      where: {
        posts: { some: { author: { is: { profile: { is: { bio: { startsWith: 'Systems' } } } } } } },
      },
    });
    assert.deepEqual(multiHop.map(u => u.id), ['u1']);

    const orphanPosts = await posts.findMany({
      where: { author: { is: null } },
    });
    assert.deepEqual(orphanPosts.map(p => p.id), ['p5']);

    await assert.rejects(
      users.findMany({ where: { posts: { is: { published: true } } } }),
      /Unsupported to-many relation operator/,
    );
    await assert.rejects(
      posts.findMany({ where: { author: { some: { name: 'Alice' } } } }),
      /Unsupported to-one relation operator/,
    );

    // Relation select + paginated nested include + zero/negative take safety
    const projectedUsers = await users.findMany({
      where: { id: 'u1' },
      select: {
        name: true,
        posts: {
          where: { published: true },
          orderBy: { id: 'desc' },
          skip: 1,
          take: 1,
          select: { title: true },
        },
        _count: true,
      },
    });
    assert.deepEqual(projectedUsers, [
      {
        name: 'Alice',
        posts: [{ title: 'Published A' }],
        _count: { posts: 3 },
      },
    ]);
    assert.deepEqual(await users.findMany({ take: 0 }), []);
    assert.deepEqual(await users.findMany({ take: -3 }), []);

    // Atomic scalar update operations + non-empty where guards
    await assert.rejects(users.update({ where: {}, data: { name: 'x' } }), /update requires a non-empty where filter/);
    await assert.rejects(users.delete({ where: { AND: [] } }), /delete requires a non-empty where filter/);
    await assert.rejects(
      users.upsert({ where: { id: undefined }, create: { id: 'x', name: 'X' }, update: { name: 'Y' } }),
      /upsert requires a non-empty where filter/,
    );
    await assert.rejects(users.update({ where: { id: 'u1' }, data: { score: { divide: 0 } } }), /Division by zero/);

    const updatedAlice = await users.update({
      where: { id: 'u1' },
      data: { score: { increment: 5 }, name: undefined },
      include: { profile: { select: { bio: true } } },
    });
    assert.equal(updatedAlice.name, 'Alice');
    assert.equal(updatedAlice.score, 15);
    assert.deepEqual(updatedAlice.profile, { bio: 'Systems architect' });

    await users.updateMany({ where: { id: { in: ['u2', 'u3'] } }, data: { score: { multiply: 2 } } });
    assert.equal((await users.findUnique({ where: { id: 'u2' } })).score, 40);
    assert.equal((await users.findUnique({ where: { id: 'u3' } })).score, 60);

    // Upsert + delete with include & select + vectorSearch validation
    const upsertedUser = await users.upsert({
      where: { id: 'u2' },
      create: { id: 'u2', name: 'Bob', score: 0 },
      update: { score: { decrement: 10 } },
      include: { posts: { select: { id: true } } },
    });
    assert.equal(upsertedUser.score, 30);
    assert.deepEqual(upsertedUser.posts, [{ id: 'p4' }]);

    const deletedCara = await users.delete({
      where: { id: 'u3' },
      include: { _count: true },
    });
    assert.equal(deletedCara.name, 'Cara');
    assert.deepEqual(deletedCara._count, { posts: 0 });
    assert.equal(await users.findUnique({ where: { id: 'u3' } }), null);

    assert.deepEqual(await users.vectorSearch({ vector: [1, 0], take: 0 }), []);
    await assert.rejects(
      users.vectorSearch({ vector: [1, Number.NaN], take: 1 }),
      /finite numbers/,
    );
  } finally {
    setAdapterMetadata({});
  }
});

nodeTest('SheetsTableClient expands headers, computes typed aggregate(), bounds deleteAll(), and sqlExecutor batches UPDATE/DELETE', async () => {
  const { SheetsTableClient } = require('../dist/googlesheets/tableClient.js');
  const { execQuery } = require('../dist/googlesheets/sqlExecutor.js');

  const rows = [
    ['id', 'name', 'score'],
    ['1', 'Alpha', '10'],
    ['2', 'Beta', '30'],
    ['3', 'Gamma', ''],
  ];
  const calls = { valuesUpdate: 0, valuesBatchUpdate: 0, sheetBatchUpdate: 0, deleteEndIndex: null, deleteReqCount: 0 };
  const fakeApi = {
    spreadsheets: {
      values: {
        get: async ({ range }) => ({
          data: { values: String(range).endsWith('!A1:ZZ1') ? [rows[0]] : rows },
        }),
        update: async ({ requestBody }) => {
          calls.valuesUpdate++;
          rows[0] = requestBody.values[0];
        },
        batchUpdate: async ({ requestBody }) => {
          calls.valuesBatchUpdate++;
          for (const entry of requestBody.data) {
            const idx = Number(String(entry.range).split('!A')[1]) - 1;
            rows[idx] = entry.values[0];
          }
        },
      },
      batchUpdate: async ({ requestBody }) => {
        calls.sheetBatchUpdate++;
        calls.deleteReqCount = requestBody.requests.length;
        const first = requestBody.requests[0]?.deleteDimension?.range;
        if (first) calls.deleteEndIndex = first.endIndex;
        for (const req of requestBody.requests) {
          if (req.deleteDimension) {
            const { startIndex, endIndex } = req.deleteDimension.range;
            rows.splice(startIndex, Math.max(0, endIndex - startIndex));
          }
        }
      },
    },
  };
  const fakeAdapter = {
    config: { spreadsheetId: 'ops-sheet' },
    invalidateCache: () => {},
    getSheetMeta: async (name) => (name === 'Ops' ? { sheetId: 42, title: 'Ops', rowCount: 4 } : null),
    getSheets: async () => fakeApi,
    readRange: async () => rows,
    appendRange: async (_range, values) => {
      for (const v of values) rows.push(v);
    },
    writeRange: async () => {
      throw new Error('execUpdate must batch via values.batchUpdate instead of row-by-row writeRange');
    },
  };

  const client = new SheetsTableClient(fakeAdapter, 'Ops');

  // 1. Header evolution appends missing 'email' column without dropping existing columns
  await client.create({ data: { id: '4', name: 'Delta', score: 20, email: 'd@example.com' } });
  assert.deepEqual(rows[0], ['id', 'name', 'score', 'email']);
  assert.equal(calls.valuesUpdate, 1);
  assert.equal(rows[4][3], 'd@example.com');

  // 2. aggregate() and groupBy() support boolean maps as well as array/string selectors
  const agg = await client.aggregate({
    _count: { _all: true, score: true },
    _sum: { score: true, ignored: false },
    _avg: { score: true },
    _min: { name: true },
    _max: { name: true },
  });
  assert.deepEqual(agg, {
    _count: { _all: 4, score: 3 },
    _sum_score: 60,
    _avg_score: 20,
    _min_name: 'Alpha',
    _max_name: 'Gamma',
  });

  const aggList = await client.aggregate({
    _count: ['_all', 'score'],
    _sum: ['score'],
    _avg: 'score',
  });
  assert.deepEqual(aggList, {
    _count: { _all: 4, score: 3 },
    _sum_score: 60,
    _avg_score: 20,
  });

  const groupedList = await client.groupBy({
    by: ['name'],
    where: { name: 'Alpha' },
    _count: ['_all', 'score'],
    _sum: ['score'],
    _max: 'score',
  });
  assert.equal(groupedList.length, 1);
  assert.deepEqual(groupedList[0]._count, { _all: 1, score: 1 });
  assert.deepEqual(groupedList[0]._sum, { score: 10 });
  assert.deepEqual(groupedList[0]._max, { score: 10 });

  // 3. sqlExecutor batches UPDATE and DELETE into single API requests
  const updatedCount = await execQuery(fakeAdapter, "UPDATE Ops SET name = 'Updated' WHERE score >= 20");
  assert.equal(updatedCount, 2);
  assert.equal(calls.valuesBatchUpdate, 1);

  const deletedCount = await execQuery(fakeAdapter, "DELETE FROM Ops WHERE name = 'Updated'");
  assert.equal(deletedCount, 2);
  assert.equal(calls.sheetBatchUpdate, 1);
  assert.equal(calls.deleteReqCount, 2);

  // 4. deleteAll() uses actual rowCount (never hardcoded 999999)
  calls.deleteEndIndex = null;
  await client.deleteAll();
  assert.equal(calls.deleteEndIndex, 4);
  assert.equal(rows.length, 1);

  // 5. vectorSearch enforces maxDistance and rejects invalid thresholds
  const vecRows = [
    ['id', 'embedding'],
    ['v1', '[1,0,0]'],
    ['v2', '[0,1,0]'],
  ];
  const vecAdapter = {
    config: { spreadsheetId: 'vec-sheet' },
    getSheets: async () => ({
      spreadsheets: {
        values: {
          get: async () => ({ data: { values: vecRows } }),
        },
      },
    }),
  };
  const vecClient = new SheetsTableClient(vecAdapter, 'VecSheet');
  const closeSheets = await vecClient.vectorSearch({ vector: [1, 0, 0], take: 5, maxDistance: 0.1 });
  assert.deepEqual(closeSheets.map((r) => r.id), ['v1']);
  const closeSheetsDot = await vecClient.vectorSearch({
    vector: [1, 0, 0],
    take: 5,
    distanceMetric: 'dot',
    maxDistance: -0.5,
  });
  assert.deepEqual(closeSheetsDot.map((r) => r.id), ['v1']);
  await assert.rejects(() => vecClient.vectorSearch({ vector: [1, 0, 0], maxDistance: Number.POSITIVE_INFINITY }), /finite number/);

  // 6. distinct on both Google Sheets and SQLite
  const sheetDistinctRows = [
    ['id', 'group', 'score'],
    ['s1', 'a', '10'],
    ['s2', 'a', '50'],
    ['s3', 'b', '20'],
    ['s4', '', '5'],
    ['s5', '', '40'],
  ];
  const sheetDistinctClient = new SheetsTableClient({
    config: { spreadsheetId: 'distinct-sheet' },
    getSheets: async () => ({
      spreadsheets: {
        values: {
          get: async () => ({ data: { values: sheetDistinctRows } }),
        },
      },
    }),
  }, 'DistinctSheet');
  const sheetsDistinct = await sheetDistinctClient.findMany({
    distinct: 'group',
    orderBy: { score: 'desc' },
  });
  assert.deepEqual(sheetsDistinct.map((r) => r.id), ['s2', 's5', 's3']);
  await assert.rejects(() => sheetDistinctClient.findMany({ distinct: [''] }), /non-empty field name/);

  const { createAn5Adapter } = require('../dist/index.js');
  const sqliteDb = createAn5Adapter({ connectionString: ':memory:' });
  try {
    await sqliteDb._executeRaw('CREATE TABLE items (id TEXT PRIMARY KEY, grp TEXT, tag TEXT, rank INTEGER)');
    await sqliteDb._executeRaw(
      "INSERT INTO items (id, grp, tag, rank) VALUES ('1', 'a', 'x', 10), ('2', 'a', 'x', 30), ('3', 'b', 'y', 20), ('4', NULL, 'z', 5), ('5', NULL, 'z', 25)",
    );
    const sqlDistinct = await sqliteDb.table('items').findMany({
      distinct: ['grp', 'tag'],
      orderBy: { rank: 'desc' },
      skip: 1,
      take: 2,
    });
    assert.deepEqual(sqlDistinct.map((r) => r.id), ['5', '3']);
    assert.equal('__an5_rn' in sqlDistinct[0], false);

    // 7. omit across SQLite and Google Sheets (with distinct, create/update/upsert/delete, and strict validation)
    const sqliteOmit = await sqliteDb.table('items').findMany({
      distinct: 'grp',
      orderBy: { rank: 'desc' },
      omit: { tag: true },
    });
    assert.deepEqual(sqliteOmit, [
      { id: '2', grp: 'a', rank: 30 },
      { id: '5', grp: null, rank: 25 },
      { id: '3', grp: 'b', rank: 20 },
    ]);
    await assert.rejects(
      () => sqliteDb.table('items').findMany({ select: { id: true }, omit: { tag: true } }),
      /Cannot use both select and omit/,
    );

    const sheetOmitRows = [
      ['id', 'email', 'secret'],
      ['u1', 'alice@example.com', 's1'],
      ['u2', 'bob@example.com', 's2'],
    ];
    const sheetOmitClient = new SheetsTableClient({
      config: { spreadsheetId: 'omit-sheet' },
      getSheets: async () => ({
        spreadsheets: {
          values: {
            get: async () => ({ data: { values: sheetOmitRows } }),
          },
        },
      }),
    }, 'OmitSheet');
    const sheetOmitRes = await sheetOmitClient.findFirst({ where: { id: 'u2' }, omit: { secret: true } });
    assert.deepEqual(sheetOmitRes, { id: 'u2', email: 'bob@example.com' });
    await assert.rejects(
      () => sheetOmitClient.update({ where: { id: 'u1' }, data: { email: 'x' }, select: { id: true }, omit: { secret: true } }),
      /Cannot use both select and omit/,
    );

    // 8. findFirstOrThrow & findUniqueOrThrow across SQLite and Google Sheets
    const { An5NotFoundError } = require('../dist/index.js');
    const foundSqlite = await sqliteDb.table('items').findUniqueOrThrow({ where: { id: '2' }, omit: { tag: true } });
    assert.deepEqual(foundSqlite, { id: '2', grp: 'a', rank: 30 });
    await assert.rejects(
      () => sqliteDb.table('items').findFirstOrThrow({ where: { id: 'missing' } }),
      (err) => err instanceof An5NotFoundError && err.code === 'P2025' && err.modelName === 'items',
    );
    const foundSheet = await sheetOmitClient.findFirstOrThrow({ where: { id: 'u1' }, omit: { secret: true } });
    assert.deepEqual(foundSheet, { id: 'u1', email: 'alice@example.com' });
    await assert.rejects(
      () => sheetOmitClient.findUniqueOrThrow({ where: { id: 'missing' } }),
      (err) => err instanceof An5NotFoundError && err.code === 'P2025' && err.modelName === 'OmitSheet',
    );

    // 9. cursor pagination (forward, backward negative take, missing cursor, and validation) on SQLite & Sheets
    const sqliteForwardCursor = await sqliteDb.table('items').findMany({
      orderBy: [{ rank: 'asc' }, { id: 'asc' }],
      cursor: { id: '3' },
      skip: 1,
      take: 2,
      omit: { tag: true },
    });
    assert.deepEqual(sqliteForwardCursor, [
      { id: '5', grp: null, rank: 25 },
      { id: '2', grp: 'a', rank: 30 },
    ]);
    const sqliteBackwardCursor = await sqliteDb.table('items').findMany({
      orderBy: [{ rank: 'asc' }, { id: 'asc' }],
      cursor: { id: '5' },
      skip: 1,
      take: -2,
    });
    assert.deepEqual(sqliteBackwardCursor.map((r) => r.id), ['1', '3']);
    assert.deepEqual(
      await sqliteDb.table('items').findMany({ cursor: { id: 'missing' }, take: 2 }),
      [],
    );

    const sheetCursorRows = [
      ['id', 'score'],
      ['a', '10'],
      ['b', '20'],
      ['c', '30'],
      ['d', '40'],
    ];
    const sheetCursorClient = new SheetsTableClient({
      config: { spreadsheetId: 'cursor-sheet' },
      getSheets: async () => ({
        spreadsheets: { values: { get: async () => ({ data: { values: sheetCursorRows } }) } },
      }),
    }, 'CursorSheet');
    const sheetFwd = await sheetCursorClient.findMany({
      orderBy: { id: 'asc' },
      cursor: { id: 'b' },
      skip: 1,
      take: 2,
    });
    assert.deepEqual(sheetFwd.map((r) => r.id), ['c', 'd']);
    const sheetBwd = await sheetCursorClient.findMany({
      orderBy: { id: 'asc' },
      cursor: { id: 'd' },
      skip: 1,
      take: -2,
    });
    assert.deepEqual(sheetBwd.map((r) => r.id), ['b', 'c']);
    assert.deepEqual(await sheetCursorClient.findMany({ cursor: { id: 'nope' }, take: 2 }), []);
    await assert.rejects(() => sheetCursorClient.findMany({ cursor: {} }), /non-empty filter/);

    // 10. createManyAndReturn & updateManyAndReturn across SQLite & Google Sheets
    const createdBatch = await sqliteDb.table('items').createManyAndReturn({
      data: [
        { id: '1', grp: 'dup', rank: 99, tag: 'skip' },
        { id: '6', grp: 'c', rank: 40, tag: 'created6' },
        { id: '7', grp: 'c', rank: 50, tag: 'created7' },
      ],
      skipDuplicates: true,
      omit: { tag: true },
    });
    assert.deepEqual(createdBatch, [
      { id: '6', grp: 'c', rank: 40 },
      { id: '7', grp: 'c', rank: 50 },
    ]);

    const updatedBatch = await sqliteDb.table('items').updateManyAndReturn({
      where: { grp: 'c' },
      data: { grp: 'c-updated' },
      select: { id: true, grp: true, rank: true },
    });
    assert.deepEqual(updatedBatch, [
      { id: '6', grp: 'c-updated', rank: 40 },
      { id: '7', grp: 'c-updated', rank: 50 },
    ]);
    assert.deepEqual(await sqliteDb.table('items').createManyAndReturn({ data: [] }), []);
    assert.deepEqual(
      await sqliteDb.table('items').updateManyAndReturn({ where: { id: 'missing' }, data: { rank: 1 } }),
      [],
    );
    await assert.rejects(
      () => sqliteDb.table('items').createManyAndReturn({ data: [{ id: '8' }], select: { id: true }, omit: { tag: true } }),
      /Cannot use both select and omit/,
    );

    const sheetBatchRows = [
      ['id', 'email', 'secret'],
    ];
    let sheetBatchUpdateCalls = 0;
    const sheetBatchClient = new SheetsTableClient({
      config: { spreadsheetId: 'batch-sheet' },
      invalidateCache: () => {},
      getSheetMeta: async (name) => (name === 'BatchSheet' ? { sheetId: 1, title: 'BatchSheet', rowCount: sheetBatchRows.length } : null),
      getSheets: async () => ({
        spreadsheets: {
          values: {
            get: async () => ({ data: { values: sheetBatchRows } }),
            update: async () => ({}),
            batchUpdate: async ({ requestBody }) => {
              sheetBatchUpdateCalls++;
              for (const entry of requestBody.data) {
                const match = /!A(\d+)$/.exec(entry.range);
                if (match) {
                  sheetBatchRows[Number(match[1]) - 1] = entry.values[0];
                }
              }
              return {};
            },
          },
        },
      }),
      readRange: async () => sheetBatchRows,
      appendRange: async (_range, values) => {
        for (const v of values) sheetBatchRows.push(v);
      },
      writeRange: async (_range, values) => {
        if (sheetBatchRows.length === 0) sheetBatchRows.push(values[0]);
      },
    }, 'BatchSheet');

    const { setAdapterMetadata } = require('../dist/index.js');
    setAdapterMetadata({
      modelFields: {
        BatchSheet: {
          id: { ts: 'string', sql: 'TEXT', isId: true },
          email: { ts: 'string', sql: 'TEXT' },
          secret: { ts: 'string', sql: 'TEXT' },
        },
      },
    });
    try {
      const sheetCreated = await sheetBatchClient.createManyAndReturn({
        data: [
          { id: 's1', email: 'a@example.com', secret: 'sa' },
          { id: 's2', email: 'b@example.com', secret: 'sb' },
          { id: 's1', email: 'dup@example.com', secret: 'dup' },
        ],
        skipDuplicates: true,
        omit: { secret: true },
      });
      assert.deepEqual(sheetCreated, [
        { id: 's1', email: 'a@example.com' },
        { id: 's2', email: 'b@example.com' },
      ]);

      const sheetUpdated = await sheetBatchClient.updateManyAndReturn({
        where: { id: 's2' },
        data: { email: 'b2@example.com' },
        select: ['id', 'email'],
      });
      assert.equal(sheetBatchUpdateCalls, 1);
      assert.deepEqual(sheetUpdated, [{ id: 's2', email: 'b2@example.com' }]);
    } finally {
      setAdapterMetadata({});
    }
  } finally {
    await sqliteDb.$disconnect();
  }
});

nodeTest('Nested relation writes (connect, connectOrCreate, set, update[], upsert, disconnect, delete) work bidirectionally on SQLite & Google Sheets', async () => {
  const { createAn5Adapter, setAdapterMetadata, An5NotFoundError } = require('../dist/index.js');
  const { SheetsTableClient } = require('../dist/googlesheets/tableClient.js');

  const relMeta = {
    modelToTable: { Author: 'authors', Book: 'books' },
    modelFields: {
      Author: { id: { ts: 'string', sql: 'TEXT', isId: true }, name: { ts: 'string', sql: 'TEXT' } },
      Book: { id: { ts: 'string', sql: 'TEXT', isId: true }, title: { ts: 'string', sql: 'TEXT' }, authorId: { ts: 'string?', sql: 'TEXT' } },
    },
    relationMap: {
      Author: { books: { modelName: 'Book', relationType: 'many', foreignKey: 'authorId', localKey: 'id' } },
      Book: { author: { modelName: 'Author', relationType: 'one', foreignKey: 'authorId', localKey: 'id' } },
    },
  };

  setAdapterMetadata(relMeta);
  const sqliteDb = createAn5Adapter({ connectionString: ':memory:' });
  try {
    await sqliteDb._executeRaw('CREATE TABLE authors (id TEXT PRIMARY KEY, name TEXT NOT NULL)');
    await sqliteDb._executeRaw('CREATE TABLE books (id TEXT PRIMARY KEY, title TEXT NOT NULL, authorId TEXT REFERENCES authors(id))');

    await sqliteDb.table('Book').create({ data: { id: 'b0', title: 'Orphan Book' } });

    // Parent-side create with connect + create + connectOrCreate
    const ada = await sqliteDb.table('Author').create({
      data: {
        id: 'a1',
        name: 'Ada',
        books: {
          connect: { id: 'b0' },
          create: { id: 'b1', title: 'Notes' },
          connectOrCreate: [
            { where: { id: 'b0' }, create: { id: 'b0', title: 'Ignored' } },
            { where: { id: 'b2' }, create: { id: 'b2', title: 'Engines' } },
          ],
        },
      },
      include: { books: { orderBy: { id: 'asc' } } },
    });
    assert.deepEqual(ada.books.map((b) => b.id), ['b0', 'b1', 'b2']);

    // Child-side (FK-holding to-one) connect, connectOrCreate, create BEFORE INSERT
    const b3 = await sqliteDb.table('Book').create({
      data: {
        id: 'b3',
        title: 'Compilers',
        author: {
          connectOrCreate: { where: { id: 'a2' }, create: { id: 'a2', name: 'Grace' } },
        },
      },
      include: { author: true },
    });
    assert.equal(b3.authorId, 'a2');
    assert.equal(b3.author.name, 'Grace');

    // Missing connect target raises An5NotFoundError (P2025)
    await assert.rejects(
      () => sqliteDb.table('Book').create({ data: { id: 'b_bad', title: 'Bad', author: { connect: { id: 'missing' } } } }),
      (err) => err instanceof An5NotFoundError && err.code === 'P2025',
    );

    // Parent update: set, array update, upsert, disconnect, delete
    const updatedAda = await sqliteDb.table('Author').update({
      where: { id: 'a1' },
      data: {
        books: {
          set: [{ id: 'b1' }, { id: 'b3' }],
          update: [
            { where: { id: 'b1' }, data: { title: 'Notes v2' } },
          ],
          upsert: [
            { where: { id: 'b1' }, create: { id: 'b1', title: 'Unused' }, update: { title: 'Notes v3' } },
            { where: { id: 'b4' }, create: { id: 'b4', title: 'Drafts' }, update: { title: 'Unused' } },
          ],
          disconnect: { id: 'b3' },
          delete: { id: 'b4' },
        },
      },
      include: { books: { orderBy: { id: 'asc' } } },
    });
    assert.deepEqual(updatedAda.books.map((b) => [b.id, b.title]), [['b1', 'Notes v3']]);
    assert.equal((await sqliteDb.table('Book').findUnique({ where: { id: 'b0' } })).authorId, null);
    assert.equal((await sqliteDb.table('Book').findUnique({ where: { id: 'b3' } })).authorId, null);
    assert.equal(await sqliteDb.table('Book').findUnique({ where: { id: 'b4' } }), null);

    // Child FK-holding update: connect -> update -> delete: true (detaches FK first!)
    const b3Reconnected = await sqliteDb.table('Book').update({
      where: { id: 'b3' },
      data: { author: { connect: { id: 'a2' }, update: { name: 'Grace Hopper' } } },
      include: { author: true },
    });
    assert.equal(b3Reconnected.author.name, 'Grace Hopper');
    const b3DeletedAuthor = await sqliteDb.table('Book').update({
      where: { id: 'b3' },
      data: { author: { delete: true } },
    });
    assert.equal(b3DeletedAuthor.authorId, null);
    assert.equal(await sqliteDb.table('Author').findUnique({ where: { id: 'a2' } }), null);

    // Google Sheets nested relation write parity (set, connect, connectOrCreate, upsert, delete)
    const sheetStore = {
      authors: [['id', 'name'], ['sa1', 'SheetAuthor']],
      books: [['id', 'title', 'authorId'], ['sb0', 'SheetOrphan', '']],
    };
    const makeSheetAdapter = () => ({
      config: { spreadsheetId: 'rel-writes-sheet' },
      invalidateCache: () => {},
      getSheetMeta: async (name) => (sheetStore[name] ? { sheetId: name === 'authors' ? 1 : 2, title: name, rowCount: sheetStore[name].length } : null),
      getSheets: async () => ({
        spreadsheets: {
          values: {
            get: async ({ range }) => {
              const name = String(range).split('!')[0].replace(/^'|'$/g, '');
              return { data: { values: sheetStore[name] || [] } };
            },
            update: async ({ range, requestBody }) => {
              const [rawName, cell] = String(range).split('!');
              const name = rawName.replace(/^'|'$/g, '');
              const rowIdx = Number(cell.replace(/^[A-Z]+/, '').split(':')[0]) - 1;
              sheetStore[name][rowIdx] = requestBody.values[0];
              return {};
            },
            batchUpdate: async ({ requestBody }) => {
              for (const entry of requestBody.data) {
                const [rawName, cell] = String(entry.range).split('!');
                const name = rawName.replace(/^'|'$/g, '');
                const rowIdx = Number(cell.replace(/^[A-Z]+/, '')) - 1;
                sheetStore[name][rowIdx] = entry.values[0];
              }
              return {};
            },
          },
          batchUpdate: async ({ requestBody }) => {
            for (const req of requestBody.requests) {
              if (req.deleteDimension) {
                const target = req.deleteDimension.range.sheetId === 1 ? sheetStore.authors : sheetStore.books;
                const { startIndex, endIndex } = req.deleteDimension.range;
                target.splice(startIndex, Math.max(0, endIndex - startIndex));
              }
            }
            return {};
          },
        },
      }),
      readRange: async (range) => {
        const name = String(range).split('!')[0].replace(/^'|'$/g, '');
        return sheetStore[name] || [];
      },
      appendRange: async (range, values) => {
        const name = String(range).split('!')[0].replace(/^'|'$/g, '');
        for (const row of values) sheetStore[name].push(row);
      },
      writeRange: async (range, values) => {
        const [rawName, cell] = String(range).split('!');
        const name = rawName.replace(/^'|'$/g, '');
        const rowIdx = Number(cell.replace(/^[A-Z]+/, '')) - 1;
        sheetStore[name][rowIdx] = values[0];
      },
      table(name) {
        return new SheetsTableClient(this, name);
      },
    });
    const sheetAdapter = makeSheetAdapter();
    const sheetBook = await sheetAdapter.table('Book').create({
      data: { id: 'sb1', title: 'SheetLinked', author: { connect: { id: 'sa1' } } },
    });
    assert.equal(sheetBook.authorId, 'sa1');
    const sheetAuthor = await sheetAdapter.table('Author').update({
      where: { id: 'sa1' },
      data: {
        books: {
          set: [{ id: 'sb0' }],
          upsert: { where: { id: 'sb2' }, create: { id: 'sb2', title: 'SheetNew' }, update: { title: 'Unused' } },
        },
      },
      include: { books: { orderBy: { id: 'asc' } } },
    });
    assert.deepEqual(sheetAuthor.books.map((b) => b.id), ['sb0', 'sb2']);
  } finally {
    setAdapterMetadata({});
    await sqliteDb.$disconnect();
  }
});

nodeTest('normalizeDatabaseError maps PG/MySQL/MSSQL/SQLite constraint errors to P2002/P2003/P2011/P2000', async () => {
  const { An5Adapter, An5DatabaseError, normalizeDatabaseError, setAdapterMetadata } = require('../dist/index.js');

  const pgDup = Object.assign(new Error('duplicate key value violates unique constraint "users_email_key"'), {
    code: '23505',
    constraint: 'users_email_key',
    table: 'users',
  });
  const normPgDup = normalizeDatabaseError(pgDup, 'postgres');
  assert.ok(normPgDup instanceof An5DatabaseError);
  assert.equal(normPgDup.code, 'P2002');
  assert.equal(normPgDup.driverCode, '23505');
  assert.equal(normPgDup.meta.constraint, 'users_email_key');
  assert.equal(normPgDup.meta.table, 'users');
  assert.equal(normPgDup.cause, pgDup);

  assert.equal(normalizeDatabaseError({ code: '23503', message: 'fk' }, 'postgres').code, 'P2003');
  assert.equal(normalizeDatabaseError({ code: '23502', message: 'nn' }, 'postgres').code, 'P2011');
  assert.equal(normalizeDatabaseError({ code: '22001', message: 'long' }, 'postgres').code, 'P2000');

  assert.equal(normalizeDatabaseError({ code: 'ER_DUP_ENTRY', errno: 1062, message: 'dup' }, 'mysql').code, 'P2002');
  assert.equal(normalizeDatabaseError({ errno: 1452, message: 'fk' }, 'mysql').code, 'P2003');
  assert.equal(normalizeDatabaseError({ errno: 1048, message: 'nn' }, 'mysql').code, 'P2011');
  assert.equal(normalizeDatabaseError({ errno: 1406, message: 'long' }, 'mysql').code, 'P2000');

  assert.equal(normalizeDatabaseError({ number: 2627, message: 'dup' }, 'mssql').code, 'P2002');
  assert.equal(normalizeDatabaseError({ originalError: { info: { number: 2601 } }, message: 'dup' }, 'mssql').code, 'P2002');
  assert.equal(normalizeDatabaseError({ number: 547, message: 'fk' }, 'mssql').code, 'P2003');
  assert.equal(normalizeDatabaseError({ number: 515, message: 'nn' }, 'mssql').code, 'P2011');
  assert.equal(normalizeDatabaseError({ number: 8152, message: 'trunc' }, 'mssql').code, 'P2000');

  const connReset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
  assert.equal(normalizeDatabaseError(connReset, 'postgres'), connReset);

  const sqliteDb = new An5Adapter({ connectionString: 'sqlite::memory:' });
  setAdapterMetadata({
    modelToTable: { ErrParent: 'err_parents', ErrChild: 'err_children' },
    modelFields: {
      ErrParent: { id: { ts: 'string', isId: true }, name: { ts: 'string' } },
      ErrChild: { id: { ts: 'string', isId: true }, parentId: { ts: 'string' } },
    },
  });
  try {
    await sqliteDb.$executeRaw('PRAGMA foreign_keys = ON');
    await sqliteDb.$executeRaw('CREATE TABLE err_parents (id TEXT PRIMARY KEY, name TEXT NOT NULL)');
    await sqliteDb.$executeRaw('CREATE TABLE err_children (id TEXT PRIMARY KEY, parentId TEXT NOT NULL REFERENCES err_parents(id))');

    await sqliteDb.table('ErrParent').create({ data: { id: 'p1', name: 'One' } });

    await assert.rejects(
      () => sqliteDb.table('ErrParent').create({ data: { id: 'p1', name: 'Dup' } }),
      (err) => err instanceof An5DatabaseError && err.code === 'P2002' && err.dialect === 'sqlite',
    );
    await assert.rejects(
      () => sqliteDb.table('ErrChild').create({ data: { id: 'c1', parentId: 'missing' } }),
      (err) => err instanceof An5DatabaseError && err.code === 'P2003' && err.dialect === 'sqlite',
    );
    await assert.rejects(
      () => sqliteDb.$executeRaw('INSERT INTO err_parents (id, name) VALUES (?, ?)', 'p2', null),
      (err) => err instanceof An5DatabaseError && err.code === 'P2011' && err.dialect === 'sqlite',
    );
    await assert.rejects(
      () => sqliteDb.$transaction((tx) => tx.table('ErrParent').create({ data: { id: 'p1', name: 'TxDup' } })),
      (err) => err instanceof An5DatabaseError && err.code === 'P2002',
    );
  } finally {
    setAdapterMetadata({});
    await sqliteDb.$disconnect();
  }
});

nodeTest('An5Adapter.$use middlewares and $on(query/error) events run non-reentrantly across CRUD, transactions, views, and raw SQL', async () => {
  const { An5Adapter, An5DatabaseError, setAdapterMetadata } = require('../dist/index.js');
  const db = new An5Adapter({ connectionString: 'sqlite::memory:' });
  setAdapterMetadata({
    modelToTable: { MwItem: 'mw_items', MwView: 'mw_view' },
    modelFields: {
      MwItem: { id: { ts: 'string', isId: true }, label: { ts: 'string' }, score: { ts: 'number' } },
      MwView: { id: { ts: 'string', isId: true }, label: { ts: 'string' } },
    },
  });

  const mwTrace = [];
  const queryEvents = [];
  const errorEvents = [];

  try {
    await db.$executeRaw('CREATE TABLE mw_items (id TEXT PRIMARY KEY, label TEXT NOT NULL UNIQUE, score INTEGER NOT NULL)');
    await db.$executeRaw('CREATE VIEW mw_view AS SELECT id, label FROM mw_items');

    const onQuery = (evt) => queryEvents.push(evt);
    const onError = (evt) => errorEvents.push(evt);
    db.$on('query', onQuery);
    db.$on('error', onError);
    db.$on('query', () => { throw new Error('listener errors must not break queries'); });

    db.$use(async (params) => {
      mwTrace.push(`mw1:${params.model ?? 'raw'}.${params.action}`);
      if (params.model === 'MwItem' && params.action === 'create' && params.args?.data) {
        return params.run({
          ...params.args,
          data: { ...params.args.data, score: Number(params.args.data.score ?? 0) + 10 },
        });
      }
      if (params.model === 'MwItem' && params.action === 'findMany' && params.args?.where?.shortCircuit) {
        return [{ id: 'cached', label: 'from_mw', score: 999 }];
      }
      return params.run(params.args);
    });

    db.$use(async (params) => {
      mwTrace.push(`mw2:${params.model ?? 'raw'}.${params.action}`);
      const res = await params.run(params.args);
      if (params.model === 'MwItem' && params.action === 'findFirstOrThrow' && res) {
        return { ...res, viaMiddleware: true };
      }
      return res;
    });

    // create runs mw1 -> mw2 exactly once (internal findFirst does not re-trigger middleware)
    const created = await db.table('MwItem').create({ data: { id: 'm1', label: 'alpha', score: 5 } });
    assert.equal(created.score, 15);
    assert.deepEqual(mwTrace, ['mw1:MwItem.create', 'mw2:MwItem.create']);

    // upsert must trigger middleware once ('upsert'), not internal findFirst/update/create
    mwTrace.length = 0;
    const upserted = await db.table('MwItem').upsert({
      where: { id: 'm1' },
      create: { id: 'm1', label: 'alpha', score: 1 },
      update: { score: 25 },
    });
    assert.equal(upserted.score, 25);
    assert.deepEqual(mwTrace, ['mw1:MwItem.upsert', 'mw2:MwItem.upsert']);

    // findFirstOrThrow transforms result via mw2 once
    mwTrace.length = 0;
    const fetched = await db.table('MwItem').findFirstOrThrow({ where: { id: 'm1' } });
    assert.equal(fetched.viaMiddleware, true);
    assert.deepEqual(mwTrace, ['mw1:MwItem.findFirstOrThrow', 'mw2:MwItem.findFirstOrThrow']);

    // Short-circuit skips DB query completely
    mwTrace.length = 0;
    const qCountBefore = queryEvents.length;
    const cached = await db.table('MwItem').findMany({ where: { shortCircuit: true } });
    assert.deepEqual(cached, [{ id: 'cached', label: 'from_mw', score: 999 }]);
    assert.equal(queryEvents.length, qCountBefore);
    assert.deepEqual(mwTrace, ['mw1:MwItem.findMany']);

    // ViewClient and $transaction / nested savepoint inherit parent $use and $on listeners
    mwTrace.length = 0;
    const viewRows = await db.view('MwView').findMany({ orderBy: { id: 'asc' } });
    assert.equal(viewRows.length, 1);
    assert.deepEqual(mwTrace, ['mw1:MwView.findMany', 'mw2:MwView.findMany']);

    mwTrace.length = 0;
    await db.$transaction(async (tx) => {
      await tx.$transaction(async (innerTx) => {
        await innerTx.table('MwItem').create({ data: { id: 'm2', label: 'beta', score: 2 } });
      });
      await tx.$executeRaw('UPDATE mw_items SET score = score + 1 WHERE id = ?', 'm2');
    });
    assert.deepEqual(mwTrace, [
      'mw1:MwItem.create',
      'mw2:MwItem.create',
      'mw1:raw.executeRaw',
      'mw2:raw.executeRaw',
    ]);
    assert.ok(queryEvents.some((e) => e.dialect === 'sqlite' && typeof e.duration === 'number' && e.query.includes('mw_items')));

    // Normalized error events fire cleanly on constraint failures
    await assert.rejects(
      () => db.table('MwItem').create({ data: { id: 'm3', label: 'alpha', score: 1 } }),
      (err) => err instanceof An5DatabaseError && err.code === 'P2002',
    );
    assert.equal(errorEvents.length, 1);
    assert.ok(errorEvents[0].error instanceof An5DatabaseError);
    assert.equal(errorEvents[0].error.code, 'P2002');

    // $off detaches listener
    db.$off('query', onQuery);
    const afterOff = queryEvents.length;
    await db.table('MwItem').count();
    assert.equal(queryEvents.length, afterOff);
  } finally {
    setAdapterMetadata({});
    await db.$disconnect();
  }
});

test('parseWhere and AdapterTableClient escape SQL LIKE wildcards (%, _, !, [) across dialects', async () => {
  const { createAn5Adapter, setAdapterMetadata, parseWhere, buildHaving } = require('../dist/index.js');

  const pgParams = {};
  const pgSql = parseWhere('Promo', { code: { contains: '50%_!off', mode: 'insensitive' } }, pgParams, 'postgres');
  assert.equal(pgSql, '"code" ILIKE @code_co ESCAPE \'!\'');
  assert.equal(pgParams.code_co, '%50!%!_!!off%');

  const plainParams = {};
  assert.equal(parseWhere('Promo', { code: { contains: 'spring', mode: 'insensitive' } }, plainParams, 'postgres'), '"code" ILIKE @code_co');
  assert.equal(plainParams.code_co, '%spring%');

  const mssqlParams = {};
  const mssqlSql = parseWhere('Promo', { code: { startsWith: 'v[1]_' } }, mssqlParams, 'mssql');
  assert.equal(mssqlSql, '[code] LIKE @code_sw ESCAPE \'!\'');
  assert.equal(mssqlParams.code_sw, 'v![1]!_%');

  const mysqlParams = {};
  const mysqlSql = parseWhere('Promo', { path: { endsWith: '\\bin' } }, mysqlParams, 'mysql');
  assert.equal(mysqlSql, '`path` LIKE @path_ew ESCAPE \'!\'');
  assert.equal(mysqlParams.path_ew, '%\\bin');

  const havingParams = {};
  const havingSql = buildHaving({ _min: { code: { contains: '100%' } } }, havingParams, 'postgres', ['tier']);
  assert.equal(havingSql, 'MIN("code") LIKE @having__min_code_co ESCAPE \'!\'');
  assert.equal(havingParams.having__min_code_co, '%100!%%');

  setAdapterMetadata({
    modelToTable: { Promo: 'promos' },
    modelFields: {
      Promo: {
        id: { isId: true, sqlType: 'TEXT' },
        code: { sqlType: 'TEXT' },
      },
    },
  });
  const db = createAn5Adapter({ connectionString: 'sqlite::memory:' });
  try {
    await db.exec('CREATE TABLE promos (id TEXT PRIMARY KEY, code TEXT NOT NULL)');
    await db.table('Promo').createMany({
      data: [
        { id: 'p1', code: 'Save 50% now' },
        { id: 'p2', code: 'Save 500 now' },
        { id: 'p3', code: 'admin_root' },
        { id: 'p4', code: 'adminXroot' },
        { id: 'p5', code: 'bang!alert' },
        { id: 'p6', code: 'v[1]_tag' },
      ],
    });

    const pct = await db.table('Promo').findMany({ where: { code: { contains: '50%' } }, orderBy: { id: 'asc' } });
    assert.deepEqual(pct.map(r => r.id), ['p1']);

    const pctInsensitive = await db.table('Promo').findMany({
      where: { code: { contains: 'SAVE 50%', mode: 'insensitive' } },
      orderBy: { id: 'asc' },
    });
    assert.deepEqual(pctInsensitive.map(r => r.id), ['p1']);

    const underscoreStart = await db.table('Promo').findMany({ where: { code: { startsWith: 'admin_' } } });
    assert.deepEqual(underscoreStart.map(r => r.id), ['p3']);

    const bangEnd = await db.table('Promo').findMany({ where: { code: { endsWith: '!alert' } } });
    assert.deepEqual(bangEnd.map(r => r.id), ['p5']);

    const bracketEnd = await db.table('Promo').findMany({ where: { code: { startsWith: 'v[1]_' } } });
    assert.deepEqual(bracketEnd.map(r => r.id), ['p6']);

    const notPct = await db.table('Promo').findMany({ where: { code: { not: { contains: '%' } } }, orderBy: { id: 'asc' } });
    assert.deepEqual(notPct.map(r => r.id), ['p2', 'p3', 'p4', 'p5', 'p6']);
  } finally {
    setAdapterMetadata({});
    await db.$disconnect();
  }
});

test('buildOrderBy and Adapters support SortOrderInput nulls first/last across SQL dialects and Google Sheets', async () => {
  const { createAn5Adapter, setAdapterMetadata, buildOrderBy, SheetsTableClient } = require('../dist/index.js');

  assert.equal(buildOrderBy({ score: 'desc' }, 'postgres'), 'ORDER BY "score" DESC');
  assert.equal(buildOrderBy({ score: undefined, id: 'asc' }, 'postgres'), 'ORDER BY "id" ASC');
  assert.equal(
    buildOrderBy([{ score: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }], 'postgres'),
    'ORDER BY "score" ASC NULLS FIRST, "id" ASC',
  );
  assert.equal(
    buildOrderBy({ score: { sort: 'desc', nulls: 'last' } }, 'sqlite'),
    'ORDER BY [score] DESC NULLS LAST',
  );
  assert.equal(
    buildOrderBy({ score: { sort: 'asc', nulls: 'first' } }, 'mysql'),
    'ORDER BY CASE WHEN `score` IS NULL THEN 0 ELSE 1 END ASC, `score` ASC',
  );
  assert.equal(
    buildOrderBy({ score: { sort: 'desc', nulls: 'last' } }, 'mssql'),
    'ORDER BY CASE WHEN [score] IS NULL THEN 1 ELSE 0 END ASC, [score] DESC',
  );
  assert.throws(() => buildOrderBy({ score: 'sideways' }, 'postgres'), /Invalid sort direction/);
  assert.throws(() => buildOrderBy({ score: { sort: 'asc', nulls: 'middle' } }, 'postgres'), /Invalid orderBy nulls/);
  assert.throws(() => buildOrderBy({ score: { sort: 'asc', extra: true } }, 'postgres'), /Unknown orderBy option/);

  setAdapterMetadata({
    modelToTable: { Item: 'items' },
    modelFields: {
      Item: {
        id: { isId: true, sqlType: 'TEXT' },
        group: { sqlType: 'TEXT' },
        score: { sqlType: 'INTEGER' },
      },
    },
  });
  const db = createAn5Adapter({ connectionString: 'sqlite::memory:' });
  try {
    await db.exec('CREATE TABLE items (id TEXT PRIMARY KEY, "group" TEXT, score INTEGER)');
    await db.table('Item').createMany({
      data: [
        { id: 'i1', group: 'a', score: 10 },
        { id: 'i2', group: 'b', score: null },
        { id: 'i3', group: null, score: 30 },
        { id: 'i4', group: 'a', score: 20 },
      ],
    });

    const ascFirst = await db.table('Item').findMany({
      orderBy: [{ score: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
    });
    assert.deepEqual(ascFirst.map(r => r.id), ['i2', 'i1', 'i4', 'i3']);

    const ascLast = await db.table('Item').findMany({
      orderBy: [{ score: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
    });
    assert.deepEqual(ascLast.map(r => r.id), ['i1', 'i4', 'i3', 'i2']);

    const descFirst = await db.table('Item').findMany({
      orderBy: [{ score: { sort: 'desc', nulls: 'first' } }, { id: 'asc' }],
    });
    assert.deepEqual(descFirst.map(r => r.id), ['i2', 'i3', 'i4', 'i1']);

    const descLast = await db.table('Item').findMany({
      orderBy: [{ score: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
    });
    assert.deepEqual(descLast.map(r => r.id), ['i3', 'i4', 'i1', 'i2']);

    const cursorAfterNull = await db.table('Item').findMany({
      orderBy: [{ score: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
      cursor: { id: 'i2' },
      skip: 1,
      take: 2,
    });
    assert.deepEqual(cursorAfterNull.map(r => r.id), ['i1', 'i4']);

    const groupedLast = await db.table('Item').groupBy({
      by: 'group',
      _count: true,
      orderBy: { group: { sort: 'asc', nulls: 'last' } },
    });
    assert.deepEqual(groupedLast.map(r => r.group), ['a', 'b', null]);
  } finally {
    setAdapterMetadata({});
    await db.$disconnect();
  }

  // Google Sheets parity
  setAdapterMetadata({
    modelToTable: { SheetItem: 'SheetItems' },
    modelFields: {
      SheetItem: {
        id: { isId: true, sqlType: 'TEXT' },
        score: { sqlType: 'INTEGER' },
      },
    },
  });
  const sheetRows = [
    ['id', 'score'],
    ['s1', 20],
    ['s2', ''],
    ['s3', 10],
  ];
  const fakeSheets = {
    spreadsheets: {
      get: async () => ({
        data: {
          properties: { title: 'Test' },
          sheets: [{ properties: { title: 'SheetItems', sheetId: 1, gridProperties: { rowCount: 100 } } }],
        },
      }),
      values: {
        get: async () => ({ data: { values: sheetRows } }),
      },
    },
  };
  const sheetClient = new SheetsTableClient({
    config: { spreadsheetId: 'spreadsheet-123' },
    getSheets: async () => fakeSheets,
  }, 'SheetItem');
  try {
    const sFirst = await sheetClient.findMany({
      orderBy: [{ score: { sort: 'desc', nulls: 'first' } }, { id: 'asc' }],
    });
    assert.deepEqual(sFirst.map(r => r.id), ['s2', 's1', 's3']);

    const sLast = await sheetClient.findMany({
      orderBy: [{ score: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
    });
    assert.deepEqual(sLast.map(r => r.id), ['s3', 's1', 's2']);
  } finally {
    setAdapterMetadata({});
  }
});

test('groupBy orderBy supports _count, _sum, _avg, _min, _max, and nulls placement across SQL and Google Sheets', async () => {
  const { createAn5Adapter, setAdapterMetadata, buildGroupOrderBy, SheetsTableClient } = require('../dist/index.js');

  assert.equal(
    buildGroupOrderBy([{ _sum: { total: 'desc' } }, { status: 'asc' }], 'postgres', ['status']),
    'ORDER BY SUM("total") DESC, "status" ASC',
  );
  assert.equal(
    buildGroupOrderBy({ _count: { sort: 'desc', nulls: 'last' } }, 'postgres', ['status']),
    'ORDER BY COUNT(*) DESC NULLS LAST',
  );
  assert.equal(
    buildGroupOrderBy({ _count: { note: 'asc' }, _avg: { total: { sort: 'desc', nulls: 'first' } } }, 'mysql', ['status']),
    'ORDER BY COUNT(`note`) ASC, CASE WHEN AVG(`total`) IS NULL THEN 0 ELSE 1 END ASC, AVG(`total`) DESC',
  );
  assert.equal(
    buildGroupOrderBy({ _min: { total: { sort: 'asc', nulls: 'last' } } }, 'mssql', ['status']),
    'ORDER BY CASE WHEN MIN([total]) IS NULL THEN 1 ELSE 0 END ASC, MIN([total]) ASC',
  );
  assert.throws(
    () => buildGroupOrderBy({ total: 'desc' }, 'postgres', ['status']),
    /must be included in groupBy/,
  );
  assert.throws(
    () => buildGroupOrderBy({ _unknown: { total: 'desc' } }, 'postgres', ['status']),
    /Unknown orderBy aggregate key/,
  );
  assert.throws(
    () => buildGroupOrderBy({ _sum: { _all: 'desc' } }, 'postgres', ['status']),
    /does not support '_all'/,
  );

  setAdapterMetadata({
    modelToTable: { Order: 'orders' },
    modelFields: {
      Order: {
        id: { isId: true, sqlType: 'TEXT' },
        status: { sqlType: 'TEXT' },
        total: { sqlType: 'INTEGER' },
        note: { sqlType: 'TEXT' },
      },
    },
  });
  const db = createAn5Adapter({ connectionString: 'sqlite::memory:' });
  try {
    await db.exec('CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT, total INTEGER, note TEXT)');
    await db.table('Order').createMany({
      data: [
        { id: 'o1', status: 'paid', total: 100, note: 'vip' },
        { id: 'o2', status: 'paid', total: 200, note: null },
        { id: 'o3', status: 'open', total: 50, note: null },
        { id: 'o4', status: 'open', total: 60, note: null },
        { id: 'o5', status: 'open', total: 40, note: 'hold' },
        { id: 'o6', status: 'void', total: null, note: null },
      ],
    });

    const bySumDesc = await db.table('Order').groupBy({
      by: 'status',
      _sum: { total: true },
      orderBy: { _sum: { total: { sort: 'desc', nulls: 'last' } } },
    });
    assert.deepEqual(bySumDesc.map(r => r.status), ['paid', 'open', 'void']);

    const byCountNote = await db.table('Order').groupBy({
      by: 'status',
      _count: { _all: true, note: true },
      orderBy: [{ _count: { note: 'asc' } }, { status: 'asc' }],
    });
    assert.deepEqual(byCountNote.map(r => r.status), ['void', 'open', 'paid']);

    await assert.rejects(
      () => db.table('Order').groupBy({ by: ['status'], orderBy: { total: 'desc' } }),
      /must be included in groupBy/,
    );
    await assert.rejects(
      () => db.table('Order').groupBy({ by: ['status'], orderBy: { _sum: { missing: 'desc' } } }),
      /Unknown field 'missing'/,
    );
  } finally {
    setAdapterMetadata({});
    await db.$disconnect();
  }

  // Google Sheets groupBy aggregate orderBy parity
  setAdapterMetadata({
    modelToTable: { Order: 'Orders' },
    modelFields: {
      Order: {
        id: { isId: true, sqlType: 'TEXT' },
        status: { sqlType: 'TEXT' },
        total: { sqlType: 'INTEGER' },
      },
    },
  });
  const sheetRows = [
    ['id', 'status', 'total'],
    ['s1', 'paid', 100],
    ['s2', 'paid', 200],
    ['s3', 'open', 50],
    ['s4', 'open', 60],
    ['s5', 'open', 40],
    ['s6', 'void', ''],
  ];
  const sheetClient = new SheetsTableClient({
    config: { spreadsheetId: 'group-order-sheet' },
    getSheets: async () => ({
      spreadsheets: {
        values: { get: async () => ({ data: { values: sheetRows } }) },
      },
    }),
  }, 'Order');
  try {
    const sSum = await sheetClient.groupBy({
      by: 'status',
      _sum: { total: true },
      orderBy: { _sum: { total: { sort: 'desc', nulls: 'last' } } },
    });
    assert.deepEqual(sSum.map(r => r.status), ['paid', 'open', 'void']);

    const sCount = await sheetClient.groupBy({
      by: 'status',
      orderBy: { _count: 'desc' },
      take: 2,
    });
    assert.deepEqual(sCount.map(r => [r.status, r._count]), [['open', 3], ['paid', 2]]);
  } finally {
    setAdapterMetadata({});
  }
});

test('in and notIn handle null membership safely across SQL dialects, SQLite, Google Sheets, and MSSQL take=0', async () => {
  const { createAn5Adapter, setAdapterMetadata, parseWhere, AdapterTableClient, SheetsTableClient } = require('../dist/index.js');

  const pIn = {};
  assert.equal(parseWhere('Item', { tag: { in: ['a', null] } }, pIn, 'postgres'), '("tag" IN (@tag_in0) OR "tag" IS NULL)');
  assert.deepEqual(pIn, { tag_in0: 'a' });

  const pOnlyNull = {};
  assert.equal(parseWhere('Item', { tag: { in: [null] } }, pOnlyNull, 'postgres'), '"tag" IS NULL');
  assert.deepEqual(pOnlyNull, {});

  const pNotIn = {};
  assert.equal(
    parseWhere('Item', { tag: { notIn: ['a', null], mode: 'insensitive' } }, pNotIn, 'mysql'),
    '(LOWER(`tag`) NOT IN (LOWER(@tag_notin0)) AND `tag` IS NOT NULL)',
  );
  assert.deepEqual(pNotIn, { tag_notin0: 'a' });

  const pNotNull = {};
  assert.equal(parseWhere('Item', { tag: { notIn: [null] } }, pNotNull, 'mssql'), '[tag] IS NOT NULL');

  // Guard take: 0 with skip on MSSQL so FETCH NEXT 0 ROWS ONLY is never executed.
  let mssqlExecuted = false;
  const mockMssql = new AdapterTableClient({
    dialect: 'mssql',
    exec: async () => {
      mssqlExecuted = true;
      return [];
    },
  }, 'Item');
  assert.deepEqual(await mockMssql.findMany({ skip: 1, take: 0 }), []);
  assert.equal(mssqlExecuted, false);

  setAdapterMetadata({
    modelToTable: { Item: 'items' },
    modelFields: {
      Item: {
        id: { isId: true, sqlType: 'TEXT' },
        tag: { sqlType: 'TEXT' },
      },
    },
  });
  const db = createAn5Adapter({ connectionString: 'sqlite::memory:' });
  try {
    await db.exec('CREATE TABLE items (id TEXT PRIMARY KEY, tag TEXT)');
    await db.table('Item').createMany({
      data: [
        { id: '1', tag: 'alpha' },
        { id: '2', tag: 'beta' },
        { id: '3', tag: null },
      ],
    });
    const inWithNull = await db.table('Item').findMany({
      where: { tag: { in: ['ALPHA', null], mode: 'insensitive' } },
      orderBy: { id: 'asc' },
    });
    assert.deepEqual(inWithNull.map(r => r.id), ['1', '3']);

    const notInWithNull = await db.table('Item').findMany({
      where: { tag: { notIn: ['alpha', null] } },
      orderBy: { id: 'asc' },
    });
    assert.deepEqual(notInWithNull.map(r => r.id), ['2']);
  } finally {
    setAdapterMetadata({});
    await db.$disconnect();
  }

  // Google Sheets list equality parity (0 must not match empty/null cell)
  setAdapterMetadata({
    modelToTable: { Item: 'Items' },
    modelFields: { Item: { id: { ts: 'string', isId: true, sqlType: 'TEXT' }, tag: { ts: 'string', sqlType: 'TEXT' }, score: { ts: 'number', sqlType: 'INTEGER' } } },
  });
  const sheetClient = new SheetsTableClient({
    config: { spreadsheetId: 'null-in-sheet' },
    getSheets: async () => ({
      spreadsheets: {
        values: {
          get: async () => ({
            data: {
              values: [
                ['id', 'tag', 'score'],
                ['s1', 'alpha', 10],
                ['s2', 'beta', 20],
                ['s3', '', ''],
                ['s4', 'zero', 0],
              ],
            },
          }),
        },
      },
    }),
  }, 'Item');
  try {
    const sIn = await sheetClient.findMany({ where: { tag: { in: ['alpha', null] } }, orderBy: { id: 'asc' } });
    assert.deepEqual(sIn.map(r => r.id), ['s1', 's3']);
    const sNotIn = await sheetClient.findMany({ where: { tag: { notIn: ['alpha', null] } }, orderBy: { id: 'asc' } });
    assert.deepEqual(sNotIn.map(r => r.id), ['s2', 's4']);
    const sZero = await sheetClient.findMany({ where: { score: { in: [0] } }, orderBy: { id: 'asc' } });
    assert.deepEqual(sZero.map(r => r.id), ['s4']);
  } finally {
    setAdapterMetadata({});
  }
});

test('update() re-fetches updated records when compound unique where keys overlap mutated columns', async () => {
  const { createAn5Adapter, setAdapterMetadata, SheetsTableClient } = require('../dist/index.js');

  setAdapterMetadata({
    modelToTable: {
      Membership: 'memberships',
      User: 'users',
    },
    modelFields: {
      Membership: {
        tenantId: { sqlType: 'TEXT' },
        email: { sqlType: 'TEXT' },
        role: { sqlType: 'TEXT' },
      },
      User: {
        id: { isId: true, sqlType: 'TEXT' },
        tenantId: { sqlType: 'TEXT' },
        email: { sqlType: 'TEXT' },
      },
    },
  });
  const db = createAn5Adapter({ connectionString: 'sqlite::memory:' });
  try {
    await db.exec('CREATE TABLE memberships (tenantId TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL, UNIQUE (tenantId, email))');
    await db.exec('CREATE TABLE users (id TEXT PRIMARY KEY, tenantId TEXT NOT NULL, email TEXT NOT NULL, UNIQUE (tenantId, email))');

    await db.table('Membership').create({ data: { tenantId: 't1', email: 'old@example.com', role: 'member' } });
    const updatedMembership = await db.table('Membership').update({
      where: { tenantId_email: { tenantId: 't1', email: 'old@example.com' } },
      data: { email: 'new@example.com' },
    });
    assert.deepEqual(updatedMembership, {
      tenantId: 't1',
      email: 'new@example.com',
      role: 'member',
    });

    await db.table('User').create({ data: { id: 'u1', tenantId: 't1', email: 'a@example.com' } });
    const updatedUser = await db.table('User').update({
      where: { AND: [{ tenantId_email: { tenantId: 't1', email: 'a@example.com' } }] },
      data: { email: 'b@example.com' },
    });
    assert.deepEqual(updatedUser, {
      id: 'u1',
      tenantId: 't1',
      email: 'b@example.com',
    });
  } finally {
    setAdapterMetadata({});
    await db.$disconnect();
  }

  // Google Sheets compound unique update parity
  const sheetRows = [['tenantId', 'email', 'role'], ['t1', 'old@sheet.test', 'member']];
  const sheetMembership = new SheetsTableClient({
    config: { spreadsheetId: 'compound-update-sheet' },
    writeRange: async (range, values) => {
      const match = /!A(\d+)$/.exec(range);
      if (match) sheetRows[Number(match[1]) - 1] = [...values[0]];
    },
    getSheets: async () => ({
      spreadsheets: {
        get: async () => ({ data: { sheets: [{ properties: { title: 'Membership', sheetId: 1 } }] } }),
        values: {
          get: async () => ({ data: { values: sheetRows.map(r => [...r]) } }),
        },
      },
    }),
  }, 'Membership');
  const updatedSheet = await sheetMembership.update({
    where: { tenantId_email: { tenantId: 't1', email: 'old@sheet.test' } },
    data: { email: 'new@sheet.test', role: 'admin' },
  });
  assert.deepEqual(updatedSheet, { tenantId: 't1', email: 'new@sheet.test', role: 'admin' });
});

test('groupBy() short-circuits take=0 safely without executing invalid MSSQL FETCH NEXT 0', async () => {
  const { AdapterTableClient } = require('../dist/index.js');

  let executed = false;
  const mockMssql = new AdapterTableClient({
    dialect: 'mssql',
    exec: async () => {
      executed = true;
      return [];
    },
  }, 'Order');

  assert.deepEqual(await mockMssql.groupBy({ by: 'status', _count: true, take: 0 }), []);
  assert.equal(executed, false);

  await assert.rejects(
    () => mockMssql.groupBy({ by: 'status', orderBy: { _bogus: { total: 'desc' } }, take: 0 }),
    /Unknown orderBy aggregate key/,
  );
});
