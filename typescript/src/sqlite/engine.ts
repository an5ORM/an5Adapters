import type { An5AdapterConfig, Dialect, QueryEngine, TransactionHandle, TransactionOptions } from '../base/types';
import { normalizeTransactionOptions } from '../base/sql';
import { SqliteVectorSupport } from './vector';

// ─── SQLite Engine ─────────────────────────────────────────────────────────────────

let BetterSqlite3: any = null;
try { BetterSqlite3 = require('better-sqlite3'); } catch { }

/** Normalizes `sqlite:`, `file:`, and `Data Source=...` connection strings to a SQLite path or `:memory:`. */
export function resolveSqliteFilePath(connectionString?: string): string {
  let target = (connectionString ?? '').trim();
  if (/^(?:data\s*source|datasource)\s*=/i.test(target) || (!/^[a-z]+:/i.test(target) && target.includes(';'))) {
    for (const rawPart of target.split(';')) {
      const part = rawPart.trim();
      const eqIdx = part.indexOf('=');
      if (eqIdx === -1) continue;
      const key = part.slice(0, eqIdx).trim().toLowerCase().replace(/[\s_-]+/g, '');
      if (key === 'datasource') {
        target = part.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
        break;
      }
    }
  }

  if (/^(?:sqlite|file):/i.test(target)) {
    const qIdx = target.indexOf('?');
    if (qIdx !== -1) target = target.slice(0, qIdx);
    if (/^(?:sqlite|file):(?:\/\/\/?)?:memory:$/i.test(target)) {
      return ':memory:';
    }
  }

  return target
    .replace(/^(?:sqlite|file):\/\/\//i, '/')
    .replace(/^(?:sqlite|file):\/\//i, '')
    .replace(/^(?:sqlite|file):/i, '');
}

export class SqliteEngine implements QueryEngine {
  dialect: Dialect = 'sqlite';
  /** Registers `an5_vec_*` and loads sqlite-vec for in-database vector search. */
  readonly vectorSupport: SqliteVectorSupport;
  private db: any = null;
  private readonly filePath: string;

  constructor(adapterConfig: An5AdapterConfig) {
    if (!BetterSqlite3) throw new Error('better-sqlite3 package is required for SQLite support. Run: npm install better-sqlite3');
    this.filePath = resolveSqliteFilePath(adapterConfig.connectionString);
    this.vectorSupport = new SqliteVectorSupport({
      native: () => this.getDb(),
      registerFunction: (name, fn) => this.getDb().function(name, { deterministic: true }, fn),
    }, { sqliteVec: adapterConfig.sqliteVec, vectorStrategy: adapterConfig.vectorStrategy });
  }

  /** The better-sqlite3 handle, needed for extension loading. */
  native(): any {
    return this.getDb();
  }

  private getDb(): any {
    if (!this.db) this.db = new BetterSqlite3(this.filePath);
    return this.db;
  }

  // better-sqlite3 natively supports @name parameters
  async exec<T = any>(query: string, params?: Record<string, any>): Promise<T[]> {
    const stmt = this.getDb().prepare(query);
    if (stmt.reader) {
      return stmt.all(params ?? {}) as T[];
    }
    stmt.run(params ?? {});
    return [] as T[];
  }

  async executeRaw(query: string, params?: Record<string, any>): Promise<number> {
    const info = this.getDb().prepare(query).run(params ?? {});
    return info.changes ?? 0;
  }

  async connect(): Promise<void> { this.getDb(); }

  async disconnect(): Promise<void> {
    if (this.db) { this.db.close(); this.db = null; }
    this.vectorSupport.reset();
  }

  async beginTransaction(options?: TransactionOptions): Promise<TransactionHandle> {
    const normalized = normalizeTransactionOptions(options, 'sqlite');
    const db = this.getDb();
    let previousReadUncommitted: number | null = null;

    if (normalized.isolationLevel) {
      const currentRow = db.prepare('PRAGMA read_uncommitted').get() as Record<string, any> | undefined;
      previousReadUncommitted = currentRow ? Number(Object.values(currentRow)[0] ?? 0) : 0;
      const targetReadUncommitted = normalized.isolationLevel === 'ReadUncommitted' ? 1 : 0;
      db.prepare(`PRAGMA read_uncommitted = ${targetReadUncommitted}`).run();
    }

    const restorePragma = () => {
      if (previousReadUncommitted !== null) {
        try {
          db.prepare(`PRAGMA read_uncommitted = ${previousReadUncommitted}`).run();
        } finally {
          previousReadUncommitted = null;
        }
      }
    };

    try {
      db.prepare('BEGIN').run();
    } catch (err) {
      restorePragma();
      throw err;
    }

    let done = false;

    return {
      exec: async <T>(q: string, p?: Record<string, any>) => {
        const stmt = db.prepare(q);
        if (stmt.reader) {
          return stmt.all(p ?? {}) as T[];
        }
        stmt.run(p ?? {});
        return [] as T[];
      },
      executeRaw: async (q: string, p?: Record<string, any>) =>
        (db.prepare(q).run(p ?? {}).changes ?? 0),
      commit: async () => {
        if (done) return;
        try {
          db.prepare('COMMIT').run();
        } finally {
          done = true;
          restorePragma();
        }
      },
      rollback: async () => {
        if (done) return;
        try {
          db.prepare('ROLLBACK').run();
        } finally {
          done = true;
          restorePragma();
        }
      },
    };
  }
}
