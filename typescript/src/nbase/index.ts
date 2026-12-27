/**
 * NBase connection-string and adapter configuration.
 *
 * NBase is configured through the connection string alone:
 *
 *    createAn5Adapter({ connectionString: 'nbase://localhost:1307' })
 *
 * Accepted forms are `nbase://host:port`, `nbase:host:port` and an explicit
 * scheme, with optional `?token=…&timeoutMs=…&method=…` options. An adapter
 * created this way is vector-only: it has no relational database, so a search
 * returns the NBase hits instead of table rows.
 */
import {
  NBaseVectorClient,
  NBaseError,
  createNBaseVectorClient,
  type NBaseClientConfig,
  type NBaseCollectionInfo,
  type NBaseCollectionOptions,
  type NBaseExportOptions,
  type NBaseFilter,
  type NBaseFilterCondition,
  type NBaseFilterOp,
  type NBaseHealth,
  type NBaseHybridQuery,
  type NBaseImportOptions,
  type NBaseMemoryOptions,
  type NBaseMetadataItem,
  type NBaseMetric,
  type NBasePatchItem,
  type NBaseRecallOptions,
  type NBaseRerankOptions,
  type NBaseSearchMode,
  type NBaseSearchOptions,
  type NBaseSearchResult,
  type NBaseStats,
  type NBaseTextItem,
  type NBaseVector,
  type NBaseVectorRecord,
} from './client';
import {
  hashNBaseId,
  isNBaseNumericId,
  originalIdFromMetadata,
  preserveIdPrecision,
  resolveNBaseHit,
  toNBaseId,
} from './ids';

export interface NBaseAdapterConfig extends NBaseClientConfig {
  url: string;
  /**
   * Metadata key that holds the relational row id. `an5Id` by default, which
   * is what `indexTableVectors` writes.
   */
  idField?: string;
  /** Metadata key holding the model name, used to keep collections apart. */
  modelField?: string;
  /** Force the search method instead of letting NBase choose. */
  method?: 'hnsw' | 'clustered';
}

/** Matches `nbase:`, `nbase://` and `nbase=http(s)://` at the start of a value. */
const NBASE_PREFIX = /^nbase:(?:\/\/)?/i;

/** True when the whole connection string points at NBase. */
export function isNBaseConnectionString(connectionString: string): boolean {
  return NBASE_PREFIX.test(connectionString.trim());
}

function nonEmptyNBaseParam(params: URLSearchParams, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = params.get(key)?.trim();
    if (value) return value;
  }
  return undefined;
}

/** Builds options from a URL and an optional query string. */
function buildOptions(url: string, query?: string): NBaseAdapterConfig {
  const params = new URLSearchParams(query ?? '');
  const trimmed = url.trim().replace(/\/+$/, '');
  // `nbase://host:port` is shorthand for the same host over HTTP; an explicit
  // scheme is used as-is so https deployments work.
  const withScheme = !trimmed
    ? 'http://localhost:1307'
    : /^[a-z]+:\/\//i.test(trimmed)
      ? trimmed
      : `http://${trimmed}`;
  const token = nonEmptyNBaseParam(params, 'token', 'apiKey');
  const rawTimeout = nonEmptyNBaseParam(params, 'timeoutMs');
  const parsedTimeout = rawTimeout ? Number(rawTimeout) : NaN;
  const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : undefined;
  const idField = nonEmptyNBaseParam(params, 'idField');
  const modelField = nonEmptyNBaseParam(params, 'modelField');
  const collection = nonEmptyNBaseParam(params, 'collection', 'namespace');
  const method = nonEmptyNBaseParam(params, 'method') as 'hnsw' | 'clustered' | undefined;
  return {
    url: withScheme,
    ...(token ? { token } : {}),
    ...(collection ? { collection } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(idField ? { idField } : {}),
    ...(modelField ? { modelField } : {}),
    ...(method ? { method } : {}),
  };
}

/**
 * Parses an NBase connection string.
 *
 * Accepts `nbase:http://host:port`, `nbase://host:port` and
 * `nbase:host:port`, with optional `?token=…&timeoutMs=…` options.
 */
export function parseNBaseConnectionString(connectionString: string): NBaseAdapterConfig {
  const raw = connectionString.trim();
  if (!isNBaseConnectionString(raw)) {
    throw new Error(`Not an NBase connection string: ${raw}`);
  }

  const [url, query] = raw.replace(NBASE_PREFIX, '').split('?');
  return buildOptions(url ?? '', query);
}

/**
 * Builds the logical id used to link a NBase vector back to a relational row.
 *
 * NBase stores `uint64` ids, so the client hashes this value (see `ids.ts`)
 * before it goes on the wire; the metadata written alongside keeps the original
 * `Model:id` pair, which is what search hydration reads back.
 */
export function buildVectorId(model: string, id: string | number): string {
  return `${model}:${id}`;
}

/**
 * Splits a vector id produced by {@link buildVectorId}.
 *
 * Ids NBase itself assigned are plain numbers, so they split into
 * `{ model: '', id: '<number>' }`.
 */
export function parseVectorId(vectorId: string | number): { model: string; id: string } {
  const raw = String(vectorId);
  const separator = raw.indexOf(':');
  if (separator === -1) return { model: '', id: raw };
  return { model: raw.slice(0, separator), id: raw.slice(separator + 1) };
}

export function createNBaseClient(config: NBaseAdapterConfig | string): {
  client: NBaseVectorClient;
  options: NBaseAdapterConfig;
} {
  const options: NBaseAdapterConfig = typeof config === 'string' ? parseNBaseConnectionString(config) : config;
  return { client: createNBaseVectorClient(options), options };
}

export { NBaseVectorClient, NBaseError, createNBaseVectorClient };
export { hashNBaseId, isNBaseNumericId, originalIdFromMetadata, preserveIdPrecision, resolveNBaseHit, toNBaseId };
export type {
  NBaseClientConfig,
  NBaseCollectionInfo,
  NBaseCollectionOptions,
  NBaseExportOptions,
  NBaseFilter,
  NBaseFilterCondition,
  NBaseFilterOp,
  NBaseHealth,
  NBaseHybridQuery,
  NBaseImportOptions,
  NBaseMemoryOptions,
  NBaseMetadataItem,
  NBaseMetric,
  NBasePatchItem,
  NBaseRecallOptions,
  NBaseRerankOptions,
  NBaseSearchMode,
  NBaseSearchOptions,
  NBaseSearchResult,
  NBaseStats,
  NBaseTextItem,
  NBaseVector,
  NBaseVectorRecord,
};
