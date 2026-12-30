import sql from 'mssql';
import type { An5AdapterConfig, Dialect, QueryEngine, TransactionHandle, TransactionIsolationLevel, TransactionOptions } from '../base/types';
import { normalizeTransactionOptions } from '../base/sql';

// ─── MSSQL Connection Config ───────────────────────────────────────────────────────

function decodeComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isTruthyFlag(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

function parseHostPort(rawHost: string, defaultPort = 1433): { server: string; port?: number } {
  const trimmed = rawHost.trim();
  const commaIdx = trimmed.lastIndexOf(',');
  if (commaIdx !== -1) {
    return {
      server: trimmed.slice(0, commaIdx).trim(),
      port: parseInt(trimmed.slice(commaIdx + 1), 10) || defaultPort,
    };
  }
  if (trimmed.startsWith('[')) {
    const match = trimmed.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (match) {
      return {
        server: match[1] ?? '',
        ...(match[2] ? { port: parseInt(match[2], 10) || defaultPort } : {}),
      };
    }
  }
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx !== -1 && trimmed.indexOf(':') === colonIdx) {
    const maybePort = trimmed.slice(colonIdx + 1).trim();
    if (/^\d+$/.test(maybePort)) {
      return {
        server: trimmed.slice(0, colonIdx).trim(),
        port: parseInt(maybePort, 10) || defaultPort,
      };
    }
  }
  return { server: trimmed };
}

function applyMssqlOption(config: any, rawKey: string, value: string): void {
  const key = rawKey.trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (key === 'database' || key === 'initialcatalog' || key === 'databasename') {
    config.database = value;
  } else if (key === 'user' || key === 'uid' || key === 'userid') {
    config.user = value;
  } else if (key === 'password' || key === 'pwd') {
    config.password = value;
  } else if (key === 'server' || key === 'datasource') {
    const parsedHost = parseHostPort(value, config.port || 1433);
    config.server = parsedHost.server;
    if (parsedHost.port !== undefined) config.port = parsedHost.port;
  } else if (key === 'port') {
    const parsedPort = parseInt(value, 10);
    if (!Number.isNaN(parsedPort) && parsedPort > 0) config.port = parsedPort;
  } else if (key === 'encrypt') {
    config.options.encrypt = isTruthyFlag(value);
  } else if (key === 'trustservercertificate') {
    config.options.trustServerCertificate = isTruthyFlag(value);
  } else if (key === 'connectiontimeout' || key === 'connecttimeout') {
    const seconds = parseInt(value, 10);
    if (!Number.isNaN(seconds) && seconds >= 0) config.connectionTimeout = seconds * 1000;
  }
}

export function parseMssqlConnectionString(url: string): sql.config {
  const trimmedUrl = (url || '').trim();
  const hasUriScheme = /^(?:sqlserver|mssql):\/\//i.test(trimmedUrl);
  // Strip scheme prefix
  const cleanUrl = trimmedUrl.replace(/^(?:sqlserver|mssql):\/\//i, '');

  const parts = cleanUrl.split(';');
  const firstPart = (parts[0] ?? '').trim();

  const config: any = {
    server: '',
    port: 1433,
    options: { encrypt: true, trustServerCertificate: true },
    pool: { max: 10, min: 0, idleTimeoutMillis: 30000 },
    requestTimeout: 60000,
    connectionTimeout: 15000,
  };

  let kvStart = 1;
  if (!hasUriScheme && firstPart.includes('=')) {
    // ADO/ODBC keyword connection string without scheme: Server=host,1433;Database=app;...
    kvStart = 0;
  } else if (
    hasUriScheme &&
    (firstPart.includes('@') || firstPart.includes('/') || firstPart.includes('?') || firstPart.startsWith('['))
  ) {
    // RFC URI style: sqlserver://user:pass@host:port/db?encrypt=false (or mssql://...)
    let parsedRfc = false;
    try {
      const parsed = new URL(`http://${firstPart}`);
      const parsedHost = parseHostPort(parsed.hostname);
      config.server = parsedHost.server;
      if (parsed.port) config.port = parseInt(parsed.port, 10) || 1433;
      else if (parsedHost.port !== undefined) config.port = parsedHost.port;
      if (parsed.username) config.user = decodeComponentSafe(parsed.username);
      if (parsed.password) config.password = decodeComponentSafe(parsed.password);
      const dbFromPath = parsed.pathname.replace(/^\/+/, '');
      if (dbFromPath) config.database = decodeComponentSafe(dbFromPath);
      for (const [k, v] of parsed.searchParams.entries()) {
        applyMssqlOption(config, k, v);
      }
      parsedRfc = true;
    } catch {
      // Fallback for user:pass@host,port style where commas in authority fail WHATWG URL parsing
      const atIdx = firstPart.lastIndexOf('@');
      if (atIdx !== -1) {
        const creds = firstPart.slice(0, atIdx);
        const hostSection = firstPart.slice(atIdx + 1);
        const colonIdx = creds.indexOf(':');
        if (colonIdx !== -1) {
          config.user = decodeComponentSafe(creds.slice(0, colonIdx));
          config.password = decodeComponentSafe(creds.slice(colonIdx + 1));
        } else if (creds) {
          config.user = decodeComponentSafe(creds);
        }
        const hostOnly = hostSection.split(/[/?]/)[0] ?? '';
        const parsedHost = parseHostPort(hostOnly);
        config.server = parsedHost.server;
        if (parsedHost.port !== undefined) config.port = parsedHost.port;
        parsedRfc = true;
      }
    }
    if (!parsedRfc) {
      const parsedHost = parseHostPort(firstPart);
      config.server = parsedHost.server;
      if (parsedHost.port !== undefined) config.port = parsedHost.port;
    }
  } else {
    // host:port or host,port (SQL Server native style)
    const parsedHost = parseHostPort(firstPart);
    config.server = parsedHost.server;
    if (parsedHost.port !== undefined) config.port = parsedHost.port;
  }

  for (let i = kvStart; i < parts.length; i++) {
    const rawPart = parts[i];
    if (rawPart === undefined) continue;
    const part = rawPart.trim();
    if (!part) continue;
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx);
    const value = decodeComponentSafe(part.slice(eqIdx + 1).trim());
    applyMssqlOption(config, key, value);
  }
  return config;
}

