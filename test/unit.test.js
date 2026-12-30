/**
 * an5Adapters Unit Tests
 * Tests for TypeScript adapter structure and API.
 * Run: node test/unit.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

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

function assertIncludes(str, substr, msg) {
  if (!str || !str.includes(substr)) {
    throw new Error(`${msg || 'Assert'}: "${str?.substring(0, 100)}" does not contain "${substr}"`);
  }
}

function assertNotIncludes(str, substr, msg) {
  if (str && str.includes(substr)) {
    throw new Error(`${msg || 'Assert'}: content should not contain "${substr}"`);
  }
}

function assertExists(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }
}

function getTsFile(relativePath) {
  const p1 = path.join(__dirname, '..', 'typescript', 'src', relativePath);
  if (fs.existsSync(p1)) return p1;
  const p2 = path.join(__dirname, '..', 'typescript', relativePath);
  if (fs.existsSync(p2)) return p2;
  return p1;
}

function readGoogleSheetsSource() {
  const dir = getTsFile('googlesheets');
  return fs.readdirSync(dir)
    .filter(name => name.endsWith('.ts'))
    .map(name => fs.readFileSync(path.join(dir, name), 'utf8'))
    .join('\n');
}

function readSourceTree(dirPath, extension) {
  const files = [];
  function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
      if (name === 'dist' || name === 'build' || name === 'node_modules' || name === '.git') continue;
      const full = path.join(dir, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) walk(full);
      else if (full.endsWith(extension)) files.push(full);
    }
  }
  walk(dirPath);
  return files.map(file => fs.readFileSync(file, 'utf8')).join('\n');
}

console.log('\n=== an5Adapters Unit Tests ===\n');

// ─── TypeScript Adapter ──────────────────────────────────────────────────────

console.log('TypeScript Adapter:');

test('an5Adapter.ts exists', () => {
  assertExists(getTsFile('an5Adapter.ts'));
});

test('exports An5Adapter class', () => {
  const content = fs.readFileSync(getTsFile('an5Adapter.ts'), 'utf8');
  const typesContent = fs.readFileSync(getTsFile(path.join('base', 'types.ts')), 'utf8');
  assertIncludes(content, 'export class An5Adapter');
  assertIncludes(typesContent, 'export interface An5AdapterConfig');
  assertIncludes(content, 'export function createAn5Adapter');
});

test('An5Adapter has exec method', () => {
  const content = fs.readFileSync(getTsFile('an5Adapter.ts'), 'utf8');
  assertIncludes(content, 'async exec<T = any>(query: string');
});

test('An5Adapter has table factory method', () => {
  const content = fs.readFileSync(getTsFile('an5Adapter.ts'), 'utf8');
  assertIncludes(content, 'table<T = any>(modelName: string)');
});

test('An5Adapter has transaction support', () => {
  const content = fs.readFileSync(getTsFile('an5Adapter.ts'), 'utf8');
  assertIncludes(content, '$transaction');
  assertIncludes(content, 'async $begin(options?: TransactionOptions)');
  assertIncludes(content, 'async $commit()');
  assertIncludes(content, 'async $rollback()');
});

test('An5Adapter has connect/disconnect', () => {
  const content = fs.readFileSync(getTsFile('an5Adapter.ts'), 'utf8');
  assertIncludes(content, '$connect');
  assertIncludes(content, '$disconnect');
});

test('AdapterTableClient has full CRUD', () => {
  const content = fs.readFileSync(getTsFile('an5Adapter.ts'), 'utf8');
  assertIncludes(content, 'async findMany');
  assertIncludes(content, 'async findFirst');
  assertIncludes(content, 'async findUnique');
  assertIncludes(content, 'async create(');
  assertIncludes(content, 'async update(');
  assertIncludes(content, 'async delete(');
  assertIncludes(content, 'async deleteMany');
  assertIncludes(content, 'async upsert');
});

test('AdapterTableClient has aggregate and groupBy', () => {
  const content = fs.readFileSync(getTsFile('an5Adapter.ts'), 'utf8');
  assertIncludes(content, 'async aggregate');
  assertIncludes(content, 'async groupBy');
});

test('AdapterTableClient has vectorSearch', () => {
  const content = fs.readFileSync(getTsFile('an5Adapter.ts'), 'utf8');
  assertIncludes(content, 'async vectorSearch');
});

test('TypeScript adapter vectorSearch uses dialect-aware SQL', () => {
  const content = fs.readFileSync(getTsFile('an5Adapter.ts'), 'utf8');
  assertIncludes(content, 'VECTOR_DISTANCE');
  assertIncludes(content, 'pgvector');
  assertIncludes(content, 'query_vector');
  assertIncludes(content, 'vectorElementType');
  assertIncludes(content, 'type "vector"');
});

test('parseWhere handles OR/AND operators', () => {
  const content = fs.readFileSync(getTsFile(path.join('base', 'sql.ts')), 'utf8');
  assertIncludes(content, "key === 'OR'");
  assertIncludes(content, "key === 'AND'");
  assertIncludes(content, "key === 'NOT'");
  assertIncludes(content, 'const items = Array.isArray(value) ? value : [value]');
});

test('parseWhere handles comparison operators', () => {
  const content = fs.readFileSync(getTsFile(path.join('base', 'sql.ts')), 'utf8');
  assertIncludes(content, 'OPERATOR_KEYS');
  assertIncludes(content, 'isOperatorValue');
  assertIncludes(content, 'equals');
  assertIncludes(content, 'contains');
  assertIncludes(content, 'startsWith');
  assertIncludes(content, 'endsWith');
  assertIncludes(content, 'gte');
  assertIncludes(content, 'lte');
  assertIncludes(content, 'not');
  assertIncludes(content, 'notIn');
  assertIncludes(content, 'IS NULL');
  assertIncludes(content, 'IS NOT NULL');
  assertIncludes(content, 'NOT (');
});

test('AdapterTableClient update supports field operations', () => {
  const content = fs.readFileSync(getTsFile('an5Adapter.ts'), 'utf8');
  assertIncludes(content, 'function appendUpdateSet');
  assertIncludes(content, 'val.increment !== undefined');
  assertIncludes(content, 'val.decrement !== undefined');
  assertIncludes(content, 'val.multiply !== undefined');
  assertIncludes(content, 'val.divide !== undefined');
  assertIncludes(content, 'val.set !== undefined');
  assertIncludes(content, 'if (sets.length === 0) return { count: 0 }');
});

test('AdapterTableClient aggregate and groupBy skip false aggregate fields', () => {
  const content = fs.readFileSync(getTsFile('an5Adapter.ts'), 'utf8');
  assertIncludes(content, 'function selectedAggregateFields');
  assertIncludes(content, 'function buildAggregateSelectClauses');
  assertIncludes(content, 'for (const f of selectedAggregateFields(args[key]))');
  assertIncludes(content, 'for (const f of selectedAggregateFields(spec))');
  assertIncludes(content, "throw new Error('Aggregate requires at least one aggregator field')");
});

test('AdapterTableClient groupBy supports string by and pagination', () => {
  const content = fs.readFileSync(getTsFile('an5Adapter.ts'), 'utf8');
  assertIncludes(content, 'function normalizeByFields');
  assertIncludes(content, 'const byFields = normalizeByFields(args?.by)');
  assertIncludes(content, 'buildOrderBy(args?.orderBy, this.dialect)');
  assertIncludes(content, 'FETCH NEXT');
  assertIncludes(content, 'LIMIT');
});

test('TypeScript adapter supports PostgreSQL dialect', () => {
  const content = fs.readFileSync(getTsFile('an5Adapter.ts'), 'utf8');
  const typesContent = fs.readFileSync(getTsFile(path.join('base', 'types.ts')), 'utf8');
  const postgresContent = fs.readFileSync(getTsFile(path.join('postgres', 'engine.ts')), 'utf8');
  const mssqlContent = fs.readFileSync(getTsFile(path.join('mssql', 'engine.ts')), 'utf8');
  assertIncludes(typesContent, "'postgres'");
  assertIncludes(postgresContent, 'class PostgresEngine');
  assertIncludes(mssqlContent, 'class MssqlEngine');
  // The scheme test runs on a lower-cased copy, so the check reads `forDialect`.
  // `@an5/orm` reads the provider the same way and the two must agree.
  assertIncludes(content, "forDialect = cs.toLowerCase()");
  assertIncludes(content, "forDialect.startsWith('postgres://')");
  assertIncludes(content, "forDialect.startsWith('postgresql://')");
  assertIncludes(postgresContent, "require('pg')");
  assertIncludes(postgresContent, '$${idx}');
});

test('TypeScript adapter uses dialect-aware quoting', () => {
  const content = fs.readFileSync(getTsFile(path.join('base', 'sql.ts')), 'utf8');
  const tableContent = fs.readFileSync(getTsFile('an5Adapter.ts'), 'utf8');
  assertIncludes(content, 'function quote(name: string, dialect: Dialect)');
  assertIncludes(content, 'dialect === \'postgres\'');
  assertIncludes(content, 'replace(/"/g, \'""\')');
  assertIncludes(content, 'replace(/`/g, \'``\')');
  assertIncludes(content, 'replace(/\\]/g, \']]\')');
  assertIncludes(content, 'function sanitizeParamName');
  assertIncludes(content, 'function normalizeSortDirection');
  assertIncludes(tableContent, 'LIMIT');
  assertIncludes(tableContent, 'OFFSET');
});

test('TypeScript SQL providers are split by provider folder', () => {
  assertExists(getTsFile(path.join('base', 'types.ts')));
  assertExists(getTsFile(path.join('base', 'sql.ts')));
  assertExists(getTsFile(path.join('mssql', 'engine.ts')));
  assertExists(getTsFile(path.join('postgres', 'engine.ts')));
  assertExists(getTsFile(path.join('mysql', 'engine.ts')));
  assertExists(getTsFile(path.join('sqlite', 'engine.ts')));
  const content = fs.readFileSync(getTsFile('an5Adapter.ts'), 'utf8');
  assertIncludes(content, './mssql');
  assertIncludes(content, './postgres');
  assertIncludes(content, './mysql');
  assertIncludes(content, './sqlite');
});

test('TypeScript MysqlEngine enables allowPublicKeyRetrieval only on unconfigured loopback URLs', () => {
  const { buildMysqlPoolOptions } = require(path.join(__dirname, '..', 'dist', 'mysql'));
  assert.strictEqual(
    buildMysqlPoolOptions({ connectionString: 'mysql://root:pass@localhost:3306/app' }).allowPublicKeyRetrieval,
    true,
  );
  assert.strictEqual(
    buildMysqlPoolOptions({ connectionString: 'mysql://root:pass@127.0.0.1:3306/app' }).allowPublicKeyRetrieval,
    true,
  );
  assert.strictEqual(
    buildMysqlPoolOptions({ connectionString: 'mysql2://root:pass@[::1]:3306/app' }).allowPublicKeyRetrieval,
    true,
  );
  assert.strictEqual(
    buildMysqlPoolOptions({ connectionString: 'mysql://root:pass@localhost:3306/app?allowPublicKeyRetrieval=false' }).allowPublicKeyRetrieval,
    undefined,
  );
  assert.strictEqual(
    buildMysqlPoolOptions({ connectionString: 'mysql://root:pass@localhost:3306/app?ssl={}' }).allowPublicKeyRetrieval,
    undefined,
  );
  assert.strictEqual(
    buildMysqlPoolOptions({ connectionString: 'mysql://root:pass@localhost:3306/app?serverPublicKey=pem' }).allowPublicKeyRetrieval,
    undefined,
  );
  assert.strictEqual(
    buildMysqlPoolOptions({ connectionString: 'mysql://root:pass@db.internal:3306/app' }).allowPublicKeyRetrieval,
    undefined,
  );
  const adoLoopback = buildMysqlPoolOptions({
    connectionString: 'Server=localhost;Port=3306;Database=app;Uid=root;Pwd=secret',
  });
  assert.strictEqual(adoLoopback.host, 'localhost');
  assert.strictEqual(adoLoopback.port, 3306);
  assert.strictEqual(adoLoopback.database, 'app');
  assert.strictEqual(adoLoopback.user, 'root');
  assert.strictEqual(adoLoopback.password, 'secret');
  assert.strictEqual(adoLoopback.allowPublicKeyRetrieval, true);

  const adoRemoteSsl = buildMysqlPoolOptions({
    connectionString: 'Server=mysql.internal,3307;Database=app;User ID=reader;Pwd=pw;Charset=utf8mb4;SslMode=VerifyCA;Connect Timeout=20',
  });
  assert.strictEqual(adoRemoteSsl.host, 'mysql.internal');
  assert.strictEqual(adoRemoteSsl.port, 3307);
  assert.strictEqual(adoRemoteSsl.database, 'app');
  assert.strictEqual(adoRemoteSsl.user, 'reader');
  assert.strictEqual(adoRemoteSsl.password, 'pw');
  assert.strictEqual(adoRemoteSsl.charset, 'utf8mb4');
  assert.deepStrictEqual(adoRemoteSsl.ssl, { rejectUnauthorized: true });
  assert.strictEqual(adoRemoteSsl.connectTimeout, 20000);
  assert.strictEqual(adoRemoteSsl.allowPublicKeyRetrieval, undefined);
});

test('TypeScript PostgresEngine parses URIs and ADO keyword connection strings', () => {
  const { buildPostgresPoolConfig } = require(path.join(__dirname, '..', 'dist', 'postgres', 'index.js'));

  const uriCfg = buildPostgresPoolConfig({
    connectionString: 'postgresql://pg:pw@db.internal:5432/app',
    poolMax: 20,
  });
  assert.strictEqual(uriCfg.connectionString, 'postgresql://pg:pw@db.internal:5432/app');
  assert.strictEqual(uriCfg.max, 20);

  const adoCfg = buildPostgresPoolConfig({
    connectionString: 'Host=pg.internal,5433;Database=sales;Username=analyst;Password=sec;SSL Mode=VerifyFull;Timeout=25',
  });
  assert.strictEqual(adoCfg.host, 'pg.internal');
  assert.strictEqual(adoCfg.port, 5433);
  assert.strictEqual(adoCfg.database, 'sales');
  assert.strictEqual(adoCfg.user, 'analyst');
  assert.strictEqual(adoCfg.password, 'sec');
  assert.deepStrictEqual(adoCfg.ssl, { rejectUnauthorized: true });
  assert.strictEqual(adoCfg.connectionTimeoutMillis, 25000);
});

test('TypeScript SqliteEngine normalizes sqlite:, file:, and Data Source paths', () => {
  const { resolveSqliteFilePath } = require(path.join(__dirname, '..', 'dist', 'sqlite', 'index.js'));

  assert.strictEqual(resolveSqliteFilePath(':memory:'), ':memory:');
  assert.strictEqual(resolveSqliteFilePath('sqlite::memory:'), ':memory:');
  assert.strictEqual(resolveSqliteFilePath('sqlite:///:memory:'), ':memory:');
  assert.strictEqual(resolveSqliteFilePath('file::memory:?cache=shared'), ':memory:');
  assert.strictEqual(resolveSqliteFilePath('file:./app.db?mode=rwc'), './app.db');
  assert.strictEqual(resolveSqliteFilePath('file:///tmp/app.sqlite3?mode=ro'), '/tmp/app.sqlite3');
  assert.strictEqual(resolveSqliteFilePath('Data Source=./data.db;Mode=ReadWrite'), './data.db');
  assert.strictEqual(resolveSqliteFilePath('data source=:memory:'), ':memory:');
});

test('TypeScript createAn5Adapter detects mysql, mysql2, mariadb, postgres, sqlite, and mssql dialects consistently', () => {
  const { createAn5Adapter } = require(path.join(__dirname, '..', 'dist', 'index.js'));
  assert.strictEqual(createAn5Adapter({ connectionString: 'mysql://root:pass@localhost:3306/app' }).dialect, 'mysql');
  assert.strictEqual(createAn5Adapter({ connectionString: 'mysql2://root:pass@localhost:3306/app' }).dialect, 'mysql');
  assert.strictEqual(createAn5Adapter({ connectionString: 'mariadb://root:pass@localhost:3306/app' }).dialect, 'mysql');
  assert.strictEqual(createAn5Adapter({ connectionString: 'MySQL2://root:pass@localhost:3306/app' }).dialect, 'mysql');
  assert.strictEqual(createAn5Adapter({ connectionString: 'Server=localhost;Port=3306;Database=app;Uid=root;Pwd=pw' }).dialect, 'mysql');
  assert.strictEqual(createAn5Adapter({ connectionString: 'Server=localhost;AllowPublicKeyRetrieval=True;Database=app' }).dialect, 'mysql');
  assert.strictEqual(createAn5Adapter({ connectionString: 'postgresql://localhost:5432/app' }).dialect, 'postgres');
  assert.strictEqual(createAn5Adapter({ connectionString: 'Host=localhost;Port=5432;Database=app;Username=pg;Password=pw' }).dialect, 'postgres');
  assert.strictEqual(createAn5Adapter({ connectionString: 'Host=db.internal;Database=app;SSL Mode=Require' }).dialect, 'postgres');
  assert.strictEqual(createAn5Adapter({ connectionString: 'host=localhost dbname=app user=pg' }).dialect, 'postgres');
  assert.strictEqual(createAn5Adapter({ connectionString: 'sqlite::memory:' }).dialect, 'sqlite');
  assert.strictEqual(createAn5Adapter({ connectionString: 'file:./local.db?mode=rwc' }).dialect, 'sqlite');
  assert.strictEqual(createAn5Adapter({ connectionString: 'Data Source=./local.sqlite3;Mode=ReadWrite' }).dialect, 'sqlite');
  assert.strictEqual(createAn5Adapter({ connectionString: 'Data Source=:memory:' }).dialect, 'sqlite');
  assert.strictEqual(createAn5Adapter({ connectionString: 'sqlserver://localhost:1433;database=app' }).dialect, 'mssql');
  assert.strictEqual(createAn5Adapter({ connectionString: 'mssql://sa:secret@localhost:1433/app' }).dialect, 'mssql');
  assert.strictEqual(createAn5Adapter({ connectionString: 'Data Source=sqlhost,1433;Initial Catalog=app;User ID=sa;Password=pw' }).dialect, 'mssql');
});

test('TypeScript parseMssqlConnectionString supports semicolon, ADO keyword, and RFC URI formats', () => {
  const { parseMssqlConnectionString } = require(path.join(__dirname, '..', 'dist', 'mssql', 'index.js'));

  const semi = parseMssqlConnectionString(
    'sqlserver://db.internal,1434;database=app;user=sa;password=p%40ss;encrypt=false;trustServerCertificate=false;connection timeout=30'
  );
  assert.strictEqual(semi.server, 'db.internal');
  assert.strictEqual(semi.port, 1434);
  assert.strictEqual(semi.database, 'app');
  assert.strictEqual(semi.user, 'sa');
  assert.strictEqual(semi.password, 'p@ss');
  assert.strictEqual(semi.options.encrypt, false);
  assert.strictEqual(semi.options.trustServerCertificate, false);
  assert.strictEqual(semi.connectionTimeout, 30000);

  const ado = parseMssqlConnectionString(
    'Server=ado-host,1435;Initial Catalog=sales;User ID=reader;Password=raw%pw;Encrypt=yes;TrustServerCertificate=0'
  );
  assert.strictEqual(ado.server, 'ado-host');
  assert.strictEqual(ado.port, 1435);
  assert.strictEqual(ado.database, 'sales');
  assert.strictEqual(ado.user, 'reader');
  assert.strictEqual(ado.password, 'raw%pw');
  assert.strictEqual(ado.options.encrypt, true);
  assert.strictEqual(ado.options.trustServerCertificate, false);

  const rfc = parseMssqlConnectionString(
    'mssql://admin:p%40ss%23word@[::1]:1436/analytics?encrypt=false&trustServerCertificate=1&connectTimeout=20'
  );
  assert.strictEqual(rfc.server, '::1');
  assert.strictEqual(rfc.port, 1436);
  assert.strictEqual(rfc.user, 'admin');
  assert.strictEqual(rfc.password, 'p@ss#word');
  assert.strictEqual(rfc.database, 'analytics');
  assert.strictEqual(rfc.options.encrypt, false);
  assert.strictEqual(rfc.options.trustServerCertificate, true);
  assert.strictEqual(rfc.connectionTimeout, 20000);

  const rfcCommaFallback = parseMssqlConnectionString(
    'sqlserver://sa:secret@localhost,1437;database=comma_db'
  );
  assert.strictEqual(rfcCommaFallback.server, 'localhost');
  assert.strictEqual(rfcCommaFallback.port, 1437);
  assert.strictEqual(rfcCommaFallback.user, 'sa');
  assert.strictEqual(rfcCommaFallback.password, 'secret');
  assert.strictEqual(rfcCommaFallback.database, 'comma_db');
});

// ─── Config Module (DB-backed config) ─────────────────────────────────────────

console.log('\nConfig Module:');

test('config.ts exists', () => {
  assertExists(getTsFile('config.ts'));
});

test('config.ts exports config functions', () => {
  const content = fs.readFileSync(getTsFile('config.ts'), 'utf8');
  assertIncludes(content, 'getLlmConfig');
  assertIncludes(content, 'setLlmConfig');
  assertIncludes(content, 'getEmbeddingConfig');
  assertIncludes(content, 'setEmbeddingConfig');
  assertIncludes(content, 'resetAdapter');
  assertIncludes(content, 'DATABASE_URL');
});

test('config.ts exports from index.ts barrel', () => {
  const content = fs.readFileSync(getTsFile('index.ts'), 'utf8');
  assertIncludes(content, 'getLlmConfig');
  assertIncludes(content, 'getEmbeddingConfig');
  assertIncludes(content, 'setEmbeddingConfig');
});

const schemaDir = path.join(__dirname, '..', '..', 'an5Schema');
if (fs.existsSync(schemaDir)) {
  test('.an5 schema files exist', () => {
    assertExists(path.join(schemaDir, 'LlmConfig.an5'));
    assertExists(path.join(schemaDir, 'EmbeddingConfig.an5'));
  });

  test('LlmConfig.an5 has proper fields', () => {
    const content = fs.readFileSync(path.join(schemaDir, 'LlmConfig.an5'), 'utf8');
    assertIncludes(content, 'model LlmConfig');
    assertIncludes(content, 'provider');
    assertIncludes(content, 'apiKey');
    assertIncludes(content, 'isActive');
    assertIncludes(content, 'createdAt');
  });

  test('EmbeddingConfig.an5 has proper fields', () => {
    const content = fs.readFileSync(path.join(schemaDir, 'EmbeddingConfig.an5'), 'utf8');
    assertIncludes(content, 'model EmbeddingConfig');
    assertIncludes(content, 'provider');
    assertIncludes(content, 'apiKey');
    assertIncludes(content, 'isActive');
  });
} else {
  console.log(`  (skipping .an5 schema tests: an5Schema directory not found)`);
}

// ─── Python Adapter ──────────────────────────────────────────────────────────

console.log('\nPython Adapter:');

test('an5_adapter.py exists', () => {
  assertExists(path.join(__dirname, '..', 'python', 'an5_adapter.py'));
});

test('exports An5Adapter class', () => {
  const content = readSourceTree(path.join(__dirname, '..', 'python'), '.py');
  assertIncludes(content, 'class An5Adapter');
  assertIncludes(content, 'class AdapterTableClient');
  assertIncludes(content, 'def create_an5_adapter');
});

test('Python adapter has CRUD methods', () => {
  const content = readSourceTree(path.join(__dirname, '..', 'python'), '.py');
  assertIncludes(content, 'def find_many');
  assertIncludes(content, 'def find_first');
  assertIncludes(content, 'def find_unique');
  assertIncludes(content, 'def create(');
  assertIncludes(content, 'def update(');
  assertIncludes(content, 'def delete(');
  assertIncludes(content, 'def delete_many');
  assertIncludes(content, 'def upsert');
});

test('Python adapter has aggregate and vector_search', () => {
  const content = readSourceTree(path.join(__dirname, '..', 'python'), '.py');
  assertIncludes(content, 'def aggregate');
  assertIncludes(content, 'def group_by');
  assertIncludes(content, 'def vector_search');
});

test('Python adapter supports ORM-style filters and update operations', () => {
  const content = readSourceTree(path.join(__dirname, '..', 'python'), '.py');
  assertIncludes(content, '_OPERATOR_KEYS');
  assertIncludes(content, 'key == "NOT"');
  assertIncludes(content, '"notIn" in value');
  assertIncludes(content, 'value["equals"] is None');
  assertIncludes(content, 'def _append_update_set');
  assertIncludes(content, '"increment" in val');
  assertIncludes(content, '"multiply" in val');
  assertIncludes(content, 'return {"count": 0}');
});

test('Python adapter aggregate/group_by supports truthy fields and pagination', () => {
  const content = readSourceTree(path.join(__dirname, '..', 'python'), '.py');
  assertIncludes(content, 'def _selected_aggregate_fields');
  assertIncludes(content, 'def _normalize_by_fields');
  assertIncludes(content, 'raise ValueError("Aggregate requires at least one aggregator field")');
  assertIncludes(content, 'FETCH NEXT');
  assertIncludes(content, 'LIMIT');
});

test('Python adapter has transaction support', () => {
  const content = fs.readFileSync(path.join(__dirname, '..', 'python', 'an5_adapter.py'), 'utf8');
  assertIncludes(content, 'def transaction');
});

test('Python adapter parses connection string', () => {
  const content = readSourceTree(path.join(__dirname, '..', 'python'), '.py');
  assertIncludes(content, 'def parse_connection_string');
});

test('Python adapter supports PostgreSQL dialect', () => {
  const content = readSourceTree(path.join(__dirname, '..', 'python'), '.py');
  assertIncludes(content, 'DIALECT_POSTGRES');
  assertIncludes(content, 'psycopg2');
  assertIncludes(content, "_detect_dialect");
  assertIncludes(content, "_quote(");
  assertIncludes(content, "%s");
});

test('Python adapter detects postgres connection string', () => {
  const content = readSourceTree(path.join(__dirname, '..', 'python'), '.py');
  assertIncludes(content, "postgres://");
  assertIncludes(content, "postgresql://");
});

test('Python providers are split by provider folder', () => {
  assertExists(path.join(__dirname, '..', 'python', 'base', 'sql.py'));
  assertExists(path.join(__dirname, '..', 'python', 'mssql', 'provider.py'));
  assertExists(path.join(__dirname, '..', 'python', 'postgres', 'provider.py'));
  assertExists(path.join(__dirname, '..', 'python', 'table_client.py'));
});

// ─── .NET Adapter ────────────────────────────────────────────────────────────

console.log('\n.NET Adapter:');

test('An5Adapter.cs exists', () => {
  assertExists(path.join(__dirname, '..', 'dotnet', 'An5Adapter.cs'));
});

test('.NET adapter has An5Adapter class', () => {
  const content = fs.readFileSync(path.join(__dirname, '..', 'dotnet', 'An5Adapter.cs'), 'utf8');
  assertIncludes(content, 'public class An5Adapter');
  assertIncludes(content, 'public class AdapterTableClient<T>');
});

test('.NET adapter has CRUD methods', () => {
  const content = fs.readFileSync(path.join(__dirname, '..', 'dotnet', 'An5Adapter.cs'), 'utf8');
  assertIncludes(content, 'FindMany');
  assertIncludes(content, 'FindFirst');
  assertIncludes(content, 'FindUnique');
  assertIncludes(content, 'Create(');
  assertIncludes(content, 'Update(');
  assertIncludes(content, 'Delete(');
  assertIncludes(content, 'DeleteMany');
  assertIncludes(content, 'Upsert');
});

test('.NET adapter has transaction support', () => {
  const content = fs.readFileSync(path.join(__dirname, '..', 'dotnet', 'An5Adapter.cs'), 'utf8');
  assertIncludes(content, 'BeginTransaction');
  assertIncludes(content, 'Transaction<');
});

test('.NET adapter has VectorSearch', () => {
  const content = fs.readFileSync(path.join(__dirname, '..', 'dotnet', 'An5Adapter.cs'), 'utf8');
  assertIncludes(content, 'VectorSearch');
  assertIncludes(content, 'VECTOR_DISTANCE');
  assertIncludes(content, 'pgvector');
  assertIncludes(content, 'EuclideanDistance');
  assertIncludes(content, '_adapter.QueryRaw<T>');
  assertNotIncludes(content, 'An5Dialect');
  assertNotIncludes(content, 'TableSql');
  assertNotIncludes(content, 'NoLockSql');
  assertNotIncludes(content, 'SqlQuote(vectorField)');
});

test('.NET adapter supports PostgreSQL and MySQL dialects', () => {
  const content = readSourceTree(path.join(__dirname, '..', 'dotnet'), '.cs');
  assertIncludes(content, 'enum Dialect');
  assertIncludes(content, 'Postgres');
  assertIncludes(content, 'Mysql');
  assertIncludes(content, 'Mssql');
  assertIncludes(content, 'class PostgresEngine');
  assertIncludes(content, 'class MysqlEngine');
  assertIncludes(content, 'class MssqlEngine');
  assertIncludes(content, 'Npgsql');
  assertIncludes(content, 'MySqlConnector');
  assertIncludes(content, "StartsWith(\"postgres://\")");
  assertIncludes(content, "StartsWith(\"mysql://\")");
});

test('.NET adapter has SqlQuote with dialect-aware quoting', () => {
  const content = readSourceTree(path.join(__dirname, '..', 'dotnet'), '.cs');
  assertIncludes(content, 'static class SqlQuote');
  assertIncludes(content, 'QuoteTable');
  assertIncludes(content, 'QuoteName');
  assertIncludes(content, 'StripWrapping');
  assertIncludes(content, 'Replace("\\\"", "\\\"\\\"")');
  assertIncludes(content, 'Replace("]", "]]")');
});

test('.NET providers are split by provider folder', () => {
  assertExists(path.join(__dirname, '..', 'dotnet', 'Base', 'Core.cs'));
  assertExists(path.join(__dirname, '..', 'dotnet', 'Mssql', 'MssqlEngine.cs'));
  assertExists(path.join(__dirname, '..', 'dotnet', 'Postgres', 'PostgresEngine.cs'));
  assertExists(path.join(__dirname, '..', 'dotnet', 'Mysql', 'MysqlEngine.cs'));
});

test('.NET MSSQL provider uses Microsoft.Data.SqlClient', () => {
  const content = fs.readFileSync(path.join(__dirname, '..', 'dotnet', 'Mssql', 'MssqlEngine.cs'), 'utf8');
  const script = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'dotnet-compile-check.js'), 'utf8');
  assertIncludes(content, 'using Microsoft.Data.SqlClient;');
  assertNotIncludes(content, 'System.Data.SqlClient');
  assertIncludes(script, 'Microsoft.Data.SqlClient');
  assertNotIncludes(script, 'System.Data.SqlClient');
});

test('.NET vector providers enable nullable annotations and preserve metadata', () => {
  const vectorFiles = [
    path.join(__dirname, '..', 'dotnet', 'Vector', 'VectorProviders.cs'),
    path.join(__dirname, '..', 'dotnet', 'NBase', 'NBaseVectorProvider.cs'),
    path.join(__dirname, '..', 'dotnet', 'Qdrant', 'QdrantVectorProvider.cs'),
    path.join(__dirname, '..', 'dotnet', 'Chroma', 'ChromaVectorProvider.cs'),
    path.join(__dirname, '..', 'dotnet', 'Pinecone', 'PineconeVectorProvider.cs'),
    path.join(__dirname, '..', 'dotnet', 'Weaviate', 'WeaviateVectorProvider.cs'),
    path.join(__dirname, '..', 'dotnet', 'Milvus', 'MilvusVectorProvider.cs'),
  ];
  for (const file of vectorFiles) {
    const src = fs.readFileSync(file, 'utf8');
    assertIncludes(src, '#nullable enable');
    assertIncludes(src, '#nullable restore');
  }
  const qdrant = fs.readFileSync(path.join(__dirname, '..', 'dotnet', 'Qdrant', 'QdrantVectorProvider.cs'), 'utf8');
  const pinecone = fs.readFileSync(path.join(__dirname, '..', 'dotnet', 'Pinecone', 'PineconeVectorProvider.cs'), 'utf8');
  const milvus = fs.readFileSync(path.join(__dirname, '..', 'dotnet', 'Milvus', 'MilvusVectorProvider.cs'), 'utf8');
  assertIncludes(qdrant, 'ReadJsonMetadata(el, "payload")');
  assertIncludes(pinecone, 'ReadJsonMetadata(el, "metadata")');
  assertIncludes(milvus, 'v.Metadata');
});

// ─── Golang Adapter ───────────────────────────────────────────────────────────

console.log('\nGolang Adapter:');

const goDir = path.join(__dirname, '..', 'golang');

function readGoSource() {
  return readSourceTree(goDir, '.go');
}

test('an5_adapter.go exists', () => {
  assertExists(path.join(goDir, 'an5_adapter.go'));
});

test('Go adapter has An5Adapter struct', () => {
  const content = fs.readFileSync(path.join(goDir, 'an5_adapter.go'), 'utf8');
  assertIncludes(content, 'type An5Adapter struct');
  assertIncludes(content, 'func NewAn5Adapter(');
});

test('Go adapter has QueryRaw and ExecuteRaw', () => {
  const content = fs.readFileSync(path.join(goDir, 'an5_adapter.go'), 'utf8');
  assertIncludes(content, 'func (a *An5Adapter) QueryRaw(');
  assertIncludes(content, 'func (a *An5Adapter) ExecuteRaw(');
});

test('Go adapter has Connect and Disconnect', () => {
  const content = fs.readFileSync(path.join(goDir, 'an5_adapter.go'), 'utf8');
  assertIncludes(content, 'func (a *An5Adapter) Connect(');
  assertIncludes(content, 'func (a *An5Adapter) Disconnect(');
});

test('Go adapter has Transaction support', () => {
  const content = fs.readFileSync(path.join(goDir, 'an5_adapter.go'), 'utf8');
  assertIncludes(content, 'func (a *An5Adapter) Transaction(');
});

test('Go adapter has VectorSearch with dialect-aware SQL', () => {
  const content = readGoSource();
  assertIncludes(content, 'func (a *An5Adapter) VectorSearch(');
  assertIncludes(content, 'VectorSearchFallback(');
  assertIncludes(content, 'VECTOR_DISTANCE');
  assertIncludes(content, 'pgvector');
});

test('Go adapter has SetAdapterMetadata', () => {
  const content = readGoSource();
  assertIncludes(content, 'SetAdapterMetadata(');
  assertIncludes(content, 'ModelToTable');
  assertIncludes(content, 'GetModelToTable(');
});

test('Go TableClient has CRUD operations', () => {
  const content = fs.readFileSync(path.join(goDir, 'table_client.go'), 'utf8');
  assertIncludes(content, 'func (t *TableClient) FindMany(');
  assertIncludes(content, 'func (t *TableClient) FindFirst(');
  assertIncludes(content, 'func (t *TableClient) Count(');
  assertIncludes(content, 'func (t *TableClient) Create(');
  assertIncludes(content, 'func (t *TableClient) CreateMany(');
  assertIncludes(content, 'func (t *TableClient) Update(');
  assertIncludes(content, 'func (t *TableClient) UpdateMany(');
  assertIncludes(content, 'func (t *TableClient) Delete(');
  assertIncludes(content, 'func (t *TableClient) DeleteMany(');
  assertIncludes(content, 'func (t *TableClient) VectorSearch(');
});

test('Go TableClient has Aggregate and GroupBy', () => {
  const content = fs.readFileSync(path.join(goDir, 'table_client.go'), 'utf8');
  assertIncludes(content, 'func (t *TableClient) Aggregate(');
  assertIncludes(content, 'func (t *TableClient) GroupBy(');
});

test('Go adapter supports PostgreSQL dialect', () => {
  const content = readGoSource();
  assertIncludes(content, 'DialectPostgres');
  assertIncludes(content, 'DialectMssql');
  assertIncludes(content, 'DetectDialect(');
});

test('Go adapter has dialect-aware quoting', () => {
  const content = readGoSource();
  assertIncludes(content, 'QuoteIdentifier(');
  assertIncludes(content, 'QuoteTable(');
  assertIncludes(content, 'stripWrapping(');
  assertIncludes(content, 'strings.ReplaceAll(raw, `"`, `""`)');
  assertIncludes(content, 'strings.ReplaceAll(raw, "]", "]]")');
});

test('Go providers are split by provider folder', () => {
  assertExists(path.join(goDir, 'base', 'base.go'));
  assertExists(path.join(goDir, 'base', 'metadata.go'));
  assertExists(path.join(goDir, 'mssql', 'mssql.go'));
  assertExists(path.join(goDir, 'postgres', 'postgres.go'));
  assertExists(path.join(goDir, 'table_client.go'));
  assertExists(path.join(goDir, 'go.mod'));
});

test('package exposes Go compile test script', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.strictEqual(pkg.scripts['test:go'], 'cd golang && go test ./...');
});

// ─── Google Sheets Adapter ────────────────────────────────────────────────────

console.log('\nGoogle Sheets Adapter:');

test('an5SheetsAdapter.ts exists', () => {
  assertExists(getTsFile(path.join('googlesheets', 'an5SheetsAdapter.ts')));
});

test('index.ts exists', () => {
  assertExists(getTsFile(path.join('googlesheets', 'index.ts')));
});

test('exports An5SheetsAdapter class and factory', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, 'export class An5SheetsAdapter');
  assertIncludes(content, 'export interface An5SheetsAdapterConfig');
  assertIncludes(content, 'export function createAn5SheetsAdapter');
});

test('An5SheetsAdapter has connect/disconnect', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, '$connect');
  assertIncludes(content, '$disconnect');
});

test('An5SheetsAdapter has table factory method', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, 'table<T = any>(modelName: string)');
});

test('An5SheetsAdapter has transaction support', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, '$transaction');
});

test('An5SheetsAdapter supports raw range access', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, 'readRange');
  assertIncludes(content, 'writeRange');
  assertIncludes(content, 'appendRange');
});

test('SheetsTableClient has full CRUD', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, 'export class SheetsTableClient');
  assertIncludes(content, 'async findMany');
  assertIncludes(content, 'async findFirst');
  assertIncludes(content, 'async findUnique');
  assertIncludes(content, 'async create(');
  assertIncludes(content, 'async createMany');
  assertIncludes(content, 'async update(');
  assertIncludes(content, 'async updateMany');
  assertIncludes(content, 'async delete(');
  assertIncludes(content, 'async deleteMany');
  assertIncludes(content, 'async upsert');
});

test('SheetsTableClient has aggregate, groupBy, vectorSearch', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, 'async aggregate');
  assertIncludes(content, 'async groupBy');
  assertIncludes(content, 'async vectorSearch');
});

test('matchWhere handles OR/AND/comparison operators', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, "key === 'OR'");
  assertIncludes(content, "key === 'AND'");
  assertIncludes(content, 'contains');
  assertIncludes(content, 'startsWith');
  assertIncludes(content, 'endsWith');
  assertIncludes(content, 'gte');
  assertIncludes(content, 'lte');
  assertIncludes(content, 'not');
  assertIncludes(content, '.in');
});

test('adapter supports service account JSON credentials', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, 'credentials');
  assertIncludes(content, 'client_email');
  assertIncludes(content, 'private_key');
});

test('adapter auto-creates sheet if missing', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, 'ensureSheetExists');
  assertIncludes(content, 'addSheet');
});

test('adapter escapes sheet names with special chars', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, "function esc");
  assertIncludes(content, "name.replace(/'/g");
});

test('adapter coerce values using field metadata (coerceCell)', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, 'function coerceCell');
  assertIncludes(content, 'fieldMeta');
});

test('adapter has retry/backoff logic', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, 'withRetry');
  assertIncludes(content, 'MAX_RETRIES');
  assertIncludes(content, 'BASE_DELAY');
});

test('adapter lists and deletes sheets', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, 'listSheets');
  assertIncludes(content, 'deleteSheet');
  assertIncludes(content, 'invalidateCache');
});

test('table client has clear and deleteAll', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, 'async clear');
  assertIncludes(content, 'async deleteAll');
});

test('table client uses getOrCreateHeaders (optimized create)', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, 'getOrCreateHeaders');
});

test('exec() parses SELECT and returns data', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, 'execSelect');
  assertIncludes(content, 'execInsert');
  assertIncludes(content, 'execUpdate');
  assertIncludes(content, 'execDelete');
  assertIncludes(content, 'execQuery');
});

test('exec() handles SELECT * FROM SheetName', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, 'SELECT');
  assertIncludes(content, 'FROM');
});

test('exec() handles INSERT INTO', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, 'INSERT');
  assertIncludes(content, 'VALUES');
});

test('exec() handles UPDATE ... SET ... WHERE', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, 'UPDATE');
  assertIncludes(content, 'SET');
});

test('exec() handles DELETE FROM ... WHERE', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, 'DELETE');
  assertIncludes(content, 'FROM');
});

test('$queryRaw and $queryRawUnsafe delegate parameterized raw SQL through prepareRawQueryInput', () => {
  const content = readGoogleSheetsSource();
  const baseSql = fs.readFileSync(getTsFile(path.join('base', 'sql.ts')), 'utf8');
  assertIncludes(content, '$queryRaw');
  assertIncludes(content, '$queryRawUnsafe');
  assertIncludes(content, 'prepareRawQueryInput');
  assertIncludes(baseSql, 'p_${i}');
});

test('$executeRaw returns affected row count', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, '$executeRaw');
  assertIncludes(content, 'as Promise<number>');
});

test('$executeRawUnsafe delegates to $executeRaw', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, '$executeRawUnsafe');
  assertIncludes(content, 'return this.$executeRaw');
});

test('substParams replaces @params in SQL', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, 'function substParams');
  assertIncludes(content, 'substituteNamedParameters');
});

test('matchRowSQL filters rows in-memory', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, 'function matchRowSQL');
  assertIncludes(content, 'AND');
});

test('extractColsAndVals parses INSERT cols/values', () => {
  const content = readGoogleSheetsSource();
  assertIncludes(content, 'function extractColsAndVals');
});

test('An5Adapter factory handles Google Sheets directly', () => {
  const content = fs.readFileSync(getTsFile('an5Adapter.ts'), 'utf8');
  assertIncludes(content, 'function createAn5Adapter');
  assertIncludes(content, 'createAdapter');
  assertIncludes(content, 'googlesheet');
  assertIncludes(content, 'An5SheetsAdapter');
  assertIncludes(content, 'An5Adapter');
});

test('package no longer exports unified subpath', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.strictEqual(pkg.exports['./unified'], undefined);
});

test('connection string parser handles accessToken and apiKey', () => {
  assertExists(getTsFile(path.join('googlesheets', 'parseConnectionString.ts')));
  const content = fs.readFileSync(getTsFile(path.join('googlesheets', 'parseConnectionString.ts')), 'utf8');
  assertIncludes(content, 'parseSheetsConnectionString');
  assertIncludes(content, 'accessToken');
  assertIncludes(content, 'apiKey');
});

test('browser entry exports Sheets adapter and metadata helpers', () => {
  const content = fs.readFileSync(getTsFile('browser.ts'), 'utf8');
  assertIncludes(content, 'An5SheetsAdapter');
  assertIncludes(content, 'createAn5SheetsAdapter');
  assertIncludes(content, 'setAdapterMetadata');
});

// ─── Package & Config ────────────────────────────────────────────────────────

console.log('\nPackage & Config:');

test('package.json is valid', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assertIncludes(pkg.name, '@an5/adapters');
  assertIncludes(pkg.description, 'adapters');
});

test('package manifest includes cross-language adapter sources and gates', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.strictEqual(pkg.exports['./python'], './python/an5_adapter.py');
  assert.strictEqual(pkg.exports['./dotnet'], './dotnet/An5Adapter.cs');
  assert.strictEqual(pkg.exports['./golang'], './golang/an5_adapter.go');
  assert.ok(pkg.files.includes('python/**/*.py'), 'python sources must be packaged');
  assert.ok(pkg.files.includes('dotnet/**/*'), 'dotnet sources must be packaged');
  assert.ok(pkg.files.includes('golang/**/*'), 'golang sources must be packaged');
  assert.strictEqual(pkg.scripts['test:python'], 'node scripts/python-tests.js');
  // The .NET gate has to build the sources *and* run them: a provider that
  // compiles but cannot query SQLite used to pass.
  assert.ok(
    pkg.scripts['test:dotnet'].includes('dotnet-compile-check.js') &&
      pkg.scripts['test:dotnet'].includes('dotnet-sqlite-smoke.js'),
    'test:dotnet must compile-check and smoke test the .NET adapter'
  );
  assert.strictEqual(pkg.scripts['test:go'], 'cd golang && go test ./...');
  assert.strictEqual(pkg.scripts['test:integration:live'], 'node test/live-db.integration.test.js && node test/query-relations.integration.test.js');
});

