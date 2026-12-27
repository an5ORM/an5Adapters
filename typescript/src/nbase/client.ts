/**
 * NBase — Neural Vector Database client.
 *
 * NBase is a vector database with HNSW/LSH/KNN/BM25/hybrid indexing exposed
 * over a REST API. an5 uses it to move similarity search out of the database
 * process: the vectors live in NBase, the rows stay in the relational table,
 * and search results are hydrated from the table by the id kept in vector
 * metadata.
 *
 * This client mirrors the full `@n2flowjs/nbase` SDK contract (multi-collection
 * scoping, full CRUD & batch patch/get/exists/delete, metadata & searchable-text
 * helpers, vector/BM25/hybrid/similar/radius/metadata/relationships/communities
 * search, distance & reranking, admin/cache, NDJSON export/import, and agent
 * memory / MCP helpers) while keeping zero runtime dependencies and full
 * CommonJS + browser compatibility using global `fetch`.
 */
import { preserveIdPrecision, toNBaseId } from './ids';

export interface NBaseVector {
  /** AN5 id. Non-`uint64` values are hashed onto the 64-bit id space. */
  id: string | number;
  vector: number[];
  metadata?: Record<string, unknown>;
  text?: string | null;
}

/** Distance metrics NBase accepts on a search or collection request. */
export type NBaseMetric =
  | 'cosine'
  | 'euclidean'
  | 'dot'
  | 'inner_product'
  | 'squared_euclidean'
  | 'manhattan'
  | 'chebyshev'
  | 'hamming';

/** Search execution modes NBase accepts on a search request. */
export type NBaseSearchMode = 'auto' | 'exact' | 'hnsw';

export type NBaseFilterOp =
  | 'eq'
  | 'ne'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'exists'
  | 'contains'
  | 'prefix'
  | 'startsWith'
  | 'starts_with'
  | 'suffix'
  | 'endsWith'
  | 'ends_with';

export interface NBaseFilterCondition {
  key: string;
  op: NBaseFilterOp;
  value?: unknown;
}

export type NBaseFilter = Record<string, unknown> | NBaseFilterCondition[];

export interface NBaseSearchOptions {
  /** Number of neighbours to return. */
  k?: number;
  /** Distance metric used to rank the results. */
  distanceMetric?: 'cosine' | 'euclidean' | 'dot';
  /** NBase's own name for {@link NBaseSearchOptions.distanceMetric}. */
  metric?: NBaseMetric;
  /** `hnsw` walks the graph index, `clustered` lets NBase pick the fast path. */
  method?: 'hnsw' | 'clustered';
  /** NBase's own name for {@link NBaseSearchOptions.method}. */
  mode?: NBaseSearchMode;
  efSearch?: number;
  maxDistance?: number;
  filters?: NBaseFilter;
  includeMetadata?: boolean;
  includeVectors?: boolean;
  includeText?: boolean;
  skipCache?: boolean;
  rerank?: boolean;
  rerankingMethod?: string;
  rerankLambda?: number;
  rerankWeights?: Record<string, number>;
  alpha?: number;
  rrfK?: number;
}

export interface NBaseSearchResult {
  id: string | number;
  /** Distance from the query vector. Lower is more similar. */
  distance: number;
  metadata?: Record<string, unknown>;
  vector?: number[];
  text?: string | null;
  dimension?: number;
  [key: string]: unknown;
}

/** A stored vector as NBase returns it from `GET /api/vectors/:id`. */
export interface NBaseVectorRecord {
  id: string | number;
  vector?: number[];
  metadata?: Record<string, unknown>;
  text?: string | null;
  dimension?: number;
}

export interface NBasePatchItem {
  id: string | number;
  vector?: number[];
  metadata?: Record<string, unknown> | null;
  text?: string | null;
  replaceMetadata?: boolean;
}

export interface NBaseMetadataItem {
  id: string | number;
  metadata: Record<string, unknown>;
}

export interface NBaseTextItem {
  id: string | number;
  text: string;
}

export interface NBaseCollectionOptions {
  name: string;
  dim: number;
  metric?: NBaseMetric;
  cacheSize?: number;
}

export interface NBaseCollectionInfo {
  name: string;
  dim?: number;
  metric?: NBaseMetric;
  cacheSize?: number;
  [key: string]: unknown;
}

export interface NBaseHybridQuery {
  query?: number[] | null;
  text?: string | null;
}

export interface NBaseExportOptions {
  ids?: Array<string | number>;
  filters?: NBaseFilter;
  includeVectors?: boolean;
  includeMetadata?: boolean;
  includeText?: boolean;
}

export interface NBaseImportOptions {
  upsert?: boolean;
  threads?: number;
}

export interface NBaseRerankOptions {
  method?: 'standard' | 'diversity' | 'weighted';
  rerankingMethod?: 'standard' | 'diversity' | 'weighted';
  rerankMethod?: 'standard' | 'diversity' | 'weighted';
  lambda?: number;
  rerankLambda?: number;
  weights?: Record<string, number>;
  rerankWeights?: Record<string, number>;
  k?: number;
  [key: string]: unknown;
}

export interface NBaseMemoryOptions {
  vector?: number[] | null;
  category?: string;
  agentId?: string;
  metadata?: Record<string, unknown>;
}

export interface NBaseRecallOptions extends NBaseSearchOptions {
  vector?: number[] | null;
  category?: string;
  agentId?: string;
}

export interface NBaseClientConfig {
  /** Base URL, e.g. `http://localhost:1307`. */
  url: string;
  /** Optional bearer token, for deployments behind an auth proxy. */
  token?: string;
  /** Optional isolated collection name (v1.26+ multi-collection API). */
  collection?: string;
  /** Per-request timeout in milliseconds. */
  timeoutMs?: number;
  /** Injectable for tests and for runtimes without a global fetch. */
  fetchImpl?: typeof fetch;
}

