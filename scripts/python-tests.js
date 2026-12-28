const { spawnSync, execFileSync } = require('node:child_process');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const liveOnly = process.argv.includes('--live-only');
const python = ['python3', 'python'].find(command => spawnSync(command, ['--version'], { stdio: 'ignore' }).status === 0);
if (!python) throw new Error('Python 3 is required for runtime tests');
const suites = liveOnly
  ? [['test/python/live_db.py']]
  : [
      ['-m', 'compileall', '-q', 'python'],
      ['test/python/metadata_contract.py'],
      ['test/python/tx_safety.py'],
      ['test/python/postgres_dsn.py'],
      ['test/python/mysql_mssql_dsn.py'],
      ['test/python/query_semantics.py'],
      ['test/python/sqlite_smoke.py'],
      ['test/python/sqlite_vector.py'],
      ['test/python/vector_providers.py'],
      ...(process.env.POSTGRES_DATABASE_URL || process.env.MYSQL_DATABASE_URL || process.env.REQUIRE_LIVE_DB === '1'
        ? [['test/python/live_db.py']]
        : []),
    ];
for (const args of suites) {
  execFileSync(python, args, { cwd: root, stdio: 'inherit' });
}
