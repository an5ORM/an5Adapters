import type { An5AdapterConfig, Dialect, QueryEngine, TransactionHandle, TransactionOptions } from '../base/types';
import { normalizeTransactionOptions, substituteNamedParameters } from '../base/sql';

// ─── PostgreSQL Engine ─────────────────────────────────────────────────────────────

let PgPool: any = null;
try { PgPool = require('pg').Pool; } catch { }

/** Convert `@name` placeholders to PostgreSQL `$N` while ignoring literals, comments, and `@@` tokens. */
export function transformPostgresParams(query: string, params?: Record<string, any>): { text: string; values: any[] } {
  if (!params || Object.keys(params).length === 0) return { text: query, values: [] };
  const values: any[] = [];
  const seen = new Map<string, number>();
  const text = substituteNamedParameters(query, (name) => {
    if (!Object.prototype.hasOwnProperty.call(params, name)) return `@${name}`;
    const existingIdx = seen.get(name);
    if (existingIdx !== undefined) return `$${existingIdx}`;
    const idx = values.length + 1;
    seen.set(name, idx);
    values.push(params[name] ?? null);
    return `$${idx}`;
  });
  return { text, values };
}

export interface PostgresPoolOptions {
  connectionString?: string;
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
  ssl?: boolean | { rejectUnauthorized: boolean };
  connectionTimeoutMillis?: number;
  min?: number;
  max: number;
}

function splitHostAndPort(rawValue: string): { host: string; port?: number } {
  const trimmed = rawValue.trim();
  if (!trimmed) return { host: '' };
  if (trimmed.startsWith('[')) {
    const match = trimmed.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (match) {
      return {
        host: match[1] ?? '',
        ...(match[2] ? { port: parseInt(match[2], 10) } : {}),
      };
    }
  }
  const sep = Math.max(trimmed.lastIndexOf(','), trimmed.lastIndexOf(':'));
  if (sep !== -1 && (trimmed[sep] === ',' || trimmed.indexOf(':') === trimmed.lastIndexOf(':'))) {
    const maybePort = trimmed.slice(sep + 1).trim();
    if (/^\d+$/.test(maybePort)) {
      return {
        host: trimmed.slice(0, sep).trim(),
        port: parseInt(maybePort, 10),
      };
    }
  }
  return { host: trimmed };
}

function unquoteKeywordValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const q = trimmed[0];
    if ((q === '\'' || q === '"') && trimmed[trimmed.length - 1] === q) {
      let inner = trimmed.slice(1, -1);
      inner = inner.replace(/\\(.)/g, '$1');
      if (q === '\'') inner = inner.replace(/''/g, '\'');
      else inner = inner.replace(/""/g, '"');
      return inner;
    }
  }
  return trimmed;
}

function hasUnquotedSemicolon(raw: string): boolean {
  let quoteChar: string | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quoteChar) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quoteChar) quoteChar = null;
      continue;
    }
    if (ch === '\'' || ch === '"') { quoteChar = ch; continue; }
    if (ch === ';') return true;
  }
  return false;
}

function splitSemicolonEntries(raw: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quoteChar: string | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quoteChar) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quoteChar) quoteChar = null;
      continue;
    }
    if (ch === '\'' || ch === '"') { quoteChar = ch; continue; }
    if (ch === ';') {
      parts.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(raw.slice(start));
  return parts;
}

/**
 * Parses either semicolon-delimited ADO/ODBC strings or whitespace-delimited
 * libpq keyword=value strings (`host=... port=5432 dbname=...`), honoring quoted values.
 */
