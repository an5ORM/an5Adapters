import type { An5AdapterConfig, Dialect, QueryEngine, TransactionHandle, TransactionOptions } from '../base/types';
import { normalizeTransactionOptions, substituteNamedParameters } from '../base/sql';

// ─── MySQL Engine ──────────────────────────────────────────────────────────────────

let Mysql2: any = null;
try { Mysql2 = require('mysql2/promise'); } catch { }

const LOOPBACK_MYSQL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export interface MysqlPoolOptions {
  uri?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  charset?: string;
  ssl?: Record<string, unknown>;
  connectionLimit: number;
  connectTimeout: number;
  allowPublicKeyRetrieval?: boolean;
}

function isTruthyMysqlFlag(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

function splitMysqlHostAndPort(rawValue: string): { host: string; port?: number } {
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
    return { host: trimmed.replace(/^\[|\]$/g, '') };
  }
  const comma = trimmed.lastIndexOf(',');
  if (comma !== -1) {
    const maybePort = trimmed.slice(comma + 1).trim();
    if (/^\d+$/.test(maybePort)) {
      return {
        host: trimmed.slice(0, comma).trim(),
        port: parseInt(maybePort, 10),
      };
    }
  }
  const firstColon = trimmed.indexOf(':');
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon !== -1 && firstColon === lastColon) {
    const maybePort = trimmed.slice(lastColon + 1).trim();
    if (/^\d+$/.test(maybePort)) {
      return {
        host: trimmed.slice(0, lastColon).trim(),
        port: parseInt(maybePort, 10),
      };
    }
  }
  return { host: trimmed };
}

/**
 * Builds mysql2 pool options from URIs or ADO/ODBC semicolon strings, enabling
 * `allowPublicKeyRetrieval` on unencrypted loopback connections when no TLS or
 * public-key option is explicitly set (needed by mysql2 >= 3.27 against MySQL
 * 8+ `caching_sha2_password` servers on localhost).
 */
export function buildMysqlPoolOptions(adapterConfig: An5AdapterConfig): MysqlPoolOptions {
  const uri = (adapterConfig.connectionString ?? '').trim();
  const connectionLimit = adapterConfig.poolMax ?? 10;
  if (adapterConfig.poolMin !== undefined) {
    if (typeof adapterConfig.poolMin !== 'number' || !Number.isInteger(adapterConfig.poolMin) || adapterConfig.poolMin < 0) {
      throw new Error('poolMin must be a non-negative integer');
    }
    if (connectionLimit > 0 && adapterConfig.poolMin > connectionLimit) {
      throw new Error('poolMax must be >= poolMin when pooling is enabled');
    }
  }
  const connectTimeout = adapterConfig.connectionTimeout ?? 15000;

  if (!uri || /^(?:mysql2?|mariadb):\/\//i.test(uri) || !uri.includes('=')) {
    const poolOptions: MysqlPoolOptions = {
      uri,
      connectionLimit,
      connectTimeout,
    };
    try {
      const parsed = new URL(uri);
      const host = parsed.hostname.toLowerCase();
      let hasExplicitSecuritySetting = false;
      parsed.searchParams.forEach((_, key) => {
        const lower = key.toLowerCase();
        if (lower === 'allowpublickeyretrieval' || lower === 'ssl' || lower === 'serverpublickey') {
          hasExplicitSecuritySetting = true;
        }
      });
      if (LOOPBACK_MYSQL_HOSTS.has(host) && !hasExplicitSecuritySetting) {
        poolOptions.allowPublicKeyRetrieval = true;
      }
    } catch {
      // Non-URL strings are passed through to mysql2 unchanged.
    }
    return poolOptions;
  }

  // ADO/keyword-value format (Server=localhost;Port=3306;Database=app;Uid=root;Pwd=secret;...)
  const poolOptions: MysqlPoolOptions = {
    connectionLimit,
    connectTimeout,
  };
  let hasExplicitSecuritySetting = false;
  for (const rawPart of uri.split(';')) {
    const part = rawPart.trim();
    if (!part) continue;
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim().toLowerCase().replace(/[\s_-]+/g, '');
    const value = part.slice(eqIdx + 1).trim();
    if (!value && key !== 'password' && key !== 'pwd') continue;

    if (key === 'host' || key === 'server' || key === 'datasource' || key === 'address') {
      const parsed = splitMysqlHostAndPort(value);
      if (parsed.host) poolOptions.host = parsed.host;
      if (parsed.port !== undefined && parsed.port > 0) poolOptions.port = parsed.port;
    } else if (key === 'port') {
      const port = parseInt(value, 10);
      if (!Number.isNaN(port) && port > 0) poolOptions.port = port;
    } else if (key === 'database' || key === 'initialcatalog') {
      poolOptions.database = value;
    } else if (key === 'user' || key === 'uid' || key === 'userid' || key === 'username') {
      poolOptions.user = value;
    } else if (key === 'password' || key === 'pwd') {
      poolOptions.password = value;
    } else if (key === 'charset') {
      poolOptions.charset = value;
    } else if (key === 'allowpublickeyretrieval') {
      hasExplicitSecuritySetting = true;
      poolOptions.allowPublicKeyRetrieval = isTruthyMysqlFlag(value);
    } else if (key === 'sslmode') {
      hasExplicitSecuritySetting = true;
      const mode = value.toLowerCase().replace(/[\s_-]+/g, '');
      if (mode !== 'none' && mode !== 'disabled' && mode !== 'disable') {
        poolOptions.ssl = mode === 'verifyca' || mode === 'verifyidentity' || mode === 'verifyfull'
          ? { rejectUnauthorized: true }
          : { rejectUnauthorized: false };
      }
    } else if (key === 'serverpublickey') {
      hasExplicitSecuritySetting = true;
    } else if (key === 'connectiontimeout' || key === 'connecttimeout') {
      const seconds = parseInt(value, 10);
      if (!Number.isNaN(seconds) && seconds >= 0) {
        poolOptions.connectTimeout = seconds * 1000;
      }
    }
  }

  const normalizedHost = (poolOptions.host ?? 'localhost').toLowerCase();
  if (!hasExplicitSecuritySetting && LOOPBACK_MYSQL_HOSTS.has(normalizedHost)) {
    poolOptions.allowPublicKeyRetrieval = true;
  }
  return poolOptions;
}

