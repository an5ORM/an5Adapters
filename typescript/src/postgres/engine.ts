import type { An5AdapterConfig, Dialect, QueryEngine, TransactionHandle } from '../base/types';
import { substituteNamedParameters } from '../base/sql';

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

/**
 * Builds a `pg.Pool` configuration from either a URI (`postgres://` /
 * `postgresql://`), libpq keyword string, or an ADO/ODBC semicolon string
 * (`Host=...;Port=5432;Database=...;Username=...;Password=...;SSL Mode=...`).
 */
export function buildPostgresPoolConfig(adapterConfig: An5AdapterConfig): PostgresPoolOptions {
  const raw = (adapterConfig.connectionString ?? '').trim();
  const max = adapterConfig.poolMax ?? 10;
  if (!raw || /^postgres(?:ql)?:\/\//i.test(raw) || !raw.includes(';')) {
    const uriOpts: PostgresPoolOptions = { connectionString: raw, max };
    if (adapterConfig.connectionTimeout !== undefined) {
      uriOpts.connectionTimeoutMillis = adapterConfig.connectionTimeout;
    }
    return uriOpts;
  }

  const opts: PostgresPoolOptions = { max };
  if (adapterConfig.connectionTimeout !== undefined) {
    opts.connectionTimeoutMillis = adapterConfig.connectionTimeout;
  }

  for (const rawPart of raw.split(';')) {
    const part = rawPart.trim();
    if (!part) continue;
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim().toLowerCase().replace(/[\s_-]+/g, '');
    const value = part.slice(eqIdx + 1).trim();
    if (!value) continue;

    if (key === 'host' || key === 'server' || key === 'datasource') {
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

  constructor(adapterConfig: An5AdapterConfig) {
    if (!PgPool) throw new Error('pg package is required for PostgreSQL support. Run: npm install pg');
    this.pool = new PgPool(buildPostgresPoolConfig(adapterConfig));
  }

  async exec<T = any>(query: string, params?: Record<string, any>): Promise<T[]> {
    const { text, values } = transformPostgresParams(query, params);
    const result = await this.pool.query(text, values);
    return result.rows as T[];
  }

  async executeRaw(query: string, params?: Record<string, any>): Promise<number> {
    const { text, values } = transformPostgresParams(query, params);
    const result = await this.pool.query(text, values);
    return result.rowCount ?? 0;
  }

  async connect(): Promise<void> {
    const client = await this.pool.connect();
    client.release();
  }

  async disconnect(): Promise<void> { await this.pool.end(); }

  async beginTransaction(): Promise<TransactionHandle> {
    const client = await this.pool.connect();
    let released = false;
    const release = (err?: unknown) => {
      if (released) return;
      released = true;
      client.release(err);
    };

    try {
      await client.query('BEGIN');
    } catch (err) {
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