function parsePostgresKeywordPairs(raw: string): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  if (hasUnquotedSemicolon(raw)) {
    for (const rawPart of splitSemicolonEntries(raw)) {
      const part = rawPart.trim();
      if (!part) continue;
      const eqIdx = part.indexOf('=');
      if (eqIdx === -1) continue;
      const key = part.slice(0, eqIdx).trim();
      const value = unquoteKeywordValue(part.slice(eqIdx + 1));
      if (key && value) pairs.push([key, value]);
    }
    return pairs;
  }

  let i = 0;
  const n = raw.length;
  while (i < n) {
    while (i < n && /\s/.test(raw[i]!)) i += 1;
    if (i >= n) break;
    const eqIdx = raw.indexOf('=', i);
    if (eqIdx === -1) break;
    const key = raw.slice(i, eqIdx).trim();
    i = eqIdx + 1;
    if (i >= n) break;

    let value = '';
    const first = raw[i]!;
    if (first === '\'' || first === '"') {
      const quoteChar = first;
      i += 1;
      let buf = '';
      while (i < n) {
        const ch = raw[i]!;
        if (ch === '\\' && i + 1 < n) {
          buf += raw[i + 1]!;
          i += 2;
          continue;
        }
        if (ch === quoteChar) {
          if (i + 1 < n && raw[i + 1] === quoteChar) {
            buf += quoteChar;
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        buf += ch;
        i += 1;
      }
      value = buf;
    } else {
      const start = i;
      while (i < n && !/\s/.test(raw[i]!)) i += 1;
      value = raw.slice(start, i);
    }
    if (key && value) pairs.push([key, value]);
  }
  return pairs;
}

/**
 * Builds a `pg.Pool` configuration from either a URI (`postgres://` /
 * `postgresql://`), libpq keyword string, or an ADO/ODBC semicolon string
 * (`Host=...;Port=5432;Database=...;Username=...;Password=...;SSL Mode=...`).
 */
export function buildPostgresPoolConfig(adapterConfig: An5AdapterConfig): PostgresPoolOptions {
  const raw = (adapterConfig.connectionString ?? '').trim();
  const max = adapterConfig.poolMax ?? 10;
  let min: number | undefined;
  if (adapterConfig.poolMin !== undefined) {
    if (typeof adapterConfig.poolMin !== 'number' || !Number.isInteger(adapterConfig.poolMin) || adapterConfig.poolMin < 0) {
      throw new Error('poolMin must be a non-negative integer');
    }
    if (max > 0 && adapterConfig.poolMin > max) {
      throw new Error('poolMax must be >= poolMin when pooling is enabled');
    }
    min = adapterConfig.poolMin;
  }
  if (!raw || /^postgres(?:ql)?:\/\//i.test(raw) || !raw.includes('=')) {
    const uriOpts: PostgresPoolOptions = { connectionString: raw, max };
    if (min !== undefined) uriOpts.min = min;
    if (adapterConfig.connectionTimeout !== undefined) {
      uriOpts.connectionTimeoutMillis = adapterConfig.connectionTimeout;
    }
    return uriOpts;
  }

  const opts: PostgresPoolOptions = { max };
  if (min !== undefined) opts.min = min;
  if (adapterConfig.connectionTimeout !== undefined) {
    opts.connectionTimeoutMillis = adapterConfig.connectionTimeout;
  }

  for (const [rawKey, value] of parsePostgresKeywordPairs(raw)) {
    const key = rawKey.toLowerCase().replace(/[\s_-]+/g, '');
    if (key === 'host' || key === 'server' || key === 'datasource' || key === 'hostaddr') {
      const parsed = splitHostAndPort(value);
      if (parsed.host) opts.host = parsed.host;
      if (parsed.port !== undefined) opts.port = parsed.port;
    } else if (key === 'port') {
      const port = parseInt(value, 10);
      if (!Number.isNaN(port) && port > 0) opts.port = port;
    } else if (key === 'database' || key === 'initialcatalog' || key === 'dbname') {
      opts.database = value;
    } else if (key === 'user' || key === 'uid' || key === 'userid' || key === 'username') {
      opts.user = value;
    } else if (key === 'password' || key === 'pwd') {
      opts.password = value;
    } else if (key === 'sslmode') {
      const mode = value.toLowerCase().replace(/[\s_-]+/g, '');
      if (mode === 'disable') {
        opts.ssl = false;
      } else if (mode === 'verifyca' || mode === 'verifyfull') {
        opts.ssl = { rejectUnauthorized: true };
      } else if (mode === 'require' || mode === 'prefer' || mode === 'allow') {
        opts.ssl = { rejectUnauthorized: false };
      }
    } else if (key === 'connectiontimeout' || key === 'connecttimeout' || key === 'timeout') {
      const seconds = parseInt(value, 10);
      if (!Number.isNaN(seconds) && seconds >= 0) {
        opts.connectionTimeoutMillis = seconds * 1000;
      }
    }
  }
  return opts;
}

export class PostgresEngine implements QueryEngine {
  dialect: Dialect = 'postgres';
  private pool: any = null;
  private readonly poolConfig: PostgresPoolOptions;
  private readonly onPoolError?: ((err: Error) => void) | undefined;

  constructor(adapterConfig: An5AdapterConfig) {
    if (!PgPool) throw new Error('pg package is required for PostgreSQL support. Run: npm install pg');
    this.poolConfig = buildPostgresPoolConfig(adapterConfig);
    this.onPoolError = adapterConfig.onPoolError;
  }

  private getPool(): any {
    if (!this.pool) {
      if (!PgPool) throw new Error('pg package is required for PostgreSQL support. Run: npm install pg');
      const pool = new PgPool(this.poolConfig);
      if (typeof pool.on === 'function') {
        pool.on('error', (err: unknown) => {
          const normalized = err instanceof Error ? err : new Error(String(err));
          this.onPoolError?.(normalized);
        });
      }
      this.pool = pool;
    }
    return this.pool;
  }

  async exec<T = any>(query: string, params?: Record<string, any>): Promise<T[]> {
    const { text, values } = transformPostgresParams(query, params);
    const result = await this.getPool().query(text, values);
    return result.rows as T[];
  }

  async executeRaw(query: string, params?: Record<string, any>): Promise<number> {
    const { text, values } = transformPostgresParams(query, params);
    const result = await this.getPool().query(text, values);
    return result.rowCount ?? 0;
  }

  async connect(): Promise<void> {
    const client = await this.getPool().connect();
    client.release();
  }

  async disconnect(): Promise<void> {
    const pool = this.pool;
    if (!pool) return;
    this.pool = null;
    await pool.end();
  }

  async beginTransaction(options?: TransactionOptions): Promise<TransactionHandle> {
    const normalized = normalizeTransactionOptions(options, 'postgres');
    const client = await this.getPool().connect();
    let released = false;
    const release = (err?: unknown) => {
      if (released) return;
      released = true;
      client.release(err);
    };

    try {
      await client.query('BEGIN');
      if (normalized.isolationSql) {
        await client.query(`SET TRANSACTION ISOLATION LEVEL ${normalized.isolationSql}`);
      }
      if (normalized.timeoutMs !== undefined) {
        await client.query(`SET LOCAL statement_timeout = ${normalized.timeoutMs}`);
      }
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Best-effort rollback if setup fails after BEGIN.
      }
      release(err);
      throw err;
    }

    return {
      exec: async <T>(q: string, p?: Record<string, any>) => {
        const { text, values } = transformPostgresParams(q, p);
        const r = await client.query(text, values);
        return (r.rows || []) as T[];
      },
      executeRaw: async (q: string, p?: Record<string, any>) => {
        const { text, values } = transformPostgresParams(q, p);
        const r = await client.query(text, values);
        return r.rowCount ?? 0;
      },
      commit: async () => {
        try {
          await client.query('COMMIT');
        } finally {
          release();
        }
      },
      rollback: async () => {
        let rollbackErr: unknown;
        try {
          await client.query('ROLLBACK');
        } catch (err) {
          rollbackErr = err;
          throw err;
        } finally {
          release(rollbackErr);
        }
      },
    };
  }
}
