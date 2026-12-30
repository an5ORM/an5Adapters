import type { Dialect, QueryEngine, TransactionHandle, TransactionOptions } from '../base/types';
import { normalizeTransactionOptions } from '../base/sql';
import { SqliteVectorSupport } from './vector';

// ─── Browser SQLite Driver & Config ──────────────────────────────────────────────────

export interface SqliteDriver {
  exec<T = any>(query: string, params?: Record<string, any>): Promise<T[]> | T[];
  executeRaw?(query: string, params?: Record<string, any>): Promise<number> | number;
  close?(): Promise<void> | void;
}

export interface SqliteBrowserConfig {
  db?: any; // sql.js Database instance or SQLite WASM DB
  driver?: SqliteDriver;
  exec?: <T = any>(query: string, params?: Record<string, any>) => Promise<T[]> | T[];
  executeRaw?: (query: string, params?: Record<string, any>) => Promise<number> | number;
  /** Path to the sqlite-vec extension, for WASM builds that allow loading one. */
  sqliteVec?: string;
  /** Pin the vector search strategy instead of probing for one. */
  vectorStrategy?: 'auto' | 'sqlite-vec' | 'udf' | 'sql' | 'memory';
  /** Register a scalar function with the driver, when its API allows it. */
  registerFunction?: (name: string, fn: (...args: any[]) => any) => void;
}

// ─── Browser SQLite Engine ──────────────────────────────────────────────────────────

export class SqliteBrowserEngine implements QueryEngine {
  dialect: Dialect = 'sqlite';
  /**
   * A WASM build cannot register a JS callback as an SQL function, so this only
   * reaches the `sql` strategy (json_each in plain SQL) and the in-memory one.
   * A custom `registerFunction` hook unlocks `udf` as well.
   */
  readonly vectorSupport: SqliteVectorSupport;
  private db: any = null;
  private driver: SqliteDriver | null = null;
  private customExec: ((query: string, params?: Record<string, any>) => Promise<any[]> | any[]) | null = null;
  private customExecuteRaw: ((query: string, params?: Record<string, any>) => Promise<number> | number) | null = null;

  constructor(config?: SqliteBrowserConfig | any) {
    this.vectorSupport = new SqliteVectorSupport({
      native: () => this.db,
      registerFunction: (name, fn) => {
        const register = config?.registerFunction;
        if (typeof register === 'function') return register(name, fn);
        const db = this.db;
        if (db && typeof db.create_function === 'function') return db.create_function(name, fn);
        throw new Error('this SQLite build cannot register functions');
      },
    }, { sqliteVec: config?.sqliteVec, vectorStrategy: config?.vectorStrategy });

    if (!config) return;

    if (config.exec && typeof config.exec === 'function') {
      this.customExec = config.exec;
      this.customExecuteRaw = config.executeRaw ?? null;
      return;
    }

    if (config.driver) {
      this.driver = config.driver;
      return;
    }

    // Direct DB instance (e.g. sql.js Database or sqlite-wasm)
    if (config.db) {
      this.db = config.db;
      return;
    }

    // If config itself looks like a driver with exec()
    if (typeof config.exec === 'function' && typeof config.run !== 'function' && typeof config.prepare !== 'function') {
      this.driver = config as SqliteDriver;
      return;
    }

    // If config itself is a Database instance (has prepare, exec, run)
    if (typeof config.prepare === 'function' || typeof config.run === 'function' || typeof config.exec === 'function') {
      this.db = config;
    }
  }

  private normalizeSqlJsParams(params?: Record<string, any>): Record<string, any> {
    if (!params || typeof params !== 'object') return {};
    const normalized: Record<string, any> = {};
    for (const [k, v] of Object.entries(params)) {
      const key = k.startsWith('@') || k.startsWith(':') || k.startsWith('$') ? k : `@${k}`;
      normalized[key] = v;
    }
    return normalized;
  }