test('adapters do not depend on generated an5-client artifacts', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.strictEqual(pkg.dependencies?.['an5-client'], undefined);
  const source = [
    readSourceTree(path.join(__dirname, '..', 'typescript'), '.ts'),
    readSourceTree(path.join(__dirname, '..', 'python'), '.py'),
  ].join('\n');
  if (source.includes('an5-client') || source.includes('an5Client') || source.includes('an5Metadata')) {
    throw new Error('Adapter source must not import generated an5-client artifacts');
  }
});

test('pyproject.toml exists', () => {
  assertExists(path.join(__dirname, '..', 'pyproject.toml'));
});

test('README.md exists', () => {
  assertExists(path.join(__dirname, '..', 'README.md'));
});

test('Java vector providers preserve metadata and implement delete', () => {
  const qdrant = fs.readFileSync(path.join(__dirname, '..', 'java', 'src', 'main', 'java', 'an5', 'adapters', 'qdrant', 'QdrantVectorProvider.java'), 'utf8');
  const chroma = fs.readFileSync(path.join(__dirname, '..', 'java', 'src', 'main', 'java', 'an5', 'adapters', 'chroma', 'ChromaVectorProvider.java'), 'utf8');
  const pinecone = fs.readFileSync(path.join(__dirname, '..', 'java', 'src', 'main', 'java', 'an5', 'adapters', 'pinecone', 'PineconeVectorProvider.java'), 'utf8');
  const weaviate = fs.readFileSync(path.join(__dirname, '..', 'java', 'src', 'main', 'java', 'an5', 'adapters', 'weaviate', 'WeaviateVectorProvider.java'), 'utf8');
  const milvus = fs.readFileSync(path.join(__dirname, '..', 'java', 'src', 'main', 'java', 'an5', 'adapters', 'milvus', 'MilvusVectorProvider.java'), 'utf8');
  const wire = fs.readFileSync(path.join(__dirname, '..', 'java', 'src', 'main', 'java', 'an5', 'adapters', 'vector', 'WireProvider.java'), 'utf8');
  assertIncludes(wire, 'int delete(');
  assertIncludes(qdrant, '\\"payload\\"');
  assertIncludes(chroma, '\\"metadatas\\"');
  assertIncludes(chroma, '\\"distances\\",\\"metadatas\\"');
  assertIncludes(pinecone, '\\"metadata\\"');
  assertIncludes(weaviate, '\\"properties\\"');
  assertIncludes(milvus, 'r.metadata');
  for (const src of [qdrant, chroma, pinecone, weaviate, milvus]) {
    assertIncludes(src, 'public int delete(');
  }
});

