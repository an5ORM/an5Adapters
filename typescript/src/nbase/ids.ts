/**
 * Mapping AN5 ids onto the unsigned 64-bit id space NBase requires.
 *
 * NBase 1.x stores vectors under `uint64` ids — a request whose id is not a
 * number (or a decimal string holding one) is rejected with `400 invalid vector
 * id`. AN5 ids are strings such as `User:42`, so every non-numeric id is folded
 * onto a 64-bit FNV-1a hash of the logical id:
 *
 * - the mapping is deterministic, so `delete`/`get`/`exists` reach the vector
 *   that `addVectors` wrote, from any language;
 * - the model name is part of the hashed value, so two models sharing a row id
 *   never collide;
 * - the original id survives in the vector metadata (`an5Id`/`an5Model`), which
 *   is what search hydration reads back.
 *
 * The hash is masked to 63 bits so the id fits a signed 64-bit integer in every
 * runtime (Java, Kotlin, Swift, C#), and ids above `Number.MAX_SAFE_INTEGER`
 * are returned to JavaScript callers as decimal strings so JSON.parse cannot
 * silently round them.
 */

/** FNV-1a 64-bit offset basis. */
const FNV_OFFSET_BASIS = 0xcbf29ce484222325n;
/** FNV-1a 64-bit prime. */
const FNV_PRIME = 0x100000001b3n;
const MASK_UINT64 = 0xffffffffffffffffn;
/** Ids stay inside the signed 64-bit range. */
const MASK_INT63 = 0x7fffffffffffffffn;
const MAX_UINT64 = 0xffffffffffffffffn;
const MAX_SAFE_INTEGER = BigInt(Number.MAX_SAFE_INTEGER);

/** Keys whose integer values must survive `JSON.parse` without rounding. */
const PRECISION_KEYS = new Set(['id', 'src', 'dst', 'ids', 'metadata']);

const DECIMAL_ID = /^\d{1,20}$/;

/**
 * UTF-8 encodes `value` the way `TextEncoder` does, including the U+FFFD
 * replacement for unpaired surrogates, so every language hashes the same bytes.
 */
function utf8Bytes(value: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < value.length; i++) {
    let code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = (code - 0xd800) << 10 | (next - 0xdc00) | 0x10000;
        i++;
      } else {
        code = 0xfffd;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      code = 0xfffd;
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return bytes;
}

/** FNV-1a 64-bit hash of the UTF-8 bytes of `value`, masked to 63 bits. */
export function hashNBaseId(value: string): bigint {
  let hash = FNV_OFFSET_BASIS;
  for (const byte of utf8Bytes(value)) {
    hash ^= BigInt(byte);
    hash = (hash * FNV_PRIME) & MASK_UINT64;
  }
  return hash & MASK_INT63;
}

/**
 * Converts an AN5 id into the `uint64` NBase expects, as a decimal string.
 *
 * Numbers and decimal strings that already fit the unsigned 64-bit range are
 * passed through untouched — that is the shape NBase itself documents — and
 * anything else is hashed, which is what `buildVectorId` produces.
 */
export function toNBaseId(id: string | number): string {
  if (typeof id === 'number') {
    if (!Number.isSafeInteger(id) || id < 0) {
      throw new Error(`NBase vector ids must be non-negative safe integers, got ${id}`);
    }
    return String(id);
  }
  if (DECIMAL_ID.test(id)) {
    const value = BigInt(id);
    if (value <= MAX_UINT64) return value.toString();
  }
  return hashNBaseId(id).toString();
}

/** True when the value is already a `uint64` NBase accepts verbatim. */
export function isNBaseNumericId(id: string | number): boolean {
  if (typeof id === 'number') return Number.isSafeInteger(id) && id >= 0;
  return DECIMAL_ID.test(id) && BigInt(id) <= MAX_UINT64;
}

/**
 * Rewrites integers that `JSON.parse` cannot represent exactly so they arrive
 * as decimal strings instead of rounded doubles.
 *
 * NBase emits ids as JSON numbers across the full unsigned 64-bit range, and
 * reports the same precision problem for integers kept in vector metadata.
 * Without this pass a hit id above `2^53` would round on read, and a later
 * `delete`/`get` with that id would target the wrong vector.
 */
