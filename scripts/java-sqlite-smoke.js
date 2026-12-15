#!/usr/bin/env node
/**
 * Run the Java adapter against a real SQLite database.
 *
 * A compile check cannot see whether the generated SQL is valid, so this builds the
 * adapter plus its tests and runs them on an in-memory SQLite through the Xerial JDBC
 * driver — the same driver a JVM consumer would use.
 *
 * The driver jar is downloaded once into a shared temp directory. When it cannot be
 * fetched the gate degrades to the structural check rather than failing the suite, the
 * way the Rust gate degrades when crates.io is unreachable.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const javaDir = path.join(root, 'java');
const libDir = process.env.AN5_JAVA_LIB_DIR || path.join(os.tmpdir(), 'an5-java-libs');
const liveOnly = process.argv.includes('--live-only');
const requireLive = process.env.REQUIRE_LIVE_DB === '1';
const hasLiveUrls = Boolean(process.env.POSTGRES_DATABASE_URL || process.env.MSSQL_DATABASE_URL);
const sqliteDriverUrl =
  'https://repo1.maven.org/maven2/org/xerial/sqlite-jdbc/3.46.1.3/sqlite-jdbc-3.46.1.3.jar';
const postgresDriverUrl =
  'https://repo1.maven.org/maven2/org/postgresql/postgresql/42.7.5/postgresql-42.7.5.jar';
const mssqlDriverUrl =
  'https://repo1.maven.org/maven2/com/microsoft/sqlserver/mssql-jdbc/12.8.1.jre11/mssql-jdbc-12.8.1.jre11.jar';

function sources(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return sources(full);
      return entry.name.endsWith('.java') ? [full] : [];
    });
}

function structuralCheck() {
  const files = [
    ['src/main/java/an5/adapters/An5Adapter.java', ['class An5Adapter', 'transaction(']],
    ['src/main/java/an5/adapters/An5TableClient.java', ['findMany(', 'vectorSearch(', 'groupBy(']],
    ['src/main/java/an5/adapters/base/Metadata.java', ['setAdapterMetadata']],
  ];
  for (const [relative, expected] of files) {
    const source = fs.readFileSync(path.join(javaDir, relative), 'utf8');
    for (const symbol of expected) {
      if (!source.includes(symbol)) {
        console.error(`java adapter ${relative} missing: ${symbol}`);
        process.exit(1);
      }
    }
  }
  console.log('java-sqlite-smoke: structural check passed');
}

function ensureJar(url, required) {
  const jarPath = path.join(libDir, path.basename(url));
  if (fs.existsSync(jarPath)) {
    return jarPath;
  }
  const tmpJar = `${jarPath}.tmp-${process.pid}`;
  try {
    console.log(`java-sqlite-smoke: fetching ${path.basename(jarPath)}`);
    execFileSync('curl', ['-fsSL', '--retry', '3', '--retry-all-errors', '-o', tmpJar, url], {
      stdio: 'inherit',
    });
    fs.renameSync(tmpJar, jarPath);
    return jarPath;
  } catch (err) {
    try {
      fs.rmSync(tmpJar, { force: true });
    } catch {}
    if (required) {
      throw err;
    }
    return null;
  }
}

let javac;
try {
  execFileSync('javac', ['-version'], { stdio: 'ignore' });
  javac = 'javac';
} catch {
  try {
    const home = process.env.JAVA_HOME;
    if (!home) throw new Error('JAVA_HOME not set');
    javac = path.join(home, 'bin', 'javac');
    execFileSync(javac, ['-version'], { stdio: 'ignore' });
  } catch {
    if (requireLive) {
      console.error('java-sqlite-smoke: JDK is required when REQUIRE_LIVE_DB=1');
      process.exit(1);
    }
    console.log('java-sqlite-smoke: no JDK installed, skipping');
    process.exit(0);
  }
}

const javaBin = javac.replace(/javac$/, 'java');
fs.mkdirSync(libDir, { recursive: true });
const classpathJars = [];

if (!liveOnly) {
  const sqliteJar = ensureJar(sqliteDriverUrl, false);
  if (!sqliteJar) {
    console.log('java-sqlite-smoke: sqlite-jdbc unavailable, structural check only');
    structuralCheck();
    process.exit(0);
  }
  classpathJars.push(sqliteJar);
}

if (liveOnly || hasLiveUrls || requireLive) {
  if (process.env.POSTGRES_DATABASE_URL || requireLive) {
    classpathJars.push(ensureJar(postgresDriverUrl, true));
  }
  if (process.env.MSSQL_DATABASE_URL || requireLive) {
    classpathJars.push(ensureJar(mssqlDriverUrl, true));
  }
}

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'an5-java-smoke-'));
const listFile = path.join(outDir, 'sources.txt');
try {
  const files = [...sources(path.join(javaDir, 'src', 'main', 'java')), ...sources(path.join(javaDir, 'src', 'test', 'java'))];
  fs.writeFileSync(listFile, files.join('\n'), 'utf8');
  execFileSync(javac, ['-d', outDir, `@${listFile}`], { stdio: 'inherit' });
  const cp = [outDir, ...classpathJars].join(path.delimiter);
  execFileSync(javaBin, ['-cp', cp, 'An5AdaptersSmoke', ...(liveOnly ? ['--live-only'] : [])], {
    stdio: 'inherit',
  });
  if (!liveOnly) {
    execFileSync(
      javaBin,
      ['-cp', cp, 'QuerySemantics', path.join(root, 'test', 'fixtures', 'query-semantics.json')],
      { stdio: 'inherit' }
    );
  }
  console.log('an5Adapters Java runtime smoke passed');
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}