import type { Dialect, TransactionIsolationLevel } from './types';
import {
  modelHasField,
  modelHasFields,
  resolveModelEntry,
  resolveModelRelation,
  resolveRelationKeys,
  type RelationDef,
} from './metadata';

// ─── Quoting ───────────────────────────────────────────────────────────────────────

function stripWrapping(name: string, left: string, right: string): string {
  return name.length >= left.length + right.length && name.startsWith(left) && name.endsWith(right)
    ? name.slice(left.length, name.length - right.length)
    : name;
}

/** Unwrap outer SQL quoting delimiters (`[...]`, `"..."`, or `` `...` ``) and unescape doubled closers. */
export function unwrapIdentifier(name: string): string {
  const raw = String(name ?? '');
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return stripWrapping(trimmed, '[', ']').replace(/\]\]/g, ']');
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return stripWrapping(trimmed, '"', '"').replace(/""/g, '"');
  }
  if (trimmed.length >= 2 && trimmed.startsWith('`') && trimmed.endsWith('`')) {
    return stripWrapping(trimmed, '`', '`').replace(/``/g, '`');
  }
  return raw;
}

/** Split a schema-qualified table reference on unquoted `.` separators without cutting quoted names. */
export function splitQualifiedTableName(name: string): string[] {
  const input = String(name ?? '').trim();
  if (!input) return [];
  const parts: string[] = [];
  let buf = '';
  let closing: string | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (closing !== null) {
      buf += ch;
      if (ch === closing) {
        if (input[i + 1] === closing) {
          buf += input[++i];
        } else {
          closing = null;
        }
      }
    } else if (ch === '[' || ch === '"' || ch === '`') {
      closing = ch === '[' ? ']' : ch;
      buf += ch;
    } else if (ch === '.') {
      const trimmed = buf.trim();
      if (trimmed) parts.push(trimmed);
      buf = '';
    } else {
      buf += ch;
    }
  }
  const tail = buf.trim();
  if (tail) parts.push(tail);
  return parts;
}

export function quote(name: string, dialect: Dialect): string {
  const unwrapped = unwrapIdentifier(String(name));
  if (dialect === 'postgres') {
    return `"${unwrapped.replace(/"/g, '""')}"`;
  }
  if (dialect === 'mysql') {
    return `\`${unwrapped.replace(/`/g, '``')}\``;
  }
  // mssql / sqlite
  return `[${unwrapped.replace(/\]/g, ']]')}]`;
}

/** Quote a full table reference, re-quoting cross-dialect wrappers and dropping `dbo.` on SQLite/MySQL. */
export function quoteTable(name: string, dialect: Dialect): string {
  const raw = String(name ?? '');
  let parts = splitQualifiedTableName(raw);
  if (
    (dialect === 'sqlite' || dialect === 'mysql') &&
    parts.length === 2 &&
    unwrapIdentifier(parts[0] ?? '').toLowerCase() === 'dbo'
  ) {
    parts = parts.slice(1);
  }
  if (parts.length === 0) {
    return quote(raw, dialect);
  }
  return parts.map((part) => quote(part, dialect)).join('.');
}

export interface NamedParamOptions {
  /** Whether `\` inside single-quoted literals escapes the following character (MySQL). */
  allowBackslashEscape?: boolean;
}

/**
 * Walks a SQL string while skipping comments (`--`, `/* *\/`), string literals
 * (`'...'`), quoted/bracketed identifiers (`"..."`, `` `...` ``, `[...]`), and
 * PostgreSQL dollar-quoted blocks (`$tag$...$tag$`).
 *
 * The callback receives `(query, index)` for each unquoted character/token and
 * may return `{ replacement, nextIndex }` to substitute a span or `null` to
 * keep the current character verbatim.
 */