test('Swift vector client implements health, upsert, search, delete and NBaseIds.resolve across providers', () => {
  const client = fs.readFileSync(path.join(__dirname, '..', 'swift', 'Sources', 'An5Adapters', 'Vector', 'HttpVectorStoreClient.swift'), 'utf8');
  const nbase = fs.readFileSync(path.join(__dirname, '..', 'swift', 'Sources', 'An5Adapters', 'Vector', 'NBase.swift'), 'utf8');
  const kind = fs.readFileSync(path.join(__dirname, '..', 'swift', 'Sources', 'An5Adapters', 'Vector', 'VectorProviderKind.swift'), 'utf8');
  assertIncludes(kind, 'VectorHttpTransport');
  assertIncludes(kind, 'public let metadata: [String: String]?');
  assertIncludes(nbase, 'public static func resolve(');
  for (const method of ['func health()', 'func upsert(', 'func search(', 'func delete(']) {
    assertIncludes(client, method);
  }
});

test('Kotlin VectorProviders exposes transport overload, nbaseResolve, record, and hardened offline vector checks', () => {
  const vecKt = fs.readFileSync(path.join(__dirname, '..', 'kotlin', 'src', 'main', 'kotlin', 'an5', 'adapters', 'VectorProviders.kt'), 'utf8');
  const smokeKt = fs.readFileSync(path.join(__dirname, '..', 'kotlin', 'src', 'test', 'kotlin', 'an5', 'adapters', 'An5Smoke.kt'), 'utf8');
  const gradleKts = fs.readFileSync(path.join(__dirname, '..', 'kotlin', 'build.gradle.kts'), 'utf8');
  assertIncludes(vecKt, 'transport: VectorStoreProvider.Transport');
  assertIncludes(vecKt, 'fun nbaseResolve(');
  assertIncludes(vecKt, 'fun record(');
  assertIncludes(smokeKt, 'vectorProvidersOffline()');
  assertIncludes(smokeKt, 'kotlin qdrant decoded collection');
  assertIncludes(smokeKt, 'kotlin milvus non-zero code health false');
  assertIncludes(smokeKt, 'kotlin weaviate graphql errors throw');
  assertIncludes(gradleKts, 'getFailOnNoDiscoveredTests');
});

