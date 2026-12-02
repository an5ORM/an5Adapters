/**
 * NBase — Neural Vector Database client.
 *
 * NBase is a vector database with HNSW/LSH/KNN indexing exposed over a REST
 * API. an5 uses it to move similarity search out of the database process: the
 * vectors live in NBase, the rows stay in the relational table, and the search
 * results are hydrated from the table by the id kept in vector metadata.
 *
 * The wire contract follows NBase 1.x: ids are `uint64` (see `ids.ts` for how
 * AN5's string ids map onto them), search is `POST /api/search` with a `query`,
 * `metric` and `mode`, and results carry their rank as `distance`.
 *
 * The client only uses the global `fetch`, so it works in Node 18+ and in the
 * browser without pulling in a dependency.
 */
import { preserveIdPrecision, toNBaseId } from './ids';

export interface NBaseVector {
  /** AN5 id. Non-`uint64` values are hashed onto the 64-bit id space. */
  id: string | number;
  vector: number[];
  metadata?: Record<string, unknown>;
}

/** Distance metrics NBase accepts on a search request. */
export type NBaseMetric = 'cosine' | 'euclidean' | 'dot' | 'squared_euclidean' | 'manhattan' | 'chebyshev' | 'hamming';

/** Search execution modes NBase accepts on a search request. */
export type NBaseSearchMode = 'auto' | 'exact' | 'hnsw';

export interface NBaseSearchOptions {
  /** Number of neighbours to return. */
  k?: number;
  /** Distance metric used to rank the results. */
  distanceMetric?: 'cosine' | 'euclidean' | 'dot';
  /** nbase's own name for {@link NBaseSearchOptions.distanceMetric}. */
  metric?: NBaseMetric;
  /** `hnsw` walks the graph index, `clustered` lets NBase pick the fast path. */
  method?: 'hnsw' | 'clustered';
  /** nbase's own name for {@link NBaseSearchOptions.method}. */
  mode?: NBaseSearchMode;
  efSearch?: number;
  filters?: Record<string, unknown> | Array<Record<string, unknown>>;
  includeMetadata?: boolean;
  includeVectors?: boolean;
  skipCache?: boolean;
  rerank?: boolean;
  rerankingMethod?: string;
  rerankLambda?: number;
}

export interface NBaseSearchResult {
  id: string | number;
  /** Distance from the query vector. Lower is more similar. */
  distance: number;
  /** @deprecated nbase 1.x returns `distance`; kept as an alias for callers written against the older field. */
  dist: number;
  metadata?: Record<string, unknown>;
  vector?: number[];
  dimension?: number;
}

/** A stored vector as NBase returns it from `GET /api/vectors/:id`. */
export interface NBaseVectorRecord {
  id: string | number;
  vector?: number[];
  metadata?: Record<string, unknown>;
  dimension?: number;
}

export interface NBaseClientConfig {
  /** Base URL, e.g. `http://localhost:1307`. */
  url: string;
  /** Optional bearer token, for deployments behind an auth proxy. */
  token?: string;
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
  distance?: number;
  dist?: number;
  metadata?: Record<string, unknown>;
  vector?: number[];
  dimension?: number;
}

