import { VectorProviderError, type VectorProviderName } from './types';

export const DEFAULT_VECTOR_TIMEOUT_MS = 30_000;

export interface HttpClientOptions {
  provider: VectorProviderName;
  baseUrl: string;
  timeoutMs?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
  defaultHeaders?: Record<string, string> | undefined;
}

export function resolveFetch(fetchImpl?: typeof fetch): typeof fetch {
  const impl = fetchImpl ?? (globalThis as { fetch?: typeof fetch }).fetch;
  if (!impl) {
    throw new Error('No fetch implementation available. Node 18+ or a fetch polyfill is required.');
  }
  return impl;
}

export function normalizeBaseUrl(rawUrl: string, defaultScheme: 'http' | 'https' = 'http', fallbackHost?: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return fallbackHost ? `${defaultScheme}://${fallbackHost}` : '';
  }
  if (/^[a-z]+:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return `${defaultScheme}://${trimmed}`;
}

export function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function nonEmptyParam(params: URLSearchParams, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = params.get(key)?.trim();
    if (val) return val;
  }
  return undefined;
}

export function nonEmptyString(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

export function parsePositiveTimeoutMs(params: URLSearchParams): number | undefined {
  const raw = nonEmptyParam(params, 'timeoutMs');
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export interface ParsedVectorConnection {
  url: string;
  params: URLSearchParams;
  pathTail?: string | undefined;
  credential?: string | undefined;
  timeoutMs?: number | undefined;
  idField?: string | undefined;
  modelField?: string | undefined;
}

export function parseVectorConnection(
  connectionString: string,
  prefix: RegExp,
  label: string,
  defaultScheme: 'http' | 'https',
  fallbackHost: string,
  preferApiKey = true,
): ParsedVectorConnection {
  const raw = connectionString.trim();
  if (!prefix.test(raw)) {
    throw new Error(`Not a ${label} connection string: ${raw}`);
  }
  const [withoutPrefix, query] = raw.replace(prefix, '').split('?');
  const params = new URLSearchParams(query ?? '');

  let rawUrl = (withoutPrefix ?? '').trim().replace(/\/+$/, '');
  let pathTail: string | undefined;
  if (rawUrl && !/^[a-z]+:\/\//i.test(rawUrl)) {
    const slashIdx = rawUrl.indexOf('/');
    if (slashIdx !== -1) {
      const segment = rawUrl.slice(slashIdx + 1).replace(/\/+$/, '');
      if (segment) {
        pathTail = decodePathSegment(segment);
      }
      rawUrl = rawUrl.slice(0, slashIdx);
    }
  }

  const credential = preferApiKey
    ? nonEmptyParam(params, 'apiKey', 'token')
    : nonEmptyParam(params, 'token', 'apiKey');

  return {
    url: normalizeBaseUrl(rawUrl, defaultScheme, fallbackHost),
    params,
    pathTail,
    credential,
    timeoutMs: parsePositiveTimeoutMs(params),
    idField: nonEmptyParam(params, 'idField'),
    modelField: nonEmptyParam(params, 'modelField'),
  };
}

export async function requestJson<T>(
  opts: HttpClientOptions,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const fetchImpl = resolveFetch(opts.fetchImpl);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_VECTOR_TIMEOUT_MS;
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      ...init,
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        ...(opts.defaultHeaders ?? {}),
        ...(init?.headers as Record<string, string> | undefined),
      },
    });

    const text = await response.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = text;
    }

    if (!response.ok) {
      const detail =
        body && typeof body === 'object'
          ? ('error' in (body as Record<string, unknown>)
              ? String((body as Record<string, unknown>).error)
              : 'message' in (body as Record<string, unknown>)
                ? String((body as Record<string, unknown>).message)
                : 'status' in (body as Record<string, unknown>) && typeof (body as Record<string, unknown>).status === 'object'
                  ? JSON.stringify((body as Record<string, unknown>).status)
                  : undefined)
          : undefined;
      throw new VectorProviderError(
        opts.provider,
        `${opts.provider} request ${path} failed: ${detail ?? `HTTP ${response.status}`}`,
        response.status,
        body,
      );
    }

    return body as T;
  } catch (err) {
    if (err instanceof VectorProviderError) throw err;
    if ((err as { name?: string })?.name === 'AbortError') {
      throw new VectorProviderError(
        opts.provider,
        `${opts.provider} request ${path} timed out after ${timeoutMs}ms`,
      );
    }
    throw new VectorProviderError(
      opts.provider,
      `Could not reach ${opts.provider} at ${baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Converts a similarity score (higher = more similar) into a distance
 * (lower = more similar) when the backend returns similarity for cosine/dot.
 */
export function similarityToDistance(
  score: number,
  metric: 'cosine' | 'euclidean' | 'dot' = 'cosine',
): number {
  if (metric === 'euclidean') return score;
  if (metric === 'dot') return -score;
  return 1 - score;
}