  async exec<T = any>(query: string, params?: Record<string, any>): Promise<T[]> {
    if (this.customExec) {
      return await this.customExec(query, params);
    }

    if (this.driver) {
      return await this.driver.exec<T>(query, params);
    }

    if (this.db) {
      // sql.js Database with prepare()
      if (typeof this.db.prepare === 'function') {
        const stmt = this.db.prepare(query);
        try {
          if (params && Object.keys(params).length > 0) {
            stmt.bind(this.normalizeSqlJsParams(params));
          }
          const results: T[] = [];
          while (stmt.step()) {
            results.push(stmt.getAsObject() as T);
          }
          return results;
        } finally {
          stmt.free();
        }
      }

      // Fallback sql.js db.exec()
      if (typeof this.db.exec === 'function') {
        const res = this.db.exec(query);
        if (!res || res.length === 0) return [];
        const { columns, values } = res[0];
        return values.map((row: any[]) => {
          const obj: any = {};
          columns.forEach((col: string, i: number) => {
            obj[col] = row[i];
          });
          return obj as T;
        });
      }
    }

    throw new Error('SqliteBrowserEngine: No SQLite database or driver provided. Pass a sql.js db instance or custom driver.');
  }

  async executeRaw(query: string, params?: Record<string, any>): Promise<number> {
    if (this.customExecuteRaw) {
      return await this.customExecuteRaw(query, params);
    }

    if (this.driver && typeof this.driver.executeRaw === 'function') {
      return await this.driver.executeRaw(query, params);
    }

    if (this.db) {
      if (typeof this.db.prepare === 'function') {
        const stmt = this.db.prepare(query);
        try {
          if (params && Object.keys(params).length > 0) {
            stmt.bind(this.normalizeSqlJsParams(params));
          }
          stmt.step();
          if (typeof this.db.getRowsModified === 'function') {
            return this.db.getRowsModified();
          }
          return 1;
        } finally {
          stmt.free();
        }
      }

      if (typeof this.db.run === 'function') {
        this.db.run(query, this.normalizeSqlJsParams(params));
        if (typeof this.db.getRowsModified === 'function') {
          return this.db.getRowsModified();
        }
        return 1;
      }
    }

    const rows = await this.exec(query, params);
    return rows.length;
  }

  async connect(): Promise<void> {}

  async disconnect(): Promise<void> {
    if (this.driver && typeof this.driver.close === 'function') {
      await this.driver.close();
    } else if (this.db && typeof this.db.close === 'function') {
      this.db.close();
    }
  }

  async beginTransaction(options?: TransactionOptions): Promise<TransactionHandle> {
    const normalized = normalizeTransactionOptions(options, 'sqlite');
    let previousReadUncommitted: number | null = null;

    if (normalized.isolationLevel) {
      const rows = await this.exec<Record<string, any>>('PRAGMA read_uncommitted');
      previousReadUncommitted = rows[0] ? Number(Object.values(rows[0])[0] ?? 0) : 0;
      const targetReadUncommitted = normalized.isolationLevel === 'ReadUncommitted' ? 1 : 0;
      await this.executeRaw(`PRAGMA read_uncommitted = ${targetReadUncommitted}`);
    }

    const restorePragma = async () => {
      if (previousReadUncommitted !== null) {
        const restoreValue = previousReadUncommitted;
        previousReadUncommitted = null;
        await this.executeRaw(`PRAGMA read_uncommitted = ${restoreValue}`);
      }
    };

    try {
      await this.executeRaw('BEGIN');
    } catch (err) {
      try {
        await restorePragma();
      } catch {
        // Ignore cleanup failure after BEGIN error.
      }
      throw err;
    }

    let done = false;

    return {
      exec: async <T>(q: string, p?: Record<string, any>) => this.exec<T>(q, p),
      executeRaw: async (q: string, p?: Record<string, any>) => this.executeRaw(q, p),
      commit: async () => {
        if (done) return;
        try {
          await this.executeRaw('COMMIT');
        } finally {
          done = true;
          await restorePragma();
        }
      },
      rollback: async () => {
        if (done) return;
        try {
          await this.executeRaw('ROLLBACK');
        } finally {
          done = true;
          await restorePragma();
        }
      },
    };
  }
}

// ─── Browser SQLite Adapter Factory ──────────────────────────────────────────────────

export function createBrowserSqliteAdapter(config: SqliteBrowserConfig | any): any {
  const { An5Adapter } = require('../an5Adapter');
  return new An5Adapter({ engine: new SqliteBrowserEngine(config) });
}