/** Convert `@name` placeholders to MySQL `?` while ignoring literals, comments, identifiers, and `@var`/`@@var`. */
export function transformMysqlParams(query: string, params?: Record<string, any>): { text: string; values: any[] } {
  if (!params || Object.keys(params).length === 0) return { text: query, values: [] };
  const values: any[] = [];
  const text = substituteNamedParameters(
    query,
    (name) => {
      if (!Object.prototype.hasOwnProperty.call(params, name)) return `@${name}`;
      values.push(params[name] ?? null);
      return '?';
    },
    { allowBackslashEscape: true },
  );
  return { text, values };
}

export class MysqlEngine implements QueryEngine {
  dialect: Dialect = 'mysql';
  private pool: any = null;
  private readonly poolConfig: MysqlPoolOptions;
  private readonly onPoolError?: ((err: Error) => void) | undefined;

  constructor(adapterConfig: An5AdapterConfig) {
    if (!Mysql2) throw new Error('mysql2 package is required for MySQL support. Run: npm install mysql2');
    this.poolConfig = buildMysqlPoolOptions(adapterConfig);
    this.onPoolError = adapterConfig.onPoolError;
  }

  private getPool(): any {
    if (!this.pool) {
      if (!Mysql2) throw new Error('mysql2 package is required for MySQL support. Run: npm install mysql2');
      const pool = Mysql2.createPool(this.poolConfig);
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
    const { text, values } = transformMysqlParams(query, params);
    const [rows] = await this.getPool().query(text, values);
    return rows as T[];
  }

  async executeRaw(query: string, params?: Record<string, any>): Promise<number> {
    const { text, values } = transformMysqlParams(query, params);
    const [result] = await this.getPool().query(text, values);
    return (result as any).affectedRows ?? 0;
  }

  async connect(): Promise<void> {
    const conn = await this.getPool().getConnection();
    conn.release();
  }

  async disconnect(): Promise<void> {
    const pool = this.pool;
    if (!pool) return;
    this.pool = null;
    await pool.end();
  }

  async beginTransaction(options?: TransactionOptions): Promise<TransactionHandle> {
    const normalized = normalizeTransactionOptions(options, 'mysql');
    const conn = await this.getPool().getConnection();
    let released = false;
    const release = (broken = false) => {
      if (released) return;
      released = true;
      if (broken && typeof conn.destroy === 'function') {
        conn.destroy();
      } else {
        conn.release();
      }
    };

    try {
      // SET TRANSACTION ISOLATION LEVEL applies only to the immediately following
      // transaction when issued before BEGIN / START TRANSACTION.
      if (normalized.isolationSql) {
        await conn.query(`SET TRANSACTION ISOLATION LEVEL ${normalized.isolationSql}`);
      }
      await conn.beginTransaction();
    } catch (err) {
      release(true);
      throw err;
    }

    const querySpec = (text: string) =>
      normalized.timeoutMs !== undefined ? { sql: text, timeout: normalized.timeoutMs } : text;

    return {
      exec: async <T>(q: string, p?: Record<string, any>) => {
        const { text, values } = transformMysqlParams(q, p);
        const [rows] = await conn.query(querySpec(text), values);
        return rows as T[];
      },
      executeRaw: async (q: string, p?: Record<string, any>) => {
        const { text, values } = transformMysqlParams(q, p);
        const [result] = await conn.query(querySpec(text), values);
        return (result as any).affectedRows ?? 0;
      },
      commit: async () => {
        try {
          await conn.commit();
        } finally {
          release(false);
        }
      },
      rollback: async () => {
        let broken = false;
        try {
          await conn.rollback();
        } catch (err) {
          broken = true;
          throw err;
        } finally {
          release(broken);
        }
      },
    };
  }
}