test('Go vector clients enforce token fallback, Milvus metadata precedence, and nil-safe ids', () => {
  const vecGo = fs.readFileSync(path.join(__dirname, '..', 'golang', 'vector', 'vector.go'), 'utf8');
  const milvusGo = fs.readFileSync(path.join(__dirname, '..', 'golang', 'vector', 'milvus.go'), 'utf8');
  const weaviateGo = fs.readFileSync(path.join(__dirname, '..', 'golang', 'vector', 'weaviate.go'), 'utf8');
  const testGo = fs.readFileSync(path.join(__dirname, '..', 'golang', 'vector', 'vector_test.go'), 'utf8');
  assertIncludes(vecGo, 'func pickToken(');
  assertIncludes(vecGo, 'func sprintID(');
  assertIncludes(vecGo, 'url.PathUnescape(rawTail)');
  assertIncludes(milvusGo, 'mk == "id" || mk == "vector"');
  assertIncludes(milvusGo, 'func checkMilvusStatus(');
  assertIncludes(weaviateGo, 'weaviate graphql error:');
  assertIncludes(testGo, 'stubRecorder');
});

test('Rust vector providers encode path segments, escape Milvus filters, validate provider responses, and cover all six backends', () => {
  const modRs = fs.readFileSync(path.join(__dirname, '..', 'rust', 'src', 'vector', 'mod.rs'), 'utf8');
  const milvusRs = fs.readFileSync(path.join(__dirname, '..', 'rust', 'src', 'vector', 'milvus.rs'), 'utf8');
  const nbaseRs = fs.readFileSync(path.join(__dirname, '..', 'rust', 'src', 'vector', 'nbase.rs'), 'utf8');
  const weaviateRs = fs.readFileSync(path.join(__dirname, '..', 'rust', 'src', 'vector', 'weaviate.rs'), 'utf8');
  assertIncludes(modRs, 'url_encode_segment');
  assertIncludes(modRs, 'url_decode_component');
  assertIncludes(modRs, 'pinecone://idx.pinecone.io/ns1?apiKey=pk');
  assertIncludes(milvusRs, 'serde_json::to_string(id)');
  assertIncludes(milvusRs, 'check_milvus_status');
  assertIncludes(nbaseRs, 'nbase unhealthy status');
  assertIncludes(weaviateRs, 'weaviate graphql error');
});