function transformSqlOutsideLiterals(
  query: string,
  onToken: (source: string, index: number) => { replacement: string; nextIndex: number } | null,
  options?: NamedParamOptions,
): string {
  const allowBackslash = options?.allowBackslashEscape === true;
  let out = '';

  for (let i = 0; i < query.length;) {
    const ch = query[i]!;

    // Single-line comment (-- ... \n)
    if (ch === '-' && query[i + 1] === '-') {
      const nl = query.indexOf('\n', i + 2);
      const end = nl === -1 ? query.length : nl + 1;
      out += query.slice(i, end);
      i = end;
      continue;
    }

    // Block comment (/* ... */)
    if (ch === '/' && query[i + 1] === '*') {
      const close = query.indexOf('*/', i + 2);
      const end = close === -1 ? query.length : close + 2;
      out += query.slice(i, end);
      i = end;
      continue;
    }

    // Single-quoted string literal ('...')
    if (ch === "'") {
      let j = i + 1;
      while (j < query.length) {
        if (allowBackslash && query[j] === '\\' && j + 1 < query.length) {
          j += 2;
          continue;
        }
        if (query[j] === "'") {
          j++;
          if (query[j] === "'") {
            j++;
            continue;
          }
          break;
        }
        j++;
      }
      out += query.slice(i, j);
      i = j;
      continue;
    }

    // Quoted / bracketed identifiers ("...", `...`, [...])
    if (ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      let j = i + 1;
      while (j < query.length) {
        if (query[j] === close) {
          j++;
          if (query[j] === close) {
            j++;
            continue;
          }
          break;
        }
        j++;
      }
      out += query.slice(i, j);
      i = j;
      continue;
    }

    // PostgreSQL dollar-quoted string ($tag$...$tag$)
    if (ch === '$') {
      const tagMatch = query.slice(i).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (tagMatch) {
        const tag = tagMatch[0];
        const end = query.indexOf(tag, i + tag.length);
        if (end !== -1) {
          out += query.slice(i, end + tag.length);
          i = end + tag.length;
          continue;
        }
      }
    }

    const hit = onToken(query, i);
    if (hit) {
      out += hit.replacement;
      i = hit.nextIndex;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

/**
 * Rewrites standalone `@name` placeholders outside SQL literals, quoted identifiers,
 * comments, and `@@` system/session-variable prefixes.
 */
export function substituteNamedParameters(
  query: string,
  formatParam: (name: string) => string,
  options?: NamedParamOptions,
): string {
  return transformSqlOutsideLiterals(
    query,
    (source, i) => {
      if (source[i] !== '@') return null;
      const prev = i > 0 ? source[i - 1]! : '';
      if (source[i + 1] === '@') {
        let j = i;
        while (j < source.length && source[j] === '@') j++;
        while (j < source.length && /\w/.test(source[j]!)) j++;
        return { replacement: source.slice(i, j), nextIndex: j };
      }
      if (!/\w/.test(prev)) {
        const nameMatch = source.slice(i + 1).match(/^\w+/);
        if (nameMatch) {
          const name = nameMatch[0];
          return { replacement: formatParam(name), nextIndex: i + 1 + name.length };
        }
      }
      return null;
    },
    options,
  );
}

/**
 * Normalizes positional raw SQL placeholders (`$1`, `$2` on PostgreSQL; `?` on
 * MySQL and SQLite) into `@p_0`, `@p_1`, ... outside string literals, comments,
 * and quoted identifiers while building the matching parameter map.
 */
export function isRawTemplateInput(query: unknown): query is TemplateStringsArray | readonly string[] {
  return Array.isArray(query) && query.every((part) => typeof part === 'string');
}

export function prepareRawQueryInput(
  queryOrStrings: TemplateStringsArray | readonly string[] | string,
  values: any[],
  dialect: Dialect,
): { query: string; params: Record<string, any> } {
  if (isRawTemplateInput(queryOrStrings)) {
    if (queryOrStrings.length === 0) {
      throw new Error('Tagged template raw query cannot be empty');
    }
    if (values.length !== queryOrStrings.length - 1) {
      throw new Error(`Tagged template raw query expected ${queryOrStrings.length - 1} parameter(s), received ${values.length}`);
    }
    const params: Record<string, any> = {};
    let query = queryOrStrings[0] ?? '';
    for (let i = 0; i < values.length; i++) {
      params[`p_${i}`] = values[i];
      query += `@p_${i}${queryOrStrings[i + 1] ?? ''}`;
    }
    return { query, params };
  }
  return preparePositionalRawQuery(queryOrStrings, values, dialect);
}

export function preparePositionalRawQuery(
  query: string,
  values: any[],
  dialect: Dialect,
): { query: string; params: Record<string, any> } {
  const params: Record<string, any> = {};
  values.forEach((v, i) => { params[`p_${i}`] = v; });

  if (values.length === 0) {
    return { query, params };
  }

  if (dialect === 'postgres') {
    const translated = transformSqlOutsideLiterals(query, (source, i) => {
      if (source[i] !== '$') return null;
      const match = source.slice(i).match(/^\$([1-9]\d*)(?!\w)/);
      if (!match) return null;
      const pos = Number.parseInt(match[1]!, 10) - 1;
      if (pos < 0 || pos >= values.length) return null;
      return { replacement: `@p_${pos}`, nextIndex: i + match[0].length };
    });
    return { query: translated, params };
  }

  if (dialect === 'mysql' || dialect === 'sqlite') {
    let idx = 0;
    const translated = transformSqlOutsideLiterals(
      query,
      (source, i) => {
        if (source[i] !== '?' || idx >= values.length) return null;
        return { replacement: `@p_${idx++}`, nextIndex: i + 1 };
      },
      { allowBackslashEscape: dialect === 'mysql' },
    );
    return { query: translated, params };
  }

  return { query, params };
}

export function sanitizeParamName(name: string): string {
  const cleaned = String(name).replace(/[^A-Za-z0-9_]/g, '_');
  return /^[A-Za-z]/.test(cleaned) ? cleaned : `p_${cleaned}`;
}

/** Allocate parameters without overwriting values from sibling clauses. */
export function bindParam(params: Record<string, any>, name: string, value: any): string {
  let candidate = name;
  let suffix = 1;
  while (Object.prototype.hasOwnProperty.call(params, candidate)) candidate = `${name}_${suffix++}`;
  params[candidate] = value;
  return candidate;
}

export interface NormalizedSortSpec {
  dir: 'ASC' | 'DESC';
  nulls?: 'FIRST' | 'LAST';
}

/** Validate and normalize an orderBy field direction (`'asc' | 'desc'` or `{ sort, nulls? }`). */
export function normalizeSortSpec(spec: unknown): NormalizedSortSpec {
  if (typeof spec === 'string') {
    const upper = spec.trim().toUpperCase();
    if (upper !== 'ASC' && upper !== 'DESC') {
      throw new Error(`Invalid sort direction '${spec}'. Expected 'asc' or 'desc'.`);
    }
    return { dir: upper };
  }
  if (isPlainObject(spec)) {
    for (const key of Object.keys(spec)) {
      if (key !== 'sort' && key !== 'nulls') {
        throw new Error(`Unknown orderBy option '${key}'. Supported keys are 'sort' and 'nulls'.`);
      }
    }
    const rawSort = spec.sort;
    if (typeof rawSort !== 'string') {
      throw new Error("Invalid orderBy sort direction. Expected 'asc' or 'desc'.");
    }
    const upperSort = rawSort.trim().toUpperCase();
    if (upperSort !== 'ASC' && upperSort !== 'DESC') {
      throw new Error(`Invalid orderBy sort direction '${rawSort}'. Expected 'asc' or 'desc'.`);
    }
    const rawNulls = spec.nulls;
    if (rawNulls !== undefined && rawNulls !== null) {
      if (typeof rawNulls !== 'string') {
        throw new Error("Invalid orderBy nulls option. Expected 'first' or 'last'.");
      }
      const upperNulls = rawNulls.trim().toUpperCase();
      if (upperNulls !== 'FIRST' && upperNulls !== 'LAST') {
        throw new Error(`Invalid orderBy nulls option '${rawNulls}'. Expected 'first' or 'last'.`);
      }
      return { dir: upperSort, nulls: upperNulls };
    }
    return { dir: upperSort };
  }
  throw new Error('Invalid orderBy direction. Expected "asc", "desc", or { sort, nulls? }.');
}

// ─── Where clause builder ──────────────────────────────────────────────────────────

const OPERATOR_KEYS = ['equals', 'in', 'notIn', 'contains', 'startsWith', 'endsWith', 'not', 'gte', 'lte', 'gt', 'lt', 'mode'];
const OPERATOR_KEY_SET = new Set(OPERATOR_KEYS);
const RELATION_OPERATOR_KEYS = new Set(['some', 'none', 'every', 'is', 'isNot', 'is_not']);

function isPlainObject(value: unknown): value is Record<string, any> {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value) || value instanceof Date || value instanceof RegExp) return false;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isOperatorValue(value: any): boolean {
  if (!isPlainObject(value)) return false;
  return OPERATOR_KEYS.some(op => op in value);
}

function isRelationOperatorObject(value: any): boolean {
  if (!isPlainObject(value)) return false;
  return Object.keys(value).some(k => RELATION_OPERATOR_KEYS.has(k));
}

export interface WhereContext {
  /** Relations of the current model keyed by relation name. */
  relationMap?: Record<string, Record<string, RelationDef>>;
  /** model name → table name for resolving related tables. */
  modelToTable?: Record<string, string>;
  /** model name → field metadata for validating scalar fields and relation keys. */
  modelFields?: Record<string, Record<string, any>>;
  /** Fully-qualified reference to the current (self) table, e.g. `[users]` or `[dbo].[users]`. */
  selfRef?: string;
  /** Column prefix to disambiguate inside a correlated subquery (e.g. `__r.`). Includes trailing dot. */
  colPrefix?: string;
}

function resolveTable(modelName: string, ctx?: WhereContext): string {
  return resolveModelEntry(ctx?.modelToTable, modelName) || modelName;
}

function escapeLikePattern(raw: string, dialect: Dialect): { value: string; escaped: boolean } {
  const needsEscape =
    raw.includes('%')
    || raw.includes('_')
    || (dialect === 'mssql' && raw.includes('['))
    || (dialect === 'mysql' && raw.includes('\\'));
  if (!needsEscape) {
    return { value: raw, escaped: false };
  }
  let escaped = raw.replace(/!/g, '!!').replace(/%/g, '!%').replace(/_/g, '!_');
  if (dialect === 'mssql') {
    escaped = escaped.replace(/\[/g, '![');
  }
  return { value: escaped, escaped: true };
}

function formatPatternCondition(
  col: string,
  paramRef: string,
  dialect: Dialect,
  insensitive: boolean,
  hasEscape = false,
): string {
  const escapeClause = hasEscape ? " ESCAPE '!'" : '';
  if (!insensitive) return `${col} LIKE @${paramRef}${escapeClause}`;
  if (dialect === 'postgres') return `${col} ILIKE @${paramRef}${escapeClause}`;
  return `LOWER(${col}) LIKE LOWER(@${paramRef})${escapeClause}`;
}

function appendMembershipCondition(
  conditions: string[],
  expr: string,
  values: any[],
  negate: boolean,
  params: Record<string, any>,
  paramBase: string,
  insensitive: boolean,
): void {
  if (values.length === 0) {
    conditions.push(negate ? '1=1' : '1=0');
    return;
  }
  const hasNull = values.some(x => x === null);
  const nonNull = values.filter(x => x !== null && x !== undefined);
  if (nonNull.length === 0) {
    if (hasNull) {
      conditions.push(negate ? `${expr} IS NOT NULL` : `${expr} IS NULL`);
    } else {
      conditions.push(negate ? '1=1' : '1=0');
    }
    return;
  }
  const lower = insensitive && nonNull.some(x => typeof x === 'string');
  const suffix = negate ? 'notin' : 'in';
  const ps = nonNull.map((x, i) => {
    const p = bindParam(params, `${paramBase}_${suffix}${i}`, x);
    return lower && typeof x === 'string' ? `LOWER(@${p})` : `@${p}`;
  });
  const op = negate ? 'NOT IN' : 'IN';
  const listPred = `${lower ? `LOWER(${expr})` : expr} ${op} (${ps.join(', ')})`;
  if (hasNull) {
    conditions.push(negate ? `(${listPred} AND ${expr} IS NOT NULL)` : `(${listPred} OR ${expr} IS NULL)`);
  } else {
    conditions.push(listPred);
  }
}

function buildExpressionConditions(
  expr: string,
  fieldLabel: string,
  value: any,
  params: Record<string, any>,
  dialect: Dialect,
  paramBase: string,
  nestedParamPrefix?: string,
  inheritedInsensitive = false,
): string[] {
  if (Array.isArray(value)) {
    throw new Error(`Invalid array filter value for field '${fieldLabel}'; use { in: [...] } instead`);
  }

  const conditions: string[] = [];

  if (value === null) {
    conditions.push(`${expr} IS NULL`);
    return conditions;
  }

  if (isPlainObject(value)) {
    const v = value as Record<string, any>;
    for (const op of Object.keys(v)) {
      if (v[op] === undefined) continue;
      if (RELATION_OPERATOR_KEYS.has(op)) {
        throw new Error(`Relation filter operator '${op}' cannot be used on scalar field '${fieldLabel}'`);
      }
      if (!OPERATOR_KEY_SET.has(op)) {
        throw new Error(`Unknown filter operator '${op}' on field '${fieldLabel}'`);
      }
    }
    if (v.mode !== undefined && v.mode !== 'default' && v.mode !== 'insensitive') {
      throw new Error(`Invalid filter mode '${String(v.mode)}' on field '${fieldLabel}'; expected 'default' or 'insensitive'`);
    }
    const insensitive = v.mode !== undefined ? v.mode === 'insensitive' : inheritedInsensitive;

    if (v.not !== undefined) {
      if (v.not === null) {
        conditions.push(`${expr} IS NOT NULL`);
      } else if (Array.isArray(v.not)) {
        throw new Error(`Filter operator 'not' on field '${fieldLabel}' cannot be an array; use 'notIn' instead`);
      } else if (isPlainObject(v.not)) {
        const nextPrefix = nestedParamPrefix || sanitizeParamName(`${paramBase}_not`);
        const nested = buildExpressionConditions(
          expr,
          fieldLabel,
          v.not,
          params,
          dialect,
          nextPrefix,
          sanitizeParamName(`${nextPrefix}_not`),
          insensitive,
        );
        if (nested.length > 0) conditions.push(`NOT (${nested.join(' AND ')})`);
      } else {
        const p = bindParam(params, `${paramBase}_not`, v.not);
        if (insensitive && typeof v.not === 'string') {
          conditions.push(`LOWER(${expr}) <> LOWER(@${p})`);
        } else {
          conditions.push(`${expr} <> @${p}`);
        }
      }
    }
    if (v.equals !== undefined) {
      if (v.equals === null) {
        conditions.push(`${expr} IS NULL`);
      } else if (Array.isArray(v.equals) || isPlainObject(v.equals)) {
        throw new Error(`Filter operator 'equals' on field '${fieldLabel}' must be a scalar value or null`);
      } else {
        const p = bindParam(params, `${paramBase}_eq`, v.equals);
        if (insensitive && typeof v.equals === 'string') {
          conditions.push(`LOWER(${expr}) = LOWER(@${p})`);
        } else {
          conditions.push(`${expr} = @${p}`);
        }
      }
    }
    for (const [op, suffix, leadWild, trailWild] of [
      ['contains', 'co', true, true],
      ['startsWith', 'sw', false, true],
      ['endsWith', 'ew', true, false],
    ] as const) {
      if (v[op] !== undefined) {
        if (typeof v[op] !== 'string') {
          throw new Error(`Filter operator '${op}' on field '${fieldLabel}' must be a string`);
        }
        const escaped = escapeLikePattern(v[op], dialect);
        const pattern = `${leadWild ? '%' : ''}${escaped.value}${trailWild ? '%' : ''}`;
        const p = bindParam(params, `${paramBase}_${suffix}`, pattern);
        conditions.push(formatPatternCondition(expr, p, dialect, insensitive, escaped.escaped));
      }
    }
    for (const [op, sqlOp, suffix] of [
      ['gte', '>=', 'gte'],
      ['lte', '<=', 'lte'],
      ['gt', '>', 'gt'],
      ['lt', '<', 'lt'],
    ] as const) {
      if (v[op] !== undefined) {
        if (v[op] === null || Array.isArray(v[op]) || isPlainObject(v[op])) {
          throw new Error(`Filter operator '${op}' on field '${fieldLabel}' must be a scalar comparison value`);
        }
        const p = bindParam(params, `${paramBase}_${suffix}`, v[op]);
        conditions.push(`${expr} ${sqlOp} @${p}`);
      }
    }
    if (v.in !== undefined) {
      if (!Array.isArray(v.in)) {
        throw new Error(`Filter operator 'in' on field '${fieldLabel}' must be an array`);
      }
      appendMembershipCondition(conditions, expr, v.in, false, params, paramBase, insensitive);
    }
    if (v.notIn !== undefined) {
      if (!Array.isArray(v.notIn)) {
        throw new Error(`Filter operator 'notIn' on field '${fieldLabel}' must be an array`);
      }
      appendMembershipCondition(conditions, expr, v.notIn, true, params, paramBase, insensitive);
    }
    return conditions;
  }

  if (typeof value === 'function' || typeof value === 'symbol' || value instanceof RegExp) {
    throw new Error(`Invalid filter value for field '${fieldLabel}'`);
  }

  const p = bindParam(params, paramBase, value);
  conditions.push(`${expr} = @${p}`);
  return conditions;
}

/** Expand valid compound-unique objects (e.g. `tenantId_email`) into scalar filter fields. */
export function flattenWhereCompoundKeys(
  modelName: string,
  where: Record<string, any>,
  ctx?: WhereContext,
): Record<string, any> {
  const relMap = ctx?.relationMap || {};
  const modelFields = ctx?.modelFields || {};
  const hasModelFields = Boolean(modelName) && modelHasFields(modelName, modelFields);
  const cleanWhere: Record<string, any> = {};

  for (const [key, value] of Object.entries(where)) {
    if (
      key !== 'OR' &&
      key !== 'AND' &&
      key !== 'NOT' &&
      key.includes('_') &&
      !resolveModelRelation(modelName, key, relMap) &&
      !(hasModelFields && modelHasField(modelName, key, modelFields)) &&
      isPlainObject(value) &&
      !isOperatorValue(value) &&
      !isRelationOperatorObject(value)
    ) {
      const subKeys = Object.keys(value).filter(sk => value[sk] !== undefined);
      const canFlatten = subKeys.length > 0 && (
        hasModelFields
          ? subKeys.every(sk => modelHasField(modelName, sk, modelFields))
          : subKeys.every(sk => key.includes(sk))
      );
      if (canFlatten) {
        Object.assign(cleanWhere, value);
        continue;
      }
    }
    cleanWhere[key] = value;
  }

  return cleanWhere;
}

/**
 * Build a WHERE clause. Supports scalar fields, operators and relation filters
 * (`some`/`none`/`every` for to-many, `is`/`isNot` for to-one) via EXISTS
 * subqueries when `ctx.relationMap` is provided.
 */
export function parseWhere(
  modelName: string,
  where: any,
  params: Record<string, any>,
  dialect: Dialect,
  prefix = '',
  ctx?: WhereContext,
): string {
  if (where === null || where === undefined) return '';
  if (!isPlainObject(where)) {
    throw new Error('Where clause must be a plain object');
  }
  const conditions: string[] = [];

  const relMap = ctx?.relationMap || {};
  const modelFields = ctx?.modelFields || {};
  const hasModelFields = Boolean(modelName) && modelHasFields(modelName, modelFields);

  const cleanWhere = flattenWhereCompoundKeys(modelName, where, ctx);

  const colPrefix = ctx?.colPrefix || '';

  for (const [key, value] of Object.entries(cleanWhere)) {
    if (value === undefined) continue;
    if (key === 'OR') {
      if (!Array.isArray(value)) {
        throw new Error('OR filter must be an array of filter objects');
      }
      const sub = value.map((v, i) => {
        if (!isPlainObject(v)) {
          throw new Error('OR filter entries must be plain objects');
        }
        return parseWhere(modelName, v, params, dialect, `${prefix}or_${i}_`, ctx) || '1=1';
      });
      conditions.push(sub.length > 0 ? `(${sub.join(' OR ')})` : '1=0');
    } else if (key === 'AND') {
      const items = Array.isArray(value) ? value : [value];
      const sub = items.map((v, i) => {
        if (!isPlainObject(v)) {
          throw new Error('AND filter must be a plain object or an array of plain objects');
        }
        return parseWhere(modelName, v, params, dialect, `${prefix}and_${i}_`, ctx);
      }).filter(Boolean);
      if (sub.length > 0) conditions.push(`(${sub.join(' AND ')})`);
    } else if (key === 'NOT') {
      const items = Array.isArray(value) ? value : [value];
      const sub = items.map((v, i) => {
        if (!isPlainObject(v)) {
          throw new Error('NOT filter must be a plain object or an array of plain objects');
        }
        return parseWhere(modelName, v, params, dialect, `${prefix}not_${i}_`, ctx) || '1=1';
      });
      if (sub.length > 0) conditions.push(`NOT (${sub.join(' OR ')})`);
    } else {
      const relMatch = resolveModelRelation(modelName, key, relMap);
      if (relMatch) {
        const clause = buildRelationClause(relMatch.relation, key, value, modelName, params, dialect, `${prefix}${key}_`, ctx);
        if (clause) conditions.push(clause);
      } else {
        if (hasModelFields && !modelHasField(modelName, key, modelFields)) {
          throw new Error(`Unknown field '${key}' on model '${modelName}'`);
        }
        const pname = sanitizeParamName(`${prefix}${key}`);
        const col = `${colPrefix}${quote(key, dialect)}`;
        const exprConditions = buildExpressionConditions(
          col,
          key,
          value,
          params,
          dialect,
          pname,
          sanitizeParamName(`${prefix}${key}_not_${key}`),
        );
        conditions.push(...exprConditions);
      }
    }
  }
  return conditions.join(' AND ');
}

function buildRelationClause(
  relation: RelationDef,
  relKey: string,
  value: any,
  modelName: string,
  params: Record<string, any>,
  dialect: Dialect,
  prefix: string,
  ctx?: WhereContext,
): string | null {
  if (!isPlainObject(value)) {
    throw new Error(`Relation filter for '${relKey}' on '${modelName}' must be a plain object`);
  }

  const isMany = relation.relationType === 'many';
  const normalized: Record<string, any> = {};
  for (const [rawOp, opVal] of Object.entries(value)) {
    if (opVal === undefined) continue;
    const canonical = rawOp === 'is_not' ? 'isNot' : rawOp;
    const allowed = isMany
      ? canonical === 'some' || canonical === 'none' || canonical === 'every'
      : canonical === 'is' || canonical === 'isNot';
    if (!allowed) {
      const kind = isMany ? 'to-many' : 'to-one';
      throw new Error(`Unsupported relation filter operator '${rawOp}' for ${kind} relation '${relKey}' on '${modelName}'`);
    }
    if (Object.prototype.hasOwnProperty.call(normalized, canonical)) {
      throw new Error(`Duplicate relation filter operator '${rawOp}' for relation '${relKey}' on '${modelName}'`);
    }
    normalized[canonical] = opVal;
  }

  const opEntries = Object.entries(normalized);
  if (opEntries.length === 0) return null;

  const childTable = quoteTable(resolveTable(relation.modelName, ctx), dialect);
  const { childKey, parentKey } = resolveRelationKeys(modelName, relation, ctx?.modelFields || {}, false);
  const childCol = quote(childKey, dialect);
  const parentCol = quote(parentKey, dialect);
  const selfRef = (ctx?.selfRef || quoteTable(resolveTable(modelName, ctx), dialect)) + `.`;

  const makeAlias = (op: string): string => `__r_${sanitizeParamName(`${prefix}${op}_${relation.modelName}`)}`;

  const buildExists = (childAlias: string, correlation: string, innerWhere: string): string => {
    const inner = innerWhere ? ` AND (${innerWhere})` : '';
    return `EXISTS (SELECT 1 FROM ${childTable} AS ${childAlias} WHERE ${correlation}${inner})`;
  };

  const parts: string[] = [];

  if (isMany) {
    for (const op of ['some', 'none', 'every'] as const) {
      if (!Object.prototype.hasOwnProperty.call(normalized, op)) continue;
      const opVal = normalized[op];
      if (!isPlainObject(opVal)) {
        throw new Error(`Relation filter '${op}' on '${relKey}' must be a plain object`);
      }
      const childAlias = makeAlias(op);
      const correlation = `${childAlias}.${childCol} = ${selfRef}${parentCol}`;
      const inner = buildInnerWhere(relation.modelName, opVal, params, dialect, `${prefix}${op}_`, ctx, childAlias);
      if (op === 'some') {
        parts.push(buildExists(childAlias, correlation, inner));
      } else if (op === 'none') {
        parts.push(`NOT ${buildExists(childAlias, correlation, inner)}`);
      } else {
        const negated = inner ? `NOT (${inner})` : '';
        const violated = `EXISTS (SELECT 1 FROM ${childTable} AS ${childAlias} WHERE ${correlation}${negated ? ` AND ${negated}` : ' AND 1=0'})`;
        parts.push(`NOT ${violated}`);
      }
    }
  } else {
    for (const op of ['is', 'isNot'] as const) {
      if (!Object.prototype.hasOwnProperty.call(normalized, op)) continue;
      const opVal = normalized[op];
      const childAlias = makeAlias(op);
      const correlation = `${childAlias}.${childCol} = ${selfRef}${parentCol}`;
      if (opVal === null) {
        parts.push(op === 'is' ? `NOT ${buildExists(childAlias, correlation, '')}` : buildExists(childAlias, correlation, ''));
      } else if (!isPlainObject(opVal)) {
        throw new Error(`Relation filter '${op}' on '${relKey}' must be a plain object or null`);
      } else {
        const inner = buildInnerWhere(relation.modelName, opVal, params, dialect, `${prefix}${op}_`, ctx, childAlias);
        parts.push(op === 'is' ? buildExists(childAlias, correlation, inner) : `NOT ${buildExists(childAlias, correlation, inner)}`);
      }
    }
  }

  return parts.length > 0 ? parts.join(' AND ') : null;
}

function buildInnerWhere(
  relModel: string,
  where: any,
  params: Record<string, any>,
  dialect: Dialect,
  prefix: string,
  ctx?: WhereContext,
  childAlias?: string,
): string {
  const subCtx: WhereContext = {
    ...(ctx?.relationMap !== undefined ? { relationMap: ctx.relationMap } : {}),
    ...(ctx?.modelToTable !== undefined ? { modelToTable: ctx.modelToTable } : {}),
    ...(ctx?.modelFields !== undefined ? { modelFields: ctx.modelFields } : {}),
    selfRef: childAlias || quoteTable(resolveTable(relModel, ctx), dialect),
    colPrefix: childAlias ? `${childAlias}.` : '',
  };
  return parseWhere(relModel, where, params, dialect, `${prefix}rel_inner_`, subCtx);
}

// ─── Having clause builder ─────────────────────────────────────────────────────────

const HAVING_AGGREGATES: Record<string, string> = {
  _count: 'COUNT',
  _sum: 'SUM',
  _avg: 'AVG',
  _min: 'MIN',
  _max: 'MAX',
};

/**
 * Build a SQL HAVING clause from `groupBy({ having })` filters supporting
 * `_count`, `_sum`, `_avg`, `_min`, `_max`, grouped scalar fields, and `AND`/`OR`/`NOT`.
 */
export function buildHaving(
  having: any,
  params: Record<string, any>,
  dialect: Dialect,
  byFields: string[] = [],
  modelName = '',
  prefix = 'having_',
  ctx?: WhereContext,
): string {
  if (having === null || having === undefined) return '';
  if (!isPlainObject(having)) {
    throw new Error('Having clause must be a plain object');
  }

  const conditions: string[] = [];
  const modelFields = ctx?.modelFields || {};
  const hasModelFields = Boolean(modelName) && modelHasFields(modelName, modelFields);
  const byFieldSet = new Set(byFields.map(f => f.toLowerCase()));

  for (const [key, value] of Object.entries(having)) {
    if (value === undefined) continue;
    if (key === 'OR') {
      if (!Array.isArray(value)) {
        throw new Error('OR filter must be an array of filter objects');
      }
      const sub = value.map((v, i) => {
        if (!isPlainObject(v)) throw new Error('OR filter entries must be plain objects');
        return buildHaving(v, params, dialect, byFields, modelName, `${prefix}or_${i}_`, ctx) || '1=1';
      });
      conditions.push(sub.length > 0 ? `(${sub.join(' OR ')})` : '1=0');
    } else if (key === 'AND') {
      const items = Array.isArray(value) ? value : [value];
      const sub = items.map((v, i) => {
        if (!isPlainObject(v)) throw new Error('AND filter must be a plain object or an array of plain objects');
        return buildHaving(v, params, dialect, byFields, modelName, `${prefix}and_${i}_`, ctx);
      }).filter(Boolean);
      if (sub.length > 0) conditions.push(`(${sub.join(' AND ')})`);
    } else if (key === 'NOT') {
      const items = Array.isArray(value) ? value : [value];
      const sub = items.map((v, i) => {
        if (!isPlainObject(v)) throw new Error('NOT filter must be a plain object or an array of plain objects');
        return buildHaving(v, params, dialect, byFields, modelName, `${prefix}not_${i}_`, ctx) || '1=1';
      });
      if (sub.length > 0) conditions.push(`NOT (${sub.join(' OR ')})`);
    } else if (Object.prototype.hasOwnProperty.call(HAVING_AGGREGATES, key)) {
      const sqlFn = HAVING_AGGREGATES[key]!;
      if (!isPlainObject(value)) {
        throw new Error(`Having '${key}' filter must be a plain object`);
      }
      for (const [field, filter] of Object.entries(value)) {
        if (filter === undefined) continue;
        let expr: string;
        if (field === '_all') {
          if (key !== '_count') {
            throw new Error(`Having '${key}' does not support '_all'; specify a field name`);
          }
          expr = 'COUNT(*)';
        } else {
          if (hasModelFields && !modelHasField(modelName, field, modelFields)) {
            throw new Error(`Unknown field '${field}' in having.${key} on model '${modelName}'`);
          }
          expr = `${sqlFn}(${quote(field, dialect)})`;
        }
        const paramBase = sanitizeParamName(`${prefix}${key}_${field}`);
        conditions.push(...buildExpressionConditions(
          expr,
          `${key}.${field}`,
          filter,
          params,
          dialect,
          paramBase,
        ));
      }
    } else if (key.startsWith('_')) {
      throw new Error(`Unknown having aggregate key '${key}'`);
    } else {
      if (byFieldSet.size > 0 && !byFieldSet.has(key.toLowerCase())) {
        throw new Error(
          `Field '${key}' in having must be included in groupBy 'by' fields or wrapped in an aggregate (_count, _sum, _avg, _min, _max)`,
        );
      }
      if (hasModelFields && !modelHasField(modelName, key, modelFields)) {
        throw new Error(`Unknown field '${key}' on model '${modelName}'`);
      }
      const paramBase = sanitizeParamName(`${prefix}${key}`);
      conditions.push(...buildExpressionConditions(
        quote(key, dialect),
        key,
        value,
        params,
        dialect,
        paramBase,
      ));
    }
  }

  return conditions.join(' AND ');
}

// ─── Order by builder ──────────────────────────────────────────────────────────────

function formatOrderByExpr(expr: string, spec: NormalizedSortSpec, dialect: Dialect): string {
  if (!spec.nulls) {
    return `${expr} ${spec.dir}`;
  }
  if (dialect === 'postgres' || dialect === 'sqlite') {
    return `${expr} ${spec.dir} NULLS ${spec.nulls}`;
  }
  // MySQL and SQL Server lack NULLS FIRST/LAST; sort an explicit IS NULL key first.
  const nullRank = spec.nulls === 'FIRST' ? 0 : 1;
  const nonNullRank = spec.nulls === 'FIRST' ? 1 : 0;
  return `CASE WHEN ${expr} IS NULL THEN ${nullRank} ELSE ${nonNullRank} END ASC, ${expr} ${spec.dir}`;
}

export function buildOrderBy(orderBy: any, dialect: Dialect): string {
  if (!orderBy) return '';
  const entries = Array.isArray(orderBy) ? orderBy : [orderBy];
  const parts: string[] = [];
  for (const entry of entries) {
    if (!entry) continue;
    if (!isPlainObject(entry)) {
      throw new Error('orderBy entries must be plain objects');
    }
    for (const [key, rawSpec] of Object.entries(entry)) {
      if (rawSpec === undefined || rawSpec === null) continue;
      parts.push(formatOrderByExpr(quote(key, dialect), normalizeSortSpec(rawSpec), dialect));
    }
  }
  return parts.length > 0 ? `ORDER BY ${parts.join(', ')}` : '';
}

function isSortOrderInputObject(rawSpec: Record<string, any>, hasModelFields: boolean, modelName: string, modelFields: Record<string, any>): boolean {
  if (!Object.prototype.hasOwnProperty.call(rawSpec, 'sort')) return false;
  const keys = Object.keys(rawSpec);
  if (!keys.every(k => k === 'sort' || k === 'nulls')) return false;
  return Object.prototype.hasOwnProperty.call(rawSpec, 'nulls') || !(hasModelFields && modelHasField(modelName, 'sort', modelFields));
}

/**
 * Build an `ORDER BY` clause for `groupBy()`, supporting grouped scalar fields as well as
 * `_count`, `_sum`, `_avg`, `_min`, and `_max` aggregate sort expressions across SQL dialects.
 */
export function buildGroupOrderBy(
  orderBy: any,
  dialect: Dialect,
  byFields: string[] = [],
  modelName = '',
  ctx?: WhereContext,
): string {
  if (!orderBy) return '';
  const entries = Array.isArray(orderBy) ? orderBy : [orderBy];
  const byFieldSet = new Set(byFields.map(f => f.toLowerCase()));
  const modelFields = ctx?.modelFields || {};
  const hasModelFields = Boolean(modelName) && modelHasFields(modelName, modelFields);
  const parts: string[] = [];

  for (const entry of entries) {
    if (!entry) continue;
    if (!isPlainObject(entry)) {
      throw new Error('groupBy orderBy entries must be plain objects');
    }
    for (const [key, rawSpec] of Object.entries(entry)) {
      if (rawSpec === undefined || rawSpec === null) continue;

      if (key === '_count') {
        if (typeof rawSpec === 'string' || (isPlainObject(rawSpec) && isSortOrderInputObject(rawSpec, hasModelFields, modelName, modelFields))) {
          parts.push(formatOrderByExpr('COUNT(*)', normalizeSortSpec(rawSpec), dialect));
          continue;
        }
        if (!isPlainObject(rawSpec)) {
          throw new Error('orderBy._count must be a sort direction, SortOrderInput, or a field map');
        }
        const subEntries = Object.entries(rawSpec).filter(([, v]) => v !== undefined && v !== null);
        if (subEntries.length === 0) {
          throw new Error('orderBy._count must contain at least one field');
        }
        for (const [field, fieldSpec] of subEntries) {
          const spec = normalizeSortSpec(fieldSpec);
          if (field === '_all') {
            parts.push(formatOrderByExpr('COUNT(*)', spec, dialect));
          } else {
            if (hasModelFields && !modelHasField(modelName, field, modelFields)) {
              throw new Error(`Unknown field '${field}' in orderBy._count on model '${modelName}'`);
            }
            parts.push(formatOrderByExpr(`COUNT(${quote(field, dialect)})`, spec, dialect));
          }
        }
      } else if (Object.prototype.hasOwnProperty.call(HAVING_AGGREGATES, key)) {
        const sqlFn = HAVING_AGGREGATES[key];
        if (!isPlainObject(rawSpec)) {
          throw new Error(`orderBy.${key} must be an object mapping field names to sort directions`);
        }
        const subEntries = Object.entries(rawSpec).filter(([, v]) => v !== undefined && v !== null);
        if (subEntries.length === 0) {
          throw new Error(`orderBy.${key} must contain at least one field`);
        }
        for (const [field, fieldSpec] of subEntries) {
          if (field === '_all') {
            throw new Error(`orderBy.${key} does not support '_all'`);
          }
          if (hasModelFields && !modelHasField(modelName, field, modelFields)) {
            throw new Error(`Unknown field '${field}' in orderBy.${key} on model '${modelName}'`);
          }
          parts.push(formatOrderByExpr(`${sqlFn}(${quote(field, dialect)})`, normalizeSortSpec(fieldSpec), dialect));
        }
      } else if (key.startsWith('_')) {
        throw new Error(`Unknown orderBy aggregate key '${key}'`);
      } else {
        if (byFieldSet.size > 0 && !byFieldSet.has(key.toLowerCase())) {
          throw new Error(
            `Field '${key}' in orderBy must be included in groupBy 'by' fields or wrapped in an aggregate (_count, _sum, _avg, _min, _max)`,
          );
        }
        if (hasModelFields && !modelHasField(modelName, key, modelFields)) {
          throw new Error(`Unknown field '${key}' on model '${modelName}'`);
        }
        parts.push(formatOrderByExpr(quote(key, dialect), normalizeSortSpec(rawSpec), dialect));
      }
    }
  }

  return parts.length > 0 ? `ORDER BY ${parts.join(', ')}` : '';
}

/** Normalizes string, string[], or boolean-map aggregate selectors (`_count`, `_sum`, `_avg`, `_min`, `_max`). */
export function normalizeAggregateFields(fields: unknown): string[] {
  if (!fields) return [];
  if (typeof fields === 'string') return fields ? [fields] : [];
  if (Array.isArray(fields)) {
    return fields.filter((field): field is string => typeof field === 'string' && field.length > 0);
  }
  if (typeof fields === 'object') {
    return Object.keys(fields as Record<string, unknown>).filter(
      key => Boolean((fields as Record<string, unknown>)[key]),
    );
  }
  return [];
}

/** Extracts per-field `_count` targets when `_count` specifies fields (object, array, or non-`_all` string). */
export function resolveCountFieldTargets(countSpec: unknown): string[] | null {
  if (!countSpec) return null;
  if (typeof countSpec === 'string') {
    return countSpec === '_all' ? null : [countSpec];
  }
  if (Array.isArray(countSpec) || typeof countSpec === 'object') {
    return normalizeAggregateFields(countSpec);
  }
  return null;
}

/** Validates and deduplicates `distinct` scalar field names (`string` or `string[]`). */
export function normalizeDistinctFields(
  distinct: unknown,
  modelName?: string,
  knownFields?: Record<string, unknown>,
): string[] {
  if (distinct === undefined || distinct === null) return [];
  let raw: unknown[];
  if (typeof distinct === 'string') {
    raw = [distinct];
  } else if (Array.isArray(distinct)) {
    if (distinct.length === 0) return [];
    raw = distinct;
  } else {
    throw new TypeError('distinct must be a field name or an array of field names');
  }

  const fieldKeys = knownFields ? Object.keys(knownFields) : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || !entry.trim()) {
      throw new TypeError('distinct must contain only non-empty field name strings');
    }
    const trimmed = entry.trim();
    if (fieldKeys.length > 0 && !Object.prototype.hasOwnProperty.call(knownFields, trimmed)) {
      throw new Error(`Unknown distinct field '${trimmed}' on '${modelName ?? 'model'}'`);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

/** Validates and normalizes `omit` field-exclusion maps (`{ field: boolean }`), enforcing mutual exclusion with `select`. */
export function normalizeOmitFields(
  omit: unknown,
  modelName?: string,
  knownFields?: Record<string, unknown>,
  select?: unknown,
): string[] {
  if (omit === undefined || omit === null) return [];
  if (select !== undefined && select !== null) {
    throw new Error(`Cannot use both select and omit on '${modelName ?? 'model'}'`);
  }
  if (typeof omit !== 'object' || Array.isArray(omit)) {
    throw new TypeError('omit must be an object mapping field names to booleans');
  }

  const fieldKeys = knownFields ? Object.keys(knownFields) : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const [rawKey, flag] of Object.entries(omit as Record<string, unknown>)) {
    const trimmed = rawKey.trim();
    if (!trimmed) {
      throw new TypeError('omit must contain only non-empty field name strings');
    }
    if (flag !== undefined && flag !== null && typeof flag !== 'boolean') {
      throw new TypeError(`omit value for '${trimmed}' must be a boolean`);
    }
    if (fieldKeys.length > 0 && !Object.prototype.hasOwnProperty.call(knownFields, trimmed)) {
      throw new Error(`Unknown omit field '${trimmed}' on '${modelName ?? 'model'}'`);
    }
    if (flag === true && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

/** Error thrown by `findFirstOrThrow` and `findUniqueOrThrow` when no matching record exists (`code: 'P2025'`). */
export class An5NotFoundError extends Error {
  public readonly code = 'P2025';
  public readonly modelName?: string | undefined;
  public readonly meta?: { modelName?: string } | undefined;

  constructor(message?: string, modelName?: string) {
    super(message || (modelName ? `No ${modelName} record found` : 'No record found'));
    this.name = 'An5NotFoundError';
    Object.setPrototypeOf(this, new.target.prototype);
    if (modelName !== undefined) {
      this.modelName = modelName;
      this.meta = { modelName };
    }
  }
}

export type An5DatabaseErrorCode = 'P2002' | 'P2003' | 'P2011' | 'P2000';

export interface An5DatabaseErrorOptions {
  code: An5DatabaseErrorCode;
  driverCode?: string | number | undefined;
  dialect?: Dialect | undefined;
  meta?: Record<string, any> | undefined;
  cause?: unknown;
}

/** Normalized database constraint/value error (`P2002`, `P2003`, `P2011`, `P2000`). */
export class An5DatabaseError extends Error {
  public readonly code: An5DatabaseErrorCode;
  public readonly driverCode?: string | number | undefined;
  public readonly dialect?: Dialect | undefined;
  public readonly meta?: Record<string, any> | undefined;
  public readonly cause?: unknown;

  constructor(message: string, options: An5DatabaseErrorOptions) {
    super(message);
    this.name = 'An5DatabaseError';
    Object.setPrototypeOf(this, new.target.prototype);
    this.code = options.code;
    if (options.driverCode !== undefined) this.driverCode = options.driverCode;
    if (options.dialect !== undefined) this.dialect = options.dialect;
    if (options.meta !== undefined) this.meta = options.meta;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

function classifySqlError(error: any, dialect?: Dialect): { code: An5DatabaseErrorCode; driverCode?: string | number } | null {
  const code = typeof error?.code === 'string' || typeof error?.code === 'number' ? error.code : undefined;
  const errno = typeof error?.errno === 'number' ? error.errno : undefined;
  const errcode = typeof error?.errcode === 'number' ? error.errcode : undefined;
  const mssqlNumber = typeof error?.number === 'number'
    ? error.number
    : typeof error?.originalError?.info?.number === 'number'
      ? error.originalError.info.number
      : undefined;

  if (dialect === 'postgres' || (!dialect && typeof code === 'string' && /^(?:23505|23503|23502|22001)$/.test(code))) {
    if (code === '23505') return { code: 'P2002', driverCode: code };
    if (code === '23503') return { code: 'P2003', driverCode: code };
    if (code === '23502') return { code: 'P2011', driverCode: code };
    if (code === '22001') return { code: 'P2000', driverCode: code };
  }

  if (dialect === 'mysql' || (!dialect && (typeof errno === 'number' || (typeof code === 'string' && code.startsWith('ER_'))))) {
    if (code === 'ER_DUP_ENTRY' || errno === 1062) return { code: 'P2002', driverCode: code ?? errno };
    if (
      code === 'ER_NO_REFERENCED_ROW'
      || code === 'ER_NO_REFERENCED_ROW_2'
      || code === 'ER_ROW_IS_REFERENCED'
      || code === 'ER_ROW_IS_REFERENCED_2'
      || errno === 1216
      || errno === 1217
      || errno === 1451
      || errno === 1452
    ) {
      return { code: 'P2003', driverCode: code ?? errno };
    }
    if (code === 'ER_BAD_NULL_ERROR' || code === 'ER_NO_DEFAULT_FOR_FIELD' || errno === 1048 || errno === 1364) {
      return { code: 'P2011', driverCode: code ?? errno };
    }
    if (code === 'ER_DATA_TOO_LONG' || errno === 1406) {
      return { code: 'P2000', driverCode: code ?? errno };
    }
  }

  if (dialect === 'sqlite' || (!dialect && (String(code || '').startsWith('SQLITE_CONSTRAINT') || errcode !== undefined))) {
    if (code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || errcode === 2067 || errcode === 1555) {
      return { code: 'P2002', driverCode: errcode ?? code };
    }
    if (code === 'SQLITE_CONSTRAINT_FOREIGNKEY' || errcode === 787) {
      return { code: 'P2003', driverCode: errcode ?? code };
    }
    if (code === 'SQLITE_CONSTRAINT_NOTNULL' || errcode === 1299) {
      return { code: 'P2011', driverCode: errcode ?? code };
    }
  }

  if (dialect === 'mssql' || (!dialect && mssqlNumber !== undefined)) {
    if (mssqlNumber === 2601 || mssqlNumber === 2627) return { code: 'P2002', driverCode: mssqlNumber };
    if (mssqlNumber === 547) return { code: 'P2003', driverCode: mssqlNumber };
    if (mssqlNumber === 515) return { code: 'P2011', driverCode: mssqlNumber };
    if (mssqlNumber === 2628 || mssqlNumber === 8152) return { code: 'P2000', driverCode: mssqlNumber };
  }

  return null;
}

/** Map known SQL driver constraint/truncation errors to `An5DatabaseError` while preserving the original message and cause. */
export function normalizeDatabaseError(error: unknown, dialect?: Dialect, extraMeta?: Record<string, any>): Error {
  if (error instanceof An5DatabaseError || error instanceof An5NotFoundError) {
    return error;
  }
  if (!error || typeof error !== 'object') {
    return error instanceof Error ? error : new Error(String(error));
  }
  const errObj = error as Record<string, any>;
  const match = classifySqlError(errObj, dialect);
  if (!match) {
    return error instanceof Error ? error : new Error(String(error));
  }

  const meta: Record<string, any> = {
    ...(extraMeta ?? {}),
    ...(dialect ? { dialect } : {}),
    ...(match.driverCode !== undefined ? { driverCode: match.driverCode } : {}),
  };
  for (const field of ['constraint', 'table', 'column', 'detail'] as const) {
    if (typeof errObj[field] === 'string' && errObj[field]) {
      meta[field] = errObj[field];
    }
  }

  const message = typeof errObj.message === 'string' && errObj.message ? errObj.message : `Database error (${match.code})`;
  return new An5DatabaseError(message, {
    code: match.code,
    driverCode: match.driverCode,
    dialect,
    meta,
    cause: error,
  });
}

export interface NormalizedCursorOptions {
  hasCursor: boolean;
  skip: number;
  hasTake: boolean;
  take: number;
  isBackward: boolean;
  absTake: number;
}

/** Validates `cursor`, `skip`, and integer `take` (supporting negative backward `take` when `cursor` is provided). */
export function normalizeCursorPagination(
  cursor: unknown,
  skip: unknown,
  take: unknown,
): NormalizedCursorOptions {
  const hasCursor = cursor !== undefined && cursor !== null;
  let parsedSkip = 0;
  if (skip !== undefined && skip !== null) {
    if (typeof skip !== 'number' || !Number.isInteger(skip) || skip < 0) {
      throw new Error('skip must be a non-negative integer');
    }
    parsedSkip = skip;
  }

  const hasTake = take !== undefined && take !== null;
  let parsedTake = 0;
  if (hasTake) {
    if (typeof take !== 'number' || !Number.isInteger(take)) {
      throw new Error('take must be an integer');
    }
    parsedTake = take;
  }

  return {
    hasCursor,
    skip: parsedSkip,
    hasTake,
    take: parsedTake,
    isBackward: hasTake && parsedTake < 0,
    absTake: hasTake ? Math.abs(parsedTake) : 0,
  };
}

// ─── Transaction Options ───────────────────────────────────────────────────────────

export type TransactionIsolationSql =
  | 'READ UNCOMMITTED'
  | 'READ COMMITTED'
  | 'REPEATABLE READ'
  | 'SERIALIZABLE'
  | 'SNAPSHOT';

export interface NormalizedTransactionOptions {
  isolationLevel?: TransactionIsolationLevel;
  isolationSql?: TransactionIsolationSql;
  timeoutMs?: number;
}

const ISOLATION_LEVEL_MAP: Record<string, { level: TransactionIsolationLevel; sql: TransactionIsolationSql }> = {
  readuncommitted: { level: 'ReadUncommitted', sql: 'READ UNCOMMITTED' },
  readcommitted: { level: 'ReadCommitted', sql: 'READ COMMITTED' },
  repeatableread: { level: 'RepeatableRead', sql: 'REPEATABLE READ' },
  serializable: { level: 'Serializable', sql: 'SERIALIZABLE' },
  snapshot: { level: 'Snapshot', sql: 'SNAPSHOT' },
};

/**
 * Validate and normalize transaction isolation level and timeout options, rejecting
 * unsupported isolation levels per dialect before a connection is checked out.
 */
export function normalizeTransactionOptions(options: unknown, dialect?: Dialect): NormalizedTransactionOptions {
  if (options === undefined || options === null) {
    return {};
  }
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Transaction options must be an object');
  }

  const record = options as Record<string, unknown>;
  const normalized: NormalizedTransactionOptions = {};

  if (record.isolationLevel !== undefined && record.isolationLevel !== null) {
    if (typeof record.isolationLevel !== 'string' || !record.isolationLevel.trim()) {
      throw new Error('Transaction isolationLevel must be a non-empty string');
    }
    const key = record.isolationLevel.trim().toLowerCase().replace(/[\s_-]+/g, '');
    const mapped = ISOLATION_LEVEL_MAP[key];
    if (!mapped) {
      throw new Error(
        `Unsupported transaction isolationLevel: "${record.isolationLevel}". Expected one of ReadUncommitted, ReadCommitted, RepeatableRead, Serializable, or Snapshot.`
      );
    }

    if (dialect === 'googlesheets') {
      throw new Error('Transaction isolationLevel is not supported by the Google Sheets adapter');
    }
    if ((dialect === 'postgres' || dialect === 'mysql') && mapped.level === 'Snapshot') {
      throw new Error(`${dialect} transactions do not support Snapshot isolationLevel`);
    }
    if (dialect === 'sqlite' && mapped.level !== 'Serializable' && mapped.level !== 'ReadUncommitted') {
      throw new Error(
        `SQLite only supports Serializable and ReadUncommitted transaction isolation levels; received "${mapped.level}"`
      );
    }

    normalized.isolationLevel = mapped.level;
    normalized.isolationSql = mapped.sql;
  }

  if (record.timeout !== undefined && record.timeout !== null) {
    if (typeof record.timeout !== 'number' || !Number.isFinite(record.timeout) || record.timeout <= 0) {
      throw new Error('Transaction timeout must be a positive finite number of milliseconds');
    }
    normalized.timeoutMs = Math.max(1, Math.ceil(record.timeout));
  }

  return normalized;
}