// ─── MSSQL Engine ──────────────────────────────────────────────────────────────────

export class MssqlEngine implements QueryEngine {
  dialect: Dialect = 'mssql';
  private pool: Promise<sql.ConnectionPool> | null = null;
  private config: sql.config;
  private readonly onPoolError?: ((err: Error) => void) | undefined;

  constructor(adapterConfig: An5AdapterConfig) {
    this.config = parseMssqlConnectionString(adapterConfig.connectionString ?? '');
    if (adapterConfig.poolMax) this.config.pool = { ...this.config.pool, max: adapterConfig.poolMax };
    if (adapterConfig.requestTimeout) this.config.requestTimeout = adapterConfig.requestTimeout;
    if (adapterConfig.connectionTimeout) this.config.connectionTimeout = adapterConfig.connectionTimeout;
    this.onPoolError = adapterConfig.onPoolError;
  }

  private async getPool(): Promise<sql.ConnectionPool> {
    if (!this.pool) {
      const connPool = new sql.ConnectionPool(this.config);
      if (typeof (connPool as any).on === 'function') {
        (connPool as any).on('error', (err: unknown) => {
          const normalized = err instanceof Error ? err : new Error(String(err));
          this.onPoolError?.(normalized);
        });
      }
      const pending = connPool.connect().catch((err) => {
        if (this.pool === pending) this.pool = null;
        throw err;
      });
      this.pool = pending;
    }
    return this.pool;
  }

  private attachParams(req: sql.Request, params?: Record<string, any>): void {
    if (params) for (const [k, v] of Object.entries(params)) req.input(k, v ?? null);
  }

  async exec<T = any>(query: string, params?: Record<string, any>): Promise<T[]> {
    const pool = await this.getPool();
    const req = new sql.Request(pool);
    this.attachParams(req, params);
    const result = await req.query(query);
    return (result.recordset || []) as T[];
  }

  async executeRaw(query: string, params?: Record<string, any>): Promise<number> {
    const pool = await this.getPool();
    const req = new sql.Request(pool);
    this.attachParams(req, params);
    const result = await req.query(query);
    return result.rowsAffected[0] ?? 0;
  }

  async connect(): Promise<void> { await this.getPool(); }

  async disconnect(): Promise<void> {
    const pending = this.pool;
    if (!pending) return;
    this.pool = null;
    const p = await pending;
    await p.close();
  }

  async beginTransaction(options?: TransactionOptions): Promise<TransactionHandle> {
    const normalized = normalizeTransactionOptions(options, 'mssql');
    const isolationMap: Record<TransactionIsolationLevel, number> = {
      ReadUncommitted: sql.ISOLATION_LEVEL.READ_UNCOMMITTED,
      ReadCommitted: sql.ISOLATION_LEVEL.READ_COMMITTED,
      RepeatableRead: sql.ISOLATION_LEVEL.REPEATABLE_READ,
      Serializable: sql.ISOLATION_LEVEL.SERIALIZABLE,
      Snapshot: sql.ISOLATION_LEVEL.SNAPSHOT,
    };
    const pool = await this.getPool();
    const tx = new sql.Transaction(pool);
    try {
      if (normalized.isolationLevel) {
        await tx.begin(isolationMap[normalized.isolationLevel]);
      } else {
        await tx.begin();
      }
    } catch (err) {
      try {
        await tx.rollback();
      } catch {
        // Best-effort cleanup if node-mssql left an acquired connection on failed begin().
      }
      throw err;
    }

    let settled = false;
    const buildReq = (params?: Record<string, any>) => {
      const req = new sql.Request(tx);
      if (params) for (const [k, v] of Object.entries(params)) req.input(k, v ?? null);
      return req;
    };

    return {
      exec: async <T>(q: string, p?: Record<string, any>) => {
        const r = await buildReq(p).query(q);
        return (r.recordset || []) as T[];
      },
      executeRaw: async (q: string, p?: Record<string, any>) => {
        const r = await buildReq(p).query(q);
        return r.rowsAffected[0] ?? 0;
      },
      commit: async () => {
        if (settled) return;
        settled = true;
        await tx.commit();
      },
      rollback: async () => {
        if (settled) return;
        settled = true;
        await tx.rollback();
      },
    };
  }
}
