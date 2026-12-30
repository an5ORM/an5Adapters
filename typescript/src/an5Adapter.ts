import { generateUUID } from './base/uuid';

import {
  An5SheetsAdapter,
  An5SheetsAdapterConfig,
  SheetsTableClient,
} from './googlesheets';
import { parseSheetsConnectionString } from './googlesheets/parseConnectionString';
import type { An5AdapterConfig, Dialect, QueryEngine, TransactionHandle, TransactionOptions } from './base/types';

/**
 * File extensions that mean SQLite when a connection string has no scheme.
 *
 * `.sqlite3` is here as well as in `@an5/orm`'s `detectProvider`, because the ORM
 * validates field types and writes the DDL from the provider this file picks: if the
 * two lists differed, a `.sqlite3` file would be pushed as SQL Server DDL.
 */
const SQLITE_FILE_SUFFIXES = ['.sqlite', '.sqlite3', '.db'];

function detectSqlDialect(connectionString: string): 'mssql' | 'postgres' | 'mysql' | 'sqlite' {
  const cs = (connectionString || '').trim();
  const forDialect = cs.toLowerCase();
  if (!forDialect) return 'mssql';

  // Explicit URL schemes take precedence so query/keyword params inside a
  // URI (e.g. `sqlserver://...;database=app`) cannot be misclassified.
  if (forDialect.startsWith('postgres://') || forDialect.startsWith('postgresql://')) {
    return 'postgres';
  }
  if (
    forDialect.startsWith('mysql://')
    || forDialect.startsWith('mysql2://')
    || forDialect.startsWith('mariadb://')
  ) {
    return 'mysql';
  }
  if (forDialect.startsWith('mssql://') || forDialect.startsWith('sqlserver://')) {
    return 'mssql';
  }

  const basePath = forDialect.split('?')[0] ?? forDialect;
  if (
    forDialect === ':memory:'
    || forDialect.startsWith('sqlite:')
    || forDialect.startsWith('file:')
    || SQLITE_FILE_SUFFIXES.some((suffix) => basePath.endsWith(suffix))
    || /(?:^|;)\s*(?:data\s*source|datasource)\s*=\s*(?::memory:|[^;]*\.(?:sqlite|sqlite3|db))(?:\s*(?:;|$))/i.test(cs)
  ) {
    return 'sqlite';
  }

  // ADO/keyword strings without URL schemes
  if (/(?:^|;)\s*(?:port\s*=\s*3306\b|(?:allowpublickeyretrieval|allowuservariables)\s*=)/i.test(cs)) {
    return 'mysql';
  }
  if (
    /(?:^|;|\s)port\s*=\s*5432\b/i.test(cs)
    || (
      /(?:^|;|\s)host\s*=/i.test(cs)
      && /(?:^|;|\s)(?:dbname|sslmode|ssl\s*mode|username|database|user|user\s*id|uid|password|pwd)\s*=/i.test(cs)
    )
  ) {
    return 'postgres';
  }
  return 'mssql';
}
import {
  NBaseError,
  buildVectorId,
  parseVectorId,
  isNBaseConnectionString,
  parseNBaseConnectionString,
  createNBaseVectorClient,
  resolveNBaseHit,
  type NBaseAdapterConfig,
  type NBaseVectorClient,
} from './nbase';
import {
  VectorProviderError,
  createVectorStore,
  isVectorConnectionString,
  type VectorHealthResult,
  type VectorStoreProvider,
} from './vector';
import {
  An5DatabaseError,
  An5NotFoundError,
  bindParam,
  buildHaving,
  buildOrderBy,
  buildGroupOrderBy,
  normalizeAggregateFields,
  normalizeCursorPagination,
  normalizeDatabaseError,
  normalizeDistinctFields,
  normalizeOmitFields,
  normalizeTransactionOptions,
  parseWhere,
  preparePositionalRawQuery,
  prepareRawQueryInput,
  isRawTemplateInput,
  quote,
  quoteTable,
  resolveCountFieldTargets,
  sanitizeParamName,
  splitQualifiedTableName,
  unwrapIdentifier,
  type WhereContext,
} from './base/sql';
import {
  decodeVector,
  isVectorField,
  needsVectorEncoding,
  normalizeMaxDistance,
  runSqliteVectorSearch,
  vectorDistance,
  type SqliteVectorSupport,
  type VectorStrategyPreference,
} from './sqlite/vector';
import {
  createAdapterProxy,
  getFieldsForModel,
  getModelFieldsMap,
  resolveIdField,
  getModelToTable,
  getRelationMap,
  getRelationsForModel,
} from './base/metadata';
import {
  applyNestedRelationWrites,
  collectIncludeJoinKeys,
  collectIncludeKeys,
  hasRelationSelection,
  omitFields,
  prepareParentFkRelationWrites,
  projectFields,
  resolveIncludes,
} from './base/relations';
export type { An5AdapterConfig, Dialect, QueryEngine, TransactionHandle } from './base/types';
export {
  setAdapterMetadata,
  createAdapterProxy,
  assertCompatibleContractVersion,
  SUPPORTED_CONTRACT_MAJOR,
  type AdapterMetadata,
} from './base/metadata';
export type { TypedAn5Adapter, AdapterAPI } from './typed';

export type AnyAdapter = An5Adapter | An5SheetsAdapter;
export type AnyAdapterConfig = An5AdapterConfig | An5SheetsAdapterConfig | { connectionString: string };

function isSheetsConfig(config: AnyAdapterConfig): config is An5SheetsAdapterConfig {
  return (config as any).spreadsheetId !== undefined;
}

/** Match only unique/primary-key violations, never general constraint errors. */
function isDuplicateKeyError(error: unknown, dialect: Dialect): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as any;
  if (e instanceof An5DatabaseError || e.code === 'P2002') {
    return e.code === 'P2002';
  }
  if (dialect === 'postgres') return e.code === '23505';
  if (dialect === 'mysql') return e.code === 'ER_DUP_ENTRY' || e.errno === 1062;
  if (dialect === 'sqlite') {
    return e.code === 'SQLITE_CONSTRAINT_UNIQUE' || e.code === 'SQLITE_CONSTRAINT_PRIMARYKEY'
      || e.errcode === 2067 || e.errcode === 1555;
  }
  if (dialect === 'mssql') {
    const number = e.number ?? e.originalError?.info?.number;
    return number === 2601 || number === 2627;
  }
  return false;
}

function isJsonFieldDef(def: unknown): boolean {
  if (!def || typeof def !== 'object') return false;
  const record = def as { sql?: string; type?: string; kind?: string };
  if (record.kind === 'json') return true;
  const sql = String(record.sql ?? record.type ?? '').trim().toUpperCase();
  return sql === 'JSON' || sql === 'JSONB';
}

function encodeJsonColumnValue(value: unknown): unknown {
  if (value === undefined || value === null || typeof value === 'string') return value;
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'bigint') return value.toString();
  return JSON.stringify(value);
}

const WHERE_LOGICAL_KEYS = new Set(['AND', 'OR', 'NOT']);

/** Recursively collects field names referenced by a `where` filter. */
function collectWhereColumns(where: unknown, out = new Set<string>(), seen = new Set<object>()): Set<string> {
  if (!where || typeof where !== 'object') return out;
  if (seen.has(where)) return out;
  seen.add(where);
  if (Array.isArray(where)) {
    for (const item of where) collectWhereColumns(item, out, seen);
    return out;
  }
  for (const [key, value] of Object.entries(where)) {
    if (WHERE_LOGICAL_KEYS.has(key)) {
      collectWhereColumns(value, out, seen);
    } else {
      out.add(key);
    }
  }
  return out;
}

/** Computes a scalar's post-update value from a literal or atomic update operator. */
function resolvePostUpdateScalar(prevValue: unknown, spec: unknown): { resolved: boolean; value: unknown } {
  const isLiteral = Array.isArray(spec) || ArrayBuffer.isView(spec) || spec instanceof ArrayBuffer;
  if (spec && typeof spec === 'object' && !(spec instanceof Date) && !isLiteral) {
    const op = spec as Record<string, any>;
    if (Object.prototype.hasOwnProperty.call(op, 'set')) return { resolved: true, value: op.set };
    if (typeof prevValue === 'number') {
      if (typeof op.increment === 'number') return { resolved: true, value: prevValue + op.increment };
      if (typeof op.decrement === 'number') return { resolved: true, value: prevValue - op.decrement };
      if (typeof op.multiply === 'number') return { resolved: true, value: prevValue * op.multiply };
      if (typeof op.divide === 'number' && op.divide !== 0) return { resolved: true, value: prevValue / op.divide };
    }
    return { resolved: false, value: undefined };
  }
  return { resolved: true, value: spec };
}

function appendUpdateSet(sets: string[], params: Record<string, any>, col: string, val: any, dialect: Dialect): void {
  const quoted = quote(col, dialect);
  const safeCol = sanitizeParamName(col);
  // `TypedArray.prototype.set` is the copy method, not the update operator, so a
  // vector written as a float32 BLOB must not be read as `{ set: ... }`.
  const isLiteral = Array.isArray(val) || ArrayBuffer.isView(val) || val instanceof ArrayBuffer;
  if (val && typeof val === 'object' && !(val instanceof Date) && !isLiteral) {
    if (val.increment !== undefined) {
      const p = bindParam(params, `s_${safeCol}_inc`, val.increment);
      sets.push(`${quoted} = ${quoted} + @${p}`);
      return;
    }
    if (val.decrement !== undefined) {
      const p = bindParam(params, `s_${safeCol}_dec`, val.decrement);
      sets.push(`${quoted} = ${quoted} - @${p}`);
      return;
    }
    if (val.multiply !== undefined) {
      const p = bindParam(params, `s_${safeCol}_mul`, val.multiply);
      sets.push(`${quoted} = ${quoted} * @${p}`);
      return;
    }
    if (val.divide !== undefined) {
      const p = bindParam(params, `s_${safeCol}_div`, val.divide);
      sets.push(`${quoted} = ${quoted} / @${p}`);
      return;
    }
    if (val.set !== undefined) {
      const p = bindParam(params, `s_${safeCol}_set`, val.set);
      sets.push(`${quoted} = @${p}`);
      return;
    }
  }

  const p = bindParam(params, `s_${safeCol}`, val);
  sets.push(`${quoted} = @${p}`);
}

function selectedAggregateFields(fields: any): string[] {
  return normalizeAggregateFields(fields);
}

function buildAggregateSelectClauses(
  args: { _count?: any; _sum?: any; _avg?: any; _min?: any; _max?: any } | undefined,
  dialect: Dialect,
  countAllAlias: string,
  prefixStyle: '' | '_',
  alwaysCountAll: boolean,
): string[] {
  const aggs: string[] = [];
  if (alwaysCountAll || args?._count) {
    aggs.push(`COUNT(*) AS ${quote(countAllAlias, dialect)}`);
    const countTargets = resolveCountFieldTargets(args?._count);
    if (countTargets) {
      const countPrefix = prefixStyle === '_' ? '_count_' : 'cnt_';
      for (const f of countTargets) {
        if (f !== '_all') {
          aggs.push(`COUNT(${quote(f, dialect)}) AS ${quote(`${countPrefix}${sanitizeParamName(f)}`, dialect)}`);
        }
      }
    }
  }
  const aggDefs: Array<[keyof { _sum: any; _avg: any; _min: any; _max: any }, string, string]> = [
    ['_sum', 'SUM', `${prefixStyle}sum_`],
    ['_avg', 'AVG', `${prefixStyle}avg_`],
    ['_min', 'MIN', `${prefixStyle}min_`],
    ['_max', 'MAX', `${prefixStyle}max_`],
  ];
  for (const [key, fn, aliasPrefix] of aggDefs) {
    if (!args?.[key]) continue;
    for (const f of selectedAggregateFields(args[key])) {
      aggs.push(`${fn}(${quote(f, dialect)}) AS ${quote(`${aliasPrefix}${sanitizeParamName(f)}`, dialect)}`);
    }
  }
  return aggs;
}

function extractAggregateBuckets(
  row: Record<string, any>,
  args: { _count?: any; _sum?: any; _avg?: any; _min?: any; _max?: any } | undefined,
  prefixStyle: '' | '_',
  countAllIsScalar: boolean,
): Record<string, any> {
  const out: Record<string, any> = {};
  if (args?._count) {
    const allCount = prefixStyle === ''
      ? Number(row.cnt_all ?? row._count ?? 0)
      : (row._count !== undefined ? Number(row._count) : 0);
    const countTargets = resolveCountFieldTargets(args._count);
    if (countTargets) {
      const countPrefix = prefixStyle === '_' ? '_count_' : 'cnt_';
      out._count = { _all: allCount };
      for (const f of countTargets) {
        if (f === '_all') continue;
        const k = `${countPrefix}${sanitizeParamName(f)}`;
        out._count[f] = row[k] !== undefined ? Number(row[k]) : allCount;
      }
    } else {
      out._count = countAllIsScalar ? allCount : { _all: allCount };
    }
  }
  for (const [key, numericCast] of [
    ['_sum', true],
    ['_avg', true],
    ['_min', false],
    ['_max', false],
  ] as const) {
    const spec = args?.[key];
    if (!spec) continue;
    const aliasPrefix = prefixStyle === '_' ? `${key}_` : `${key.slice(1)}_`;
    out[key] = {};
    for (const f of selectedAggregateFields(spec)) {
      const val = row[`${aliasPrefix}${sanitizeParamName(f)}`];
      if (numericCast) {
        out[key][f] = val !== null && val !== undefined ? Number(val) : null;
      } else {
        out[key][f] = val ?? null;
      }
    }
  }
  return out;
}

function normalizeByFields(by: any): string[] {
  if (typeof by === 'string') return [by];
  return Array.isArray(by) ? by.filter(field => typeof field === 'string' && field.length > 0) : [];
}

