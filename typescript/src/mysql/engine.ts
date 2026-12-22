import type { An5AdapterConfig, Dialect, QueryEngine, TransactionHandle } from '../base/types';
import { substituteNamedParameters } from '../base/sql';

// ─── MySQL Engine ──────────────────────────────────────────────────────────────────

let Mysql2: any = null;
try { Mysql2 = require('mysql2/promise'); } catch { }

const LOOPBACK_MYSQL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export interface MysqlPoolOptions {
  uri: string;
  connectionLimit: number;
  connectTimeout: number;
  allowPublicKeyRetrieval?: boolean;
}

/**
 * Builds mysql2 pool options, enabling `allowPublicKeyRetrieval` on unencrypted
 * loopback URLs when no TLS or public-key option is explicitly set (needed by
 * mysql2 >= 3.27 against MySQL 8+ `caching_sha2_password` servers on localhost).
 */
export function buildMysqlPoolOptions(adapterConfig: An5AdapterConfig): MysqlPoolOptions {
  const uri = adapterConfig.connectionString ?? '';
  const poolOptions: MysqlPoolOptions = {
    uri,
    connectionLimit: adapterConfig.poolMax ?? 10,
    connectTimeout: adapterConfig.connectionTimeout ?? 15000,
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

  constructor(adapterConfig: An5AdapterConfig) {
    if (!Mysql2) throw new Error('mysql2 package is required for MySQL support. Run: npm install mysql2');
    this.pool = Mysql2.createPool(buildMysqlPoolOptions(adapterConfig));
  }

  async exec<T = any>(query: string, params?: Record<string, any>): Promise<T[]> {
    const { text, values } = transformMysqlParams(query, params);
    const [rows] = await this.pool.query(text, values);
    return rows as T[];
  }

  async executeRaw(query: string, params?: Record<string, any>): Promise<number> {
    const { text, values } = transformMysqlParams(query, params);
    const [result] = await this.pool.query(text, values);
    return (result as any).affectedRows ?? 0;
  }

  async connect(): Promise<void> {
    const conn = await this.pool.getConnection();
    conn.release();
  }

  async disconnect(): Promise<void> { await this.pool.end(); }

  async beginTransaction(): Promise<TransactionHandle> {
    const conn = await this.pool.getConnection();
    await conn.beginTransaction();

    return {
      exec: async <T>(q: string, p?: Record<string, any>) => {
        const { text, values } = transformMysqlParams(q, p);
        const [rows] = await conn.query(text, values);
        return rows as T[];
      },
      executeRaw: async (q: string, p?: Record<string, any>) => {
        const { text, values } = transformMysqlParams(q, p);
        const [result] = await conn.query(text, values);
        return (result as any).affectedRows ?? 0;
      },
      commit: async () => { await conn.commit(); conn.release(); },
      rollback: async () => { await conn.rollback(); conn.release(); },
    };
  }
}
