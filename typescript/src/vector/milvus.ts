import { nonEmptyParam, nonEmptyString, normalizeBaseUrl, parseVectorConnection, requestJson } from './http';
import {
  VectorProviderError,
  type BaseVectorClientConfig,
  type VectorDeleteOptions,
  type VectorHealthResult,
  type VectorRecord,
  type VectorSearchHit,
  type VectorSearchOptions,
  type VectorStoreProvider,
  type VectorUpsertOptions,
} from './types';

export interface MilvusClientConfig extends BaseVectorClientConfig {
  /** Milvus collection name (default: 'an5'). */
  collection?: string;
  /** Optional Milvus database name. */
  dbName?: string;
}

const MILVUS_PREFIX = /^milvus:(?:\/\/)?/i;

export function isMilvusConnectionString(connectionString: string): boolean {
  return MILVUS_PREFIX.test(connectionString.trim());
}

export function parseMilvusConnectionString(connectionString: string): MilvusClientConfig {
  const parsed = parseVectorConnection(
    connectionString,
    MILVUS_PREFIX,
    'Milvus',
    'http',
    'localhost:19530',
    false,
  );
  const collection = nonEmptyParam(parsed.params, 'collection') ?? parsed.pathTail;
  const dbName = nonEmptyParam(parsed.params, 'dbName');

  return {
    url: parsed.url,
    ...(collection ? { collection } : {}),
    ...(dbName ? { dbName } : {}),
    ...(parsed.credential ? { token: parsed.credential } : {}),
    ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
    ...(parsed.idField ? { idField: parsed.idField } : {}),
    ...(parsed.modelField ? { modelField: parsed.modelField } : {}),
  };
}

export class MilvusVectorClient implements VectorStoreProvider {
  readonly provider = 'milvus' as const;
  readonly endpoint: string;
  readonly idField: string;
  readonly modelField: string;
  private readonly collection: string;
  private readonly dbName?: string | undefined;
  private readonly token?: string | undefined;
  private readonly timeoutMs?: number | undefined;
  private readonly fetchImpl?: typeof fetch | undefined;

  constructor(config: MilvusClientConfig) {
    this.endpoint = normalizeBaseUrl(config.url, 'http', 'localhost:19530');
    this.collection = config.collection ?? 'an5';
    this.dbName = config.dbName;
    this.token = nonEmptyString(config.token, config.apiKey);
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
      defaultHeaders: this.token ? { authorization: `Bearer ${this.token}` } : undefined,
    };
  }

  private assertOk(res: { code?: number; message?: string }, path: string): void {
    if (res.code !== undefined && res.code !== 0 && res.code !== 200) {
      throw new VectorProviderError(
        this.provider,
        `milvus request ${path} failed (code ${res.code}): ${res.message ?? 'unknown error'}`,
      );
    }
  }

  async health(): Promise<VectorHealthResult> {
    try {
      const body: Record<string, unknown> = {};
      if (this.dbName) body.dbName = this.dbName;
      const res = await requestJson<{ code?: number; data?: unknown; message?: string }>(
        this.httpOpts,
        '/v2/vectordb/collections/list',
        { method: 'POST', body: JSON.stringify(body) },
      );
      this.assertOk(res, '/v2/vectordb/collections/list');
      return {
        ok: true,
        provider: this.provider,
        endpoint: this.endpoint,
        status: 'ok',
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
    const body: Record<string, unknown> = {};
    if (this.dbName) body.dbName = this.dbName;
    const res = await requestJson<{ code?: number; data?: unknown; message?: string }>(
      this.httpOpts,
      '/v2/vectordb/collections/list',
      { method: 'POST', body: JSON.stringify(body) },
    );
    this.assertOk(res, '/v2/vectordb/collections/list');
    const raw = Array.isArray(res.data)
      ? res.data
      : res.data && typeof res.data === 'object' && Array.isArray((res.data as any).collections)
        ? (res.data as any).collections
        : [];
    return raw
      .map((c: unknown) => {
        if (typeof c === 'string') return c.trim();
        if (c && typeof c === 'object') {
          const rec = c as Record<string, unknown>;
          const n = rec.collectionName ?? rec.name;
          return typeof n === 'string' ? n.trim() : '';
        }
        return '';
      })
      .filter(Boolean);
  }

  async upsert(
    vectors: VectorRecord[],
    options?: VectorUpsertOptions,
  ): Promise<{ count: number }> {
    if (vectors.length === 0) return { count: 0 };
    const col = options?.collection ?? this.collection;
    const data = vectors.map((v) => ({
      ...(v.metadata ?? {}),
      id: v.id,
      vector: v.vector,
    }));
    const body: Record<string, unknown> = {
      collectionName: col,
      data,
    };
    if (this.dbName) body.dbName = this.dbName;

    const res = await requestJson<{ code?: number; message?: string; data?: { upsertCount?: number } }>(
      this.httpOpts,
      '/v2/vectordb/entities/upsert',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
    this.assertOk(res, '/v2/vectordb/entities/upsert');
    return { count: res.data?.upsertCount ?? vectors.length };
  }

  async search(vector: number[], options: VectorSearchOptions = {}): Promise<VectorSearchHit[]> {
    const col = options.collection ?? this.collection;
    const body: Record<string, unknown> = {
      collectionName: col,
      data: [vector],
      limit: options.k ?? 10,
      outputFields: options.includeMetadata === false ? ['id'] : ['*'],
    };
    if (this.dbName) body.dbName = this.dbName;
    if (options.filter && typeof options.filter.expr === 'string') {
      body.filter = options.filter.expr;
    }

    const res = await requestJson<{
      code?: number;
      message?: string;
      data?: Array<Record<string, unknown>>;
    }>(this.httpOpts, '/v2/vectordb/entities/search', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    this.assertOk(res, '/v2/vectordb/entities/search');

    return (res.data ?? []).map((item) => {
      const { id, distance, vector: vec, ...rest } = item;
      return {
        id: (id as string | number) ?? '',
        distance: Number(distance ?? 0),
        ...(Object.keys(rest).length > 0 ? { metadata: rest } : {}),
        ...(Array.isArray(vec) ? { vector: vec as number[] } : {}),
      };
    });
  }

  async delete(
    ids: Array<string | number>,
    options?: VectorDeleteOptions,
  ): Promise<{ deleted: number }> {
    if (ids.length === 0) return { deleted: 0 };
    const col = options?.collection ?? this.collection;
    const quotedIds = ids.map((id) => (typeof id === 'number' ? String(id) : JSON.stringify(String(id))));
    const body: Record<string, unknown> = {
      collectionName: col,
      filter: `id in [${quotedIds.join(', ')}]`,
    };
    if (this.dbName) body.dbName = this.dbName;

    const res = await requestJson<{ code?: number; message?: string }>(
      this.httpOpts,
      '/v2/vectordb/entities/delete',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
    this.assertOk(res, '/v2/vectordb/entities/delete');
    return { deleted: ids.length };
  }
}

export function createMilvusClient(config: MilvusClientConfig | string): MilvusVectorClient {
  const opts = typeof config === 'string' ? parseMilvusConnectionString(config) : config;
  return new MilvusVectorClient(opts);
}