export interface NBaseStats {
  dim?: number;
  active_vectors?: number;
  memory_bytes?: number;
  [key: string]: unknown;
}

/** What `GET /health` reports. NBase answers `503` when the database is unusable. */
export interface NBaseHealth {
  status: string;
  version?: string;
  simd?: string;
  error?: string;
  [key: string]: unknown;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const COLLECTION_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED_METADATA_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_METRICS = new Set<string>([
  'cosine',
  'euclidean',
  'dot',
  'inner_product',
  'squared_euclidean',
  'manhattan',
  'chebyshev',
  'hamming',
]);
const STRING_FILTER_OPS = new Set([
  'contains',
  'prefix',
  'startsWith',
  'starts_with',
  'suffix',
  'endsWith',
  'ends_with',
]);
const VALID_FILTER_OPS = new Set(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'exists', ...STRING_FILTER_OPS]);

function assertCollectionName(name: string): void {
  if (typeof name !== 'string' || !COLLECTION_NAME_RE.test(name)) {
    throw new TypeError('Collection name must match [A-Za-z0-9_-]{1,64}.');
  }
}

function assertMetadataObject(value: unknown, path = 'metadata'): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${path} must be an object.`);
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (!key) throw new TypeError(`${path} keys must not be empty.`);
    if (RESERVED_METADATA_KEYS.has(key)) throw new TypeError(`${path}.${key} is a reserved key.`);
    if (typeof item === 'number' && !Number.isFinite(item)) {
      throw new TypeError(`${path}.${key} must be finite.`);
    }
  }
}

function assertFilter(filters: NBaseFilter | undefined | null, allowEmpty = true): void {
  if (filters === undefined || filters === null) {
    if (!allowEmpty) throw new TypeError('filters are required.');
    return;
  }
  if (Array.isArray(filters)) {
    if (!allowEmpty && filters.length === 0) throw new TypeError('filters must not be empty.');
    for (let i = 0; i < filters.length; i++) {
      const cond = filters[i];
      if (!cond || typeof cond !== 'object' || typeof cond.key !== 'string' || !cond.key) {
        throw new TypeError(`filters[${i}] must include a non-empty string key.`);
      }
      if (RESERVED_METADATA_KEYS.has(cond.key)) {
        throw new TypeError(`filters[${i}].key is reserved.`);
      }
      if (!VALID_FILTER_OPS.has(cond.op)) {
        throw new TypeError(`filters[${i}].op is invalid.`);
      }
      if (cond.op !== 'exists' && !Object.prototype.hasOwnProperty.call(cond, 'value')) {
        throw new TypeError(`filters[${i}] must include a value.`);
      }
      if (STRING_FILTER_OPS.has(cond.op) && typeof cond.value !== 'string') {
        throw new TypeError(`filters[${i}].value must be a string when op is ${cond.op}.`);
      }
    }
    return;
  }
  assertMetadataObject(filters, 'filters');
  if (!allowEmpty && Object.keys(filters).length === 0) {
    throw new TypeError('filters must not be empty.');
  }
}

function scopeCollectionPath(path: string, collection: string | null): string {
  if (!collection || collection === 'default') return path;
  const enc = encodeURIComponent(collection);
  if (path === '/stats' || path.startsWith('/stats?')) {
    return `/api/collections/${enc}/${path.slice(1)}`;
  }
  if (path.startsWith('/api/') && !path.startsWith('/api/collections') && !path.startsWith('/api/admin/update')) {
    return `/api/collections/${enc}/${path.slice(5)}`;
  }
  return path;
}

export class NBaseError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = 'NBaseError';
  }
}

/** A search hit exactly as NBase serialises it. */
interface NBaseWireResult {
  id: string | number;
  distance: number;
  metadata?: Record<string, unknown>;
  vector?: number[];
  text?: string | null;
  dimension?: number;
  [key: string]: unknown;
}

function mapWireHit(hit: NBaseWireResult): NBaseSearchResult {
  return {
    ...hit,
    id: hit.id,
    distance: hit.distance,
    ...(hit.metadata ? { metadata: hit.metadata } : {}),
    ...(hit.vector ? { vector: hit.vector } : {}),
    ...(hit.text !== undefined ? { text: hit.text } : {}),
    ...(hit.dimension !== undefined ? { dimension: hit.dimension } : {}),
  };
}

export class NBaseVectorClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly collectionName: string | null;

  constructor(private readonly config: NBaseClientConfig) {
    this.baseUrl = String(config.url).replace(/\/+$/, '');
    const impl = config.fetchImpl ?? (globalThis as { fetch?: typeof fetch }).fetch;
    if (!impl) {
      throw new NBaseError('No fetch implementation available. Node 18+ or a fetch polyfill is required.');
    }
    if (config.collection && config.collection !== 'default') {
      assertCollectionName(config.collection);
      this.collectionName = config.collection;
    } else {
      this.collectionName = null;
    }
    this.fetchImpl = impl;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Active collection scope, or `null` when targeting the default collection. */
  get activeCollection(): string | null {
    return this.collectionName;
  }

  /** Returns a client scoped to an isolated NBase collection (v1.26+). */
  collection(name: string): NBaseVectorClient {
    assertCollectionName(name);
    return new NBaseVectorClient({
      ...this.config,
      url: this.baseUrl,
      collection: name,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    });
  }

  /**
   * Performs one request and returns the parsed body.
   *
   * Ids are rewritten before `JSON.parse` so a `uint64` above
   * `Number.MAX_SAFE_INTEGER` stays exact instead of rounding. Redirects are
   * rejected (`redirect: 'error'`) so bearer tokens are never forwarded to
   * another host.
   */
  private async send<T>(
    path: string,
    init?: RequestInit & { responseType?: 'json' | 'text'; bodyType?: 'json' | 'ndjson' },
  ): Promise<{ status: number; ok: boolean; body: T }> {
    const responseType = init?.responseType ?? 'json';
    const bodyType = init?.bodyType ?? 'json';
    const scopedPath = scopeCollectionPath(path, this.collectionName);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {
        accept: responseType === 'text' ? 'application/x-ndjson, text/plain' : 'application/json',
        ...(init?.body !== undefined
          ? { 'content-type': bodyType === 'ndjson' ? 'application/x-ndjson' : 'application/json' }
          : { 'content-type': 'application/json' }),
        ...(this.config.token ? { authorization: `Bearer ${this.config.token}` } : {}),
        ...(init?.headers as Record<string, string> | undefined),
      };
      const response = await this.fetchImpl(`${this.baseUrl}${scopedPath}`, {
        ...init,
        redirect: 'error',
        signal: controller.signal,
        headers,
      });

      const text = await response.text();
      let body: unknown;
      if (responseType === 'text' && response.ok) {
        body = text;
      } else {
        try {
          body = text ? JSON.parse(preserveIdPrecision(text)) : undefined;
        } catch {
          body = text;
        }
      }

      return { status: response.status, ok: response.ok, body: body as T };
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') {
        throw new NBaseError(`NBase request ${scopedPath} timed out after ${this.timeoutMs}ms`);
      }
      throw new NBaseError(
        `Could not reach NBase at ${this.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /** Performs one request and throws {@link NBaseError} for any non-2xx answer. */
  async request<T = unknown>(
    path: string,
    init?: RequestInit & { responseType?: 'json' | 'text'; bodyType?: 'json' | 'ndjson' },
  ): Promise<T> {
    const { status, ok, body } = await this.send<T>(path, init);
    if (!ok) {
      const message =
        (body && typeof body === 'object' && 'error' in (body as Record<string, unknown>)
          ? String((body as Record<string, unknown>).error)
          : undefined) ?? `HTTP ${status}`;
      throw new NBaseError(`NBase request ${path} failed: ${message}`, status, body);
    }
    return body;
  }

  // ── Collections (v1.26+) ───────────────────────────────────────────────────

  async listCollections(): Promise<{ collections?: NBaseCollectionInfo[]; [key: string]: unknown }> {
    return this.request('/api/collections');
  }

  async getCollection(name: string): Promise<NBaseCollectionInfo> {
    assertCollectionName(name);
    return this.request(`/api/collections/${encodeURIComponent(name)}`);
  }

  async createCollection(options: NBaseCollectionOptions): Promise<NBaseCollectionInfo> {
    assertCollectionName(options.name);
    if (!Number.isInteger(options.dim) || options.dim < 1 || options.dim > 65536) {
      throw new RangeError('dim must be an integer in 1..65536.');
    }
    const metric = options.metric ?? 'cosine';
    if (!VALID_METRICS.has(metric)) {
      throw new TypeError(`Invalid metric: ${metric}`);
    }
    if (options.cacheSize !== undefined && (!Number.isInteger(options.cacheSize) || options.cacheSize < 0)) {
      throw new RangeError('cacheSize must be a non-negative integer.');
    }
    return this.request('/api/collections', {
      method: 'POST',
      body: JSON.stringify({
        name: options.name,
        dim: options.dim,
        metric,
        ...(options.cacheSize !== undefined ? { cacheSize: options.cacheSize } : {}),
      }),
    });
  }

  async deleteCollection(name: string): Promise<Record<string, unknown>> {
    assertCollectionName(name);
    if (name === 'default') {
      throw new TypeError('Cannot delete the default collection.');
    }
    return this.request(`/api/collections/${encodeURIComponent(name)}`, { method: 'DELETE' });
  }

  async collectionExists(name: string): Promise<boolean> {
    try {
      await this.getCollection(name);
      return true;
    } catch (err) {
      if (err instanceof NBaseError && err.status === 404) return false;
      throw err;
    }
  }

  async ensureCollection(options: NBaseCollectionOptions): Promise<NBaseCollectionInfo> {
    try {
      return await this.getCollection(options.name);
    } catch (err) {
      if (err instanceof NBaseError && err.status === 404) {
        return this.createCollection(options);
      }
      throw err;
    }
  }

  // ── Health & Stats ─────────────────────────────────────────────────────────

  /**
   * Liveness probe. NBase mounts its status routes at the server root.
   *
   * An unhealthy-but-reachable server answers `503` with a reason; that is
   * reported as `{ status: 'error', error }` rather than thrown, so callers can
   * tell "NBase is down" apart from "NBase cannot be reached".
   */
  async health(): Promise<NBaseHealth> {
    const { status, ok, body } = await this.send<NBaseHealth>('/health');
    if (ok) return body;
    const reason =
      body && typeof body === 'object' && 'error' in (body as Record<string, unknown>)
        ? String((body as Record<string, unknown>).error)
        : `HTTP ${status}`;
    if (status >= 500) return { status: 'error', error: reason };
    throw new NBaseError(`NBase request /health failed: ${reason}`, status, body);
  }

  /** Vector count, memory use and other database statistics. */
  async stats(): Promise<NBaseStats> {
    return this.request<NBaseStats>('/stats');
  }

  // ── Vector CRUD & Batch ────────────────────────────────────────────────────

  /**
   * Adds or replaces vectors.
   *
   * NBase wants a `{"vectors": [...]}` array — a bare object in that field is
   * rejected with `400` — and reports `added` for the batch. A failure after
   * some vectors were already written comes back as `500` with
   * `{"partial": true, "vectors_written": N}`; the error carries that body.
   */
  async add(
    id: string | number,
    vector: number[],
    options: { metadata?: Record<string, unknown> | null; text?: string | null } = {},
  ): Promise<Record<string, unknown>> {
    if (options.metadata !== undefined && options.metadata !== null) assertMetadataObject(options.metadata);
    return this.request('/api/vectors', {
      method: 'POST',
      body: JSON.stringify({
        vectors: [
          {
            id: toNBaseId(id),
            vector,
            ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
            ...(options.text !== undefined ? { text: options.text } : {}),
          },
        ],
      }),
    });
  }

  async addVectors(vectors: NBaseVector[]): Promise<{ count: number; ids: string[] }> {
    if (vectors.length === 0) return { count: 0, ids: [] };
    const payload = vectors.map((entry) => {
      if (entry.metadata !== undefined && entry.metadata !== null) assertMetadataObject(entry.metadata);
      const id = toNBaseId(entry.id);
      return {
        id,
        vector: entry.vector,
        ...(entry.metadata ? { metadata: entry.metadata } : {}),
        ...(entry.text !== undefined ? { text: entry.text } : {}),
      };
    });
    const body = await this.request<{ added?: number; count?: number }>('/api/vectors', {
      method: 'POST',
      body: JSON.stringify({ vectors: payload }),
    });
    return { count: body.added ?? body.count ?? vectors.length, ids: payload.map((entry) => entry.id) };
  }

  async addMany(
    vectors: NBaseVector[],
    options: { upsert?: boolean; threads?: number } = {},
  ): Promise<Record<string, unknown>> {
    if (vectors.length === 0 || vectors.length > 100_000) {
      throw new RangeError('addMany requires 1 to 100,000 vector records.');
    }
    const payload = vectors.map((entry, idx) => {
      if (entry.metadata !== undefined && entry.metadata !== null) {
        assertMetadataObject(entry.metadata, `vectors[${idx}].metadata`);
      }
      return {
        id: toNBaseId(entry.id),
        vector: entry.vector,
        ...(entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
        ...(entry.text !== undefined ? { text: entry.text } : {}),
      };
    });
    return this.request(options.upsert ? '/api/vectors/upsert' : '/api/vectors', {
      method: 'POST',
      body: JSON.stringify({
        vectors: payload,
        ...(options.threads !== undefined ? { threads: options.threads } : {}),
      }),
    });
  }

  async upsert(
    id: string | number,
    vector: number[],
    options: { metadata?: Record<string, unknown> | null; text?: string | null } = {},
  ): Promise<Record<string, unknown>> {
    if (options.metadata !== undefined && options.metadata !== null) assertMetadataObject(options.metadata);
    return this.request('/api/vectors/upsert', {
      method: 'POST',
      body: JSON.stringify({
        id: toNBaseId(id),
        vector,
        ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
        ...(options.text !== undefined ? { text: options.text } : {}),
      }),
    });
  }

  async patch(
    id: string | number,
    options: Omit<NBasePatchItem, 'id'>,
  ): Promise<Record<string, unknown>> {
    return this.patchMany([{ id, ...options }]);
  }

  async patchMany(items: NBasePatchItem[]): Promise<Record<string, unknown>> {
    if (!Array.isArray(items) || items.length === 0 || items.length > 100_000) {
      throw new RangeError('patchMany requires 1 to 100,000 items.');
    }
    const normalized = items.map((item, idx) => {
      if (item.vector === undefined && item.metadata === undefined && item.text === undefined) {
        throw new TypeError(`patchMany item ${idx} must include vector, metadata, or text.`);
      }
      if (item.metadata !== undefined && item.metadata !== null) {
        assertMetadataObject(item.metadata, `items[${idx}].metadata`);
      }
      return {
        id: toNBaseId(item.id),
        ...(item.vector !== undefined ? { vector: item.vector } : {}),
        ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
        ...(item.text !== undefined ? { text: item.text } : {}),
        ...(item.replaceMetadata !== undefined ? { replaceMetadata: item.replaceMetadata } : {}),
      };
    });
    return this.request('/api/vectors/patch', {
      method: 'PATCH',
      body: JSON.stringify({ items: normalized }),
    });
  }

  /** Reads a single vector. Returns undefined when the id is unknown. */
  async get(
    id: string | number,
    options?: { includeVector?: boolean; includeMetadata?: boolean; includeText?: boolean },
  ): Promise<NBaseVectorRecord | undefined> {
    const qs = options
      ? `?${new URLSearchParams({
          ...(options.includeVector !== undefined ? { includeVector: String(options.includeVector) } : {}),
          ...(options.includeMetadata !== undefined ? { includeMetadata: String(options.includeMetadata) } : {}),
          ...(options.includeText !== undefined ? { includeText: String(options.includeText) } : {}),
        }).toString()}`
      : '';
    try {
      const body = await this.request<NBaseVectorRecord>(
        `/api/vectors/${encodeURIComponent(toNBaseId(id))}${qs === '?' ? '' : qs}`,
      );
      return {
        id: body.id ?? toNBaseId(id),
        ...(body.vector ? { vector: body.vector } : {}),
        ...(body.metadata ? { metadata: body.metadata } : {}),
        ...(body.text !== undefined ? { text: body.text } : {}),
        ...(body.dimension !== undefined ? { dimension: body.dimension } : {}),
      };
    } catch (err) {
      if (err instanceof NBaseError && err.status === 404) return undefined;
      throw err;
    }
  }

  async getMany(
    ids: Array<string | number>,
    options: { includeVectors?: boolean; includeMetadata?: boolean; includeText?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100_000) {
      throw new RangeError('getMany requires 1 to 100,000 IDs.');
    }
    return this.request('/api/vectors/get', {
      method: 'POST',
      body: JSON.stringify({
        ids: ids.map(toNBaseId),
        includeVectors: options.includeVectors ?? true,
        includeMetadata: options.includeMetadata ?? true,
        includeText: options.includeText ?? false,
      }),
    });
  }

  async exists(id: string | number): Promise<boolean> {
    const result = await this.request<{ exists?: boolean }>(
      `/api/vectors/${encodeURIComponent(toNBaseId(id))}/exists`,
    );
    return result.exists === true;
  }

  async existsMany(ids: Array<string | number>): Promise<Record<string, unknown>> {
    if (!Array.isArray(ids) || ids.length > 100_000) {
      throw new RangeError('existsMany accepts at most 100,000 IDs.');
    }
    return this.request('/api/vectors/exists', {
      method: 'POST',
      body: JSON.stringify({ ids: ids.map(toNBaseId) }),
    });
  }

  async delete(id: string | number): Promise<boolean> {
    await this.request(`/api/vectors/${encodeURIComponent(toNBaseId(id))}`, { method: 'DELETE' });
    return true;
  }

  async deleteMany(ids: Array<string | number>): Promise<Record<string, unknown>> {
    if (!Array.isArray(ids) || ids.length > 100_000) {
      throw new RangeError('deleteMany accepts at most 100,000 IDs.');
    }
    return this.request('/api/vectors/delete', {
      method: 'POST',
      body: JSON.stringify({ ids: ids.map(toNBaseId) }),
    });
  }

  async deleteByFilter(filters: NBaseFilter): Promise<Record<string, unknown>> {
    assertFilter(filters, false);
    return this.request('/api/vectors/delete', {
      method: 'POST',
      body: JSON.stringify({ filters }),
    });
  }

  async count(filters?: NBaseFilter): Promise<{ count?: number; [key: string]: unknown }> {
    if (filters !== undefined && filters !== null) {
      assertFilter(filters, true);
      return this.request('/api/vectors/count', {
        method: 'POST',
        body: JSON.stringify({ filters }),
      });
    }
    return this.request('/api/vectors/count');
  }

  // ── Metadata & Searchable Text Helpers ─────────────────────────────────────

  /**
   * Merges `metadata` into the vector's stored metadata.
   *
   * NBase merges on `PATCH` and replaces on `PUT`; an5 updates, so this stays
   * on `PATCH`.
   */
  async updateMetadata(id: string | number, metadata: Record<string, unknown>): Promise<boolean> {
    assertMetadataObject(metadata);
    await this.request(`/api/vectors/${encodeURIComponent(toNBaseId(id))}/metadata`, {
      method: 'PATCH',
      body: JSON.stringify(metadata),
    });
    return true;
  }

  async getMetadata(id: string | number): Promise<Record<string, unknown>> {
    return this.request(`/api/vectors/${encodeURIComponent(toNBaseId(id))}/metadata`);
  }

  async setMetadata(
    id: string | number,
    metadata: Record<string, unknown>,
    options: { update?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    return this.setMetadataMany([{ id, metadata }], options);
  }

  async setMetadataMany(
    items: NBaseMetadataItem[],
    options: { update?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    if (!Array.isArray(items) || items.length === 0 || items.length > 100_000) {
      throw new RangeError('setMetadataMany requires 1 to 100,000 items.');
    }
    const normalized = items.map((item, idx) => {
      assertMetadataObject(item.metadata, `items[${idx}].metadata`);
      return { id: toNBaseId(item.id), metadata: item.metadata };
    });
    return this.request('/api/vectors/metadata', {
      method: options.update ? 'PATCH' : 'POST',
      body: JSON.stringify({ items: normalized }),
    });
  }

  async getMetadataMany(ids: Array<string | number>): Promise<Record<string, unknown>> {
    if (!Array.isArray(ids) || ids.length > 100_000) {
      throw new RangeError('getMetadataMany accepts at most 100,000 IDs.');
    }
    return this.request('/api/vectors/metadata/get', {
      method: 'POST',
      body: JSON.stringify({ ids: ids.map(toNBaseId) }),
    });
  }

  async deleteMetadata(id: string | number): Promise<Record<string, unknown>> {
    return this.request(`/api/vectors/${encodeURIComponent(toNBaseId(id))}/metadata`, { method: 'DELETE' });
  }

  async deleteMetadataMany(ids: Array<string | number>): Promise<Record<string, unknown>> {
    if (!Array.isArray(ids) || ids.length > 100_000) {
      throw new RangeError('deleteMetadataMany accepts at most 100,000 IDs.');
    }
    return this.request('/api/vectors/metadata/delete', {
      method: 'POST',
      body: JSON.stringify({ ids: ids.map(toNBaseId) }),
    });
  }

  async getText(id: string | number): Promise<Record<string, unknown>> {
    return this.request(`/api/vectors/${encodeURIComponent(toNBaseId(id))}/text`);
  }

  async setText(id: string | number, text: string): Promise<Record<string, unknown>> {
    return this.setTextMany([{ id, text }]);
  }

  async setTextMany(items: NBaseTextItem[]): Promise<Record<string, unknown>> {
    if (!Array.isArray(items) || items.length === 0 || items.length > 100_000) {
      throw new RangeError('setTextMany requires 1 to 100,000 items.');
    }
    const normalized = items.map((item, idx) => {
      if (typeof item.text !== 'string') {
        throw new TypeError(`items[${idx}].text must be a string.`);
      }
      return { id: toNBaseId(item.id), text: item.text };
    });
    return this.request('/api/vectors/text', {
      method: 'POST',
      body: JSON.stringify({ items: normalized }),
    });
  }

  async getTextMany(ids: Array<string | number>): Promise<Record<string, unknown>> {
    if (!Array.isArray(ids) || ids.length > 100_000) {
      throw new RangeError('getTextMany accepts at most 100,000 IDs.');
    }
    return this.request('/api/vectors/text/get', {
      method: 'POST',
      body: JSON.stringify({ ids: ids.map(toNBaseId) }),
    });
  }

  async deleteText(id: string | number): Promise<Record<string, unknown>> {
    return this.request(`/api/vectors/${encodeURIComponent(toNBaseId(id))}/text`, { method: 'DELETE' });
  }

  async deleteTextMany(ids: Array<string | number>): Promise<Record<string, unknown>> {
    if (!Array.isArray(ids) || ids.length > 100_000) {
      throw new RangeError('deleteTextMany accepts at most 100,000 IDs.');
    }
    return this.request('/api/vectors/text/delete', {
      method: 'POST',
      body: JSON.stringify({ ids: ids.map(toNBaseId) }),
    });
  }

  // ── Search, Distance & Reranking ───────────────────────────────────────────

  private buildSearchBody(options: NBaseSearchOptions): Record<string, unknown> {
    const metric = options.metric ?? options.distanceMetric;
    const mode =
      options.mode ??
      (options.method === 'hnsw' ? 'hnsw' : options.method === 'clustered' ? 'auto' : undefined);
    if (options.filters !== undefined) assertFilter(options.filters, true);
    return {
      ...(metric ? { metric } : {}),
      ...(mode ? { mode } : {}),
      ...(options.efSearch !== undefined ? { efSearch: options.efSearch } : {}),
      ...(options.maxDistance !== undefined ? { maxDistance: options.maxDistance } : {}),
      ...(options.filters ? { filters: options.filters } : {}),
      ...(options.includeMetadata !== undefined ? { includeMetadata: options.includeMetadata } : {}),
      ...(options.includeVectors !== undefined ? { includeVectors: options.includeVectors } : {}),
      ...(options.includeText !== undefined ? { includeText: options.includeText } : {}),
      ...(options.skipCache !== undefined ? { skipCache: options.skipCache } : {}),
      ...(options.rerank !== undefined ? { rerank: options.rerank } : {}),
      ...(options.rerankingMethod ? { rerankingMethod: options.rerankingMethod } : {}),
      ...(options.rerankLambda !== undefined ? { rerankLambda: options.rerankLambda } : {}),
      ...(options.rerankWeights ? { rerankWeights: options.rerankWeights } : {}),
      ...(options.alpha !== undefined ? { alpha: options.alpha } : {}),
      ...(options.rrfK !== undefined ? { rrfK: options.rrfK } : {}),
    };
  }

  /**
   * Nearest-neighbour search. Results are ordered by ascending `distance`.
   *
   * `distanceMetric`/`method` are the names an5 has always passed; they are
   * sent as NBase's `metric`/`mode`, which are what the server reads.
   */
  async search(vector: number[], options: NBaseSearchOptions = {}): Promise<NBaseSearchResult[]> {
    const body = await this.request<{ results?: NBaseWireResult[] }>('/api/search', {
      method: 'POST',
      body: JSON.stringify({
        query: vector,
        k: options.k ?? 10,
        ...this.buildSearchBody(options),
      }),
    });
    return (body.results ?? []).map(mapWireHit);
  }

  async searchBatch(
    queries: number[][],
    options: NBaseSearchOptions = {},
  ): Promise<Record<string, unknown>> {
    if (!Array.isArray(queries) || queries.length === 0 || queries.length > 10_000) {
      throw new RangeError('searchBatch requires 1 to 10,000 queries.');
    }
    return this.request('/api/search/batch', {
      method: 'POST',
      body: JSON.stringify({
        queries,
        k: options.k ?? 10,
        ...this.buildSearchBody(options),
      }),
    });
  }

  async searchMetadata(
    filters: NBaseFilter,
    options: {
      offset?: number | bigint;
      limit?: number;
      includeVectors?: boolean;
      includeMetadata?: boolean;
      includeText?: boolean;
    } = {},
  ): Promise<Record<string, unknown>> {
    assertFilter(filters, true);
    const offset = options.offset ?? 0;
    const limit = options.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) {
      throw new RangeError('searchMetadata limit must be an integer in 1..10000.');
    }
    return this.request('/api/search/metadata', {
      method: 'POST',
      body: JSON.stringify({
        filters,
        offset: typeof offset === 'bigint' ? offset.toString() : offset,
        limit,
        includeVectors: options.includeVectors ?? false,
        includeMetadata: options.includeMetadata ?? true,
        includeText: options.includeText ?? false,
      }),
    });
  }

  async searchSimilar(
    ids: Array<string | number>,
    options: NBaseSearchOptions = {},
  ): Promise<Record<string, unknown>> {
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 1_000) {
      throw new RangeError('searchSimilar requires 1 to 1,000 vector IDs.');
    }
    return this.request('/api/search/similar', {
      method: 'POST',
      body: JSON.stringify({
        ids: ids.map(toNBaseId),
        k: options.k ?? 10,
        ...this.buildSearchBody(options),
      }),
    });
  }

  async searchRadius(
    query: number[],
    maxDistance: number,
    options: NBaseSearchOptions = {},
  ): Promise<NBaseSearchResult[]> {
    const body = await this.request<{ results?: NBaseWireResult[] }>('/api/search/radius', {
      method: 'POST',
      body: JSON.stringify({
        query,
        maxDistance,
        ...this.buildSearchBody(options),
      }),
    });
    return (body.results ?? []).map(mapWireHit);
  }

  async searchRadiusBatch(
    queries: number[][],
    maxDistance: number,
    options: NBaseSearchOptions = {},
  ): Promise<Record<string, unknown>> {
    if (!Array.isArray(queries) || queries.length === 0 || queries.length > 10_000) {
      throw new RangeError('searchRadiusBatch requires 1 to 10,000 queries.');
    }
    return this.request('/api/search/radius/batch', {
      method: 'POST',
      body: JSON.stringify({
        queries,
        maxDistance,
        ...this.buildSearchBody(options),
      }),
    });
  }

  async searchText(query: string, options: NBaseSearchOptions = {}): Promise<NBaseSearchResult[]> {
    if (typeof query !== 'string') throw new TypeError('query must be a string.');
    const body = await this.request<{ results?: NBaseWireResult[] }>('/api/search/text', {
      method: 'POST',
      body: JSON.stringify({
        query,
        k: options.k ?? 10,
        ...this.buildSearchBody(options),
      }),
    });
    return (body.results ?? []).map(mapWireHit);
  }

  async searchTextBatch(
    queries: string[],
    options: NBaseSearchOptions = {},
  ): Promise<Record<string, unknown>> {
    if (!Array.isArray(queries) || queries.length === 0 || queries.length > 1_000) {
      throw new RangeError('searchTextBatch requires 1 to 1,000 queries.');
    }
    return this.request('/api/search/text/batch', {
      method: 'POST',
      body: JSON.stringify({
        queries,
        k: options.k ?? 10,
        ...this.buildSearchBody(options),
      }),
    });
  }

  async searchHybrid(
    query: number[] | null | undefined,
    text: string | null | undefined,
    options: NBaseSearchOptions = {},
  ): Promise<NBaseSearchResult[]> {
    if ((query === undefined || query === null) && (!text || !text.length)) {
      throw new TypeError('Provide a query vector or non-empty text.');
    }
    const body = await this.request<{ results?: NBaseWireResult[] }>('/api/search/hybrid', {
      method: 'POST',
      body: JSON.stringify({
        query: query ?? null,
        text: text ?? null,
        k: options.k ?? 10,
        ...this.buildSearchBody(options),
      }),
    });
    return (body.results ?? []).map(mapWireHit);
  }

  async searchHybridBatch(
    queries: NBaseHybridQuery[],
    options: NBaseSearchOptions = {},
  ): Promise<Record<string, unknown>> {
    if (!Array.isArray(queries) || queries.length === 0 || queries.length > 1_000) {
      throw new RangeError('searchHybridBatch requires 1 to 1,000 queries.');
    }
    return this.request('/api/search/hybrid/batch', {
      method: 'POST',
      body: JSON.stringify({
        queries,
        k: options.k ?? 10,
        ...this.buildSearchBody(options),
      }),
    });
  }

  async searchRelationships(options: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.request('/api/search/relationships', {
      method: 'POST',
      body: JSON.stringify(options),
    });
  }

  async searchCommunities(options: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.request('/api/search/communities', {
      method: 'POST',
      body: JSON.stringify(options),
    });
  }

  async distance(
    query: number[],
    vectors: number[][],
    options: { metric?: NBaseMetric } = {},
  ): Promise<{ distances?: number[]; [key: string]: unknown }> {
    if (options.metric !== undefined && !VALID_METRICS.has(options.metric)) {
      throw new TypeError(`Invalid metric: ${options.metric}`);
    }
    return this.request('/api/distance', {
      method: 'POST',
      body: JSON.stringify({
        query,
        vectors,
        ...(options.metric !== undefined ? { metric: options.metric } : {}),
      }),
    });
  }

  async rerank(
    candidates: Array<{ id: string | number; distance: number; [key: string]: unknown }>,
    options: NBaseRerankOptions = {},
  ): Promise<Record<string, unknown>> {
    if (!Array.isArray(candidates) || candidates.length > 10_000) {
      throw new RangeError('rerank accepts at most 10,000 candidates.');
    }
    const method = options.method ?? options.rerankingMethod ?? options.rerankMethod;
    if (method !== undefined && !['standard', 'diversity', 'weighted'].includes(method)) {
      throw new TypeError('method must be standard, diversity, or weighted.');
    }
    const normalized = candidates.map((c) => ({ ...c, id: toNBaseId(c.id) }));
    return this.request('/api/rerank', {
      method: 'POST',
      body: JSON.stringify({ ...options, candidates: normalized }),
    });
  }

  // ── Administration & Query Cache ───────────────────────────────────────────

  async save(): Promise<Record<string, unknown>> {
    return this.request('/api/admin/save', { method: 'POST', body: '{}' });
  }

  async checkpoint(): Promise<Record<string, unknown>> {
    return this.request('/api/admin/checkpoint', { method: 'POST', body: '{}' });
  }

  async compact(): Promise<Record<string, unknown>> {
    return this.request('/api/admin/compact', { method: 'POST', body: '{}' });
  }

  async rebuild(): Promise<Record<string, unknown>> {
    return this.request('/api/admin/rebuild', { method: 'POST', body: '{}' });
  }

  async configureCache(options: { maxEntries?: number; clear?: boolean } = {}): Promise<Record<string, unknown>> {
    if (
      options.maxEntries !== undefined &&
      (!Number.isInteger(options.maxEntries) || options.maxEntries < 0 || options.maxEntries > 0xffffffff)
    ) {
      throw new RangeError('maxEntries must be an integer in 0..4294967295.');
    }
    return this.request('/api/admin/cache', {
      method: 'POST',
      body: JSON.stringify({
        ...(options.maxEntries !== undefined ? { max_entries: options.maxEntries } : {}),
        clear: options.clear ?? false,
      }),
    });
  }

  async setCacheCapacity(maxEntries: number): Promise<Record<string, unknown>> {
    return this.configureCache({ maxEntries });
  }

  async clearCache(): Promise<Record<string, unknown>> {
    return this.configureCache({ clear: true });
  }

  // ── NDJSON Export & Import ─────────────────────────────────────────────────

  async exportNdjson(options: NBaseExportOptions = {}): Promise<string> {
    if (options.filters !== undefined) assertFilter(options.filters, true);
    const body: Record<string, unknown> = {
      includeVectors: options.includeVectors ?? true,
      includeMetadata: options.includeMetadata ?? true,
      includeText: options.includeText ?? true,
    };
    if (options.ids !== undefined) {
      if (!Array.isArray(options.ids) || options.ids.length > 100_000) {
        throw new RangeError('exportNdjson accepts at most 100,000 IDs.');
      }
      body.ids = options.ids.map(toNBaseId);
    }
    if (options.filters !== undefined) body.filters = options.filters;
    return this.request<string>('/api/vectors/export', {
      method: 'POST',
      body: JSON.stringify(body),
      responseType: 'text',
    });
  }

  async exportVectors(options: NBaseExportOptions = {}): Promise<NBaseVectorRecord[]> {
    const raw = await this.exportNdjson(options);
    return raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(preserveIdPrecision(line)) as NBaseVectorRecord;
        } catch (cause) {
          throw new NBaseError(`Server returned invalid NDJSON: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      });
  }

  async importNdjson(
    ndjson: string,
    options: NBaseImportOptions = {},
  ): Promise<{ success?: boolean; imported?: number; [key: string]: unknown }> {
    if (typeof ndjson !== 'string') throw new TypeError('importNdjson expects an NDJSON string.');
    const count = ndjson.split('\n').filter((line) => line.trim().length > 0).length;
    if (count > 10_000) throw new RangeError('importNdjson accepts at most 10,000 records per request.');
    const qs = new URLSearchParams();
    if (options.upsert) qs.set('upsert', 'true');
    if (options.threads !== undefined) qs.set('threads', String(options.threads));
    const query = qs.toString();
    const result = await this.request<{ success?: boolean; imported?: number }>(
      `/api/vectors/import${query ? `?${query}` : ''}`,
      {
        method: 'POST',
        body: ndjson,
        bodyType: 'ndjson',
        responseType: 'json',
      },
    );
    if (result?.success !== true || result.imported !== count) {
      throw new NBaseError(`Server imported ${result?.imported ?? 0} of ${count} NDJSON records.`, undefined, result);
    }
    return result;
  }

  async importVectors(
    records: NBaseVector[],
    options: NBaseImportOptions = {},
  ): Promise<{ success?: boolean; imported?: number; [key: string]: unknown }> {
    if (!Array.isArray(records) || records.length > 10_000) {
      throw new RangeError('importVectors accepts at most 10,000 records per request.');
    }
    const lines = records.map((record, idx) => {
      if (record.metadata !== undefined && record.metadata !== null) {
        assertMetadataObject(record.metadata, `records[${idx}].metadata`);
      }
      return JSON.stringify({
        ...record,
        id: toNBaseId(record.id),
      });
    });
    return this.importNdjson(lines.join('\n'), options);
  }

  // ── Agent Memory & MCP Helpers ─────────────────────────────────────────────

  private memoryFilter(category = '', agentId = ''): Record<string, string> {
    const filters: Record<string, string> = { kind: 'agent_memory' };
    if (category) filters.category = category;
    if (agentId) filters.agent_id = agentId;
    return filters;
  }

  async remember(
    id: string | number,
    text: string,
    options: NBaseMemoryOptions = {},
  ): Promise<Record<string, unknown>> {
    if (typeof text !== 'string' || text.length === 0) {
      throw new TypeError('text must be a non-empty string.');
    }
    if (options.vector !== undefined && options.vector !== null) {
      const meta: Record<string, unknown> = options.metadata ? { ...options.metadata } : {};
      meta.kind = 'agent_memory';
      if (options.category) meta.category = options.category;
      if (options.agentId) meta.agent_id = options.agentId;
      return this.upsert(id, options.vector, { metadata: meta, text });
    }
    return this.setText(id, text);
  }

  async recall(query: string, options: NBaseRecallOptions = {}): Promise<NBaseSearchResult[]> {
    if (typeof query !== 'string' || query.length === 0) {
      throw new TypeError('query must be a non-empty string.');
    }
    const { vector, category = '', agentId = '', k = 5, ...rest } = options;
    const merged: NBaseSearchOptions = {
      ...rest,
      k,
      filters: this.memoryFilter(category, agentId),
      includeMetadata: rest.includeMetadata ?? true,
      includeText: rest.includeText ?? true,
    };
    if (vector !== undefined && vector !== null) {
      return this.searchHybrid(vector, query, { alpha: 0.5, rrfK: 60, ...merged });
    }
    return this.searchText(query, merged);
  }

  async listMemories(
    options: { limit?: number; offset?: number | bigint; category?: string; agentId?: string } = {},
  ): Promise<Record<string, unknown>> {
    return this.searchMetadata(this.memoryFilter(options.category, options.agentId), {
      limit: options.limit ?? 20,
      offset: options.offset ?? 0,
      includeMetadata: true,
      includeText: true,
    });
  }

  async forget(id: string | number): Promise<boolean> {
    return this.delete(id);
  }

  mcpConfig(options: { command?: string; serverName?: string } = {}): {
    mcpServers: Record<string, { command: string; args: string[] }>;
  } {
    const command = options.command ?? 'nbase-mcp';
    const serverName = options.serverName ?? 'nbase';
    const args = ['--url', this.baseUrl];
    if (this.config.token) args.push('--api-key', this.config.token);
    return { mcpServers: { [serverName]: { command, args } } };
  }
}

/** Creates an NBase vector client. */
export function createNBaseVectorClient(config: NBaseClientConfig): NBaseVectorClient {
  return new NBaseVectorClient(config);
}
