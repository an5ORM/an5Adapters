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

export interface PineconeClientConfig extends BaseVectorClientConfig {
  /** Optional Pinecone namespace. */
  namespace?: string;
}

const PINECONE_PREFIX = /^pinecone:(?:\/\/)?/i;

export function isPineconeConnectionString(connectionString: string): boolean {
  return PINECONE_PREFIX.test(connectionString.trim());
}

export function parsePineconeConnectionString(connectionString: string): PineconeClientConfig {
  const parsed = parseVectorConnection(
    connectionString,
    PINECONE_PREFIX,
    'Pinecone',
    'https',
    'localhost',
    true,
  );
  const namespace = nonEmptyParam(parsed.params, 'namespace') ?? parsed.pathTail;

  return {
    url: parsed.url,
    ...(namespace ? { namespace } : {}),
    ...(parsed.credential ? { apiKey: parsed.credential } : {}),
    ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
    ...(parsed.idField ? { idField: parsed.idField } : {}),
    ...(parsed.modelField ? { modelField: parsed.modelField } : {}),
  };
}

export class PineconeVectorClient implements VectorStoreProvider {
  readonly provider = 'pinecone' as const;
  readonly endpoint: string;
  readonly idField: string;
  readonly modelField: string;
  private readonly namespace?: string | undefined;
  private readonly apiKey?: string | undefined;
  private readonly timeoutMs?: number | undefined;
  private readonly fetchImpl?: typeof fetch | undefined;

  constructor(config: PineconeClientConfig) {
    this.endpoint = normalizeBaseUrl(config.url, 'https', 'localhost');
    this.namespace = config.namespace;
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
      const stats = await requestJson<Record<string, unknown>>(
        this.httpOpts,
        '/describe_index_stats',
        { method: 'POST', body: JSON.stringify({}) },
      );
      return {
        ok: true,
        provider: this.provider,
        endpoint: this.endpoint,
        status: 'ok',
        ...stats,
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
    const stats = await requestJson<{ namespaces?: Record<string, unknown> }>(
      this.httpOpts,
      '/describe_index_stats',
      { method: 'POST', body: JSON.stringify({}) },
    );
    return Object.keys(stats.namespaces ?? {})
      .map((k) => k.trim())
      .filter(Boolean);
  }

  async upsert(
    vectors: VectorRecord[],
    options?: VectorUpsertOptions,
  ): Promise<{ count: number }> {
    if (vectors.length === 0) return { count: 0 };
    const ns = options?.namespace ?? this.namespace;
    const body: Record<string, unknown> = {
      vectors: vectors.map((v) => ({
        id: String(v.id),
        values: v.vector,
        ...(v.metadata ? { metadata: v.metadata } : {}),
      })),
    };
    if (ns) body.namespace = ns;

    const res = await requestJson<{ upsertedCount?: number }>(this.httpOpts, '/vectors/upsert', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    return { count: res.upsertedCount ?? vectors.length };
  }

  async search(vector: number[], options: VectorSearchOptions = {}): Promise<VectorSearchHit[]> {
    const ns = options.namespace ?? this.namespace;
    const metric = options.distanceMetric ?? 'cosine';
    const body: Record<string, unknown> = {
      vector,
      topK: options.k ?? 10,
      includeMetadata: options.includeMetadata ?? true,
      includeValues: options.includeVectors ?? false,
    };
    if (ns) body.namespace = ns;
    if (options.filter) body.filter = options.filter;

    const res = await requestJson<{
      matches?: Array<{
        id: string;
        score?: number;
        metadata?: Record<string, unknown>;
        values?: number[];
      }>;
    }>(this.httpOpts, '/query', {
      method: 'POST',
      body: JSON.stringify(body),
    });

    return (res.matches ?? []).map((m) => ({
      id: m.id,
      distance: similarityToDistance(m.score ?? 0, metric),
      ...(m.metadata ? { metadata: m.metadata } : {}),
      ...(m.values ? { vector: m.values } : {}),
    }));
  }

  async delete(
    ids: Array<string | number>,
    options?: VectorDeleteOptions,
  ): Promise<{ deleted: number }> {
    if (ids.length === 0) return { deleted: 0 };
    const ns = options?.namespace ?? this.namespace;
    const body: Record<string, unknown> = {
      ids: ids.map(String),
    };
    if (ns) body.namespace = ns;

    await requestJson(this.httpOpts, '/vectors/delete', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    return { deleted: ids.length };
  }
}

export function createPineconeClient(config: PineconeClientConfig | string): PineconeVectorClient {
  const opts = typeof config === 'string' ? parsePineconeConnectionString(config) : config;
  return new PineconeVectorClient(opts);
}