export function preserveIdPrecision(raw: string): string {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const char = raw.charAt(i);
    if (char !== '"') {
      out += char;
      i++;
      continue;
    }
    const keyStart = i++;
    while (i < raw.length) {
      if (raw[i] === '\\') i += 2;
      else if (raw[i++] === '"') break;
    }
    const keyToken = raw.slice(keyStart, i);
    let key: string | null = null;
    try {
      const parsed = JSON.parse(keyToken);
      key = typeof parsed === 'string' ? parsed : null;
    } catch {
      key = null;
    }
    if (key === null || !PRECISION_KEYS.has(key)) {
      out += keyToken;
      continue;
    }
    let colon = i;
    while (colon < raw.length && /\s/.test(raw[colon] as string)) colon++;
    if (raw[colon] !== ':') {
      out += keyToken;
      continue;
    }
    colon++;
    let valueStart = colon;
    while (valueStart < raw.length && /\s/.test(raw[valueStart] as string)) valueStart++;
    const value = transformValue(raw, valueStart, key);
    out += keyToken + raw.slice(i, valueStart) + value.text;
    i = value.end;
  }
  return out;
}

/** Rewrites the value that starts at `start` for a known precision key. */
function transformValue(raw: string, start: number, key: string): { text: string; end: number } {
  const first = raw[start];
  if (key === 'id' || key === 'src' || key === 'dst') {
    if (first !== undefined && first >= '0' && first <= '9') {
      let end = start;
      while (end < raw.length && /[0-9]/.test(raw[end] as string)) end++;
      const token = raw.slice(start, end);
      if (BigInt(token) > MAX_SAFE_INTEGER) return { text: `"${token}"`, end };
      return { text: token, end };
    }
    return { text: '', end: start };
  }
  if (first === '[' || first === '{') {
    const subtree = transformSubtree(raw, start);
    return subtree;
  }
  return { text: '', end: start };
}

/**
 * Copies a JSON object/array verbatim, quoting bare integers that fall outside
 * the safe range. Strings, booleans, null and safe integers keep their shape so
 * the document stays valid JSON with the same semantics for ordinary data.
 */
function transformSubtree(raw: string, start: number): { text: string; end: number } {
  let out = '';
  let i = start;
  while (i < raw.length) {
    const char = raw.charAt(i);
    if (char === '"') {
      const tokenStart = i++;
      while (i < raw.length) {
        if (raw[i] === '\\') i += 2;
        else if (raw[i++] === '"') break;
      }
      out += raw.slice(tokenStart, i);
      continue;
    }
    if (char === '{' || char === '[') {
      out += char;
      i++;
      continue;
    }
    if (char === '}' || char === ']') {
      out += char;
      i++;
      return { text: out, end: i };
    }
    if (char === '-' || (char >= '0' && char <= '9')) {
      let end = i;
      while (end < raw.length && /[0-9.eE+-]/.test(raw[end] as string)) end++;
      const token = raw.slice(i, end);
      out += /^-?\d+$/.test(token) && (BigInt(token) > MAX_SAFE_INTEGER || BigInt(token) < -MAX_SAFE_INTEGER)
        ? `"${token}"`
        : token;
      i = end;
      continue;
    }
    out += char;
    i++;
  }
  return { text: out, end: i };
}

/** Rebuilds the AN5 id a hit was written with, from its vector metadata. */
export function originalIdFromMetadata(
  metadata: Record<string, unknown> | undefined,
  idField: string,
  modelField: string,
): string | undefined {
  if (!metadata) return undefined;
  const rawId = metadata[idField];
  if (rawId === undefined || rawId === null || rawId === '') return undefined;
  const model = metadata[modelField];
  if (model === undefined || model === null || model === '') return String(rawId);
  return `${model}:${rawId}`;
}

/**
 * Recovers the `{ id, model }` pair a search hit belongs to.
 *
 * NBase hands back the uint64 it stored, which is meaningless on its own, so
 * the pair comes from the vector metadata an5 wrote. Hits indexed outside an5
 * can only be mapped when their id still carries the `Model:id` shape; a bare
 * numeric id has no row behind it and is reported as unmappable.
 */
export function resolveNBaseHit(
  hit: { id: string | number; metadata?: Record<string, unknown> },
  idField: string,
  modelField: string,
): { id: string; model: string } | null {
  const fromMetadata = hit.metadata?.[idField];
  if (fromMetadata !== undefined && fromMetadata !== null && fromMetadata !== '') {
    const model = hit.metadata?.[modelField];
    return {
      id: String(fromMetadata),
      model: model === undefined || model === null ? '' : String(model),
    };
  }
  if (isNBaseNumericId(hit.id)) return null;
  const raw = String(hit.id);
  const separator = raw.indexOf(':');
  if (separator === -1) return { id: raw, model: '' };
  return { id: raw.slice(separator + 1), model: raw.slice(0, separator) };
}
