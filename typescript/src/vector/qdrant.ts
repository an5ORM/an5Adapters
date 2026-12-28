import { nonEmptyParam, nonEmptyString, normalizeBaseUrl, parseVectorConnection, requestJson, similarityToDistance } from './http';
import type {
  BaseVectorClientConfig,
  VectorDeleteOptions,
  VectorHealthResult,
  VectorRecord,
  VectorSearchHit,
  VectorSearchOptions,
  VectorStoreProvider,
  VectorUpsertOptions,
} from './types';

export interface QdrantClientConfig extends BaseVectorClientConfig {
  /** Default collection name (default: 'an5'). */
  collection?: string;
}

const QDRANT_PREFIX = /^qdrant:(?:\/\/)?/i;

export function isQdrantConnectionString(connectionString: string): boolean {
  return QDRANT_PREFIX.test(connectionString.trim());
}

export function parseQdrantConnectionString(connectionString: string): QdrantClientConfig {
  const parsed = parseVectorConnection(
    connectionString,
    QDRANT_PREFIX,
    'Qdrant',
    'http',
    'localhost:6333',
    true,
  );
  const collection = nonEmptyParam(parsed.params, 'collection') ?? parsed.pathTail;

  return {
    url: parsed.url,
    ...(collection ? { collection } : {}),
    ...(parsed.credential ? { apiKey: parsed.credential } : {}),
    ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
    ...(parsed.idField ? { idField: parsed.idField } : {}),
    ...(parsed.modelField ? { modelField: parsed.modelField } : {}),
  };
}

export class QdrantVectorClient implements VectorStoreProvider {
  readonly provider = 'qdrant' as const;
  readonly endpoint: string;
  readonly idField: string;
  readonly modelField: string;
  private readonly collection: string;
  private readonly apiKey?: string | undefined;
  private readonly timeoutMs?: number | undefined;
  private readonly fetchImpl?: typeof fetch | undefined;

  constructor(config: QdrantClientConfig) {
    this.endpoint = normalizeBaseUrl(config.url, 'http', 'localhost:6333');
    this.collection = config.collection ?? 'an5';
    this.apiKey = nonEmptyString(config.apiKey, config.token);
    this.timeoutMs = config.timeoutMs;
    this.fetchImpl = config.fetchImpl;
    this.idField = config.idField ?? 'an5Id';
    this.modelField = config.modelField ?? 'an5Model';
  }

  private get httpOpts() {
    return {
      provider: this.provider,
      baseUrl: this.endpoint,
      timeoutMs: this.timeoutMs,
      fetchImpl: this.fetchImpl,
      defaultHeaders: this.apiKey ? { 'api-key': this.apiKey } : undefined,
    };
  }

  async health(): Promise<VectorHealthResult> {
    try {
      const res = await requestJson<{ title?: string; version?: string; status?: string }>(
        this.httpOpts,
        '/healthz',
      );
      return {
        ok: true,
        provider: this.provider,
        endpoint: this.endpoint,
        status: res?.status ?? 'ok',
        ...(res?.version ? { version: res.version } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        provider: this.provider,
        endpoint: this.endpoint,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listCollections(): Promise<string[]> {
    const res = await requestJson<{ result?: { collections?: Array<{ name?: string }> } }>(
      this.httpOpts,
      '/collections',
    );
    return (res.result?.collections ?? [])
      .map((c) => (typeof c?.name === 'string' ? c.name.trim() : ''))
      .filter(Boolean);
  }

  async createCollection(
    name: string,
    dimension: number,
    distance: 'Cosine' | 'Euclid' | 'Dot' = 'Cosine',
  ): Promise<void> {
    await requestJson(this.httpOpts, `/collections/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: JSON.stringify({
        vectors: { size: dimension, distance },
      }),
    });
  }

  async upsert(
    vectors: VectorRecord[],
    options?: VectorUpsertOptions,
  ): Promise<{ count: number }> {
    if (vectors.length === 0) return { count: 0 };
    const col = options?.collection ?? this.collection;
    const points = vectors.map((v) => ({
      id: v.id,
      vector: v.vector,
      ...(v.metadata ? { payload: v.metadata } : {}),
    }));
    await requestJson(
      this.httpOpts,
      `/collections/${encodeURIComponent(col)}/points?wait=true`,
      {
        method: 'PUT',
        body: JSON.stringify({ points }),
      },
    );
    return { count: vectors.length };
  }

  async search(vector: number[], options: VectorSearchOptions = {}): Promise<VectorSearchHit[]> {
    const col = options.collection ?? this.collection;
    const metric = options.distanceMetric ?? 'cosine';
    const body: Record<string, unknown> = {
      vector,
      limit: options.k ?? 10,
      with_payload: options.includeMetadata ?? true,
      with_vector: options.includeVectors ?? false,
    };
    if (options.filter) body.filter = options.filter;

    const res = await requestJson<{
      result?: Array<{
        id: string | number;
        score: number;
        payload?: Record<string, unknown>;
        vector?: number[];
      }>;
    }>(this.httpOpts, `/collections/${encodeURIComponent(col)}/points/search`, {
      method: 'POST',
      body: JSON.stringify(body),
    });

    return (res.result ?? []).map((item) => ({
      id: item.id,
      distance: similarityToDistance(item.score, metric),
      ...(item.payload ? { metadata: item.payload } : {}),
      ...(item.vector ? { vector: item.vector } : {}),
    }));
  }

  async delete(
    ids: Array<string | number>,
    options?: VectorDeleteOptions,
  ): Promise<{ deleted: number }> {
    if (ids.length === 0) return { deleted: 0 };
    const col = options?.collection ?? this.collection;
    await requestJson(
      this.httpOpts,
      `/collections/${encodeURIComponent(col)}/points/delete?wait=true`,
      {
        method: 'POST',
        body: JSON.stringify({ points: ids }),
      },
    );
    return { deleted: ids.length };
  }
}

export function createQdrantClient(config: QdrantClientConfig | string): QdrantVectorClient {
  const opts = typeof config === 'string' ? parseQdrantConnectionString(config) : config;
  return new QdrantVectorClient(opts);
}