test('Python vector providers preserve NBase apiKey, decode paths, protect Milvus id/vector, and escape delete filters', () => {
  const vecPy = fs.readFileSync(path.join(__dirname, '..', 'python', 'base', 'vector_providers.py'), 'utf8');
  const milvusPy = fs.readFileSync(path.join(__dirname, '..', 'python', 'milvus', 'vector.py'), 'utf8');
  const testPy = fs.readFileSync(path.join(__dirname, '..', 'test', 'python', 'vector_providers.py'), 'utf8');
  assertIncludes(vecPy, 'token=cfg.get("token") or cfg.get("apiKey")');
  assertIncludes(vecPy, 'urllib.parse.unquote(tail)');
  assertIncludes(milvusPy, '{**(v.get("metadata") or {}), "id": v["id"], "vector": v["vector"]}');
  assertIncludes(milvusPy, 'json.dumps(str(i))');
  assertIncludes(testPy, 'test_null_search_payloads_return_empty_lists');
});

test('.NET vector providers decode paths, filter blank query params, omit null Pinecone namespace, and harden Milvus/NBase handling', () => {
  const vecCs = fs.readFileSync(path.join(__dirname, '..', 'dotnet', 'Vector', 'VectorProviders.cs'), 'utf8');
  const pineconeCs = fs.readFileSync(path.join(__dirname, '..', 'dotnet', 'Pinecone', 'PineconeVectorProvider.cs'), 'utf8');
  const milvusCs = fs.readFileSync(path.join(__dirname, '..', 'dotnet', 'Milvus', 'MilvusVectorProvider.cs'), 'utf8');
  const nbaseCs = fs.readFileSync(path.join(__dirname, '..', 'dotnet', 'NBase', 'NBaseVectorProvider.cs'), 'utf8');
  assertIncludes(vecCs, 'Uri.UnescapeDataString(host[(slash + 1)..])');
  assertIncludes(vecCs, '!string.IsNullOrEmpty(value)');
  assertIncludes(pineconeCs, 'string.IsNullOrEmpty(Namespace)');
  assertIncludes(milvusCs, 'EnsureMilvusOk');
  assertIncludes(milvusCs, 'QuoteMilvusId');
  assertIncludes(nbaseCs, 'NBase unhealthy status');
});