export class NBaseVectorClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly config: NBaseClientConfig) {
    this.baseUrl = String(config.url).replace(/\/+$/, '');
    const impl = config.fetchImpl ?? (globalThis as { fetch?: typeof fetch }).fetch;
    if (!impl) {
      throw new NBaseError('No fetch implementation available. Node 18+ or a fetch polyfill is required.');
    }
    this.fetchImpl = impl;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * Performs one request and returns the parsed body.
   *
   * Ids are rewritten before `JSON.parse` so a `uint64` above
   * `Number.MAX_SAFE_INTEGER` stays exact instead of rounding.
   */
  private async send<T>(path: string, init?: RequestInit): Promise<{ status: number; ok: boolean; body: T }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          ...(this.config.token ? { authorization: `Bearer ${this.config.token}` } : {}),
          ...(init?.headers as Record<string, string> | undefined),
        },
      });

      const text = await response.text();
      let body: unknown;
      try {
        body = text ? JSON.parse(preserveIdPrecision(text)) : undefined;
      } catch {
        body = text;
      }

      return { status: response.status, ok: response.ok, body: body as T };
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') {
        throw new NBaseError(`NBase request ${path} timed out after ${this.timeoutMs}ms`);
      }
      throw new NBaseError(
        `Could not reach NBase at ${this.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /** Performs one request and throws {@link NBaseError} for any non-2xx answer. */
  private async request<T>(path: string, init?: RequestInit): Promise<T> {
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

  /**
   * Adds or replaces vectors.
   *
   * NBase wants a `{"vectors": [...]}` array — a bare object in that field is
   * rejected with `400` — and reports `added` for the batch. A failure after
   * some vectors were already written comes back as `500` with
   * `{"partial": true, "vectors_written": N}`; the error carries that body.
   */
  async addVectors(vectors: NBaseVector[]): Promise<{ count: number; ids: string[] }> {
    if (vectors.length === 0) return { count: 0, ids: [] };
    const payload = vectors.map((entry) => {
      const id = toNBaseId(entry.id);
      return {
        id,
        vector: entry.vector,
        ...(entry.metadata ? { metadata: entry.metadata } : {}),
      };
    });
    const body = await this.request<{ added?: number; count?: number }>('/api/vectors', {
      method: 'POST',
      body: JSON.stringify({ vectors: payload }),
    });
    return { count: body.added ?? body.count ?? vectors.length, ids: payload.map((entry) => entry.id) };
  }

  /**
   * Nearest-neighbour search. Results are ordered by ascending `distance`.
   *
   * `distanceMetric`/`method` are the names an5 has always passed; they are
   * sent as nbase's `metric`/`mode`, which are what the server reads.
   */
  async search(vector: number[], options: NBaseSearchOptions = {}): Promise<NBaseSearchResult[]> {
    const metric = options.metric ?? options.distanceMetric;
    const mode =
      options.mode ??
      (options.method === 'hnsw' ? 'hnsw' : options.method === 'clustered' ? 'auto' : undefined);
    const body = await this.request<{ results?: NBaseWireResult[] }>('/api/search', {
      method: 'POST',
      body: JSON.stringify({
        query: vector,
        k: options.k ?? 10,
        ...(metric ? { metric } : {}),
        ...(mode ? { mode } : {}),
        ...(options.efSearch !== undefined ? { efSearch: options.efSearch } : {}),
        ...(options.filters ? { filters: options.filters } : {}),
        ...(options.includeMetadata !== undefined ? { includeMetadata: options.includeMetadata } : {}),
        ...(options.includeVectors !== undefined ? { includeVectors: options.includeVectors } : {}),
        ...(options.skipCache !== undefined ? { skipCache: options.skipCache } : {}),
        ...(options.rerank !== undefined ? { rerank: options.rerank } : {}),
        ...(options.rerankingMethod ? { rerankingMethod: options.rerankingMethod } : {}),
        ...(options.rerankLambda !== undefined ? { rerankLambda: options.rerankLambda } : {}),
      }),
    });
    return (body.results ?? []).map((hit) => {
      const distance = hit.distance ?? hit.dist ?? 0;
      return {
        id: hit.id,
        distance,
        // The pre-1.x field, kept so callers reading `.dist` keep working.
        dist: distance,
        ...(hit.metadata ? { metadata: hit.metadata } : {}),
        ...(hit.vector ? { vector: hit.vector } : {}),
        ...(hit.dimension !== undefined ? { dimension: hit.dimension } : {}),
      };
    });
  }

  /** Reads a single vector. Returns undefined when the id is unknown. */
  async get(id: string | number): Promise<NBaseVectorRecord | undefined> {
    try {
      const body = await this.request<{
        id?: string | number;
        vector?: number[];
        metadata?: Record<string, unknown>;
        dimension?: number;
      }>(`/api/vectors/${encodeURIComponent(toNBaseId(id))}`);
      return {
        id: body.id ?? toNBaseId(id),
        ...(body.vector ? { vector: body.vector } : {}),
        ...(body.metadata ? { metadata: body.metadata } : {}),
        ...(body.dimension !== undefined ? { dimension: body.dimension } : {}),
      };
    } catch (err) {
      if (err instanceof NBaseError && err.status === 404) return undefined;
      throw err;
    }
  }

  async exists(id: string | number): Promise<boolean> {
    const result = await this.request<{ exists?: boolean }>(
      `/api/vectors/${encodeURIComponent(toNBaseId(id))}/exists`,
    );
    return result.exists === true;
  }

  async delete(id: string | number): Promise<boolean> {
    await this.request(`/api/vectors/${encodeURIComponent(toNBaseId(id))}`, { method: 'DELETE' });
    return true;
  }

  /**
   * Merges `metadata` into the vector's stored metadata.
   *
   * NBase merges on `PATCH` and replaces on `PUT`; an5 updates, so this stays
   * on `PATCH`.
   */
  async updateMetadata(id: string | number, metadata: Record<string, unknown>): Promise<boolean> {
    await this.request(`/api/vectors/${encodeURIComponent(toNBaseId(id))}/metadata`, {
      method: 'PATCH',
      body: JSON.stringify(metadata),
    });
    return true;
  }
}

/** Creates an NBase vector client. */
export function createNBaseVectorClient(config: NBaseClientConfig): NBaseVectorClient {
  return new NBaseVectorClient(config);
}