function toNonNegativeInt(value: unknown, fallback = 0): number {
  const n = Number.parseInt(String(value), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const AUTO_STRING_ID_TYPES = new Set([
  'string',
  'uuid',
  'uniqueidentifier',
  'nvarchar',
  'varchar',
  'char',
  'nchar',
  'text',
  'ntext',
]);

function isAutoStringIdField(fields: Record<string, any>, idFieldName?: string): boolean {
  if (!idFieldName) return false;
  const fieldDef: any = fields[idFieldName];
  const rawType = typeof fieldDef === 'string'
    ? fieldDef
    : (fieldDef?.ts || fieldDef?.sql || fieldDef?.type || '');
  const normalized = String(rawType)
    .trim()
    .replace(/\?$/, '')
    .replace(/\(.*\)$/, '')
    .trim()
    .toLowerCase();
  return AUTO_STRING_ID_TYPES.has(normalized);
}

// ─── An5Adapter ────────────────────────────────────────────────────────────────────

export interface An5MiddlewareParams {
  model?: string;
  action: string;
  args: any;
  run: (args?: any) => Promise<any>;
}

export type An5Middleware = (params: An5MiddlewareParams) => Promise<any>;

export interface An5QueryEvent {
  timestamp: Date;
  query: string;
  params?: Record<string, any>;
  duration: number;
  dialect: Dialect;
}

export interface An5ErrorEvent {
  timestamp: Date;
  query: string;
  params?: Record<string, any>;
  duration: number;
  dialect: Dialect;
  error: Error;
  message: string;
}

async function runMiddlewareChain<R>(
  middlewares: readonly An5Middleware[],
  model: string | undefined,
  action: string,
  initialArgs: any,
  terminal: (finalArgs: any) => Promise<R>,
): Promise<R> {
  if (middlewares.length === 0) return terminal(initialArgs);
  let idx = 0;
  const step = async (currentArgs: any): Promise<any> => {
    if (idx >= middlewares.length) {
      return terminal(currentArgs);
    }
    const mw = middlewares[idx++]!;
    return mw({
      ...(model !== undefined ? { model } : {}),
      action,
      args: currentArgs,
      run: (nextArgs = currentArgs) => step(nextArgs),
    });
  };
  return step(initialArgs);
}

async function executeParameterizedRaw<R>(
  middlewares: readonly An5Middleware[],
  action: 'queryRaw' | 'executeRaw',
  dialect: Dialect,
  emitter: { _hasListeners?: (event: string) => boolean; $emit?: (event: string, ...args: any[]) => void },
  queryOrStrings: TemplateStringsArray | readonly string[] | string,
  values: any[],
  runner: (query: string, params: Record<string, any>) => Promise<R>,
): Promise<R> {
  const fromTemplate = isRawTemplateInput(queryOrStrings);
  const initialPrepared = fromTemplate
    ? prepareRawQueryInput(queryOrStrings, values, dialect)
    : null;
  const initialQuery = initialPrepared ? initialPrepared.query : queryOrStrings;

  return runMiddlewareChain(
    middlewares,
    undefined,
    action,
    { query: initialQuery, values: [...values] },
    async (nextArgs) => {
      const rawQuery = nextArgs?.query ?? initialQuery;
      const rawValues = Array.isArray(nextArgs?.values) ? nextArgs.values : values;
      let prepared: { query: string; params: Record<string, any> };
      if (initialPrepared && rawQuery === initialPrepared.query) {
        const params: Record<string, any> = {};
        rawValues.forEach((v: any, i: number) => { params[`p_${i}`] = v; });
        prepared = { query: rawQuery, params };
      } else {
        prepared = preparePositionalRawQuery(rawQuery, rawValues, dialect);
      }
      return runInstrumentedSql(dialect, emitter, prepared.query, prepared.params, () =>
        runner(prepared.query, prepared.params),
      );
    },
  );
}

async function runInstrumentedSql<R>(
  dialect: Dialect,
  emitter: { _hasListeners?: (event: string) => boolean; $emit?: (event: string, ...args: any[]) => void },
  query: string,
  params: Record<string, any> | undefined,
  execFn: () => Promise<R>,
): Promise<R> {
  const trackQuery = emitter._hasListeners?.('query') ?? false;
  const trackError = emitter._hasListeners?.('error') ?? false;
  const startedAt = trackQuery || trackError ? Date.now() : 0;
  try {
    const result = await execFn();
    if (trackQuery) {
      emitter.$emit?.('query', {
        timestamp: new Date(),
        query,
        ...(params !== undefined ? { params } : {}),
        duration: Date.now() - startedAt,
        dialect,
      } satisfies An5QueryEvent);
    }
    return result;
  } catch (err) {
    const normalized = normalizeDatabaseError(err, dialect);
    if (trackError) {
      emitter.$emit?.('error', {
        timestamp: new Date(),
        query,
        ...(params !== undefined ? { params } : {}),
        duration: Date.now() - startedAt,
        dialect,
        error: normalized,
        message: normalized.message,
      } satisfies An5ErrorEvent);
    }
    throw normalized;
  }
}

export class An5Adapter {
  [key: string]: any;
  private _engine: QueryEngine | null = null;
  private _engineType: 'postgres' | 'mysql' | 'sqlite' | 'mssql' | null = null;
  private _engineConfig: An5AdapterConfig | null = null;
  sheetsAdapter: An5SheetsAdapter | null = null;
  private _nbase: NBaseVectorClient | null = null;
  private _nbaseConfig: NBaseAdapterConfig | null = null;
  private _nbaseOnly = false;
  private _vectorStore: VectorStoreProvider | null = null;
  private _vectorStoreOnly = false;

  /**
   * Returns the NBase client for this adapter, if the project configured one.
   * The connection string may also point straight at NBase, which keeps
   * `DATABASE_URL=nbase://host:port` working on its own.
   */
  nbaseClient(): { client: NBaseVectorClient; config: NBaseAdapterConfig } | null {
    if (this._nbase && this._nbaseConfig) return { client: this._nbase, config: this._nbaseConfig };

    if (!this._nbaseConfig) return null;
    const config = this._nbaseConfig;

    const client: NBaseVectorClient = createNBaseVectorClient(config);
    this._nbase = client;
    this._nbaseConfig = config;
    return { client, config };
  }

  /**
   * Returns the configured external vector store provider (Qdrant, Chroma,
   * Pinecone, Weaviate, Milvus, or NBase), if any.
   */
  vectorStore(): VectorStoreProvider | null {
    return this._vectorStore;
  }

  /**
   * True when the adapter only knows about NBase, so there is no relational
   * database to read rows from.
   */
  get nbaseOnly(): boolean {
    return this._nbaseOnly === true;
  }

  /**
   * True when the adapter was configured with a vector-only connection string
   * (such as `qdrant://`, `chroma://`, `pinecone://`, `weaviate://`, `milvus://`, or `nbase://`).
   */
  get vectorStoreOnly(): boolean {
    return this._vectorStoreOnly === true || this._nbaseOnly === true;
  }

  get dialect(): Dialect {
    if (this.sheetsAdapter) return 'googlesheets';
    if (this._engine) return this._engine.dialect;
    if (this._engineType === 'postgres') return 'postgres';
    if (this._engineType === 'mysql') return 'mysql';
    if (this._engineType === 'sqlite') return 'sqlite';
    return 'mssql';
  }

  constructor(adapterConfig: An5AdapterConfig | An5SheetsAdapterConfig) {
    if (isSheetsConfig(adapterConfig)) {
      this.sheetsAdapter = new An5SheetsAdapter(adapterConfig);
      return createAdapterProxy(this, (name) => this.table(name));
    }

    // Keep the config even when the caller supplies its own engine: the NBase
    // settings and anything else on the config are read from it later.
    this._engineConfig = adapterConfig as An5AdapterConfig;

    // `nbase://host:port` (or any vector provider URL such as `qdrant://...`,
    // `chroma://...`, `pinecone://...`, `weaviate://...`, `milvus://...`) as
    // `connectionString` configures a vector adapter directly.
    const rawConnectionString = String(this._engineConfig.connectionString ?? '').trim();
    if (isNBaseConnectionString(rawConnectionString)) {
      this._nbaseConfig = parseNBaseConnectionString(rawConnectionString);
      this._nbaseOnly = true;
      this._vectorStore = createVectorStore(rawConnectionString);
      this._vectorStoreOnly = true;
      return createAdapterProxy(this, (name) => this.table(name));
    }
    if (isVectorConnectionString(rawConnectionString)) {
      this._vectorStore = createVectorStore(rawConnectionString);
      this._vectorStoreOnly = true;
      return createAdapterProxy(this, (name) => this.table(name));
    }
    const attached = this._engineConfig.nbase;
    if (attached && isNBaseConnectionString(attached)) {
      this._nbaseConfig = parseNBaseConnectionString(attached);
    }

    if ((adapterConfig as any).engine) {
      this._engine = (adapterConfig as any).engine;
      this._engineType = (this._engine?.dialect as any) || 'sqlite';
      return createAdapterProxy(this, (name) => this.table(name));
    }

    if ((adapterConfig as any).db || (adapterConfig as any).driver) {
      const { SqliteBrowserEngine } = require('./sqlite/browserEngine.js');
      this._engine = new SqliteBrowserEngine(adapterConfig);
      this._engineType = 'sqlite';
      return createAdapterProxy(this, (name) => this.table(name));
    }

    // Lower-cased for the dialect test only; the connection string itself keeps its
    // case for the driver. A URI scheme is case-insensitive, and `@an5/orm` reads the
    // provider the same way to validate field types and write DDL — if the two
    // disagreed, a schema would be checked against one database and run on another.
    const cs = (adapterConfig.connectionString || '').trim();
    const forDialect = cs.toLowerCase();

    if (forDialect.startsWith('googlesheets://')) {
      this.sheetsAdapter = new An5SheetsAdapter(parseSheetsConnectionString(cs));
      return createAdapterProxy(this, (name) => this.table(name));
    }

    this._engineConfig = adapterConfig;
    this._engineType = detectSqlDialect(cs);

    return createAdapterProxy(this, (name) => this.table(name));
  }

  private async requireEngine(): Promise<QueryEngine> {
    if (!this._engine && this._engineType) {
      const engineCfg: An5AdapterConfig = {
        ...(this._engineConfig ?? {}),
        onPoolError: this._engineConfig?.onPoolError ?? ((err: Error) => {
          if (this._hasListeners('error')) {
            const normalized = normalizeDatabaseError(err, this.dialect);
            this.$emit('error', {
              timestamp: new Date(),
              query: '',
              duration: 0,
              dialect: this.dialect,
              error: normalized,
              message: normalized.message,
            } satisfies An5ErrorEvent);
          }
        }),
      };
      switch (this._engineType) {
        case 'postgres': {
          const { PostgresEngine } = require('./postgres/index.js');
          this._engine = new PostgresEngine(engineCfg);
          break;
        }
        case 'mysql': {
          const { MysqlEngine } = require('./mysql/index.js');
          this._engine = new MysqlEngine(engineCfg);
          break;
        }
        case 'sqlite': {
          const { SqliteEngine } = require('./sqlite/index.js');
          this._engine = new SqliteEngine(engineCfg);
          break;
        }
        case 'mssql': {
          const { MssqlEngine } = require('./mssql/index.js');
          this._engine = new MssqlEngine(engineCfg);
          break;
        }
      }
    }
    if (!this._engine) throw new Error('SQL engine is not available for Google Sheets adapter');
    return this._engine;
  }

  private requireSheetsAdapter(): An5SheetsAdapter {
    if (!this.sheetsAdapter) throw new Error('Google Sheets methods require a googlesheets:// connection or Sheets config');
    return this.sheetsAdapter;
  }

  async exec<T = any>(query: string, params?: Record<string, any>): Promise<T[]> {
    if (this.sheetsAdapter) return this.sheetsAdapter.exec<T>(query, params);
    return runInstrumentedSql(this.dialect, this, query, params, async () =>
      (await this.requireEngine()).exec<T>(query, params),
    );
  }

  /**
   * The SQLite engine's vector hooks, or null when this is not a SQLite adapter.
   * `vectorSearch` needs them to load sqlite-vec and register the distance
   * functions; a connection with no hooks still searches in memory.
   */
  async sqliteVectorSupport(): Promise<SqliteVectorSupport | null> {
    if (this.sheetsAdapter) return null;
    const engine = await this.requireEngine();
    return engine.dialect === 'sqlite' ? (engine.vectorSupport ?? null) : null;
  }

  /** `vectorStrategy` from the config, so a project can pin one strategy. */
  get vectorStrategy(): VectorStrategyPreference | undefined {
    return this._engineConfig?.vectorStrategy ?? (this._engine as any)?.vectorSupport?.options?.vectorStrategy;
  }

  /** INTERNAL: used by AdapterTableClient for DML statements needing row count */
  async _executeRaw(query: string, params?: Record<string, any>): Promise<number> {
    return runInstrumentedSql(this.dialect, this, query, params, async () =>
      (await this.requireEngine()).executeRaw(query, params),
    );
  }

  /** Execute a parameterized raw SQL query (supports tagged template literals or positional SQL) */
  async $queryRaw<T = any>(query: TemplateStringsArray | string, ...values: any[]): Promise<T[]> {
    if (this.sheetsAdapter) return this.sheetsAdapter.$queryRaw<T>(query, ...values);
    return executeParameterizedRaw(
      this._middlewares ?? [],
      'queryRaw',
      this.dialect,
      this,
      query,
      values,
      async (sqlText, params) => (await this.requireEngine()).exec<T>(sqlText, params),
    );
  }

  /** Execute a raw query with positional values → @p_0, @p_1, ... per dialect */
  async $queryRawUnsafe<T = any>(query: string, ...values: any[]): Promise<T[]> {
    if (this.sheetsAdapter) return this.sheetsAdapter.$queryRawUnsafe<T>(query, ...values);
    return executeParameterizedRaw(
      this._middlewares ?? [],
      'queryRaw',
      this.dialect,
      this,
      query,
      values,
      async (sqlText, params) => (await this.requireEngine()).exec<T>(sqlText, params),
    );
  }

  /** Execute a raw DML/DDL statement (supports tagged template literals or positional SQL) */
  async $executeRaw(query: TemplateStringsArray | string, ...values: any[]): Promise<number> {
    if (this.sheetsAdapter) return this.sheetsAdapter.$executeRaw(query, ...values);
    return executeParameterizedRaw(
      this._middlewares ?? [],
      'executeRaw',
      this.dialect,
      this,
      query,
      values,
      async (sqlText, params) => (await this.requireEngine()).executeRaw(sqlText, params),
    );
  }

  async $executeRawUnsafe(query: string, ...values: any[]): Promise<number> {
    return this.$executeRaw(query, ...values);
  }

  async $connect(): Promise<void> {
    if (this.sheetsAdapter) return this.sheetsAdapter.$connect();
    if (this._nbaseOnly) {
      // NBase is stateless over HTTP, so there is nothing to open. Report the
      // endpoint so a misconfiguration is obvious.
      const config = this.nbaseClient()?.config;
      if (config) await this.nbaseClient()!.client.health();
      return;
    }
    if (this._vectorStoreOnly) {
      const store = this.vectorStore();
      if (store) await store.health();
      return;
    }
    await (await this.requireEngine()).connect();
  }

  /**
   * Health check for the configured vector store provider (Qdrant, Chroma,
   * Pinecone, Weaviate, Milvus, or NBase).
   */
  async $vectorHealth(): Promise<VectorHealthResult> {
    const store = this.vectorStore();
    if (store) return store.health();
    const nbase = this.nbaseClient();
    if (nbase) {
      const h = await this.$nbaseHealth();
      return {
        ok: h.connected,
        provider: 'nbase',
        endpoint: h.endpoint,
        ...(h.error ? { error: h.error } : {}),
      };
    }
    return { ok: false, provider: 'nbase', error: 'No vector store configured.' };
  }

  /**
   * Lists collections (or namespaces/classes) reported by the configured
   * vector store provider (NBase, Qdrant, Chroma, Pinecone, Weaviate, Milvus),
   * falling back to the configured default collection/namespace when empty.
   */
  async $listVectorCollections(): Promise<string[]> {
    const nbase = this.nbaseClient();
    if (nbase) {
      const res = await nbase.client.listCollections();
      const rawList = Array.isArray(res) ? res : Array.isArray(res?.collections) ? res.collections : [];
      const names = rawList
        .map((c: any) => (typeof c === 'string' ? c.trim() : typeof c?.name === 'string' ? c.name.trim() : ''))
        .filter(Boolean);
      if (names.length > 0) return names;
      const configured = typeof nbase.config.collection === 'string' ? nbase.config.collection.trim() : '';
      return configured ? [configured] : [];
    }
    const store = this.vectorStore();
    if (store) {
      if (typeof store.listCollections === 'function') {
        const names = await store.listCollections();
        if (Array.isArray(names) && names.length > 0) return names;
      }
      const rec = store as unknown as Record<string, unknown>;
      const fallback = rec.collection ?? rec.className ?? rec.namespace ?? '';
      return typeof fallback === 'string' && fallback.trim() ? [fallback.trim()] : [];
    }
    return [];
  }

  /**
   * Health check for the configured NBase instance, or the database when the
   * adapter has none.
   */
  async $nbaseHealth(): Promise<{ connected: boolean; endpoint?: string; error?: string }> {
    const nbase = this.nbaseClient();
    if (!nbase) return { connected: false, error: 'No NBase instance configured.' };
    try {
      const health = await nbase.client.health();
      return { connected: health.status === 'ok', endpoint: nbase.config.url };
    } catch (err) {
      return {
        connected: false,
        endpoint: nbase.config.url,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async $disconnect(): Promise<void> {
    if (this.sheetsAdapter) return this.sheetsAdapter.$disconnect();
    if (!this._engine) return;
    await this._engine.disconnect();
  }

  /** Real transaction with BEGIN / COMMIT / ROLLBACK, isolationLevel, and timeout enforcement */
  async $transaction<R>(fn: (tx: An5AdapterTx) => Promise<R>, options?: TransactionOptions): Promise<R>;
  async $transaction<R>(list: Promise<R>[], options?: TransactionOptions): Promise<R[]>;
  async $transaction(fn: any, options?: TransactionOptions): Promise<any> {
    if (this.sheetsAdapter) return this.sheetsAdapter.$transaction(fn, options);
    if (Array.isArray(fn)) {
      const normalized = normalizeTransactionOptions(options, this.dialect);
      if (normalized.isolationLevel) {
        throw new Error('Transaction isolationLevel is only supported for callback $transaction(fn, options)');
      }
      return Promise.all(fn);
    }

    const normalized = normalizeTransactionOptions(options, this.dialect);
    const engineOptions: TransactionOptions | undefined =
      normalized.isolationLevel || normalized.timeoutMs !== undefined
        ? {
            ...(normalized.isolationLevel ? { isolationLevel: normalized.isolationLevel } : {}),
            ...(normalized.timeoutMs !== undefined ? { timeout: normalized.timeoutMs } : {}),
          }
        : undefined;

    const engine = await this.requireEngine();
    const handle = await engine.beginTransaction(engineOptions);
    const txAdapter = new An5AdapterTx(
      handle,
      this.dialect,
      engine.vectorSupport ?? null,
      this.vectorStrategy,
      { next: 0 },
      undefined,
      this,
    );
    return executeWithTransactionLifecycle(handle, txAdapter, fn, normalized.timeoutMs);
  }

  async $begin(options?: TransactionOptions): Promise<An5AdapterTx> {
    if (this.sheetsAdapter) {
      throw new Error('Interactive transactions are not supported by the Google Sheets adapter');
    }
    const normalized = normalizeTransactionOptions(options, this.dialect);
    const engineOptions: TransactionOptions | undefined =
      normalized.isolationLevel || normalized.timeoutMs !== undefined
        ? {
            ...(normalized.isolationLevel ? { isolationLevel: normalized.isolationLevel } : {}),
            ...(normalized.timeoutMs !== undefined ? { timeout: normalized.timeoutMs } : {}),
          }
        : undefined;
    const engine = await this.requireEngine();
    return new An5AdapterTx(
      await engine.beginTransaction(engineOptions),
      this.dialect,
      engine.vectorSupport ?? null,
      this.vectorStrategy,
      { next: 0 },
      undefined,
      this,
    );
  }

  table<T = any>(modelName: string): AdapterTableClient<T> | SheetsTableClient<T> {
    if (this.sheetsAdapter) return this.sheetsAdapter.table<T>(modelName);
    return new AdapterTableClient<T>(this, modelName);
  }

  private _listeners: Record<string, ((...args: any[]) => void)[]> = {};
  private _middlewares: An5Middleware[] = [];

  /** @internal */
  _getMiddlewares(): readonly An5Middleware[] {
    return this._middlewares ?? [];
  }

  /** @internal */
  _hasListeners(event: string): boolean {
    return Boolean(this._listeners?.[event]?.length);
  }

  $on(event: 'query', callback: (event: An5QueryEvent) => void): this;
  $on(event: 'error', callback: (event: An5ErrorEvent) => void): this;
  $on(event: 'warn' | 'info' | (string & {}), callback: (...args: any[]) => void): this;
  $on(event: string, callback: (...args: any[]) => void): this {
    if (!this._listeners[event]) this._listeners[event] = [];
    this._listeners[event].push(callback);
    return this;
  }

  $off(event: 'query', callback: (event: An5QueryEvent) => void): this;
  $off(event: 'error', callback: (event: An5ErrorEvent) => void): this;
  $off(event: 'warn' | 'info' | (string & {}), callback: (...args: any[]) => void): this;
  $off(event: string, callback: (...args: any[]) => void): this {
    if (!this._listeners[event]) return this;
    this._listeners[event] = this._listeners[event].filter(cb => cb !== callback);
    return this;
  }

  $emit(event: string, ...args: any[]): void {
    if (this._listeners[event]) {
      for (const cb of this._listeners[event]) {
        try { cb(...args); } catch {}
      }
    }
  }

  $use(middleware: An5Middleware): this {
    this._middlewares.push(middleware);
    return this;
  }

  view<T = any>(viewName: string): ViewClient<T> {
    return new ViewClient<T>(this, viewName);
  }

  async $queryProc<T = any>(procName: string, params?: Record<string, any> | any[]): Promise<T[]> {
    if (this.sheetsAdapter) throw new Error('Stored procedures are not supported by the Google Sheets adapter');
    const paramObj: Record<string, any> = {};
    let sql = '';
    if (Array.isArray(params)) {
      const placeholders = params.map((v, i) => {
        paramObj[`p_${i}`] = v;
        return `@p_${i}`;
      });
      sql = this.dialect === 'postgres' || this.dialect === 'mysql'
        ? `CALL ${procName}(${placeholders.join(', ')})`
        : `EXEC ${procName} ${placeholders.join(', ')}`;
    } else if (params && typeof params === 'object') {
      const pairs = Object.entries(params).map(([k, v]) => {
        paramObj[`p_${k}`] = v;
        return `@${k} = @p_${k}`;
      });
      sql = this.dialect === 'postgres' || this.dialect === 'mysql'
        ? `CALL ${procName}(${Object.keys(params).map(k => `@p_${k}`).join(', ')})`
        : `EXEC ${procName} ${pairs.join(', ')}`;
    } else {
      sql = this.dialect === 'postgres' || this.dialect === 'mysql'
        ? `CALL ${procName}()`
        : `EXEC ${procName}`;
    }
    return this.exec<T>(sql, paramObj);
  }

  async $executeProc(procName: string, params?: Record<string, any> | any[]): Promise<number> {
    if (this.sheetsAdapter) throw new Error('Stored procedures are not supported by the Google Sheets adapter');
    const paramObj: Record<string, any> = {};
    let sql = '';
    if (Array.isArray(params)) {
      const placeholders = params.map((v, i) => {
        paramObj[`p_${i}`] = v;
        return `@p_${i}`;
      });
      sql = this.dialect === 'postgres' || this.dialect === 'mysql'
        ? `CALL ${procName}(${placeholders.join(', ')})`
        : `EXEC ${procName} ${placeholders.join(', ')}`;
    } else if (params && typeof params === 'object') {
      const pairs = Object.entries(params).map(([k, v]) => {
        paramObj[`p_${k}`] = v;
        return `@${k} = @p_${k}`;
      });
      sql = this.dialect === 'postgres' || this.dialect === 'mysql'
        ? `CALL ${procName}(${Object.keys(params).map(k => `@p_${k}`).join(', ')})`
        : `EXEC ${procName} ${pairs.join(', ')}`;
    } else {
      sql = this.dialect === 'postgres' || this.dialect === 'mysql'
        ? `CALL ${procName}()`
        : `EXEC ${procName}`;
    }
    return this._executeRaw(sql, paramObj);
  }

  async readRange<T = any>(range: string): Promise<T[][]> {
    return this.requireSheetsAdapter().readRange<T>(range);
  }

  async writeRange(range: string, values: any[][]): Promise<void> {
    await this.requireSheetsAdapter().writeRange(range, values);
  }

  async appendRange(range: string, values: any[][]): Promise<void> {
    await this.requireSheetsAdapter().appendRange(range, values);
  }

  async listSheets(): Promise<string[]> {
    return this.requireSheetsAdapter().listSheets();
  }

  async deleteSheet(name: string): Promise<void> {
    await this.requireSheetsAdapter().deleteSheet(name);
  }
}

// ─── View Client (Read-Only) ────────────────────────────────────────────────────────

export class ViewClient<T = any> {
  private readonly tableClient: AdapterTableClient<T>;

  constructor(
    public readonly adapter: An5Adapter | An5AdapterTx,
    public readonly viewName: string,
  ) {
    this.tableClient = new AdapterTableClient<T>(adapter, viewName);
  }

  public get dialect(): Dialect { return this.tableClient.dialect; }
  public get tableName(): string { return this.tableClient.tableName; }

  async findMany(args?: { where?: any; orderBy?: any; cursor?: any; skip?: number; take?: number; select?: any; omit?: any; include?: any; distinct?: string | string[] }): Promise<T[]> {
    return this.tableClient.findMany(args);
  }

  async findFirst(args?: { where?: any; orderBy?: any; cursor?: any; skip?: number; select?: any; omit?: any; include?: any; distinct?: string | string[] }): Promise<T | null> {
    return this.tableClient.findFirst(args);
  }

  async findFirstOrThrow(args?: { where?: any; orderBy?: any; cursor?: any; skip?: number; select?: any; omit?: any; include?: any; distinct?: string | string[] }): Promise<T> {
    return this.tableClient.findFirstOrThrow(args);
  }

  async findUnique(args: { where: any; select?: any; omit?: any; include?: any }): Promise<T | null> {
    return this.tableClient.findUnique(args);
  }

  async findUniqueOrThrow(args: { where: any; select?: any; omit?: any; include?: any }): Promise<T> {
    return this.tableClient.findUniqueOrThrow(args);
  }

  async count(args?: { where?: any }): Promise<number> {
    return this.tableClient.count(args);
  }

  async aggregate(args: any): Promise<any> {
    return this.tableClient.aggregate(args);
  }

  async groupBy(args: any): Promise<any[]> {
    return this.tableClient.groupBy(args);
  }

  async vectorSearch(args: any): Promise<(T & { distance: number })[]> {
    return this.tableClient.vectorSearch(args);
  }

  async create(): Promise<never> {
    throw new Error(`View '${this.viewName}' is read-only. Mutation operations (create) are not allowed.`);
  }

  async createMany(): Promise<never> {
    throw new Error(`View '${this.viewName}' is read-only. Mutation operations (createMany) are not allowed.`);
  }

  async createManyAndReturn(): Promise<never> {
    throw new Error(`View '${this.viewName}' is read-only. Mutation operations (createManyAndReturn) are not allowed.`);
  }

  async update(): Promise<never> {
    throw new Error(`View '${this.viewName}' is read-only. Mutation operations (update) are not allowed.`);
  }

  async updateMany(): Promise<never> {
    throw new Error(`View '${this.viewName}' is read-only. Mutation operations (updateMany) are not allowed.`);
  }

  async updateManyAndReturn(): Promise<never> {
    throw new Error(`View '${this.viewName}' is read-only. Mutation operations (updateManyAndReturn) are not allowed.`);
  }

  async delete(): Promise<never> {
    throw new Error(`View '${this.viewName}' is read-only. Mutation operations (delete) are not allowed.`);
  }

  async deleteMany(): Promise<never> {
    throw new Error(`View '${this.viewName}' is read-only. Mutation operations (deleteMany) are not allowed.`);
  }

  async upsert(): Promise<never> {
    throw new Error(`View '${this.viewName}' is read-only. Mutation operations (upsert) are not allowed.`);
  }
}

// ─── Transaction-scoped adapter ────────────────────────────────────────────────────

async function executeWithTransactionLifecycle<R>(
  handle: TransactionHandle,
  txAdapter: An5AdapterTx,
  fn: (tx: An5AdapterTx) => Promise<R>,
  timeoutMs?: number,
): Promise<R> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  try {
    let result: R;
    if (timeoutMs !== undefined) {
      const timeoutErr = new Error(`Transaction timed out after ${timeoutMs}ms`);
      const fnPromise = Promise.resolve().then(() => fn(txAdapter));
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          txAdapter._abort(timeoutErr.message);
          reject(timeoutErr);
        }, timeoutMs);
        if (typeof (timer as any).unref === 'function') {
          (timer as any).unref();
        }
      });
      // Prevent unhandled rejection noise if the callback settles after timeout triggers rollback.
      fnPromise.catch(() => {});
      result = await Promise.race([fnPromise, timeoutPromise]);
      if (timedOut) throw timeoutErr;
    } else {
      result = await fn(txAdapter);
    }
    await handle.commit();
    return result;
  } catch (err) {
    try {
      await handle.rollback();
    } catch {
      // Preserve the original application/commit/timeout error when rollback fails.
    }
    throw err;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export class An5AdapterTx {
  [key: string]: any;
  private closed = false;
  private abortReason: string | null = null;

  constructor(
    private readonly handle: TransactionHandle,
    public readonly dialect: Dialect,
    private readonly parentVectorSupport: SqliteVectorSupport | null = null,
    public readonly vectorStrategy?: VectorStrategyPreference | undefined,
    private readonly savepointState: { next: number } = { next: 0 },
    private readonly parentTx?: An5AdapterTx,
    private readonly rootAdapter?: An5Adapter,
  ) {
    return createAdapterProxy(this, (name) => this.table(name));
  }

  /** @internal */
  _getMiddlewares(): readonly An5Middleware[] {
    return this.rootAdapter?._getMiddlewares() ?? [];
  }

  /** @internal */
  _hasListeners(event: string): boolean {
    return this.rootAdapter?._hasListeners(event) ?? false;
  }

  $emit(event: string, ...args: any[]): void {
    this.rootAdapter?.$emit(event, ...args);
  }

  async sqliteVectorSupport(): Promise<SqliteVectorSupport | null> {
    return this.dialect === 'sqlite' ? this.parentVectorSupport : null;
  }

  async exec<T = any>(query: string, params?: Record<string, any>): Promise<T[]> {
    this.ensureOpen();
    return runInstrumentedSql(this.dialect, this, query, params, () => this.handle.exec<T>(query, params));
  }

  async _executeRaw(query: string, params?: Record<string, any>): Promise<number> {
    this.ensureOpen();
    return runInstrumentedSql(this.dialect, this, query, params, () => this.handle.executeRaw(query, params));
  }

  async $queryRaw<T = any>(query: TemplateStringsArray | string, ...values: any[]): Promise<T[]> {
    this.ensureOpen();
    return executeParameterizedRaw(
      this._getMiddlewares(),
      'queryRaw',
      this.dialect,
      this,
      query,
      values,
      (sqlText, params) => this.handle.exec<T>(sqlText, params),
    );
  }

  async $queryRawUnsafe<T = any>(query: string, ...values: any[]): Promise<T[]> {
    this.ensureOpen();
    return executeParameterizedRaw(
      this._getMiddlewares(),
      'queryRaw',
      this.dialect,
      this,
      query,
      values,
      (sqlText, params) => this.handle.exec<T>(sqlText, params),
    );
  }

  async $executeRaw(query: TemplateStringsArray | string, ...values: any[]): Promise<number> {
    this.ensureOpen();
    return executeParameterizedRaw(
      this._getMiddlewares(),
      'executeRaw',
      this.dialect,
      this,
      query,
      values,
      (sqlText, params) => this.handle.executeRaw(sqlText, params),
    );
  }

  async $executeRawUnsafe(query: string, ...values: any[]): Promise<number> {
    return this.$executeRaw(query, ...values);
  }

  /** Nested savepoint transaction sharing the outer connection. */
  async $transaction<R>(fn: (tx: An5AdapterTx) => Promise<R>, options?: TransactionOptions): Promise<R>;
  async $transaction<R>(list: Promise<R>[], options?: TransactionOptions): Promise<R[]>;
  async $transaction(fn: any, options?: TransactionOptions): Promise<any> {
    this.ensureOpen();
    const normalized = normalizeTransactionOptions(options, this.dialect);
    if (normalized.isolationLevel) {
      throw new Error('Nested savepoint transactions cannot change transaction isolationLevel');
    }
    if (Array.isArray(fn)) {
      return Promise.all(fn);
    }

    const spHandle = await this.createSavepointHandle();
    const childTx = new An5AdapterTx(
      spHandle,
      this.dialect,
      this.parentVectorSupport,
      this.vectorStrategy,
      this.savepointState,
      this,
      this.rootAdapter,
    );
    return executeWithTransactionLifecycle(spHandle, childTx, fn, normalized.timeoutMs);
  }

  /** Interactive nested savepoint returning a scoped handle with $commit / $rollback. */
  async $begin(options?: TransactionOptions): Promise<An5AdapterTx> {
    this.ensureOpen();
    const normalized = normalizeTransactionOptions(options, this.dialect);
    if (normalized.isolationLevel) {
      throw new Error('Nested savepoint transactions cannot change transaction isolationLevel');
    }
    const spHandle = await this.createSavepointHandle();
    return new An5AdapterTx(
      spHandle,
      this.dialect,
      this.parentVectorSupport,
      this.vectorStrategy,
      this.savepointState,
      this,
      this.rootAdapter,
    );
  }

  async $commit(): Promise<void> {
    this.ensureOpen();
    this.closed = true;
    await this.handle.commit();
  }

  async $rollback(): Promise<void> {
    this.ensureOpen();
    this.closed = true;
    await this.handle.rollback();
  }

  table<T = any>(modelName: string): AdapterTableClient<T> {
    return new AdapterTableClient<T>(this, modelName);
  }

  view<T = any>(viewName: string): ViewClient<T> {
    return new ViewClient<T>(this, viewName);
  }

  /** @internal */
  _abort(reason: string): void {
    this.closed = true;
    this.abortReason = reason;
  }

  /** @internal */
  ensureOpen(): void {
    this.parentTx?.ensureOpen();
    if (this.closed) throw new Error(this.abortReason ?? 'Transaction is already closed');
  }

  private async createSavepointHandle(): Promise<TransactionHandle> {
    const savepointName = `an5_sp_${++this.savepointState.next}`;
    const isMssql = this.dialect === 'mssql';
    await this.handle.executeRaw(isMssql ? `SAVE TRANSACTION ${savepointName}` : `SAVEPOINT ${savepointName}`);
    let settled = false;

    return {
      exec: async <T>(q: string, p?: Record<string, any>) => {
        this.ensureOpen();
        return this.handle.exec<T>(q, p);
      },
      executeRaw: async (q: string, p?: Record<string, any>) => {
        this.ensureOpen();
        return this.handle.executeRaw(q, p);
      },
      commit: async () => {
        if (settled) return;
        settled = true;
        if (!isMssql) {
          await this.handle.executeRaw(`RELEASE SAVEPOINT ${savepointName}`);
        }
      },
      rollback: async () => {
        if (settled) return;
        settled = true;
        if (isMssql) {
          await this.handle.executeRaw(`ROLLBACK TRANSACTION ${savepointName}`);
        } else {
          try {
            await this.handle.executeRaw(`ROLLBACK TO SAVEPOINT ${savepointName}`);
          } finally {
            await this.handle.executeRaw(`RELEASE SAVEPOINT ${savepointName}`).catch(() => {});
          }
        }
      },
    };
  }
}

// ─── Table Client ──────────────────────────────────────────────────────────────────

export class AdapterTableClient<T = any> {
  constructor(
    public readonly adapter: An5Adapter | An5AdapterTx,
    public readonly modelName: string,
  ) { }

  public get dialect(): Dialect { return this.adapter.dialect; }

  public get tableName(): string {
    return quoteTable(this.mappedTableName, this.dialect);
  }

  /** The table name this model maps to, before any quoting is applied. */
  private get mappedTableName(): string {
    const name = this.modelName;
    let t = name;
    const modelToTable = getModelToTable();
    if (modelToTable[name]) t = modelToTable[name];
    else {
      const camel = name.charAt(0).toLowerCase() + name.slice(1);
      if (modelToTable[camel]) t = modelToTable[camel];
      else {
        const lower = name.toLowerCase();
        if (modelToTable[lower]) t = modelToTable[lower];
      }
    }
    return t;
  }

  /**
   * The bare table name, for helpers that take a string literal. `@@map` values
   * may be pre-quoted or schema-qualified, neither of which `pragma_table_info`
   * accepts, so the last segment is unwrapped here.
   */
  public get rawTableName(): string {
    const parts = splitQualifiedTableName(this.mappedTableName);
    const last = parts[parts.length - 1] ?? this.mappedTableName;
    return unwrapIdentifier(last);
  }

  private get nolock(): string {
    return this.dialect === 'mssql' ? ' WITH (NOLOCK)' : '';
  }

  /** Build the shared context used by parseWhere to resolve relations and self references. */
  private whereContext(): WhereContext {
    return {
      relationMap: getRelationMap(),
      modelToTable: getModelToTable(),
      modelFields: getModelFieldsMap(),
      selfRef: this.tableName,
    };
  }

  private async doExec<U = any>(query: string, params?: Record<string, any>): Promise<U[]> {
    return this.adapter.exec<U>(query, params);
  }

  private async doExecuteRaw(query: string, params?: Record<string, any>): Promise<number> {
    return this.adapter._executeRaw(query, params);
  }

  /**
   * Encode `VECTOR(n)` and `JSON`/`JSONB` column values for storage across SQL drivers:
   * - `VECTOR(n)` -> float32 BLOBs on SQLite, or JSON vector literals (`"[0.1,0.2]"`)
   *   for PostgreSQL `pgvector` and MSSQL `VECTOR(n)`.
   * - `JSON`/`JSONB` -> JSON strings so JS arrays/objects/primitives bind safely on
   *   SQLite, MySQL, MSSQL, and PostgreSQL (avoiding `pg` `{...}` array coercion).
   */
  private encodeVectorFields(data: Record<string, any>, unwrapSet = false): Record<string, any> {
    if (this.dialect !== 'sqlite' && this.dialect !== 'postgres' && this.dialect !== 'mysql' && this.dialect !== 'mssql') {
      return data;
    }
    const fields = getFieldsForModel(this.modelName);
    const fieldNames = Object.keys(fields);
    if (fieldNames.length === 0) return data;
    const vectorFields = (this.dialect === 'sqlite' || this.dialect === 'postgres' || this.dialect === 'mssql')
      ? fieldNames.filter((name) => isVectorField(fields[name]))
      : [];
    const jsonFields = fieldNames.filter((name) => !isVectorField(fields[name]) && isJsonFieldDef(fields[name]));
    if (vectorFields.length === 0 && jsonFields.length === 0) return data;

    const { encodeVector } = (this.dialect === 'sqlite' && vectorFields.length > 0)
      ? require('./sqlite/vector')
      : { encodeVector: null };
    const out = { ...data };
    for (const name of vectorFields) {
      const value = out[name];
      if (needsVectorEncoding(value)) {
        const parsed = Array.from(value as ArrayLike<number>, (item) => Number(item));
        if (parsed.length === 0) continue;
        for (const item of parsed) {
          if (!Number.isFinite(item)) throw new TypeError('Vector elements must be finite numbers');
        }
        out[name] = encodeVector ? encodeVector(parsed) : JSON.stringify(parsed);
      }
    }
    for (const name of jsonFields) {
      if (!(name in out)) continue;
      const value = out[name];
      if (
        unwrapSet
        && value
        && typeof value === 'object'
        && !Array.isArray(value)
        && Object.keys(value).length === 1
        && 'set' in value
      ) {
        out[name] = { set: encodeJsonColumnValue((value as any).set) };
      } else {
        out[name] = encodeJsonColumnValue(value);
      }
    }
    return out;
  }

  /** Decode `VECTOR(n)` arrays and stored `JSON`/`JSONB` strings after a read. */
  private decodeVectorFields<T>(rows: T[]): T[] {
    if (
      (this.dialect !== 'sqlite' && this.dialect !== 'postgres' && this.dialect !== 'mysql' && this.dialect !== 'mssql')
      || !Array.isArray(rows)
      || rows.length === 0
    ) {
      return rows;
    }
    const fields = getFieldsForModel(this.modelName);
    const fieldNames = Object.keys(fields);
    if (fieldNames.length === 0) return rows;
    const vectorFields = (this.dialect === 'sqlite' || this.dialect === 'postgres' || this.dialect === 'mssql')
      ? fieldNames.filter((name) => isVectorField(fields[name]))
      : [];
    const jsonFields = fieldNames.filter((name) => !isVectorField(fields[name]) && isJsonFieldDef(fields[name]));
    if (vectorFields.length === 0 && jsonFields.length === 0) return rows;
    return rows.map((row: any) => {
      if (!row || typeof row !== 'object') return row;
      let changed = false;
      const out: any = { ...row };
      for (const name of vectorFields) {
        if (!(name in out)) continue;
        const decoded = decodeVector(out[name]);
        if (decoded) {
          out[name] = decoded;
          changed = true;
        }
      }
      for (const name of jsonFields) {
        if (!(name in out)) continue;
        const rawVal = out[name];
        if (typeof rawVal === 'string') {
          const trimmed = rawVal.trim();
          if (trimmed.length > 0) {
            try {
              out[name] = JSON.parse(rawVal);
              changed = true;
            } catch {
              // Keep non-JSON strings intact
            }
          }
        }
      }
      return changed ? out : row;
    });
  }

  private buildSelectQuery(
    cols: string,
    fromTarget: string,
    whereSql: string,
    orderSql: string,
    skip?: number,
    take?: number,
  ): string {
    const hasSkip = skip !== undefined && skip !== null;
    let query: string;
    if (take !== undefined && !hasSkip) {
      if (this.dialect === 'postgres' || this.dialect === 'mysql' || this.dialect === 'sqlite') {
        query = `SELECT ${cols} FROM ${fromTarget}`;
        if (whereSql) query += ` WHERE ${whereSql}`;
        if (orderSql) query += ` ${orderSql}`;
        query += ` LIMIT ${take}`;
      } else {
        query = `SELECT TOP (${take}) ${cols} FROM ${fromTarget}`;
        if (whereSql) query += ` WHERE ${whereSql}`;
        if (orderSql) query += ` ${orderSql}`;
      }
    } else if (hasSkip) {
      if (this.dialect === 'postgres' || this.dialect === 'mysql' || this.dialect === 'sqlite') {
        query = `SELECT ${cols} FROM ${fromTarget}`;
        if (whereSql) query += ` WHERE ${whereSql}`;
        if (orderSql) query += ` ${orderSql}`;
        const limit = take ?? (this.dialect === 'sqlite' ? '-1' : this.dialect === 'mysql' ? '18446744073709551615' : 'ALL');
        query += ` LIMIT ${limit} OFFSET ${skip}`;
      } else {
        // mssql requires ORDER BY before OFFSET/FETCH
        query = `SELECT ${cols} FROM ${fromTarget}`;
        if (whereSql) query += ` WHERE ${whereSql}`;
        query += ` ${orderSql || 'ORDER BY (SELECT NULL)'}`;
        query += ` OFFSET ${skip} ROWS`;
        if (take !== undefined) {
          query += ` FETCH NEXT ${take} ROWS ONLY`;
        }
      }
    } else {
      query = `SELECT ${cols} FROM ${fromTarget}`;
      if (whereSql) query += ` WHERE ${whereSql}`;
      if (orderSql) query += ` ${orderSql}`;
    }
    return query;
  }

  private invokeInternal<R>(methodName: string, internalFn: (args: any) => Promise<R>, args?: any): Promise<R> {
    return Object.prototype.hasOwnProperty.call(this, methodName)
      ? (this as any)[methodName](args)
      : internalFn.call(this, args);
  }

  private withMiddleware<R>(action: string, args: any, handler: (finalArgs: any) => Promise<R>): Promise<R> {
    const middlewares = this.adapter._getMiddlewares?.() ?? [];
    if (middlewares.length === 0) {
      return handler(args);
    }
    return runMiddlewareChain(middlewares, this.modelName, action, args, handler);
  }

  async findMany(args?: { where?: any; orderBy?: any; cursor?: any; skip?: number; take?: number; select?: any; omit?: any; include?: any; distinct?: string | string[] }): Promise<T[]> {
    return this.withMiddleware('findMany', args, (nextArgs) => this._findMany(nextArgs));
  }

  private async _findMany(args?: { where?: any; orderBy?: any; cursor?: any; skip?: number; take?: number; select?: any; omit?: any; include?: any; distinct?: string | string[] }): Promise<T[]> {
    const params: Record<string, any> = {};
    const fields = getFieldsForModel(this.modelName);
    const distinctCols = normalizeDistinctFields(args?.distinct, this.modelName, fields);
    const omittedCols = normalizeOmitFields(args?.omit, this.modelName, fields, args?.select);
    const whereCtx = this.whereContext();
    const cursorMeta = args?.cursor !== undefined && args?.cursor !== null
      ? normalizeCursorPagination(args.cursor, args?.skip, args?.take)
      : null;

    let anchorPred = '';
    if (cursorMeta) {
      anchorPred = parseWhere(this.modelName, args?.cursor, params, this.dialect, 'cur_', whereCtx);
      if (!anchorPred) {
        throw new Error('cursor must be a non-empty filter object');
      }
    }
    const whereSql = parseWhere(this.modelName, args?.where, params, this.dialect, '', whereCtx);
    const orderSql = buildOrderBy(args?.orderBy, this.dialect);
    const take = args?.take;
    const skip = args?.skip;

    if (!cursorMeta && take === 0) {
      return [];
    }

    let cols = "*";
    const hasInclude = Boolean(args?.include && typeof args.include === 'object' && Object.keys(args.include).length > 0);
    if (args?.select && typeof args.select === "object") {
      const relationKeys = getRelationsForModel(this.modelName);
      const selectKeys = Array.isArray(args.select) ? args.select : Object.keys(args.select).filter(k => args.select[k] === true);
      const hasRelationSelect = selectKeys.some(k => k === '_count' || relationKeys[k]);
      const selectedKeys = selectKeys.filter(k => typeof k === 'string' && (Object.keys(fields).length === 0 || fields[k]));
      if (selectedKeys.length > 0 && !hasRelationSelect && !hasInclude) {
        cols = selectedKeys.map(k => quote(k, this.dialect)).join(", ");
      }
    } else if (omittedCols.length > 0 && Object.keys(fields).length > 0) {
      const omittedSet = new Set(omittedCols);
      const requiredJoinKeys = hasInclude ? collectIncludeJoinKeys(this.modelName, args?.include) : new Set<string>();
      const keepKeys = Object.keys(fields).filter(k => !omittedSet.has(k) || requiredJoinKeys.has(k));
      if (keepKeys.length > 0) {
        cols = keepKeys.map(k => quote(k, this.dialect)).join(", ");
      }
    }

    let query = '';
    if (cursorMeta) {
      if (cursorMeta.hasTake && cursorMeta.take === 0) {
        return [];
      }
      let effectiveOrderSql = orderSql;
      if (!effectiveOrderSql) {
        const defaultCol = resolveIdField(fields) || Object.keys(fields)[0] || Object.keys(args?.cursor || {})[0] || 'id';
        effectiveOrderSql = `ORDER BY ${quote(defaultCol, this.dialect)} ASC`;
      }
      const ordCol = quote('__an5_c_ord', this.dialect);
      const posCol = quote('__an5_c_pos', this.dialect);
      const ordAlias = quote('__an5_c_src', this.dialect);
      const winAlias = quote('__an5_c_win', this.dialect);

      let cursorSource = `${this.tableName}${this.nolock}`;
      let cursorSourceWhere = whereSql ? ` WHERE ${whereSql}` : '';
      if (distinctCols.length > 0) {
        const rnCol = quote('__an5_rn', this.dialect);
        const partitionBy = distinctCols.map(c => quote(c, this.dialect)).join(', ');
        const windowOrder = ` ${effectiveOrderSql}`;
        const distinctInner = `SELECT *, ROW_NUMBER() OVER (PARTITION BY ${partitionBy}${windowOrder}) AS ${rnCol} FROM ${this.tableName}${this.nolock}${whereSql ? ` WHERE ${whereSql}` : ''}`;
        const distinctAlias = quote('__an5_distinct', this.dialect);
        cursorSource = `(${distinctInner}) AS ${distinctAlias}`;
        cursorSourceWhere = ` WHERE ${rnCol} = 1`;
      }

      const orderedSub = `SELECT *, ROW_NUMBER() OVER (${effectiveOrderSql}) AS ${ordCol} FROM ${cursorSource}${cursorSourceWhere}`;
      const windowedSub = `SELECT *, MIN(CASE WHEN ${anchorPred} THEN ${ordCol} END) OVER () AS ${posCol} FROM (${orderedSub}) AS ${ordAlias}`;
      let rangeSql: string;
      if (cursorMeta.isBackward) {
        const upperExpr = cursorMeta.skip > 0 ? `${posCol} - ${cursorMeta.skip}` : posCol;
        const lowerOffset = cursorMeta.skip + cursorMeta.absTake - 1;
        const lowerExpr = lowerOffset > 0 ? `${posCol} - ${lowerOffset}` : posCol;
        rangeSql = `${ordCol} >= ${lowerExpr} AND ${ordCol} <= ${upperExpr}`;
      } else if (cursorMeta.hasTake) {
        const lowerExpr = cursorMeta.skip > 0 ? `${posCol} + ${cursorMeta.skip}` : posCol;
        const upperOffset = cursorMeta.skip + cursorMeta.absTake;
        const upperExpr = upperOffset > 0 ? `${posCol} + ${upperOffset}` : posCol;
        rangeSql = `${ordCol} >= ${lowerExpr} AND ${ordCol} < ${upperExpr}`;
      } else {
        const lowerExpr = cursorMeta.skip > 0 ? `${posCol} + ${cursorMeta.skip}` : posCol;
        rangeSql = `${ordCol} >= ${lowerExpr}`;
      }
      query = `SELECT ${cols} FROM (${windowedSub}) AS ${winAlias} WHERE ${posCol} IS NOT NULL AND ${rangeSql} ORDER BY ${ordCol} ASC`;
    } else if (distinctCols.length > 0) {
      const rnCol = quote('__an5_rn', this.dialect);
      const partitionBy = distinctCols.map(c => quote(c, this.dialect)).join(', ');
      const windowOrder = orderSql ? ` ${orderSql}` : (this.dialect === 'mssql' ? ' ORDER BY (SELECT NULL)' : '');
      const inner = `SELECT *, ROW_NUMBER() OVER (PARTITION BY ${partitionBy}${windowOrder}) AS ${rnCol} FROM ${this.tableName}${this.nolock}${whereSql ? ` WHERE ${whereSql}` : ''}`;
      const distinctAlias = quote('__an5_distinct', this.dialect);
      query = this.buildSelectQuery(cols, `(${inner}) AS ${distinctAlias}`, `${rnCol} = 1`, orderSql, skip, take);
    } else {
      query = this.buildSelectQuery(cols, `${this.tableName}${this.nolock}`, whereSql, orderSql, skip, take);
    }

    let rawRows = await this.doExec<T>(query, params);
    if (distinctCols.length > 0 || cursorMeta) {
      rawRows = rawRows.map((row: any) => {
        if (!row || typeof row !== 'object') return row;
        if (!('__an5_rn' in row) && !('__an5_c_ord' in row) && !('__an5_c_pos' in row)) return row;
        const { __an5_rn, __an5_c_ord, __an5_c_pos, ...rest } = row;
        return rest as T;
      });
    }
    const rows = this.decodeVectorFields(rawRows);

    if (args?.include) {
      await resolveIncludes(this.modelName, rows, args.include, this.adapter);
    }
    if (args?.select && typeof args.select === 'object') {
      if (hasRelationSelection(this.modelName, args.select)) {
        await resolveIncludes(this.modelName, rows, args.select, this.adapter);
      }
      return rows.map((r: any) => projectFields(r, args.select, collectIncludeKeys(args?.include)));
    }
    if (omittedCols.length > 0) {
      return rows.map((r: any) => omitFields(r, omittedCols));
    }

    return rows;
  }

  async findFirst(args?: { where?: any; orderBy?: any; cursor?: any; skip?: number; select?: any; omit?: any; include?: any; distinct?: string | string[] }): Promise<T | null> {
    return this.withMiddleware('findFirst', args, (nextArgs) => this._findFirst(nextArgs));
  }

  private async _findFirst(args?: { where?: any; orderBy?: any; cursor?: any; skip?: number; select?: any; omit?: any; include?: any; distinct?: string | string[] }): Promise<T | null> {
    const rows = await this._findMany({ ...args, take: 1 });
    return rows[0] ?? null;
  }

  async findFirstOrThrow(args?: { where?: any; orderBy?: any; cursor?: any; skip?: number; select?: any; omit?: any; include?: any; distinct?: string | string[] }): Promise<T> {
    return this.withMiddleware('findFirstOrThrow', args, (nextArgs) => this._findFirstOrThrow(nextArgs));
  }

  private async _findFirstOrThrow(args?: { where?: any; orderBy?: any; cursor?: any; skip?: number; select?: any; omit?: any; include?: any; distinct?: string | string[] }): Promise<T> {
    const row = await this._findFirst(args);
    if (row === null) {
      throw new An5NotFoundError(`No ${this.modelName} record found`, this.modelName);
    }
    return row;
  }

  async findUnique(args: { where: any; select?: any; omit?: any; include?: any }): Promise<T | null> {
    return this.withMiddleware('findUnique', args, (nextArgs) => this._findUnique(nextArgs));
  }

  private async _findUnique(args: { where: any; select?: any; omit?: any; include?: any }): Promise<T | null> {
    return this._findFirst({ where: args.where, select: args.select, omit: args.omit, include: args.include });
  }

  async findUniqueOrThrow(args: { where: any; select?: any; omit?: any; include?: any }): Promise<T> {
    return this.withMiddleware('findUniqueOrThrow', args, (nextArgs) => this._findUniqueOrThrow(nextArgs));
  }

  private async _findUniqueOrThrow(args: { where: any; select?: any; omit?: any; include?: any }): Promise<T> {
    const row = await this._findUnique(args);
    if (row === null) {
      throw new An5NotFoundError(`No ${this.modelName} record found`, this.modelName);
    }
    return row;
  }

  async count(args?: { where?: any }): Promise<number> {
    return this.withMiddleware('count', args, (nextArgs) => this._count(nextArgs));
  }

  private async _count(args?: { where?: any }): Promise<number> {
    const params: Record<string, any> = {};
    const whereSql = parseWhere(this.modelName, args?.where, params, this.dialect, '', this.whereContext());
    let query = `SELECT COUNT(*) AS ${quote('cnt', this.dialect)} FROM ${this.tableName}${this.nolock}`;
    if (whereSql) query += ` WHERE ${whereSql}`;
    const rows = await this.doExec<any>(query, params);
    return Number(rows[0]?.cnt ?? rows[0]?.CNT ?? 0);
  }

  private async finalizeMutationRows(
    rows: any[],
    args: { include?: any; select?: any },
    omittedCols: string[],
  ): Promise<T[]> {
    if (rows.length === 0) return [];
    if (args.include) {
      await resolveIncludes(this.modelName, rows, args.include, this.adapter);
    }
    if (args.select) {
      if (!Array.isArray(args.select)) {
        await resolveIncludes(this.modelName, rows, args.select, this.adapter);
      }
      const preserveKeys = collectIncludeKeys(args.include);
      return rows.map((row) => projectFields(row, args.select, preserveKeys)) as T[];
    }
    if (omittedCols.length > 0) {
      return rows.map((row) => omitFields(row, omittedCols)) as T[];
    }
    return rows as T[];
  }

  private prepareCreateManyBatch(data: Partial<T>[]): {
    hasRelationWrites: boolean;
    preparedRows: Record<string, any>[];
    firstCols: string[];
    sameColumns: boolean;
  } {
    const modelRelations = getRelationsForModel(this.modelName);
    const fields = getFieldsForModel(this.modelName);
    const idFieldName = resolveIdField(fields);
    const generatesId = isAutoStringIdField(fields, idFieldName);

    let hasRelationWrites = false;
    const preparedRows = data.map((row) => {
      const copy: Record<string, any> = { ...(row as any) };
      for (const key of Object.keys(copy)) {
        const val = copy[key];
        if (modelRelations[key] && typeof val === 'object' && val !== null && !(val instanceof Date)) {
          hasRelationWrites = true;
          break;
        }
      }
      if (!hasRelationWrites && idFieldName && generatesId && !copy[idFieldName]) {
        copy[idFieldName] = generateUUID();
      }
      return copy;
    });

    const firstRow = preparedRows[0];
    if (firstRow === undefined) {
      return { hasRelationWrites, preparedRows, firstCols: [], sameColumns: false };
    }
    const firstCols = Object.keys(firstRow).filter(k => firstRow[k] !== undefined);
    const sameColumns = preparedRows.every(row => {
      const cols = Object.keys(row).filter(k => row[k] !== undefined);
      return cols.length === firstCols.length && firstCols.every(col => cols.includes(col));
    });
    return { hasRelationWrites, preparedRows, firstCols, sameColumns };
  }

  async create(args: { data: Partial<T> | any; include?: any; select?: any; omit?: any }): Promise<T> {
    return this.withMiddleware('create', args, (nextArgs) => this._create(nextArgs));
  }

  private async _create(args: { data: Partial<T> | any; include?: any; select?: any; omit?: any }): Promise<T> {
    const fields = getFieldsForModel(this.modelName);
    const omittedCols = normalizeOmitFields(args.omit, this.modelName, fields, args.select);
    const modelRelations = getRelationsForModel(this.modelName);
    const rawData = { ...args.data };
    const relationWrites: Record<string, any> = {};

    for (const key of Object.keys(rawData)) {
      if (modelRelations[key] && typeof rawData[key] === 'object' && rawData[key] !== null && !(rawData[key] instanceof Date)) {
        relationWrites[key] = rawData[key];
        delete rawData[key];
      }
    }

    const idFieldName = resolveIdField(fields);
    if (Object.keys(relationWrites).length > 0) {
      await prepareParentFkRelationWrites(this.modelName, relationWrites, rawData, this.adapter, null, false);
    }

    const data: any = this.encodeVectorFields(rawData);
    if (idFieldName && isAutoStringIdField(fields, idFieldName) && !data[idFieldName]) {
      data[idFieldName] = generateUUID();
    }

    const hasExplicitOrGeneratedId = Boolean(idFieldName && data[idFieldName] !== undefined && data[idFieldName] !== null);
    const cols = Object.keys(data).filter(k => data[k] !== undefined);
    const params: Record<string, any> = {};
    const vals: string[] = [];

    for (const col of cols) {
      const p = `c_${col}`;
      params[p] = data[col];
      vals.push(`@${p}`);
    }

    const quotedCols = cols.map(c => quote(c, this.dialect)).join(', ');
    const baseInsertSql = cols.length > 0
      ? `INSERT INTO ${this.tableName} (${quotedCols}) VALUES (${vals.join(', ')})`
      : this.dialect === 'mysql'
        ? `INSERT INTO ${this.tableName} () VALUES ()`
        : `INSERT INTO ${this.tableName} DEFAULT VALUES`;

    let createdRecord: any = null;
    if (hasExplicitOrGeneratedId) {
      await this.doExec(baseInsertSql, params);
      createdRecord = (await this._findFirst({ where: { [idFieldName!]: data[idFieldName!] } })) as any;
    } else if (this.dialect === 'postgres' || this.dialect === 'sqlite') {
      const rows = this.decodeVectorFields(await this.doExec<any>(`${baseInsertSql} RETURNING *`, params));
      if (Array.isArray(rows) && rows.length > 0 && rows[0]) {
        createdRecord = rows[0];
      }
    } else if (this.dialect === 'mssql') {
      const mssqlInsert = cols.length > 0
        ? `INSERT INTO ${this.tableName} (${quotedCols}) OUTPUT INSERTED.* VALUES (${vals.join(', ')})`
        : `INSERT INTO ${this.tableName} OUTPUT INSERTED.* DEFAULT VALUES`;
      try {
        const rows = this.decodeVectorFields(await this.doExec<any>(mssqlInsert, params));
        if (Array.isArray(rows) && rows.length > 0 && rows[0]) {
          createdRecord = rows[0];
        }
      } catch (err: any) {
        if (!/OUTPUT clause without an INTO clause/i.test(String(err?.message || ''))) {
          throw err;
        }
        await this.doExec(baseInsertSql, params);
      }
    } else if (this.dialect === 'mysql') {
      const execRes: any = await this.doExec(baseInsertSql, params);
      const insertId = execRes && !Array.isArray(execRes) ? execRes.insertId : undefined;
      const hasInsertId = insertId !== undefined && insertId !== null && (typeof insertId === 'bigint' ? insertId !== 0n : Number(insertId) !== 0);
      if (idFieldName && hasInsertId) {
        createdRecord = (await this._findFirst({ where: { [idFieldName]: insertId } })) as any;
      }
    } else {
      await this.doExec(baseInsertSql, params);
    }

    if (!createdRecord) {
      const fallbackWhere: Record<string, any> = {};
      for (const col of cols) {
        if (isJsonFieldDef(fields[col])) continue;
        const val = data[col];
        if (val !== undefined && !Buffer.isBuffer(val) && !(val instanceof Uint8Array)) {
          fallbackWhere[col] = val;
        }
      }
      createdRecord = (await this._findFirst({
        where: Object.keys(fallbackWhere).length > 0 ? fallbackWhere : undefined,
        ...(idFieldName ? { orderBy: { [idFieldName]: 'desc' } } : {}),
      })) as any;
    }

    // Handle nested relation writes
    if (Object.keys(relationWrites).length > 0) {
      await applyNestedRelationWrites(this.modelName, createdRecord, relationWrites, this.adapter);
    }

    const [finalized] = await this.finalizeMutationRows([createdRecord], args, omittedCols);
    return finalized as T;
  }

  async createMany(args: { data: Partial<T>[]; skipDuplicates?: boolean }): Promise<{ count: number }> {
    return this.withMiddleware('createMany', args, (nextArgs) => this._createMany(nextArgs));
  }

  private async _createMany(args: { data: Partial<T>[]; skipDuplicates?: boolean }): Promise<{ count: number }> {
    if (args.data.length === 0) return { count: 0 };

    const { hasRelationWrites, preparedRows, firstCols, sameColumns } = this.prepareCreateManyBatch(args.data);
    if (preparedRows.length === 0) return { count: 0 };

    const hasExecuteRaw = typeof (this.adapter as any)._executeRaw === 'function';
    const supportsConflictDoNothing = hasExecuteRaw && (this.dialect === 'postgres' || this.dialect === 'sqlite');

    // Batch homogeneous inserts (including PG/SQLite `ON CONFLICT DO NOTHING` so
    // duplicate skips inside a PostgreSQL transaction never abort with 25P02).
    if (!hasRelationWrites && firstCols.length > 0 && sameColumns && hasExecuteRaw && (!args.skipDuplicates || supportsConflictDoNothing)) {
      const maxBatchRows = Math.max(1, Math.floor(900 / firstCols.length));
      const conflictClause = args.skipDuplicates ? ' ON CONFLICT DO NOTHING' : '';
      const quotedCols = firstCols.map(c => quote(c, this.dialect)).join(', ');
      let inserted = 0;

      for (let offset = 0; offset < preparedRows.length; offset += maxBatchRows) {
        const chunk = preparedRows.slice(offset, offset + maxBatchRows);
        const params: Record<string, any> = {};
        const rowPlaceholders: string[] = [];

        for (let r = 0; r < chunk.length; r++) {
          const encoded = this.encodeVectorFields(chunk[r]!);
          const vals = firstCols.map(col => {
            const p = bindParam(params, `r${r}_${sanitizeParamName(col)}`, encoded[col] ?? null);
            return `@${p}`;
          });
          rowPlaceholders.push(`(${vals.join(', ')})`);
        }

        const query = `INSERT INTO ${this.tableName} (${quotedCols}) VALUES ${rowPlaceholders.join(', ')}${conflictClause}`;
        const rowCount = await this.doExecuteRaw(query, params);
        inserted += args.skipDuplicates ? Number(rowCount ?? 0) : chunk.length;
      }

      return { count: inserted };
    }

    // Row-by-row fallback (use SAVEPOINT inside active PG transactions to avoid 25P02)
    const usePostgresSavepoint =
      this.dialect === 'postgres' && args.skipDuplicates === true && this.adapter instanceof An5AdapterTx;
    let count = 0;
    for (const row of preparedRows) {
      if (usePostgresSavepoint) {
        await this.doExecuteRaw('SAVEPOINT an5_skip_dup');
        try {
          await this.invokeInternal('create', this._create, { data: row });
          await this.doExecuteRaw('RELEASE SAVEPOINT an5_skip_dup');
          count++;
        } catch (e) {
          if (!isDuplicateKeyError(e, this.dialect)) {
            await this.doExecuteRaw('ROLLBACK TO SAVEPOINT an5_skip_dup').catch(() => undefined);
            throw e;
          }
          await this.doExecuteRaw('ROLLBACK TO SAVEPOINT an5_skip_dup');
          await this.doExecuteRaw('RELEASE SAVEPOINT an5_skip_dup');
        }
      } else {
        try { await this.invokeInternal('create', this._create, { data: row }); count++; }
        catch (e) { if (!args.skipDuplicates || !isDuplicateKeyError(e, this.dialect)) throw e; }
      }
    }
    return { count };
  }

  async createManyAndReturn(args: {
    data: Partial<T>[];
    skipDuplicates?: boolean;
    include?: any;
    select?: any;
    omit?: any;
  }): Promise<T[]> {
    return this.withMiddleware('createManyAndReturn', args, (nextArgs) => this._createManyAndReturn(nextArgs));
  }

  private async _createManyAndReturn(args: {
    data: Partial<T>[];
    skipDuplicates?: boolean;
    include?: any;
    select?: any;
    omit?: any;
  }): Promise<T[]> {
    const fields = getFieldsForModel(this.modelName);
    const omittedCols = normalizeOmitFields(args.omit, this.modelName, fields, args.select);
    if (args.data.length === 0) return [];

    const { hasRelationWrites, preparedRows, firstCols, sameColumns } = this.prepareCreateManyBatch(args.data);
    if (preparedRows.length === 0) return [];

    const hasExecuteRaw = typeof (this.adapter as any)._executeRaw === 'function';
    const supportsBatchReturning =
      !hasRelationWrites
      && firstCols.length > 0
      && sameColumns
      && hasExecuteRaw
      && (
        this.dialect === 'postgres'
        || this.dialect === 'sqlite'
        || (this.dialect === 'mssql' && !args.skipDuplicates)
      );

    let createdRows: any[] = [];
    let fallbackOffset = 0;

    if (supportsBatchReturning) {
      const maxBatchRows = Math.max(1, Math.floor(900 / firstCols.length));
      const quotedCols = firstCols.map(c => quote(c, this.dialect)).join(', ');
      const outputPrefix = this.dialect === 'mssql' ? ' OUTPUT INSERTED.*' : '';
      const returningSuffix = (this.dialect === 'postgres' || this.dialect === 'sqlite')
        ? `${args.skipDuplicates ? ' ON CONFLICT DO NOTHING' : ''} RETURNING *`
        : '';

      for (let offset = 0; offset < preparedRows.length; offset += maxBatchRows) {
        const chunk = preparedRows.slice(offset, offset + maxBatchRows);
        const params: Record<string, any> = {};
        const rowPlaceholders: string[] = [];

        for (let r = 0; r < chunk.length; r++) {
          const encoded = this.encodeVectorFields(chunk[r]!);
          const vals = firstCols.map(col => {
            const p = bindParam(params, `r${r}_${sanitizeParamName(col)}`, encoded[col] ?? null);
            return `@${p}`;
          });
          rowPlaceholders.push(`(${vals.join(', ')})`);
        }

        const query = `INSERT INTO ${this.tableName} (${quotedCols})${outputPrefix} VALUES ${rowPlaceholders.join(', ')}${returningSuffix}`;
        try {
          const rows = this.decodeVectorFields(await this.doExec<any>(query, params));
          createdRows.push(...rows);
          fallbackOffset = offset + chunk.length;
        } catch (err: any) {
          if (this.dialect === 'mssql' && /OUTPUT clause without an INTO clause/i.test(String(err?.message || ''))) {
            fallbackOffset = offset;
            break;
          }
          throw err;
        }
      }
    }

    if (fallbackOffset < preparedRows.length) {
      const usePostgresSavepoint =
        this.dialect === 'postgres' && args.skipDuplicates === true && this.adapter instanceof An5AdapterTx;
      for (let i = fallbackOffset; i < preparedRows.length; i++) {
        const row = preparedRows[i]!;
        if (usePostgresSavepoint) {
          await this.doExecuteRaw('SAVEPOINT an5_skip_dup');
          try {
            const created = await this.invokeInternal('create', this._create, { data: row });
            await this.doExecuteRaw('RELEASE SAVEPOINT an5_skip_dup');
            if (created) createdRows.push(created);
          } catch (e) {
            if (!isDuplicateKeyError(e, this.dialect)) {
              await this.doExecuteRaw('ROLLBACK TO SAVEPOINT an5_skip_dup').catch(() => undefined);
              throw e;
            }
            await this.doExecuteRaw('ROLLBACK TO SAVEPOINT an5_skip_dup');
            await this.doExecuteRaw('RELEASE SAVEPOINT an5_skip_dup');
          }
        } else {
          try {
            const created = await this.invokeInternal('create', this._create, { data: row });
            if (created) createdRows.push(created);
          } catch (e) {
            if (!args.skipDuplicates || !isDuplicateKeyError(e, this.dialect)) throw e;
          }
        }
      }
    }

    return this.finalizeMutationRows(createdRows, args, omittedCols);
  }

  async update(args: { where: any; data: Partial<T> | any; include?: any; select?: any; omit?: any }): Promise<T> {
    return this.withMiddleware('update', args, (nextArgs) => this._update(nextArgs));
  }

  private async _update(args: { where: any; data: Partial<T> | any; include?: any; select?: any; omit?: any }): Promise<T> {
    const fields = getFieldsForModel(this.modelName);
    const omittedCols = normalizeOmitFields(args.omit, this.modelName, fields, args.select);
    const params: Record<string, any> = {};
    const whereSql = parseWhere(this.modelName, args.where, params, this.dialect, 'w_', this.whereContext());
    if (!whereSql) {
      throw new Error('update requires a non-empty where filter');
    }

    const modelRelations = getRelationsForModel(this.modelName);
    const rawData = { ...args.data };
    const relationWrites: Record<string, any> = {};

    for (const key of Object.keys(rawData)) {
      if (modelRelations[key] && typeof rawData[key] === 'object' && rawData[key] !== null && !(rawData[key] instanceof Date)) {
        relationWrites[key] = rawData[key];
        delete rawData[key];
      }
    }

    const hasRelationWrites = Object.keys(relationWrites).length > 0;
    const setColsInitial = Object.keys(rawData).filter(k => rawData[k] !== undefined);
    const whereColsLower = new Set(Array.from(collectWhereColumns(args.where), col => col.toLowerCase()));
    const whereOverlapsUpdate = setColsInitial.some(col => whereColsLower.has(col.toLowerCase()));

    // Pre-fetch existing row before UPDATE when `where` overlaps `data` or parent-FK
    // relation writes inspect/delete the currently linked record.
    let existingBefore: any = null;
    if (whereOverlapsUpdate || hasRelationWrites) {
      existingBefore = await this._findFirst({ where: args.where });
      if (!existingBefore) {
        return null as unknown as T;
      }
    }

    const pendingParentDeletes = hasRelationWrites
      ? await prepareParentFkRelationWrites(this.modelName, relationWrites, rawData, this.adapter, existingBefore, true)
      : [];

    const data = this.encodeVectorFields(rawData, true);
    const setCols = Object.keys(rawData).filter(k => rawData[k] !== undefined);
    const whereOverlapsAfterRel = setCols.some(col => whereColsLower.has(col.toLowerCase()));

    if (setCols.length > 0) {
      const sets: string[] = [];
      for (const col of setCols) {
        appendUpdateSet(sets, params, col, data[col], this.dialect);
      }
      if (sets.length > 0) {
        const query = `UPDATE ${this.tableName} SET ${sets.join(', ')} WHERE ${whereSql}`;
        await this.doExecuteRaw(query, params);
      }
    }

    let refetchWhere = args.where;
    if (whereOverlapsAfterRel && existingBefore) {
      const idFieldName = resolveIdField(fields);
      const hasPrimaryId = Boolean(
        idFieldName
        && existingBefore[idFieldName] !== undefined
        && existingBefore[idFieldName] !== null
        && (fields[idFieldName]?.isId === true || idFieldName === 'id'),
      );
      if (hasPrimaryId && idFieldName) {
        if (rawData[idFieldName] !== undefined) {
          const postId = resolvePostUpdateScalar(existingBefore[idFieldName], rawData[idFieldName]);
          if (postId.resolved && postId.value !== undefined) {
            refetchWhere = { [idFieldName]: postId.value };
          }
        } else {
          refetchWhere = { [idFieldName]: existingBefore[idFieldName] };
        }
      } else {
        const fallbackWhere: Record<string, any> = {};
        for (const [col, prevVal] of Object.entries(existingBefore)) {
          if (prevVal === undefined || modelRelations[col]) continue;
          if (isJsonFieldDef(fields[col]) || isVectorField(fields[col])) continue;
          if (Buffer.isBuffer(prevVal) || prevVal instanceof Uint8Array || Array.isArray(prevVal)) continue;
          if (typeof prevVal === 'object' && prevVal !== null && !(prevVal instanceof Date)) continue;
          if (rawData[col] !== undefined) {
            const postVal = resolvePostUpdateScalar(prevVal, rawData[col]);
            if (postVal.resolved && postVal.value !== undefined && !Array.isArray(postVal.value)
              && !Buffer.isBuffer(postVal.value) && !(postVal.value instanceof Uint8Array)
              && !(typeof postVal.value === 'object' && postVal.value !== null && !(postVal.value instanceof Date))) {
              fallbackWhere[col] = postVal.value;
            }
          } else {
            fallbackWhere[col] = prevVal;
          }
        }
        if (Object.keys(fallbackWhere).length > 0) {
          refetchWhere = fallbackWhere;
        }
      }
    }

    const updatedRecord = (await this._findFirst({ where: refetchWhere })) as any;
    if (!updatedRecord) {
      return null as unknown as T;
    }

    // Handle nested writes
    if (hasRelationWrites || pendingParentDeletes.length > 0) {
      await applyNestedRelationWrites(
        this.modelName,
        updatedRecord,
        relationWrites,
        this.adapter,
        pendingParentDeletes,
        { isUpdate: true },
      );
    }

    const [finalized] = await this.finalizeMutationRows([updatedRecord], args, omittedCols);
    return finalized as T;
  }

  private buildPostUpdateRowFilter(
    row: Record<string, any>,
    rawData: Record<string, any>,
    fields: Record<string, any>,
    modelRelations: Record<string, any>,
  ): Record<string, any> {
    const filter: Record<string, any> = {};
    for (const [col, prevVal] of Object.entries(row)) {
      if (prevVal === undefined || modelRelations[col]) continue;
      if (isJsonFieldDef(fields[col]) || isVectorField(fields[col])) continue;
      if (Buffer.isBuffer(prevVal) || prevVal instanceof Uint8Array || Array.isArray(prevVal)) continue;
      if (typeof prevVal === 'object' && prevVal !== null && !(prevVal instanceof Date)) continue;
      if (rawData[col] !== undefined) {
        const postVal = resolvePostUpdateScalar(prevVal, rawData[col]);
        if (postVal.resolved && postVal.value !== undefined && !Array.isArray(postVal.value)
          && !Buffer.isBuffer(postVal.value) && !(postVal.value instanceof Uint8Array)
          && !(typeof postVal.value === 'object' && postVal.value !== null && !(postVal.value instanceof Date))) {
          filter[col] = postVal.value;
        }
      } else {
        filter[col] = prevVal;
      }
    }
    return filter;
  }

  private async refetchRowsAfterUpdateMany(
    existingRows: Record<string, any>[],
    rawData: Record<string, any>,
    fields: Record<string, any>,
    modelRelations: Record<string, any>,
  ): Promise<any[]> {
    const idFieldName = resolveIdField(fields);
    const hasPrimaryId = Boolean(
      idFieldName
      && (fields[idFieldName]?.isId === true || idFieldName === 'id')
      && existingRows.every(r => r[idFieldName] !== undefined && r[idFieldName] !== null),
    );
    if (hasPrimaryId && idFieldName) {
      const postIds: any[] = [];
      for (const row of existingRows) {
        if (rawData[idFieldName] !== undefined) {
          const postId = resolvePostUpdateScalar(row[idFieldName], rawData[idFieldName]);
          if (postId.resolved && postId.value !== undefined) postIds.push(postId.value);
        } else {
          postIds.push(row[idFieldName]);
        }
      }
      if (postIds.length === existingRows.length && postIds.length > 0) {
        const fetchedById = new Map<any, any>();
        for (let i = 0; i < postIds.length; i += 500) {
          const chunk = postIds.slice(i, i + 500);
          const batch = await this._findMany({ where: { [idFieldName]: { in: chunk } } });
          for (const row of batch as Record<string, any>[]) {
            fetchedById.set(row[idFieldName], row);
          }
        }
        return postIds.map(id => fetchedById.get(id)).filter((r): r is any => Boolean(r));
      }
    }

    const rowFilters = existingRows
      .map(row => this.buildPostUpdateRowFilter(row, rawData, fields, modelRelations))
      .filter(f => Object.keys(f).length > 0);
    if (rowFilters.length === 0) return [];
    const results: any[] = [];
    for (let i = 0; i < rowFilters.length; i += 50) {
      const chunk = rowFilters.slice(i, i + 50);
      const batch = await this._findMany({ where: chunk.length === 1 ? chunk[0] : { OR: chunk } });
      results.push(...batch);
    }
    return results;
  }

  async updateMany(args: { where?: any; data: Partial<T> }): Promise<{ count: number }> {
    return this.withMiddleware('updateMany', args, (nextArgs) => this._updateMany(nextArgs));
  }

  private async _updateMany(args: { where?: any; data: Partial<T> }): Promise<{ count: number }> {
    const params: Record<string, any> = {};
    const whereSql = parseWhere(this.modelName, args.where, params, this.dialect, 'w_', this.whereContext());
    const data = this.encodeVectorFields(args.data as Record<string, any>, true);
    const setCols = Object.keys(args.data).filter(k => (args.data as any)[k] !== undefined);
    const sets: string[] = [];

    for (const col of setCols) {
      appendUpdateSet(sets, params, col, data[col], this.dialect);
    }

    if (sets.length === 0) return { count: 0 };

    const query = `UPDATE ${this.tableName} SET ${sets.join(', ')}${whereSql ? ` WHERE ${whereSql}` : ''}`;
    const count = await this.doExecuteRaw(query, params);
    return { count };
  }

  async updateManyAndReturn(args: {
    where?: any;
    data: Partial<T> | any;
    include?: any;
    select?: any;
    omit?: any;
  }): Promise<T[]> {
    return this.withMiddleware('updateManyAndReturn', args, (nextArgs) => this._updateManyAndReturn(nextArgs));
  }

  private async _updateManyAndReturn(args: {
    where?: any;
    data: Partial<T> | any;
    include?: any;
    select?: any;
    omit?: any;
  }): Promise<T[]> {
    const fields = getFieldsForModel(this.modelName);
    const omittedCols = normalizeOmitFields(args.omit, this.modelName, fields, args.select);
    const modelRelations = getRelationsForModel(this.modelName);
    const rawData: Record<string, any> = { ...(args.data || {}) };
    for (const key of Object.keys(rawData)) {
      if (modelRelations[key] && typeof rawData[key] === 'object' && rawData[key] !== null && !(rawData[key] instanceof Date)) {
        throw new Error('updateManyAndReturn does not support nested relation writes');
      }
    }

    const params: Record<string, any> = {};
    const whereSql = parseWhere(this.modelName, args.where, params, this.dialect, 'w_', this.whereContext());
    const data = this.encodeVectorFields(rawData, true);
    const setCols = Object.keys(rawData).filter(k => rawData[k] !== undefined);
    const sets: string[] = [];
    for (const col of setCols) {
      appendUpdateSet(sets, params, col, data[col], this.dialect);
    }
    if (sets.length === 0) return [];

    if (this.dialect === 'postgres' || this.dialect === 'sqlite') {
      const query = `UPDATE ${this.tableName} SET ${sets.join(', ')}${whereSql ? ` WHERE ${whereSql}` : ''} RETURNING *`;
      const rows = this.decodeVectorFields(await this.doExec<any>(query, params));
      return this.finalizeMutationRows(rows, args, omittedCols);
    }

    if (this.dialect === 'mssql') {
      const mssqlQuery = `UPDATE ${this.tableName} SET ${sets.join(', ')} OUTPUT INSERTED.*${whereSql ? ` WHERE ${whereSql}` : ''}`;
      try {
        const rows = this.decodeVectorFields(await this.doExec<any>(mssqlQuery, params));
        return this.finalizeMutationRows(rows, args, omittedCols);
      } catch (err: any) {
        if (!/OUTPUT clause without an INTO clause/i.test(String(err?.message || ''))) {
          throw err;
        }
      }
    }

    const existingRows = (await this._findMany({ where: args.where })) as Record<string, any>[];
    if (existingRows.length === 0) return [];
    const execQuery = `UPDATE ${this.tableName} SET ${sets.join(', ')}${whereSql ? ` WHERE ${whereSql}` : ''}`;
    await this.doExecuteRaw(execQuery, params);
    const updatedRows = await this.refetchRowsAfterUpdateMany(existingRows, rawData, fields, modelRelations);
    return this.finalizeMutationRows(updatedRows, args, omittedCols);
  }

  async delete(args: { where: any; include?: any; select?: any; omit?: any }): Promise<T> {
    return this.withMiddleware('delete', args, (nextArgs) => this._delete(nextArgs));
  }

  private async _delete(args: { where: any; include?: any; select?: any; omit?: any }): Promise<T> {
    const params: Record<string, any> = {};
    const whereSql = parseWhere(this.modelName, args.where, params, this.dialect, '', this.whereContext());
    if (!whereSql) {
      throw new Error('delete requires a non-empty where filter');
    }
    const existing = await this._findFirst({
      where: args.where,
      ...(args.include ? { include: args.include } : {}),
      ...(args.select ? { select: args.select } : {}),
      ...(args.omit ? { omit: args.omit } : {}),
    });
    await this.doExecuteRaw(`DELETE FROM ${this.tableName} WHERE ${whereSql}`, params);
    return existing as T;
  }

  async deleteMany(args?: { where?: any }): Promise<{ count: number }> {
    return this.withMiddleware('deleteMany', args, (nextArgs) => this._deleteMany(nextArgs));
  }

  private async _deleteMany(args?: { where?: any }): Promise<{ count: number }> {
    const params: Record<string, any> = {};
    const whereSql = parseWhere(this.modelName, args?.where, params, this.dialect, '', this.whereContext());
    const query = `DELETE FROM ${this.tableName}${whereSql ? ` WHERE ${whereSql}` : ''}`;
    const count = await this.doExecuteRaw(query, params);
    return { count };
  }

  async upsert(args: { where: any; create: Partial<T> | any; update: Partial<T> | any; include?: any; select?: any; omit?: any }): Promise<T> {
    return this.withMiddleware('upsert', args, (nextArgs) => this._upsert(nextArgs));
  }

  private async _upsert(args: { where: any; create: Partial<T> | any; update: Partial<T> | any; include?: any; select?: any; omit?: any }): Promise<T> {
    normalizeOmitFields(args.omit, this.modelName, getFieldsForModel(this.modelName), args.select);
    const checkParams: Record<string, any> = {};
    if (!parseWhere(this.modelName, args.where, checkParams, this.dialect, '', this.whereContext())) {
      throw new Error('upsert requires a non-empty where filter');
    }
    const projections = {
      ...(args.include ? { include: args.include } : {}),
      ...(args.select ? { select: args.select } : {}),
      ...(args.omit ? { omit: args.omit } : {}),
    };
    const existing = await this._findFirst({ where: args.where });
    if (existing) {
      const updated = await this._update({ where: args.where, data: args.update, ...projections });
      if (updated) return updated;
    }

    const usePostgresSavepoint = this.dialect === 'postgres' && this.adapter instanceof An5AdapterTx;
    if (usePostgresSavepoint) {
      await this.doExecuteRaw('SAVEPOINT an5_upsert');
    }
    try {
      const created = await this._create({ data: args.create, ...projections });
      if (usePostgresSavepoint) {
        await this.doExecuteRaw('RELEASE SAVEPOINT an5_upsert');
      }
      return created;
    } catch (err) {
      if (usePostgresSavepoint) {
        await this.doExecuteRaw('ROLLBACK TO SAVEPOINT an5_upsert').catch(() => undefined);
        if (isDuplicateKeyError(err, this.dialect)) {
          await this.doExecuteRaw('RELEASE SAVEPOINT an5_upsert').catch(() => undefined);
        }
      }
      if (isDuplicateKeyError(err, this.dialect)) {
        const raced = await this._update({ where: args.where, data: args.update, ...projections });
        if (raced) return raced;
      }
      throw err;
    }
  }

  async aggregate(args: any): Promise<any> {
    return this.withMiddleware('aggregate', args, (nextArgs) => this._aggregate(nextArgs));
  }

  private async _aggregate(args: any): Promise<any> {
    const params: Record<string, any> = {};
    const whereSql = parseWhere(this.modelName, args?.where, params, this.dialect, '', this.whereContext());
    const aggs = buildAggregateSelectClauses(args, this.dialect, 'cnt_all', '', false);

    if (aggs.length === 0) throw new Error('Aggregate requires at least one aggregator field');

    const query = `SELECT ${aggs.join(', ')} FROM ${this.tableName}${this.nolock}${whereSql ? ` WHERE ${whereSql}` : ''}`;
    const rows = await this.doExec<any>(query, params);
    const row = rows[0] || {};
    return extractAggregateBuckets(row, args, '', false);
  }

  async groupBy(args: any): Promise<any[]> {
    return this.withMiddleware('groupBy', args, (nextArgs) => this._groupBy(nextArgs));
  }

  private async _groupBy(args: any): Promise<any[]> {
    const params: Record<string, any> = {};
    const whereCtx = this.whereContext();
    const whereSql = parseWhere(this.modelName, args?.where, params, this.dialect, '', whereCtx);
    const byFields = normalizeByFields(args?.by);
    if (byFields.length === 0) throw new Error("groupBy requires 'by' fields");
    const byCols = byFields.map((b: string) => quote(b, this.dialect)).join(', ');
    const aggs = buildAggregateSelectClauses(args, this.dialect, '_count', '_', true);
    const havingSql = buildHaving(args?.having, params, this.dialect, byFields, this.modelName, 'having_', whereCtx);
    let query = `SELECT ${byCols}, ${aggs.join(', ')} FROM ${this.tableName}${whereSql ? ` WHERE ${whereSql}` : ''} GROUP BY ${byCols}${havingSql ? ` HAVING ${havingSql}` : ''}`;
    const orderSql = buildGroupOrderBy(args?.orderBy, this.dialect, byFields, this.modelName, whereCtx);
    const hasSkip = args?.skip !== undefined && args?.skip !== null;
    const hasTake = args?.take !== undefined && args?.take !== null;
    if (orderSql) query += ` ${orderSql}`;
    else if (hasSkip || hasTake) query += ` ORDER BY ${byCols}`;
    if (hasSkip || hasTake) {
      const skip = toNonNegativeInt(args?.skip);
      const take = toNonNegativeInt(args?.take, 1);
      if (this.dialect === 'postgres' || this.dialect === 'mysql' || this.dialect === 'sqlite') {
        const limit = hasTake ? take : (this.dialect === 'sqlite' ? '-1' : this.dialect === 'mysql' ? '18446744073709551615' : 'ALL');
        query += ` LIMIT ${limit} OFFSET ${skip}`;
      } else {
        query += ` OFFSET ${skip} ROWS`;
        if (hasTake) query += ` FETCH NEXT ${take} ROWS ONLY`;
      }
    }
    const rows = await this.doExec(query, params);
    if (!args?._sum && !args?._avg && !args?._min && !args?._max && !args?._count) {
      return rows;
    }
    return rows.map((row: any) => ({
      ...row,
      ...extractAggregateBuckets(row, args, '_', true),
    }));
  }

  // Runs vector or hybrid search against an optional collection-scoped NBase client.
  private async runNBaseSearch(
    nbase: { client: NBaseVectorClient; config: NBaseAdapterConfig },
    args: {
      vector?: number[] | null;
      text?: string | null;
      collection?: string;
      namespace?: string;
      efSearch?: number;
      maxDistance?: number;
      includeText?: boolean;
      rerank?: boolean;
      rerankingMethod?: string;
      rerankLambda?: number;
      rerankWeights?: Record<string, number>;
      alpha?: number;
      rrfK?: number;
    },
    metric: 'cosine' | 'euclidean' | 'dot',
    take: number,
  ) {
    const { client, config } = nbase;
    const scopeName = args.collection || args.namespace;
    const targetClient = scopeName ? client.collection(scopeName) : client;
    const searchOptions = {
      k: take,
      // NBase ranks by cosine, euclidean or inner product; the metric goes
      // through unchanged so a dot-product request is ranked as one.
      distanceMetric: metric,
      includeMetadata: true,
      ...(config.method ? { method: config.method } : {}),
      ...(args.efSearch !== undefined ? { efSearch: args.efSearch } : {}),
      ...(args.maxDistance !== undefined ? { maxDistance: args.maxDistance } : {}),
      ...(args.includeText !== undefined ? { includeText: args.includeText } : {}),
      ...(args.rerank !== undefined ? { rerank: args.rerank } : {}),
      ...(args.rerankingMethod ? { rerankingMethod: args.rerankingMethod } : {}),
      ...(args.rerankLambda !== undefined ? { rerankLambda: args.rerankLambda } : {}),
      ...(args.rerankWeights ? { rerankWeights: args.rerankWeights } : {}),
      ...(args.alpha !== undefined ? { alpha: args.alpha } : {}),
      ...(args.rrfK !== undefined ? { rrfK: args.rrfK } : {}),
    };
    if (args.text) {
      return targetClient.searchHybrid(args.vector ?? null, args.text, searchOptions);
    }
    return targetClient.search(args.vector ?? [], searchOptions);
  }

  /**
   * Runs similarity search in NBase and hydrates the matching rows from the
   * relational table, keeping the `{ ...row, distance }` shape the other
   * engines return.
   */
  private async searchViaNBase(
    nbase: { client: NBaseVectorClient; config: NBaseAdapterConfig },
    args: {
      vector?: number[] | null;
      text?: string | null;
      take?: number;
      where?: any;
      collection?: string;
      namespace?: string;
      efSearch?: number;
      maxDistance?: number;
      includeText?: boolean;
      rerank?: boolean;
      rerankingMethod?: string;
      rerankLambda?: number;
      rerankWeights?: Record<string, number>;
      alpha?: number;
      rrfK?: number;
    },
    metric: 'cosine' | 'euclidean' | 'dot',
    take: number,
  ): Promise<(T & { distance: number })[]> {
    const { config } = nbase;
    const idField = config.idField ?? 'an5Id';
    const modelField = config.modelField ?? 'an5Model';

    const maxDistance = normalizeMaxDistance(args.maxDistance);
    const results = await this.runNBaseSearch(nbase, args, metric, take);
    const filteredResults = maxDistance !== undefined
      ? results.filter((hit) => typeof hit.distance === 'number' && hit.distance <= maxDistance)
      : results;

    // Map each hit back to its row id. The wire id is the uint64 NBase
    // assigned, so the row id has to come from the metadata an5 wrote when the
    // vector was indexed.
    const ids: string[] = [];
    const distances = new Map<string, number>();
    for (const hit of filteredResults) {
      const resolved = resolveNBaseHit(hit, idField, modelField);
      if (!resolved || !resolved.id) continue;
      const { id: rawId, model } = resolved;
      const sameModel = !model || model.toLowerCase() === this.modelName.toLowerCase();
      ids.push(sameModel ? rawId : `${model}:${rawId}`);
      distances.set(ids[ids.length - 1] as string, hit.distance);
    }
    if (ids.length === 0) return [];

    const pk = this.primaryKeyColumn();
    const inList = ids.map((_, i) => `@nbase_id_${i}`).join(', ');
    const idParams: Record<string, any> = {};
    ids.forEach((id, i) => { idParams[`nbase_id_${i}`] = id; });
    idParams.take = take;

    const selectColumns = this.modelFields().map((f) => quote(f, this.dialect)).join(', ');
    const columns = selectColumns ? `${selectColumns}, ${quote(pk, this.dialect)} AS __an5_nbase_key` : `${quote(pk, this.dialect)} AS __an5_nbase_key`;
    const query = `SELECT ${columns} FROM ${this.tableName} WHERE ${quote(pk, this.dialect)} IN (${inList})`;

    const rows = await this.adapter.exec<Record<string, any>>(query, idParams);
    const byKey = new Map<string, Record<string, any>>();
    for (const row of rows ?? []) {
      byKey.set(String(row.__an5_nbase_key), row);
    }

    const hydrated: (T & { distance: number })[] = [];
    for (const id of ids) {
      const row = byKey.get(id);
      if (!row) continue;
      const { __an5_nbase_key, ...rest } = row;
      hydrated.push({ ...(rest as T), distance: distances.get(id) ?? 0 } as T & { distance: number });
      if (hydrated.length >= take) break;
    }
    return this.decodeVectorFields(hydrated);
  }

  /**
   * Vector search for an adapter configured with only an NBase connection
   * string. The hit id and metadata are the result, since there is no
   * relational row to hydrate.
   */
  private async searchViaNBaseOnly(
    nbase: { client: NBaseVectorClient; config: NBaseAdapterConfig },
    args: {
      vector?: number[] | null;
      text?: string | null;
      take?: number;
      collection?: string;
      namespace?: string;
      efSearch?: number;
      maxDistance?: number;
      includeText?: boolean;
      rerank?: boolean;
      rerankingMethod?: string;
      rerankLambda?: number;
      rerankWeights?: Record<string, number>;
      alpha?: number;
      rrfK?: number;
    },
    metric: 'cosine' | 'euclidean' | 'dot',
    take: number,
  ): Promise<Array<Record<string, unknown> & { distance: number }>> {
    const { config } = nbase;
    const idField = config.idField ?? 'an5Id';
    const modelField = config.modelField ?? 'an5Model';
    const maxDistance = normalizeMaxDistance(args.maxDistance);
    const results = await this.runNBaseSearch(nbase, args, metric, take);
    const filteredResults = maxDistance !== undefined
      ? results.filter((hit) => typeof hit.distance === 'number' && hit.distance <= maxDistance)
      : results;

    return filteredResults.map((hit) => {
      const metadata = { ...(hit.metadata ?? {}) };
      const resolved = resolveNBaseHit(hit, idField, modelField);
      if (metadata[idField] === undefined) {
        if (resolved) {
          metadata[idField] = resolved.id;
          if (resolved.model) metadata[modelField] = resolved.model;
        } else {
          // No metadata to recover an AN5 id from: the stored id is all there is.
          metadata[idField] = String(hit.id);
        }
      }
      const originalId = resolved
        ? resolved.model
          ? `${resolved.model}:${resolved.id}`
          : resolved.id
        : hit.id;
      return {
        id: originalId,
        ...metadata,
        ...(hit.text !== undefined ? { text: hit.text } : {}),
        distance: hit.distance,
      };
    });
  }

  /** The primary key column registered for this model, falling back to `id`. */
  private primaryKeyColumn(): string {
    const fields = this.modelFields();
    const marked = fields.find((f) => f === 'id');
    return marked ?? fields[0] ?? 'id';
  }

  /** Scalar column names known for this model from the generated metadata. */
  private modelFields(): string[] {
    const fields = getFieldsForModel(this.modelName);
    if (fields && typeof fields === 'object' && !Array.isArray(fields)) {
      return Object.keys(fields as Record<string, unknown>);
    }
    return [];
  }

  /**
   * Pushes a table's embedding column into NBase so it can be searched there.
   *
   * Each vector keeps the row id in its metadata, which is what lets
   * `vectorSearch` return real rows instead of bare vector ids.
   */
  async indexVectorsInNBase(args: {
    vectorField?: string;
    textField?: string;
    where?: any;
    take?: number;
    batchSize?: number;
    collection?: string;
    namespace?: string;
    upsert?: boolean;
  } = {}): Promise<{ indexed: number }> {
    const nbase = this.adapter.nbaseClient?.() ?? null;
    if (!nbase) {
      throw new Error(
        'No NBase instance configured. Use a nbase:// connection string, e.g. createAn5Adapter({ connectionString: "nbase://localhost:1307" }).',
      );
    }
    if (this.adapter.nbaseOnly) {
      throw new Error(
        'indexVectorsInNBase reads the vectors from a table, but this adapter was created with an nbase:// connection string and has no database. ' +
          'Create the adapter with your database connection string to index, or add the vectors with the NBase client directly.',
      );
    }
    const vectorField = args.vectorField || 'embedding';
    const textField = args.textField;
    const scopeName = args.collection || args.namespace;
    const targetClient = scopeName ? nbase.client.collection(scopeName) : nbase.client;
    const batchSize = args.batchSize ?? 200;
    const pk = this.primaryKeyColumn();
    const rows = await this._findMany({ ...(args.where ? { where: args.where } : {}), ...(args.take ? { take: args.take } : {}) });

    let indexed = 0;
    for (let i = 0; i < rows.length; i += batchSize) {
      const batch = rows.slice(i, i + batchSize);
      const vectors = batch
        .map((row) => {
          const record = row as Record<string, unknown>;
          const raw = record[vectorField];
          if (raw === undefined || raw === null) return null;
          let vector: number[];
          try {
            vector = typeof raw === 'string' ? JSON.parse(raw) : (raw as number[]);
          } catch {
            return null;
          }
          if (!Array.isArray(vector) || vector.length === 0) return null;
          const rawText = textField ? record[textField] : undefined;
          return {
            id: buildVectorId(this.modelName, String(record[pk])),
            vector,
            metadata: {
              [nbase.config.idField ?? 'an5Id']: String(record[pk]),
              [nbase.config.modelField ?? 'an5Model']: this.modelName,
            },
            ...(rawText !== undefined && rawText !== null ? { text: String(rawText) } : {}),
          };
        })
        .filter((v): v is NonNullable<typeof v> => v !== null);

      if (vectors.length === 0) continue;
      if (args.upsert) {
        const result = await targetClient.addMany(vectors, { upsert: true });
        indexed += Number(result.added ?? result.count ?? vectors.length);
      } else {
        const result = await targetClient.addVectors(vectors);
        indexed += result.count;
      }
    }
    return { indexed };
  }

  /**
   * Pushes a table's embedding column into the configured external vector store
   * (Qdrant, Chroma, Pinecone, Weaviate, Milvus, or NBase).
   */
  async indexVectors(args: {
    vectorField?: string;
    textField?: string;
    where?: any;
    take?: number;
    batchSize?: number;
    collection?: string;
    namespace?: string;
    upsert?: boolean;
  } = {}): Promise<{ indexed: number }> {
    return this.withMiddleware('indexVectors', args, (nextArgs) => this._indexVectors(nextArgs ?? {}));
  }

  private async _indexVectors(args: {
    vectorField?: string;
    textField?: string;
    where?: any;
    take?: number;
    batchSize?: number;
    collection?: string;
    namespace?: string;
    upsert?: boolean;
  } = {}): Promise<{ indexed: number }> {
    const store = this.adapter.vectorStore?.() ?? null;
    if (!store) {
      if (this.adapter.nbaseClient?.()) {
        return this.indexVectorsInNBase(args);
      }
      throw new Error(
        'No vector store configured. Pass a vector provider URI in `connectionString` (e.g. `qdrant://localhost:6333`, `chroma://localhost:8000`, `pinecone://...`, `weaviate://localhost:8080`, `milvus://localhost:19530`, or `nbase://localhost:1307`).',
      );
    }
    if (this.adapter.vectorStoreOnly) {
      throw new Error(
        'indexVectors reads vectors from a relational table, but this adapter was created with a vector-only connection string and has no database.',
      );
    }
    const vectorField = args.vectorField || 'embedding';
    const batchSize = args.batchSize ?? 200;
    const pk = this.primaryKeyColumn();
    const rows = await this._findMany({ ...(args.where ? { where: args.where } : {}), ...(args.take ? { take: args.take } : {}) });

    let indexed = 0;
    for (let i = 0; i < rows.length; i += batchSize) {
      const batch = rows.slice(i, i + batchSize);
      const vectors = batch
        .map((row) => {
          const raw = (row as Record<string, unknown>)[vectorField];
          if (raw === undefined || raw === null) return null;
          const vector = decodeVector(raw);
          if (!Array.isArray(vector) || vector.length === 0) return null;
          return {
            id: buildVectorId(this.modelName, String((row as Record<string, unknown>)[pk])),
            vector,
            metadata: {
              [store.idField]: String((row as Record<string, unknown>)[pk]),
              [store.modelField]: this.modelName,
            },
          };
        })
        .filter((v): v is NonNullable<typeof v> => v !== null);

      if (vectors.length === 0) continue;
      const result = await store.upsert(vectors, {
        ...(args.collection ? { collection: args.collection } : {}),
        ...(args.namespace ? { namespace: args.namespace } : {}),
      });
      indexed += result.count;
    }
    return { indexed };
  }

  private async searchViaVectorStore(
    store: VectorStoreProvider,
    args: { vector: number[]; take?: number; where?: any; collection?: string; namespace?: string; maxDistance?: number },
    metric: 'cosine' | 'euclidean' | 'dot',
    take: number,
  ): Promise<(T & { distance: number })[]> {
    const maxDistance = normalizeMaxDistance(args.maxDistance);
    const hits = await store.search(args.vector, {
      k: take,
      distanceMetric: metric,
      includeMetadata: true,
      ...(args.collection ? { collection: args.collection } : {}),
      ...(args.namespace ? { namespace: args.namespace } : {}),
    });
    const filteredHits = maxDistance !== undefined
      ? hits.filter((hit) => typeof hit.distance === 'number' && hit.distance <= maxDistance)
      : hits;

    const ids: string[] = [];
    const distances = new Map<string, number>();
    for (const hit of filteredHits) {
      const fromMetadata = hit.metadata?.[store.idField];
      const rawId = fromMetadata !== undefined && fromMetadata !== null
        ? String(fromMetadata)
        : parseVectorId(hit.id).id;
      if (!rawId) continue;
      const model = hit.metadata?.[store.modelField] ?? parseVectorId(hit.id).model;
      const sameModel = !model || String(model).toLowerCase() === this.modelName.toLowerCase();
      ids.push(sameModel ? rawId : `${model}:${rawId}`);
      distances.set(ids[ids.length - 1] as string, hit.distance);
    }
    if (ids.length === 0) return [];

    const pk = this.primaryKeyColumn();
    const inList = ids.map((_, i) => `@vec_id_${i}`).join(', ');
    const idParams: Record<string, any> = {};
    ids.forEach((id, i) => { idParams[`vec_id_${i}`] = id; });

    const selectColumns = this.modelFields().map((f) => quote(f, this.dialect)).join(', ');
    const columns = selectColumns ? `${selectColumns}, ${quote(pk, this.dialect)} AS __an5_vec_key` : `${quote(pk, this.dialect)} AS __an5_vec_key`;
    const query = `SELECT ${columns} FROM ${this.tableName} WHERE ${quote(pk, this.dialect)} IN (${inList})`;

    const rows = await this.adapter.exec<Record<string, any>>(query, idParams);
    const byKey = new Map<string, Record<string, any>>();
    for (const row of rows ?? []) {
      byKey.set(String(row.__an5_vec_key), row);
    }

    const hydrated: (T & { distance: number })[] = [];
    for (const id of ids) {
      const row = byKey.get(id);
      if (!row) continue;
      const { __an5_vec_key, ...rest } = row;
      hydrated.push({ ...(rest as T), distance: distances.get(id) ?? 0 } as T & { distance: number });
      if (hydrated.length >= take) break;
    }
    return this.decodeVectorFields(hydrated);
  }

  private async searchViaVectorStoreOnly(
    store: VectorStoreProvider,
    args: { vector: number[]; take?: number; collection?: string; namespace?: string; maxDistance?: number },
    metric: 'cosine' | 'euclidean' | 'dot',
    take: number,
  ): Promise<Array<Record<string, unknown> & { distance: number }>> {
    const maxDistance = normalizeMaxDistance(args.maxDistance);
    const hits = await store.search(args.vector, {
      k: take,
      distanceMetric: metric,
      includeMetadata: true,
      ...(args.collection ? { collection: args.collection } : {}),
      ...(args.namespace ? { namespace: args.namespace } : {}),
    });
    const filteredHits = maxDistance !== undefined
      ? hits.filter((hit) => typeof hit.distance === 'number' && hit.distance <= maxDistance)
      : hits;

    return filteredHits.map((hit) => {
      const metadata = { ...(hit.metadata ?? {}) };
      if (metadata[store.idField] === undefined) {
        const parsed = parseVectorId(hit.id);
        if (parsed.id) metadata[store.idField] = parsed.id;
        if (parsed.model) metadata[store.modelField] = parsed.model;
      }
      return { id: hit.id, ...metadata, distance: hit.distance };
    });
  }

  async vectorSearch(args: {
    vector?: number[];
    text?: string;
    take?: number;
    where?: any;
    vectorField?: string;
    distanceMetric?: 'cosine' | 'euclidean' | 'dot';
    vectorElementType?: 'float32' | 'float16' | 'uint8';
    vectorStrategy?: VectorStrategyPreference;
    collection?: string;
    namespace?: string;
    efSearch?: number;
    maxDistance?: number;
    includeText?: boolean;
    rerank?: boolean;
    rerankingMethod?: string;
    rerankLambda?: number;
    rerankWeights?: Record<string, number>;
    alpha?: number;
    rrfK?: number;
  }): Promise<(T & { distance: number })[]> {
    return this.withMiddleware('vectorSearch', args, (nextArgs) => this._vectorSearch(nextArgs));
  }

  private async _vectorSearch(args: {
    vector?: number[];
    text?: string;
    take?: number;
    where?: any;
    vectorField?: string;
    distanceMetric?: 'cosine' | 'euclidean' | 'dot';
    vectorElementType?: 'float32' | 'float16' | 'uint8';
    vectorStrategy?: VectorStrategyPreference;
    collection?: string;
    namespace?: string;
    efSearch?: number;
    maxDistance?: number;
    includeText?: boolean;
    rerank?: boolean;
    rerankingMethod?: string;
    rerankLambda?: number;
    rerankWeights?: Record<string, number>;
    alpha?: number;
    rrfK?: number;
  }): Promise<(T & { distance: number })[]> {
    const vectorField = args.vectorField || 'embedding';
    const METRICS = ['cosine', 'euclidean', 'dot'];
    const ELEMENT_TYPES = ['float32', 'float16', 'uint8'];
    const metric = METRICS.includes(args.distanceMetric as string) ? args.distanceMetric! : 'cosine';
    const elementType = ELEMENT_TYPES.includes(args.vectorElementType as string) ? args.vectorElementType! : 'float32';
    const take = Math.trunc(args.take ?? 10);
    const maxDistance = normalizeMaxDistance(args.maxDistance);
    const dim = Array.isArray(args.vector) ? args.vector.length : 0;
    let vectorJson: string | undefined;
    if (Array.isArray(args.vector)) {
      for (const item of args.vector) {
        if (!Number.isFinite(Number(item))) {
          throw new TypeError('Vector elements must be finite numbers');
        }
      }
      vectorJson = JSON.stringify(args.vector);
    }
    const col = quote(vectorField, this.dialect);
    const params: Record<string, any> = { query_vector: vectorJson };

    // 0. NBase, when the project configured one: the vectors live in the vector
    //    database, so the search never loads the table into memory.
    const nbase = this.adapter.nbaseClient?.() ?? null;
    if (nbase) {
      try {
        // With an NBase-only connection string there is no table to read rows
        // from, so the hits are returned as the vector metadata itself.
        if (this.adapter.nbaseOnly) {
          return (await this.searchViaNBaseOnly(nbase, args, metric, take)) as (T & { distance: number })[];
        }
        return await this.searchViaNBase(nbase, args, metric, take);
      } catch (err) {
        if (!(err instanceof NBaseError)) throw err;
        if (!Array.isArray(args.vector) || args.vector.length === 0) throw err;
        // A NBase outage must not take vector search down with it; fall through
        // to the database instead of failing the query.
        console.warn(`[an5] NBase vector search unavailable (${err.message}); falling back to ${this.dialect}.`);
      }
    }

    if (!Array.isArray(args.vector)) {
      throw new Error('vectorSearch requires a query vector when NBase is not configured.');
    }
    const denseArgs = { ...args, vector: args.vector };

    // 0b. External VectorStoreProvider (Qdrant, Chroma, Pinecone, Weaviate, Milvus).
    const vectorStore = this.adapter.vectorStore?.() ?? null;
    if (vectorStore) {
      try {
        if (this.adapter.vectorStoreOnly) {
          return (await this.searchViaVectorStoreOnly(vectorStore, denseArgs, metric, take)) as (T & { distance: number })[];
        }
        return await this.searchViaVectorStore(vectorStore, denseArgs, metric, take);
      } catch (err) {
        if (!(err instanceof VectorProviderError)) throw err;
        console.warn(`[an5] ${vectorStore.provider} vector search unavailable (${err.message}); falling back to ${this.dialect}.`);
      }
    }

    // 1. Try native dialect execution
    if (take <= 0) return [];
    if (this.dialect === 'postgres') {
      const op = metric === 'cosine' ? '<=>' : metric === 'dot' ? '<#>' : '<->';
      const whereSql = parseWhere(this.modelName, args.where, params, this.dialect, '', this.whereContext());
      let whereClause = whereSql ? `${col} IS NOT NULL AND (${whereSql})` : `${col} IS NOT NULL`;
      const distanceExpr = `(${col} ${op} @query_vector::vector)`;
      if (maxDistance !== undefined) {
        params.max_distance = maxDistance;
        whereClause += ` AND ${distanceExpr} <= @max_distance`;
      }
      const query = `SELECT *, ${distanceExpr} AS distance FROM ${this.tableName} WHERE ${whereClause} ORDER BY distance ASC LIMIT ${take}`;
      const usePostgresSavepoint = this.adapter instanceof An5AdapterTx;
      if (usePostgresSavepoint) {
        await this.doExecuteRaw('SAVEPOINT an5_vector_search');
      }
      try {
        const rows = await this.doExec<(T & { distance: number })>(query, params);
        if (usePostgresSavepoint) {
          await this.doExecuteRaw('RELEASE SAVEPOINT an5_vector_search');
        }
        return this.decodeVectorFields(rows);
      } catch (err: any) {
        if (usePostgresSavepoint) {
          await this.doExecuteRaw('ROLLBACK TO SAVEPOINT an5_vector_search').catch(() => undefined);
          await this.doExecuteRaw('RELEASE SAVEPOINT an5_vector_search').catch(() => undefined);
        }
        const msg = String(err?.message || '').toLowerCase();
        if (!msg.includes('vector') && !msg.includes('operator does not exist')) throw err;
      }
    } else if (this.dialect === 'sqlite') {
      // SQLite has no vector type, so the ranking runs through sqlite-vec, a
      // driver function, or json_each — whichever this connection supports.
      const whereSql = parseWhere(this.modelName, args.where, params, this.dialect, '', this.whereContext());
      const support = await (this.adapter as any).sqliteVectorSupport?.() ?? null;
      const ranked = await runSqliteVectorSearch({
        exec: (sql, p) => this.doExec<any>(sql, p),
        vectorSupport: support,
        table: this.tableName,
        rawTable: this.rawTableName,
        column: col,
        rawColumn: vectorField,
        vector: denseArgs.vector,
        metric,
        take,
        maxDistance,
        tail: whereSql ? ` WHERE ${whereSql}` : '',
        params,
        preference: args.vectorStrategy ?? (this.adapter as any).vectorStrategy ?? support?.options?.vectorStrategy,
      });
      if (ranked) return this.decodeVectorFields(ranked.rows) as (T & { distance: number })[];
      // No in-database strategy: score the column in the client instead.
      return this.scoreVectorsInMemory(denseArgs, metric, take, vectorField, maxDistance);
    } else if (this.dialect === 'mssql') {
      const distFn = metric === 'cosine' ? 'cosine' : metric === 'euclidean' ? 'euclidean' : 'dot';
      const whereSql = parseWhere(this.modelName, args.where, params, this.dialect, '', this.whereContext());
      const distExpr = `VECTOR_DISTANCE('${distFn}', ${col}, CAST(@query_vector AS VECTOR(${dim}, ${elementType})))`;
      let query = `SELECT TOP (${take}) *, ${distExpr} AS distance FROM ${this.tableName}${this.nolock}${whereSql ? ` WHERE ${whereSql}` : ''} ORDER BY distance ASC`;
      if (maxDistance !== undefined) {
        params.max_distance = maxDistance;
        query = `SELECT TOP (${take}) * FROM (SELECT *, ${distExpr} AS distance FROM ${this.tableName}${this.nolock}${whereSql ? ` WHERE ${whereSql}` : ''}) AS an5_vec WHERE distance IS NOT NULL AND distance <= @max_distance ORDER BY distance ASC`;
      }
      try {
        return this.decodeVectorFields(await this.doExec<(T & { distance: number })>(query, params));
      } catch (err: any) {
        const msg = String(err?.message || '').toLowerCase();
        const isUnsupported =
          msg.includes('vector_distance') ||
          msg.includes('syntax near') ||
          msg.includes('not a recognized built-in function') ||
          msg.includes('not a defined system type') ||
          msg.includes('type "vector"') ||
          msg.includes('pgvector') ||
          msg.includes('operator does not exist') ||
          msg.includes('limit of 1998') ||
          msg.includes('limit of 3996') ||
          err?.number === 195 ||
          err?.number === 102 ||
          err?.number === 319 ||
          err?.originalError?.number === 319;
        if (!isUnsupported) throw err;
      }
    }

    // 2. Fallback: in-memory similarity computation when native vector support is unavailable
    return this.scoreVectorsInMemory(denseArgs, metric, take, vectorField, maxDistance);
  }

  /**
   * Rank the vector column in the client. This is the last resort for every
   * provider, and the only option on SQLite connections that offer neither
   * sqlite-vec, a driver function nor JSON1.
   *
   * The whole table is loaded, so it is only reasonable for a table small
   * enough to fit in memory.
   */
  private async scoreVectorsInMemory(
    args: { vector: number[]; where?: any },
    metric: 'cosine' | 'euclidean' | 'dot',
    take: number,
    vectorField = 'embedding',
    maxDistance?: number,
  ): Promise<(T & { distance: number })[]> {
    const rows = await this._findMany({ where: args.where });

    const scored: { row: T; dist: number }[] = [];
    for (const row of rows) {
      const vec = decodeVector((row as any)[vectorField]);
      if (!vec) continue;
      const dist = vectorDistance(args.vector, vec, metric);
      if (dist === null) continue;
      if (maxDistance !== undefined && dist > maxDistance) continue;
      scored.push({ row, dist });
    }
    scored.sort((a, b) => a.dist - b.dist);
    return scored.slice(0, take).map(s => ({ ...s.row as any, distance: s.dist }));
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────────

export function createAn5Adapter(config: AnyAdapterConfig): AnyAdapter;
export function createAn5Adapter<TModels extends object>(
  config: AnyAdapterConfig
): import('./typed').TypedAn5Adapter<TModels>;
export function createAn5Adapter(config: AnyAdapterConfig): AnyAdapter {
  if (isSheetsConfig(config)) return new An5SheetsAdapter(config);
  if (config.connectionString && config.connectionString.trim().startsWith('googlesheets://')) {
    return new An5SheetsAdapter(parseSheetsConnectionString(config.connectionString));
  }
  return new An5Adapter(config);
}

export const createAdapter = createAn5Adapter;

export function createBrowserSqliteAdapter(config: any): An5Adapter {
  const { SqliteBrowserEngine } = require('./sqlite/browserEngine.js');
  return new An5Adapter({ engine: new SqliteBrowserEngine(config) });
}

function normalizeAffectedCount(result: any): number {
  if (typeof result === 'number') return result;
  if (!result) return 0;
  if (Array.isArray(result.rowsAffected)) return Number(result.rowsAffected[0] ?? 0);
  if (typeof result.rowsAffected === 'number') return result.rowsAffected;
  if (typeof result.count === 'number') return result.count;
  return 0;
}

export function executorFromAdapter(adapterLike: any): any {
  if (!adapterLike) return adapterLike;
  if (typeof adapterLike === 'function' && adapterLike.executeRaw) {
    return adapterLike;
  }
  return Object.assign(
    async (queryText: string, params?: Record<string, any>) => {
      return typeof adapterLike === 'function'
        ? adapterLike(queryText, params)
        : adapterLike.exec(queryText, params);
    },
    {
      executeRaw: async (queryText: string, params?: Record<string, any>) => {
        if (typeof adapterLike._executeRaw === 'function') {
          return adapterLike._executeRaw(queryText, params);
        }
        if (typeof adapterLike.executeRaw === 'function') {
          return adapterLike.executeRaw(queryText, params);
        }
        const res = typeof adapterLike === 'function'
          ? await adapterLike(queryText, params)
          : await adapterLike.exec(queryText, params);
        return normalizeAffectedCount(res);
      },
      transaction: adapterLike.$transaction
        ? async (fn: (txExecutor: any) => Promise<any>, options?: TransactionOptions) => {
            return adapterLike.$transaction(async (tx: any) => fn(executorFromAdapter(tx)), options);
          }
        : undefined,
      beginTransaction: adapterLike.$begin
        ? async (options?: TransactionOptions) => {
            const tx = await adapterLike.$begin(options);
            return {
              executor: executorFromAdapter(tx),
              commit: () => tx.$commit(),
              rollback: () => tx.$rollback(),
            };
          }
        : undefined,
    }
  );
}