test('Swift vector providers decode paths, filter blank query params, forward Milvus dbName, and validate provider errors', () => {
  const vecSwift = fs.readFileSync(path.join(__dirname, '..', 'swift', 'Sources', 'An5Adapters', 'Vector', 'HttpVectorStoreClient.swift'), 'utf8');
  const milvusSwift = fs.readFileSync(path.join(__dirname, '..', 'swift', 'Sources', 'An5Adapters', 'Vector', 'Milvus.swift'), 'utf8');
  const nbaseSwift = fs.readFileSync(path.join(__dirname, '..', 'swift', 'Sources', 'An5Adapters', 'Vector', 'NBase.swift'), 'utf8');
  const weaviateSwift = fs.readFileSync(path.join(__dirname, '..', 'swift', 'Sources', 'An5Adapters', 'Vector', 'Weaviate.swift'), 'utf8');
  assertIncludes(vecSwift, 'tail.removingPercentEncoding');
  assertIncludes(vecSwift, 'if !val.isEmpty');
  assertIncludes(milvusSwift, 'checkMilvusCode');
  assertIncludes(nbaseSwift, 'NBase unhealthy status');
  assertIncludes(weaviateSwift, 'Weaviate graphql error');
});

test('Java vector providers decode path segments, filter blank params, forward Milvus dbName, and validate provider responses', () => {
  const vecJava = fs.readFileSync(path.join(__dirname, '..', 'java', 'src', 'main', 'java', 'an5', 'adapters', 'vector', 'VectorStoreProvider.java'), 'utf8');
  const milvusJava = fs.readFileSync(path.join(__dirname, '..', 'java', 'src', 'main', 'java', 'an5', 'adapters', 'milvus', 'MilvusVectorProvider.java'), 'utf8');
  const nbaseJava = fs.readFileSync(path.join(__dirname, '..', 'java', 'src', 'main', 'java', 'an5', 'adapters', 'nbase', 'NBaseVectorProvider.java'), 'utf8');
  const weaviateJava = fs.readFileSync(path.join(__dirname, '..', 'java', 'src', 'main', 'java', 'an5', 'adapters', 'weaviate', 'WeaviateVectorProvider.java'), 'utf8');
  assertIncludes(vecJava, 'decPath(');
  assertIncludes(vecJava, 'checkMilvusCode(');
  assertIncludes(vecJava, 'checkNBaseHealth(');
  assertIncludes(vecJava, 'checkWeaviateResponse(');
  assertIncludes(milvusJava, 'client.dbName()');
  assertIncludes(nbaseJava, 'checkNBaseHealth(res)');
  assertIncludes(weaviateJava, 'checkWeaviateResponse(res)');
});

test('TypeScript vector providers decode paths, filter blank params, protect Milvus id/vector, and preserve NBase apiKey', () => {
  const httpTs = fs.readFileSync(getTsFile(path.join('vector', 'http.ts')), 'utf8');
  const milvusTs = fs.readFileSync(getTsFile(path.join('vector', 'milvus.ts')), 'utf8');
  const nbaseTs = fs.readFileSync(getTsFile(path.join('nbase', 'index.ts')), 'utf8');
  assertIncludes(httpTs, 'decodePathSegment');
  assertIncludes(httpTs, 'nonEmptyParam');
  assertIncludes(httpTs, 'parseVectorConnection');
  assertIncludes(milvusTs, 'JSON.stringify(String(id))');
  assertIncludes(nbaseTs, "nonEmptyNBaseParam(params, 'token', 'apiKey')");
});

// ─── Summary ─────────────────────────────────────────────────────────────────

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed > 0 ? 1 : 0);
