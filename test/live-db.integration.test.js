const assert = require('assert');
const { createAn5Adapter, setAdapterMetadata } = require('../dist/index.js');

const POSTGRES_URL = process.env.POSTGRES_DATABASE_URL;
const MSSQL_URL = process.env.MSSQL_DATABASE_URL;
const MYSQL_URL = process.env.MYSQL_DATABASE_URL;
const REQUIRE_LIVE_DB = process.env.REQUIRE_LIVE_DB === '1';

const targets = [
  POSTGRES_URL && { dialect: 'postgres', connectionString: POSTGRES_URL },
  MSSQL_URL && { dialect: 'mssql', connectionString: MSSQL_URL },
  MYSQL_URL && { dialect: 'mysql', connectionString: MYSQL_URL },
].filter(Boolean);

function quoteIdent(name, dialect) {
  if (dialect === 'mysql') return `\`${name.replace(/`/g, '``')}\``;
  return dialect === 'postgres' ? `"${name.replace(/"/g, '""')}"` : `[${name.replace(/]/g, ']]')}]`;
}

function paramCast(dialect, paramName, type) {
  if (dialect !== 'postgres') return `@${paramName}`;
  if (type === 'int') return `@${paramName}::integer`;
  return `@${paramName}::text`;
}

function createTableSql(table, dialect) {
  const t = quoteIdent(table, dialect);
  if (dialect === 'mysql') return `CREATE TABLE ${t} (id VARCHAR(64) PRIMARY KEY, name VARCHAR(255) NOT NULL, category VARCHAR(255) NULL, score INTEGER NOT NULL DEFAULT 0, embedding TEXT NULL)`;
  if (dialect === 'postgres') {
    return [
      `CREATE TABLE ${t} (`,
      `"id" TEXT PRIMARY KEY,`,
      `"name" TEXT NOT NULL,`,
      `"category" TEXT NULL,`,
      `"score" INTEGER NOT NULL DEFAULT 0,`,
      `"embedding" TEXT NULL`,
      `)`
    ].join(' ');
  }

  return [
    `CREATE TABLE ${t} (`,
    `[id] NVARCHAR(64) NOT NULL PRIMARY KEY,`,
    `[name] NVARCHAR(255) NOT NULL,`,
    `[category] NVARCHAR(255) NULL,`,
    `[score] INT NOT NULL DEFAULT 0,`,
    `[embedding] NVARCHAR(MAX) NULL`,
    `)`
  ].join(' ');
}

async function waitForConnection(adapter, label) {
  let lastError;
  for (let i = 0; i < 40; i++) {
    try {
      await adapter.$connect();
      return;
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
  throw new Error(`${label} did not become ready: ${lastError?.message || lastError}`);
}

async function runDialect(target) {
  const { dialect, connectionString } = target;
  const tableName = `an5_live_items_${dialect}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`.toLowerCase();
  const quotedTable = quoteIdent(tableName, dialect);
  const adapter = createAn5Adapter({ connectionString, connectionTimeout: 30000, requestTimeout: 60000 });
  const table = adapter.table('liveItem');

  setAdapterMetadata({
    modelToTable: {
      liveItem: tableName,
      LiveItem: tableName,
      liveItems: tableName,
      LiveItems: tableName,
    },
    modelFields: {
      liveItem: {
        id: { ts: 'string', sql: dialect === 'postgres' ? 'TEXT' : 'NVARCHAR(64)' },
        name: { ts: 'string', sql: dialect === 'postgres' ? 'TEXT' : 'NVARCHAR(255)' },
        category: { ts: 'string', sql: dialect === 'postgres' ? 'TEXT' : 'NVARCHAR(255)' },
        score: { ts: 'number', sql: 'INT' },
        embedding: { ts: 'string', sql: dialect === 'postgres' ? 'TEXT' : 'NVARCHAR(MAX)' },
      },
    },
  });

  try {
    await waitForConnection(adapter, dialect);
    await adapter._executeRaw(`DROP TABLE IF EXISTS ${quotedTable}`);
    await adapter._executeRaw(createTableSql(tableName, dialect));

    const inserted = await table.createMany({
      data: [
        { id: 'i1', name: 'Alpha', category: 'a', score: 10, embedding: '[1,0,0]' },
        { id: 'i2', name: 'Beta', category: 'a', score: 15, embedding: '[0,1,0]' },
        { id: 'i3', name: 'Gamma', category: null, score: 20, embedding: '[0.9,0.1,0]' },
      ],
    });
    assert.deepStrictEqual(inserted, { count: 3 }, `${dialect}: createMany count`);

    const filtered = await table.findMany({
      where: {
        AND: [
          { name: { contains: 'a' } },
          { score: { gte: 10 } },
        ],
        NOT: { name: { equals: 'Beta' } },
      },
      orderBy: { score: 'asc' },
    });
    assert.deepStrictEqual(filtered.map((row) => row.id), ['i1', 'i3'], `${dialect}: filtered order`);

    await table.createMany({
      data: [
        { id: 'w1', name: 'Deal 50%_!off', category: 'wild', score: 1, embedding: '[0,0,1]' },
        { id: 'w2', name: 'Deal 500Xoff', category: 'wild', score: 2, embedding: '[0,0,1]' },
      ],
    });
    const literalWild = await table.findMany({
      where: { category: 'wild', name: { contains: '50%_!off', mode: 'insensitive' } },
    });
    assert.deepStrictEqual(literalWild.map((row) => row.id), ['w1'], `${dialect}: literal LIKE wildcard escaping`);
    await table.deleteMany({ where: { category: 'wild' } });

    const nullRows = await table.findMany({ where: { category: null } });
    assert.deepStrictEqual(nullRows.map((row) => row.id), ['i3'], `${dialect}: null filter`);

    const inWithNull = await table.findMany({
      where: { category: { in: ['a', null] } },
      orderBy: { id: 'asc' },
    });
    assert.deepStrictEqual(inWithNull.map((row) => row.id), ['i1', 'i2', 'i3'], `${dialect}: in with null`);

    const notInNullOnly = await table.findMany({
      where: { category: { notIn: [null] } },
      orderBy: { id: 'asc' },
    });
    assert.deepStrictEqual(notInNullOnly.map((row) => row.id), ['i1', 'i2'], `${dialect}: notIn [null]`);

    assert.deepStrictEqual(await table.findMany({ skip: 1, take: 0 }), [], `${dialect}: skip with take=0`);

    const updated = await table.updateMany({
      where: { category: 'a' },
      data: { score: { increment: 5 } },
    });
    assert.deepStrictEqual(updated, { count: 2 }, `${dialect}: updateMany count`);

    const aggregate = await table.aggregate({
      where: { score: { gte: 15 } },
      _count: true,
      _sum: { score: true },
      _avg: { score: true },
    });
    assert.strictEqual(Number(aggregate._count._all), 3, `${dialect}: aggregate count`);
    assert.strictEqual(Number(aggregate._sum.score), 55, `${dialect}: aggregate sum`);
    assert.ok(Math.abs(Number(aggregate._avg.score) - 18.3333) < 0.5, `${dialect}: aggregate avg`);

    const grouped = await table.groupBy({
      by: 'category',
      _sum: { score: true },
      orderBy: { category: 'asc' },
    });
    const groupByCategory = Object.fromEntries(grouped.map((row) => [row.category ?? 'null', Number(row._sum_score)]));
    assert.strictEqual(groupByCategory.a, 35, `${dialect}: groupBy category a`);
    assert.strictEqual(groupByCategory.null, 20, `${dialect}: groupBy category null`);

    const groupedBySumDesc = await table.groupBy({
      by: 'category',
      _sum: { score: true },
      orderBy: { _sum: { score: 'desc' } },
    });
    assert.deepStrictEqual(groupedBySumDesc.map((row) => row.category), ['a', null], `${dialect}: groupBy orderBy _sum desc`);
    assert.deepStrictEqual(await table.groupBy({ by: 'category', _sum: { score: true }, take: 0 }), [], `${dialect}: groupBy take=0`);

    const nullsFirst = await table.findMany({
      orderBy: [{ category: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
    });
    assert.deepStrictEqual(nullsFirst.map((row) => row.id), ['i3', 'i1', 'i2'], `${dialect}: orderBy nulls first`);

    const nullsLast = await table.findMany({
      orderBy: [{ category: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
    });
    assert.deepStrictEqual(nullsLast.map((row) => row.id), ['i1', 'i2', 'i3'], `${dialect}: orderBy nulls last`);

    const distinctByCategory = await table.findMany({
      distinct: 'category',
      orderBy: [{ score: 'desc' }, { id: 'asc' }],
    });
    assert.deepStrictEqual(distinctByCategory.map((row) => row.id), ['i2', 'i3'], `${dialect}: distinct by category`);
    assert.strictEqual('__an5_rn' in distinctByCategory[0], false, `${dialect}: __an5_rn stripped`);

    const omittedItem = await table.findFirst({
      where: { id: 'i2' },
      omit: { score: true, embedding: true },
    });
    assert.strictEqual(omittedItem?.id, 'i2', `${dialect}: omit keeps non-omitted id`);
    assert.strictEqual(omittedItem?.name, 'Beta', `${dialect}: omit keeps name`);
    assert.strictEqual('score' in (omittedItem || {}), false, `${dialect}: omit strips score`);
    assert.strictEqual('embedding' in (omittedItem || {}), false, `${dialect}: omit strips embedding`);

    const foundOrThrow = await table.findUniqueOrThrow({ where: { id: 'i2' } });
    assert.strictEqual(foundOrThrow.id, 'i2', `${dialect}: findUniqueOrThrow returns matching row`);
    await assert.rejects(
      () => table.findFirstOrThrow({ where: { id: 'missing-live-id' } }),
      (err) => err?.code === 'P2025' && err?.modelName === 'liveItem',
      `${dialect}: findFirstOrThrow throws P2025`,
    );

    const cursorForward = await table.findMany({
      orderBy: { id: 'asc' },
      cursor: { id: 'i1' },
      skip: 1,
      take: 2,
    });
    assert.deepStrictEqual(cursorForward.map((r) => r.id), ['i2', 'i3'], `${dialect}: forward cursor pagination`);
    const cursorBackward = await table.findMany({
      orderBy: { id: 'asc' },
      cursor: { id: 'i3' },
      skip: 1,
      take: -1,
    });
    assert.deepStrictEqual(cursorBackward.map((r) => r.id), ['i2'], `${dialect}: backward cursor pagination`);
    assert.deepStrictEqual(
      await table.findMany({ cursor: { id: 'missing-cursor' }, take: 2 }),
      [],
      `${dialect}: missing cursor returns empty array`,
    );

    await assert.rejects(
      () => adapter.$transaction(async (tx) => {
        await tx.table('liveItem').updateMany({ where: { id: 'i1' }, data: { score: { set: 999 } } });
        throw new Error('rollback please');
      }),
      /rollback please/
    );
    const rolledBack = await table.findUnique({ where: { id: 'i1' } });
    assert.strictEqual(Number(rolledBack.score), 15, `${dialect}: transaction rollback`);

    const committed = await adapter.$transaction(async (tx) => {
      return tx.table('liveItem').updateMany({ where: { id: 'i1' }, data: { score: { decrement: 2 } } });
    });
    assert.deepStrictEqual(committed, { count: 1 }, `${dialect}: transaction commit count`);
    const afterCommit = await table.findUnique({ where: { id: 'i1' } });
    assert.strictEqual(Number(afterCommit.score), 13, `${dialect}: transaction commit`);

    const compoundUpdated = await table.update({
      where: { category_name: { category: 'a', name: 'Beta' } },
      data: { name: 'BetaUpdated' },
    });
    assert.strictEqual(compoundUpdated?.id, 'i2', `${dialect}: compound unique overlap update returns row`);
    assert.strictEqual(compoundUpdated?.name, 'BetaUpdated', `${dialect}: compound unique update applied`);
    await table.update({ where: { category_name: { category: 'a', name: 'BetaUpdated' } }, data: { name: 'Beta' } });

    const vectorRows = await table.vectorSearch({ vector: [1, 0, 0], take: 2, vectorField: 'embedding' });
    assert.deepStrictEqual(vectorRows.map((row) => row.id), ['i1', 'i3'], `${dialect}: vector fallback ranking`);
    assert.ok(vectorRows.every((row) => typeof row.distance === 'number'), `${dialect}: vector distances`);

    const thresholdRows = await table.vectorSearch({
      vector: [1, 0, 0],
      take: 5,
      vectorField: 'embedding',
      maxDistance: 0.001,
    });
    assert.deepStrictEqual(thresholdRows.map((row) => row.id), ['i1'], `${dialect}: vector maxDistance threshold`);

    const dotThresholdRows = await table.vectorSearch({
      vector: [1, 0, 0],
      take: 5,
      vectorField: 'embedding',
      distanceMetric: 'dot',
      maxDistance: -0.95,
    });
    assert.deepStrictEqual(dotThresholdRows.map((row) => row.id), ['i1'], `${dialect}: dot vector negative maxDistance threshold`);

    if (dialect === 'postgres') {
      const txVectorRows = await adapter.$transaction(async (tx) => {
        const txItems = tx.table('liveItem');
        const hits = await txItems.vectorSearch({ vector: [1, 0, 0], take: 2, vectorField: 'embedding' });
        const check = await txItems.findUnique({ where: { id: 'i1' } });
        assert.ok(check && check.id === 'i1', 'postgres: subsequent query succeeded after tx vector fallback');
        return hits;
      });
      assert.deepStrictEqual(txVectorRows.map((row) => row.id), ['i1', 'i3'], 'postgres: tx vector fallback ranking');
    }

    const raw = await adapter.exec(
      `SELECT ${quoteIdent('id', dialect)} FROM ${quotedTable} WHERE ${quoteIdent('score', dialect)} = ${paramCast(dialect, 'score', 'int')}`,
      { score: 13 }
    );
    assert.deepStrictEqual(raw.map((row) => row.id), ['i1'], `${dialect}: raw query`);

    const deleted = await table.deleteMany({ where: { score: { lt: 20 } } });
    assert.deepStrictEqual(deleted, { count: 1 }, `${dialect}: deleteMany count`);

    if (dialect === 'postgres') {
      await runPostgresTier1EdgeCases(adapter, `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
    }
  } finally {
    try { await adapter._executeRaw(`DROP TABLE IF EXISTS ${quotedTable}`); } catch { }
    await adapter.$disconnect().catch(() => {});
  }
}

async function runPostgresTier1EdgeCases(adapter, suffix) {
  const parentTable = `an5_pg_t1_parent_${suffix}`.toLowerCase();
  const childTable = `an5_pg_t1_child_${suffix}`.toLowerCase();
  const qParent = quoteIdent(parentTable, 'postgres');
  const qChild = quoteIdent(childTable, 'postgres');

  setAdapterMetadata({
    modelToTable: {
      pgParent: parentTable,
      pgChild: childTable,
    },
    modelFields: {
      pgParent: {
        id: { ts: 'string', sql: 'TEXT' },
        amount: { ts: 'string', sql: 'NUMERIC(18, 4)' },
        occurred_at: { ts: 'Date', sql: 'TIMESTAMPTZ' },
        note: { ts: 'string', sql: 'TEXT' },
        meta: { ts: 'any?', sql: 'JSONB' },
        groupTag: { ts: 'string?', sql: 'TEXT' },
        totalAmount: { ts: 'number', sql: 'INT' },
      },
      pgChild: {
        id: { ts: 'string', sql: 'TEXT' },
        parent_id: { ts: 'string', sql: 'TEXT' },
      },
    },
    relationMap: {
      pgParent: {
        children: { modelName: 'pgChild', relationType: 'many', foreignKey: 'parent_id', localKey: 'id' },
      },
      pgChild: {
        parent: { modelName: 'pgParent', relationType: 'one', foreignKey: 'parent_id', localKey: 'id' },
      },
    },
  });

  const parents = adapter.table('pgParent');
  const children = adapter.table('pgChild');

  try {
    await adapter._executeRaw(`CREATE TABLE ${qParent} ("id" TEXT PRIMARY KEY, "amount" NUMERIC(18, 4) NOT NULL, "occurred_at" TIMESTAMPTZ NOT NULL, "note" TEXT NULL, "meta" JSONB NULL, "groupTag" TEXT NULL, "totalAmount" INT NOT NULL DEFAULT 0)`);
    await adapter._executeRaw(`CREATE TABLE ${qChild} ("id" TEXT PRIMARY KEY, "parent_id" TEXT NOT NULL REFERENCES ${qParent}("id"))`);

    const expectedAmount = '1234567890.1234';
    const expectedInstant = Date.parse('2026-06-15T07:30:00.000Z');

    await parents.create({
      data: {
        id: 'p1',
        amount: expectedAmount,
        occurred_at: '2026-06-15T14:30:00+07:00',
        note: 'initial',
        meta: { role: 'admin', flags: [1, 2] },
        groupTag: 'alpha',
        totalAmount: 40,
      },
    });
    await parents.create({
      data: {
        id: 'p2',
        amount: '0.0001',
        occurred_at: '2026-06-15T07:30:00.000Z',
        note: null,
        meta: ['pg', 'tier1'],
        groupTag: 'alpha',
        totalAmount: 60,
      },
    });

    const p1 = await parents.findUnique({ where: { id: 'p1' } });
    assert.strictEqual(String(p1.amount), expectedAmount, 'postgres: NUMERIC(18,4) precision round-trip');
    assert.strictEqual(new Date(p1.occurred_at).getTime(), expectedInstant, 'postgres: TIMESTAMPTZ UTC instant preserved from +07:00');
    assert.strictEqual(p1.note, 'initial', 'postgres: non-null TEXT round-trip');
    assert.deepStrictEqual(p1.meta, { role: 'admin', flags: [1, 2] }, 'postgres: JSONB object round-trip');
    const p2 = await parents.findUnique({ where: { id: 'p2' } });
    assert.deepStrictEqual(p2.meta, ['pg', 'tier1'], 'postgres: JSONB array round-trip');
    await parents.update({ where: { id: 'p2' }, data: { meta: { set: true } } });
    const p2Bool = await parents.findUnique({ where: { id: 'p2' } });
    assert.strictEqual(p2Bool.meta, true, 'postgres: JSONB { set } scalar round-trip');

    const camelAgg = await parents.aggregate({
      where: { groupTag: 'alpha' },
      _count: { _all: true, note: true },
      _sum: { totalAmount: true },
      _avg: { totalAmount: true },
      _min: { totalAmount: true },
      _max: { totalAmount: true },
    });
    assert.deepStrictEqual(camelAgg._count, { _all: 2, note: 1 }, 'postgres: camelCase aggregate _count');
    assert.strictEqual(camelAgg._sum.totalAmount, 100, 'postgres: camelCase aggregate _sum.totalAmount');
    assert.strictEqual(camelAgg._avg.totalAmount, 50, 'postgres: camelCase aggregate _avg.totalAmount');
    assert.strictEqual(camelAgg._min.totalAmount, 40, 'postgres: camelCase aggregate _min.totalAmount');
    assert.strictEqual(camelAgg._max.totalAmount, 60, 'postgres: camelCase aggregate _max.totalAmount');

    const camelGrouped = await parents.groupBy({
      by: ['groupTag'],
      where: { groupTag: 'alpha' },
      _count: { _all: true, note: true },
      _sum: { totalAmount: true },
      _avg: { totalAmount: true },
      _min: { totalAmount: true },
      _max: { totalAmount: true },
      having: { _sum: { totalAmount: { gte: 100 } } },
    });
    assert.strictEqual(camelGrouped.length, 1, 'postgres: camelCase groupBy length');
    assert.strictEqual(camelGrouped[0].groupTag, 'alpha', 'postgres: camelCase groupBy key');
    assert.deepStrictEqual(camelGrouped[0]._count, { _all: 2, note: 1 }, 'postgres: camelCase groupBy _count');
    assert.strictEqual(camelGrouped[0]._sum.totalAmount, 100, 'postgres: camelCase groupBy _sum.totalAmount');
    assert.strictEqual(camelGrouped[0]._avg.totalAmount, 50, 'postgres: camelCase groupBy _avg.totalAmount');

    const nullFiltered = await parents.findMany({ where: { note: null } });
    assert.deepStrictEqual(nullFiltered.map((r) => r.id), ['p2'], 'postgres: where note equals null');

    const nonNullFiltered = await parents.findMany({ where: { note: { not: null } } });
    assert.deepStrictEqual(nonNullFiltered.map((r) => r.id), ['p1'], 'postgres: where note not null');

    await parents.update({ where: { id: 'p1' }, data: { note: null } });
    const p1Cleared = await parents.findUnique({ where: { id: 'p1' } });
    assert.strictEqual(p1Cleared.note, null, 'postgres: update-to-null');

    await children.create({ data: { id: 'c1', parent_id: 'p1' } });
    // FK-holding to-one nested connect against real NOT NULL REFERENCES constraint
    const c2ViaConnect = await children.create({
      data: {
        id: 'c2',
        parent: { connect: { id: 'p2' } },
      },
    });
    assert.strictEqual(c2ViaConnect.parent_id, 'p2', 'postgres: child.create nested parent.connect satisfied FK');
    await children.delete({ where: { id: 'c2' } });

    await assert.rejects(
      () => adapter.$transaction(async (tx) => {
        await tx.table('pgParent').create({
          data: {
            id: 'p_rollback',
            amount: '99.9900',
            occurred_at: '2026-06-15T07:30:00.000Z',
            note: 'should rollback',
          },
        });
        await tx.table('pgChild').create({
          data: { id: 'c_bad_fk', parent_id: 'does_not_exist' },
        });
      }),
      (err) => err?.code === 'P2003' && /foreign key|23503/i.test(String(err?.message || '')),
      'postgres: FK violation normalized to P2003 and rolled back inside transaction'
    );

    const rolledBackParent = await parents.findUnique({ where: { id: 'p_rollback' } });
    assert.strictEqual(rolledBackParent, null, 'postgres: FK failure rolled back earlier insert');
    const existingChildren = await children.findMany({});
    assert.deepStrictEqual(existingChildren.map((r) => r.id), ['c1'], 'postgres: FK failure kept existing child rows intact');

    // updateMany to NULL
    await parents.update({ where: { id: 'p1' }, data: { note: 'restore' } });
    const clearedMany = await parents.updateMany({ where: { id: 'p1' }, data: { note: null } });
    assert.deepStrictEqual(clearedMany, { count: 1 }, 'postgres: updateMany to null count');
    assert.strictEqual((await parents.findUnique({ where: { id: 'p1' } })).note, null, 'postgres: updateMany set note to null');

    const batchCreated = await parents.createManyAndReturn({
      data: [
        { id: 'p1', amount: '1.0000', occurred_at: '2026-06-15T07:30:00.000Z', note: 'dup', meta: { ok: false }, groupTag: 'batch', totalAmount: 5 },
        { id: 'p_ret_1', amount: '7.2500', occurred_at: '2026-06-15T07:30:00.000Z', note: 'ret-1', meta: { ok: true }, groupTag: 'ret-grp', totalAmount: 15 },
        { id: 'p_ret_2', amount: '8.7500', occurred_at: '2026-06-15T07:30:00.000Z', note: 'ret-2', meta: { ok: true }, groupTag: 'ret-grp', totalAmount: 25 },
      ],
      skipDuplicates: true,
      omit: { groupTag: true },
    });
    assert.deepStrictEqual(batchCreated.map((r) => r.id).sort(), ['p_ret_1', 'p_ret_2'], 'postgres: createManyAndReturn skipDuplicates returned inserted rows');
    assert.strictEqual('groupTag' in batchCreated[0], false, 'postgres: createManyAndReturn omit respected');
    assert.deepStrictEqual(batchCreated[0].meta, { ok: true }, 'postgres: createManyAndReturn decoded JSONB');

    const batchUpdated = await parents.updateManyAndReturn({
      where: { groupTag: 'ret-grp' },
      data: { groupTag: 'ret-done', totalAmount: 99 },
      select: { id: true, groupTag: true, totalAmount: true },
    });
    assert.deepStrictEqual(
      batchUpdated.sort((a, b) => a.id.localeCompare(b.id)),
      [
        { id: 'p_ret_1', groupTag: 'ret-done', totalAmount: 99 },
        { id: 'p_ret_2', groupTag: 'ret-done', totalAmount: 99 },
      ],
      'postgres: updateManyAndReturn returned updated rows',
    );

    // skipDuplicates: ignores unique violation (23505), propagates NOT NULL (23502)
    const dedup = await parents.createMany({
      data: [
        { id: 'p1', amount: '1.0000', occurred_at: '2026-06-15T07:30:00.000Z', note: 'dup' },
        { id: 'p3', amount: '3.5000', occurred_at: '2026-06-15T07:30:00.000Z', note: 'new' },
      ],
      skipDuplicates: true,
    });
    assert.deepStrictEqual(dedup, { count: 1 }, 'postgres: skipDuplicates skipped duplicate PK only');

    await assert.rejects(
      () => parents.createMany({
        data: [{ id: 'p_bad_null', amount: null, occurred_at: '2026-06-15T07:30:00.000Z', note: 'bad' }],
        skipDuplicates: true,
      }),
      (err) => err?.code === 'P2011' && /not-null|null value|23502/i.test(String(err?.message || '')),
      'postgres: skipDuplicates must normalize and propagate NOT NULL violations (P2011)'
    );

    // skipDuplicates inside an interactive PostgreSQL transaction must not trigger 25P02 aborted state
    // across either homogeneous ON CONFLICT batching or heterogeneous row-by-row SAVEPOINT fallback.
    await adapter.$transaction(async (tx) => {
      const txDedup = await tx.table('pgParent').createMany({
        data: [
          { id: 'p1', amount: '1.0000', occurred_at: '2026-06-15T07:30:00.000Z', note: 'dup-in-tx' },
          { id: 'p4', amount: '4.5000', occurred_at: '2026-06-15T07:30:00.000Z', note: 'ok-in-tx' },
        ],
        skipDuplicates: true,
      });
      assert.deepStrictEqual(txDedup, { count: 1 }, 'postgres: tx createMany skipDuplicates count');
      const txMixedDedup = await tx.table('pgParent').createMany({
        data: [
          { id: 'p1', amount: '1.0000', occurred_at: '2026-06-15T07:30:00.000Z', note: 'dup-mixed' },
          { id: 'p5', amount: '5.5000', occurred_at: '2026-06-15T07:30:00.000Z' },
        ],
        skipDuplicates: true,
      });
      assert.deepStrictEqual(txMixedDedup, { count: 1 }, 'postgres: tx heterogeneous createMany skipDuplicates count');
      const createdInTx = await tx.table('pgParent').findUnique({ where: { id: 'p4' } });
      const createdMixedInTx = await tx.table('pgParent').findUnique({ where: { id: 'p5' } });
      assert.ok(createdInTx && createdInTx.note === 'ok-in-tx', 'postgres: subsequent tx query succeeded after skipped duplicate');
      assert.ok(createdMixedInTx && createdMixedInTx.note === null, 'postgres: heterogeneous row-by-row savepoint row persisted');
    });

    // Concurrent transactions over pg.Pool (isolation + clean release)
    const concurrentIds = ['pc1', 'pc2', 'pc3', 'pc4'];
    await Promise.all(concurrentIds.map((id, idx) => adapter.$transaction(async (tx) => {
      await tx.table('pgParent').create({
        data: {
          id,
          amount: `${idx + 1}.0000`,
          occurred_at: '2026-06-15T07:30:00.000Z',
          note: `tx-${idx}`,
        },
      });
    })));
    const concurrentRows = await parents.findMany({ where: { id: { in: concurrentIds } }, orderBy: { id: 'asc' } });
    assert.deepStrictEqual(concurrentRows.map((r) => r.id), concurrentIds, 'postgres: concurrent pooled transactions committed cleanly');

    // Transaction isolationLevel & timeout on live PostgreSQL (and zero leak to pool)
    const txIsoCheck = await adapter.$transaction(
      async (tx) => {
        const isoRows = await tx.exec('SHOW transaction_isolation');
        const timeoutRows = await tx.exec('SHOW statement_timeout');
        return {
          isolation: isoRows[0]?.transaction_isolation,
          statementTimeout: timeoutRows[0]?.statement_timeout,
        };
      },
      { isolationLevel: 'Serializable', timeout: 5000 },
    );
    assert.strictEqual(txIsoCheck.isolation, 'serializable', 'postgres: transaction isolationLevel applied inside $transaction');
    assert.strictEqual(txIsoCheck.statementTimeout, '5s', 'postgres: SET LOCAL statement_timeout applied inside $transaction');
    const afterPoolIso = await adapter.exec('SHOW transaction_isolation');
    assert.strictEqual(afterPoolIso[0]?.transaction_isolation, 'read committed', 'postgres: pool connections keep default read committed isolation');

    // Nested savepoint $transaction recovers from PostgreSQL 25P02 subtransaction failure
    await adapter.$transaction(async (tx) => {
      await tx.table('pgParent').create({
        data: {
          id: 'p_sp_outer',
          amount: '7.0000',
          occurred_at: '2026-06-15T07:30:00.000Z',
          note: 'sp-outer',
        },
      });
      let innerFailed = false;
      try {
        await tx.$transaction(async (innerTx) => {
          await innerTx.table('pgParent').create({
            data: {
              id: 'p_sp_inner_abort',
              amount: '8.0000',
              occurred_at: '2026-06-15T07:30:00.000Z',
              note: 'sp-inner',
            },
          });
          // Trigger duplicate PK (23505 -> 25P02 on outer unless savepoint rolls back cleanly)
          await innerTx.table('pgParent').create({
            data: {
              id: 'p_sp_outer',
              amount: '9.0000',
              occurred_at: '2026-06-15T07:30:00.000Z',
            },
          });
        });
      } catch {
        innerFailed = true;
      }
      assert.ok(innerFailed, 'postgres: nested savepoint surfaced inner duplicate error');
      const outerStillExists = await tx.table('pgParent').findUnique({ where: { id: 'p_sp_outer' } });
      const innerRolledBack = await tx.table('pgParent').findUnique({ where: { id: 'p_sp_inner_abort' } });
      assert.ok(outerStillExists, 'postgres: outer transaction recovered after nested savepoint rollback');
      assert.strictEqual(innerRolledBack, null, 'postgres: inner savepoint writes were rolled back');
    });

    // update() mutating a column filtered in `where` must still return the updated row cleanly
    const updatedViaFilteredCol = await parents.update({
      where: { note: 'new', groupTag: null },
      data: { note: 'moved-note', groupTag: 'beta' },
    });
    assert.ok(updatedViaFilteredCol, 'postgres: update modifying where-filtered columns returned updated row');
    assert.strictEqual(updatedViaFilteredCol.id, 'p3');
    assert.strictEqual(updatedViaFilteredCol.note, 'moved-note');
    assert.strictEqual(updatedViaFilteredCol.groupTag, 'beta');

    // Array and string aggregate selectors on live PostgreSQL
    const arrayAgg = await parents.aggregate({
      where: { groupTag: 'alpha' },
      _count: ['_all', 'note'],
      _sum: ['totalAmount'],
      _avg: 'totalAmount',
    });
    assert.deepStrictEqual(arrayAgg._count, { _all: 2, note: 0 }, 'postgres: array _count selector');
    assert.strictEqual(arrayAgg._sum.totalAmount, 100, 'postgres: array _sum selector');
    assert.strictEqual(arrayAgg._avg.totalAmount, 50, 'postgres: string _avg selector');

    if (POSTGRES_URL && /^postgres(?:ql)?:\/\//i.test(POSTGRES_URL)) {
      const parsedPg = new URL(POSTGRES_URL);
      const qVal = (v) => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
      const libpqParts = [
        `host=${qVal(parsedPg.hostname || 'localhost')}`,
        `port=${parsedPg.port || '5432'}`,
        `dbname=${qVal(decodeURIComponent(parsedPg.pathname.replace(/^\//, '')) || 'postgres')}`,
      ];
      if (parsedPg.username) libpqParts.push(`user=${qVal(decodeURIComponent(parsedPg.username))}`);
      if (parsedPg.password) libpqParts.push(`password=${qVal(decodeURIComponent(parsedPg.password))}`);
      const sslmode = parsedPg.searchParams.get('sslmode');
      if (sslmode) libpqParts.push(`sslmode=${qVal(sslmode)}`);
      const libpqAdapter = createAn5Adapter({ connectionString: libpqParts.join(' ') });
      try {
        await libpqAdapter.$connect();
        const ping = await libpqAdapter.$queryRawUnsafe('SELECT 1 AS ok');
        assert.strictEqual(Number(ping[0]?.ok), 1, 'postgres: space-delimited libpq DSN connects cleanly');
      } finally {
        await libpqAdapter.$disconnect();
      }
    }
  } finally {
    try { await adapter._executeRaw(`DROP TABLE IF EXISTS ${qChild}`); } catch { }
    try { await adapter._executeRaw(`DROP TABLE IF EXISTS ${qParent}`); } catch { }
  }
}

async function main() {
  if (targets.length === 0) {
    const message = 'No live database URLs configured. Set POSTGRES_DATABASE_URL and/or MSSQL_DATABASE_URL.';
    if (REQUIRE_LIVE_DB) throw new Error(message);
    console.log(`${message} Skipping live DB integration.`);
    return;
  }

  for (const target of targets) {
    console.log(`\n=== Live DB integration: ${target.dialect} ===`);
    await runDialect(target);
    console.log(`✓ ${target.dialect} live DB integration passed`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
