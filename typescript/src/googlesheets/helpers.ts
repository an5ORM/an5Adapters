import { getModelToTable, resolveModelRelation, resolveRelationKeys } from '../base/metadata';
import { joinKeyToken } from '../base/relations';
import { normalizeSortSpec } from '../base/sql';

// ─── Helpers ──────────────────────────────────────────────────────────────────

export function esc(name: string): string {
  return name.includes(' ') || /[^\w]/.test(name) ? `'${name.replace(/'/g, "''")}'` : name;
}

export function resolveSheetName(modelName: string, mapping?: Record<string, string>): string {
  if (mapping?.[modelName]) return mapping[modelName];
  const modelToTable = getModelToTable();
  return modelToTable[modelName] || modelName;
}

const SHEETS_OPERATOR_KEYS = new Set([
  'equals', 'in', 'notIn', 'contains', 'startsWith', 'endsWith', 'not', 'gte', 'lte', 'gt', 'lt', 'mode',
]);
const SHEETS_RELATION_OPERATOR_KEYS = new Set(['some', 'none', 'every', 'is', 'isNot', 'is_not']);
const SHEETS_MANY_RELATION_OPERATORS = new Set(['some', 'none', 'every']);
const SHEETS_ONE_RELATION_OPERATORS = new Set(['is', 'isNot', 'is_not']);
const SHEETS_UPDATE_OPS = new Set(['increment', 'decrement', 'multiply', 'divide', 'set']);

export function isPlainObject(value: unknown): value is Record<string, any> {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value) || value instanceof Date || value instanceof RegExp) return false;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function hasNonEmptyWhere(where: unknown): boolean {
  if (where === null || where === undefined) return false;
  if (!isPlainObject(where)) {
    throw new Error('Where clause must be a plain object');
  }
  for (const [key, value] of Object.entries(where)) {
    if (value === undefined) continue;
    if (key === 'OR' || key === 'AND' || key === 'NOT') {
      const clauses = Array.isArray(value) ? value : [value];
      if (clauses.some(entry => hasNonEmptyWhere(entry))) return true;
      continue;
    }
    return true;
  }
  return false;
}

function hasEffectiveKeys(obj: Record<string, any>): boolean {
  return Object.values(obj).some(v => v !== undefined);
}

/**
 * Apply scalar field values and numeric atomic operations (`increment`, `decrement`,
 * `multiply`, `divide`, `set`) onto an existing Google Sheets row without clobbering
 * untouched columns when fields are `undefined`.
 */
export function applyScalarUpdateOperations(
  target: Record<string, any>,
  data: Record<string, any>,
): Record<string, any> {
  const updated: Record<string, any> = { ...target };
  for (const [col, val] of Object.entries(data)) {
    if (val === undefined) continue;
    if (isPlainObject(val)) {
      const definedKeys = Object.keys(val).filter(k => val[k] !== undefined);
      if (definedKeys.length > 0 && definedKeys.every(k => SHEETS_UPDATE_OPS.has(k))) {
        const cur = Number(updated[col] ?? 0);
        if (val.set !== undefined) {
          updated[col] = val.set;
        } else if (val.increment !== undefined) {
          updated[col] = cur + Number(val.increment);
        } else if (val.decrement !== undefined) {
          updated[col] = cur - Number(val.decrement);
        } else if (val.multiply !== undefined) {
          updated[col] = cur * Number(val.multiply);
        } else if (val.divide !== undefined) {
          const divisor = Number(val.divide);
          if (divisor === 0) {
            throw new Error(`Division by zero on field '${col}'`);
          }
          updated[col] = cur / divisor;
        }
        continue;
      }
    }
    updated[col] = val;
  }
  return updated;
}

function matchScalarFilter(
  cellVal: any,
  fieldLabel: string,
  value: any,
  inheritedInsensitive = false,
): boolean {
  if (Array.isArray(value)) {
    throw new Error(`Invalid array filter value for field '${fieldLabel}'; use { in: [...] } instead`);
  }

  if (value === null) {
    return cellVal === null || cellVal === undefined;
  }

  if (isPlainObject(value)) {
    const v = value as Record<string, any>;
    for (const op of Object.keys(v)) {
      if (v[op] === undefined) continue;
      if (SHEETS_RELATION_OPERATOR_KEYS.has(op)) {
        throw new Error(`Relation filter operator '${op}' is not supported on scalar field '${fieldLabel}'`);
      }
      if (!SHEETS_OPERATOR_KEYS.has(op)) {
        throw new Error(`Unknown filter operator '${op}' on field '${fieldLabel}'`);
      }
    }
    if (v.mode !== undefined && v.mode !== 'default' && v.mode !== 'insensitive') {
      throw new Error(`Invalid filter mode '${String(v.mode)}' on field '${fieldLabel}'; expected 'default' or 'insensitive'`);
    }

    const caseInsensitive = v.mode !== undefined ? v.mode === 'insensitive' : inheritedInsensitive;
    const normalize = (s: any) => (caseInsensitive && typeof s === 'string' ? s.toLowerCase() : s);

    if (v.not !== undefined) {
      if (v.not === null) { if (cellVal === null || cellVal === undefined) return false; }
      else if (Array.isArray(v.not)) {
        throw new Error(`Filter operator 'not' on field '${fieldLabel}' cannot be an array; use 'notIn' instead`);
      } else if (isPlainObject(v.not)) {
        if (matchScalarFilter(cellVal, fieldLabel, v.not, caseInsensitive)) return false;
      } else if (normalize(cellVal) == normalize(v.not)) {
        return false;
      }
    }
    if (v.equals !== undefined) {
      if (v.equals === null) {
        if (cellVal !== null && cellVal !== undefined) return false;
      } else if (Array.isArray(v.equals) || isPlainObject(v.equals)) {
        throw new Error(`Filter operator 'equals' on field '${fieldLabel}' must be a scalar value or null`);
      } else if (normalize(cellVal) != normalize(v.equals)) {
        return false;
      }
    }
    for (const [op, matchFn] of [
      ['contains', (hay: string, needle: string) => hay.includes(needle)],
      ['startsWith', (hay: string, needle: string) => hay.startsWith(needle)],
      ['endsWith', (hay: string, needle: string) => hay.endsWith(needle)],
    ] as const) {
      if (v[op] !== undefined) {
        if (typeof v[op] !== 'string') throw new Error(`Filter operator '${op}' on field '${fieldLabel}' must be a string`);
        if (cellVal === null || cellVal === undefined) return false;
        const hay = caseInsensitive ? String(cellVal).toLowerCase() : String(cellVal);
        const needle = caseInsensitive ? v[op].toLowerCase() : v[op];
        if (!matchFn(hay, needle)) return false;
      }
    }
    for (const [op, cmp] of [
      ['gte', (a: number, b: number) => a >= b],
      ['lte', (a: number, b: number) => a <= b],
      ['gt', (a: number, b: number) => a > b],
      ['lt', (a: number, b: number) => a < b],
    ] as const) {
      if (v[op] !== undefined) {
        if (v[op] === null || Array.isArray(v[op]) || isPlainObject(v[op])) {
          throw new Error(`Filter operator '${op}' on field '${fieldLabel}' must be a scalar comparison value`);
        }
        if (cellVal === null || cellVal === undefined) return false;
        if (!cmp(Number(cellVal), Number(v[op]))) return false;
      }
    }
    const matchesList = (list: any[]) =>
      list.some((item: any) =>
        cellVal === null || cellVal === undefined
          ? item === null
          : item !== null && item !== undefined && normalize(item) == normalize(cellVal),
      );
    if (v.in !== undefined) {
      if (!Array.isArray(v.in)) {
        throw new Error(`Filter operator 'in' on field '${fieldLabel}' must be an array`);
      }
      if (!matchesList(v.in)) return false;
    }
    if (v.notIn !== undefined) {
      if (!Array.isArray(v.notIn)) {
        throw new Error(`Filter operator 'notIn' on field '${fieldLabel}' must be an array`);
      }
      if (matchesList(v.notIn)) return false;
    }
    return true;
  }

  if (typeof value === 'function' || typeof value === 'symbol' || value instanceof RegExp) {
    throw new Error(`Invalid filter value for field '${fieldLabel}'`);
  }

  // loose equality to handle string/number coercion from sheet cells
  return cellVal == value;
}

export function matchWhere(row: Record<string, any>, where: any): boolean {
  if (where === null || where === undefined) return true;
  if (!isPlainObject(where)) {
    throw new Error('Where clause must be a plain object');
  }

  const cleanWhere: Record<string, any> = {};
  for (const [key, value] of Object.entries(where)) {
    if (
      key !== 'OR' &&
      key !== 'AND' &&
      key !== 'NOT' &&
      key.includes('_') &&
      !Object.prototype.hasOwnProperty.call(row, key) &&
      isPlainObject(value) &&
      !Object.keys(value).some(op => SHEETS_OPERATOR_KEYS.has(op) || SHEETS_RELATION_OPERATOR_KEYS.has(op))
    ) {
      const subKeys = Object.keys(value).filter(sk => value[sk] !== undefined);
      if (subKeys.length > 0 && subKeys.every(sk => Object.prototype.hasOwnProperty.call(row, sk) || key.includes(sk))) {
        Object.assign(cleanWhere, value);
        continue;
      }
    }
    cleanWhere[key] = value;
  }

  for (const [key, value] of Object.entries(cleanWhere)) {
    if (value === undefined) continue;
    if (key === 'OR') {
      if (!Array.isArray(value)) {
        throw new Error('OR filter must be an array of filter objects');
      }
      for (const v of value) {
        if (!isPlainObject(v)) throw new Error('OR filter entries must be plain objects');
      }
      if (!value.some((v: any) => matchWhere(row, v))) return false;
      continue;
    }
    if (key === 'AND') {
      const clauses = Array.isArray(value) ? value : [value];
      for (const v of clauses) {
        if (!isPlainObject(v)) throw new Error('AND filter must be a plain object or an array of plain objects');
      }
      if (!clauses.every((v: any) => matchWhere(row, v))) return false;
      continue;
    }
    if (key === 'NOT') {
      const notClauses = Array.isArray(value) ? value : [value];
      for (const v of notClauses) {
        if (!isPlainObject(v)) throw new Error('NOT filter must be a plain object or an array of plain objects');
      }
      if (notClauses.some((v: any) => matchWhere(row, v))) return false;
      continue;
    }

    if (!matchScalarFilter(row[key], key, value)) return false;
  }
  return true;
}

export function hasRelationFilterInWhere(where: any, modelName: string): boolean {
  if (!where || !isPlainObject(where)) return false;
  for (const [key, value] of Object.entries(where)) {
    if (value === undefined) continue;
    if (key === 'OR' || key === 'AND' || key === 'NOT') {
      const clauses = Array.isArray(value) ? value : [value];
      if (clauses.some(c => hasRelationFilterInWhere(c, modelName))) return true;
      continue;
    }
    if (resolveModelRelation(modelName, key)) return true;
  }
  return false;
}

function normalizeCompoundWhere(row: Record<string, any>, where: Record<string, any>): Record<string, any> {
  const cleanWhere: Record<string, any> = {};
  for (const [key, value] of Object.entries(where)) {
    if (
      key !== 'OR' &&
      key !== 'AND' &&
      key !== 'NOT' &&
      key.includes('_') &&
      !Object.prototype.hasOwnProperty.call(row, key) &&
      isPlainObject(value) &&
      !Object.keys(value).some(op => SHEETS_OPERATOR_KEYS.has(op) || SHEETS_RELATION_OPERATOR_KEYS.has(op))
    ) {
      const subKeys = Object.keys(value).filter(sk => value[sk] !== undefined);
      if (subKeys.length > 0 && subKeys.every(sk => Object.prototype.hasOwnProperty.call(row, sk) || key.includes(sk))) {
        Object.assign(cleanWhere, value);
        continue;
      }
    }
    cleanWhere[key] = value;
  }
  return cleanWhere;
}

export async function matchWhereWithRelations(
  row: Record<string, any>,
  where: any,
  modelName: string,
  loadRows: (targetModel: string) => Promise<Record<string, any>[]>,
): Promise<boolean> {
  if (where === null || where === undefined) return true;
  if (!isPlainObject(where)) {
    throw new Error('Where clause must be a plain object');
  }
  const cleanWhere = normalizeCompoundWhere(row, where);

  for (const [key, value] of Object.entries(cleanWhere)) {
    if (value === undefined) continue;
    if (key === 'OR') {
      if (!Array.isArray(value)) throw new Error('OR filter must be an array of filter objects');
      for (const v of value) {
        if (!isPlainObject(v)) throw new Error('OR filter entries must be plain objects');
      }
      let matched = false;
      for (const v of value) {
        if (await matchWhereWithRelations(row, v, modelName, loadRows)) {
          matched = true;
          break;
        }
      }
      if (!matched) return false;
      continue;
    }
    if (key === 'AND') {
      const clauses = Array.isArray(value) ? value : [value];
      for (const v of clauses) {
        if (!isPlainObject(v)) throw new Error('AND filter must be a plain object or an array of plain objects');
      }
      for (const v of clauses) {
        if (!(await matchWhereWithRelations(row, v, modelName, loadRows))) return false;
      }
      continue;
    }
    if (key === 'NOT') {
      const notClauses = Array.isArray(value) ? value : [value];
      for (const v of notClauses) {
        if (!isPlainObject(v)) throw new Error('NOT filter must be a plain object or an array of plain objects');
      }
      for (const v of notClauses) {
        if (await matchWhereWithRelations(row, v, modelName, loadRows)) return false;
      }
      continue;
    }

    const relMatch = resolveModelRelation(modelName, key);
    if (relMatch) {
      const relation = relMatch.relation;
      if (!isPlainObject(value)) {
        throw new Error(`Relation filter on '${modelName}.${key}' must be a filter object`);
      }
      const isMany = relation.relationType === 'many';
      const allowed = isMany ? SHEETS_MANY_RELATION_OPERATORS : SHEETS_ONE_RELATION_OPERATORS;
      const definedOps = Object.keys(value).filter(op => value[op] !== undefined);
      for (const op of definedOps) {
        if (!allowed.has(op)) {
          throw new Error(`Unsupported ${isMany ? 'to-many' : 'to-one'} relation operator '${op}' on '${modelName}.${key}'`);
        }
      }
      const { childKey, parentKey } = resolveRelationKeys(modelName, relation, undefined, true);
      const parentToken = joinKeyToken(row[parentKey]);
      const childRows = parentToken === null ? [] : await loadRows(relation.modelName);

      if (isMany) {
        const related = parentToken === null
          ? []
          : childRows.filter(c => joinKeyToken(c[childKey]) === parentToken);
        if (value.some !== undefined) {
          if (!isPlainObject(value.some)) throw new Error(`Relation 'some' on '${modelName}.${key}' must be an object`);
          if (related.length === 0) return false;
          if (hasEffectiveKeys(value.some)) {
            let found = false;
            for (const c of related) {
              if (await matchWhereWithRelations(c, value.some, relation.modelName, loadRows)) {
                found = true;
                break;
              }
            }
            if (!found) return false;
          }
        }
        if (value.none !== undefined) {
          if (!isPlainObject(value.none)) throw new Error(`Relation 'none' on '${modelName}.${key}' must be an object`);
          if (!hasEffectiveKeys(value.none)) {
            if (related.length > 0) return false;
          } else {
            for (const c of related) {
              if (await matchWhereWithRelations(c, value.none, relation.modelName, loadRows)) return false;
            }
          }
        }
        if (value.every !== undefined) {
          if (!isPlainObject(value.every)) throw new Error(`Relation 'every' on '${modelName}.${key}' must be an object`);
          if (hasEffectiveKeys(value.every)) {
            for (const c of related) {
              if (!(await matchWhereWithRelations(c, value.every, relation.modelName, loadRows))) return false;
            }
          }
        }
      } else {
        const targetChild = parentToken === null
          ? null
          : (childRows.find(c => joinKeyToken(c[childKey]) === parentToken) ?? null);
        if (value.is !== undefined) {
          if (value.is === null) {
            if (targetChild !== null) return false;
          } else {
            if (!isPlainObject(value.is)) throw new Error(`Relation 'is' on '${modelName}.${key}' must be an object or null`);
            if (!targetChild) return false;
            if (hasEffectiveKeys(value.is) && !(await matchWhereWithRelations(targetChild, value.is, relation.modelName, loadRows))) {
              return false;
            }
          }
        }
        const isNot = value.isNot !== undefined ? value.isNot : value.is_not;
        if (isNot !== undefined) {
          if (isNot === null) {
            if (targetChild === null) return false;
          } else {
            if (!isPlainObject(isNot)) throw new Error(`Relation 'isNot' on '${modelName}.${key}' must be an object or null`);
            if (targetChild) {
              if (!hasEffectiveKeys(isNot) || await matchWhereWithRelations(targetChild, isNot, relation.modelName, loadRows)) {
                return false;
              }
            }
          }
        }
      }
      continue;
    }

    if (!matchScalarFilter(row[key], key, value)) return false;
  }
  return true;
}

/**
 * Filter rows matching `where`, using cached per-sheet loads only when `where`
 * references declared model relations (`some`/`none`/`every`/`is`/`isNot`).
 */
export async function filterRowsWithRelations(
  rows: Record<string, any>[],
  where: any,
  modelName: string,
  loadRows: (targetModel: string) => Promise<Record<string, any>[]>,
): Promise<Record<string, any>[]> {
  if (where === null || where === undefined) return rows;
  if (!hasRelationFilterInWhere(where, modelName)) {
    return rows.filter(r => matchWhere(r, where));
  }
  const cache = new Map<string, Promise<Record<string, any>[]>>();
  const cachedLoad = (targetModel: string) => {
    const key = targetModel.toLowerCase();
    let promise = cache.get(key);
    if (!promise) {
      promise = loadRows(targetModel);
      cache.set(key, promise);
    }
    return promise;
  };
  const out: Record<string, any>[] = [];
  for (const row of rows) {
    if (await matchWhereWithRelations(row, where, modelName, cachedLoad)) {
      out.push(row);
    }
  }
  return out;
}

const SHEETS_HAVING_AGGREGATES = new Set(['_count', '_sum', '_avg', '_min', '_max']);

export function computeGroupAggregates(
  group: Record<string, any>[],
  aggKey: string,
  field: string,
): any {
  if (aggKey === '_count') {
    if (field === '_all') return group.length;
    return group.filter(r => r[field] !== null && r[field] !== undefined).length;
  }
  const nonNull = group.map(r => r[field]).filter(v => v !== null && v !== undefined);
  if (nonNull.length === 0) return null;
  if (aggKey === '_sum' || aggKey === '_avg') {
    const nums = nonNull
      .filter(v => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && Number.isFinite(Number(v)))
      .map(Number);
    if (nums.length === 0) return null;
    const sum = nums.reduce((s, n) => s + n, 0);
    return aggKey === '_sum' ? sum : sum / nums.length;
  }
  if (nonNull.every(v => typeof v === 'number' && Number.isFinite(v))) {
    const nums = nonNull as number[];
    return aggKey === '_min' ? Math.min(...nums) : Math.max(...nums);
  }
  const sorted = [...nonNull].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return aggKey === '_min' ? sorted[0] : sorted[sorted.length - 1];
}

export function matchHaving(
  group: Record<string, any>[],
  byFields: string[],
  having: any,
): boolean {
  if (having === null || having === undefined) return true;
  if (!isPlainObject(having)) {
    throw new Error('Having clause must be a plain object');
  }
  const byFieldSet = new Set(byFields.map(f => f.toLowerCase()));
  const sampleRow = group[0] || {};

  for (const [key, value] of Object.entries(having)) {
    if (value === undefined) continue;
    if (key === 'OR') {
      if (!Array.isArray(value)) throw new Error('OR filter must be an array of filter objects');
      for (const v of value) {
        if (!isPlainObject(v)) throw new Error('OR filter entries must be plain objects');
      }
      if (!value.some((v: any) => matchHaving(group, byFields, v))) return false;
      continue;
    }
    if (key === 'AND') {
      const clauses = Array.isArray(value) ? value : [value];
      for (const v of clauses) {
        if (!isPlainObject(v)) throw new Error('AND filter must be a plain object or an array of plain objects');
      }
      if (!clauses.every((v: any) => matchHaving(group, byFields, v))) return false;
      continue;
    }
    if (key === 'NOT') {
      const notClauses = Array.isArray(value) ? value : [value];
      for (const v of notClauses) {
        if (!isPlainObject(v)) throw new Error('NOT filter must be a plain object or an array of plain objects');
      }
      if (notClauses.some((v: any) => matchHaving(group, byFields, v))) return false;
      continue;
    }
    if (SHEETS_HAVING_AGGREGATES.has(key)) {
      if (!isPlainObject(value)) {
        throw new Error(`Having '${key}' filter must be a plain object`);
      }
      for (const [field, filter] of Object.entries(value)) {
        if (filter === undefined) continue;
        if (field === '_all' && key !== '_count') {
          throw new Error(`Having '${key}' does not support '_all'; specify a field name`);
        }
        const metric = computeGroupAggregates(group, key, field);
        if (!matchScalarFilter(metric, `${key}.${field}`, filter)) return false;
      }
      continue;
    }
    if (key.startsWith('_')) {
      throw new Error(`Unknown having aggregate key '${key}'`);
    }
    if (byFieldSet.size > 0 && !byFieldSet.has(key.toLowerCase())) {
      throw new Error(
        `Field '${key}' in having must be included in groupBy 'by' fields or wrapped in an aggregate (_count, _sum, _avg, _min, _max)`,
      );
    }
    if (!matchScalarFilter(sampleRow[key], key, value)) return false;
  }
  return true;
}


export function buildOrderBy(orderBy: any): string {
  if (!orderBy) return '';
  const entries = Array.isArray(orderBy) ? orderBy : [orderBy];
  const parts: string[] = [];
  for (const entry of entries) {
    if (!entry) continue;
    if (!isPlainObject(entry)) {
      throw new Error('orderBy entries must be plain objects');
    }
    for (const [key, rawDir] of Object.entries(entry)) {
      if (rawDir === undefined || rawDir === null) continue;
      const spec = normalizeSortSpec(rawDir);
      parts.push(spec.nulls ? `${key} ${spec.dir} NULLS ${spec.nulls}` : `${key} ${spec.dir}`);
    }
  }
  return parts.join(', ');
}

export function sortRows(rows: Record<string, any>[], orderBy: string): Record<string, any>[] {
  if (!orderBy) return rows;
  const clauses = orderBy.split(',').map(c => c.trim()).filter(Boolean);
  return [...rows].sort((a, b) => {
    for (const clause of clauses) {
      const match = clause.match(/^(.*?)\s+(ASC|DESC)(?:\s+NULLS\s+(FIRST|LAST))?$/i);
      const [fallbackField, fallbackDir] = clause.split(/\s+/);
      const field = match ? match[1] : fallbackField;
      const dir = match ? match[2] : fallbackDir;
      const nullsOrder = match?.[3]?.toUpperCase() as 'FIRST' | 'LAST' | undefined;
      if (field === undefined) continue;
      const direction = dir?.toUpperCase() === 'DESC' ? -1 : 1;
      const aVal = a[field];
      const bVal = b[field];
      if (aVal == null && bVal == null) continue;
      if (nullsOrder === 'FIRST') {
        if (aVal == null) return -1;
        if (bVal == null) return 1;
      } else if (nullsOrder === 'LAST') {
        if (aVal == null) return 1;
        if (bVal == null) return -1;
      } else {
        if (aVal == null) return 1 * direction;
        if (bVal == null) return -1 * direction;
      }
      if (aVal < bVal) return -1 * direction;
      if (aVal > bVal) return 1 * direction;
    }
    return 0;
  });
}

export function coerceCell(raw: any, fieldMeta?: { ts?: string; sql?: string }): any {
  if (raw === undefined || raw === '') return null;
  if (raw instanceof Date) return raw.toISOString();
  if (fieldMeta) {
    const tsType = (fieldMeta.ts || '').toLowerCase().replace('?', '');
    if (['number', 'int', 'float', 'double', 'decimal'].includes(tsType)) {
      const n = Number(raw);
      return isNaN(n) ? raw : n;
    }
    if (tsType === 'boolean' || tsType === 'bool') {
      if (raw === true || (typeof raw === 'string' && raw.trim().toLowerCase() === 'true')) return true;
      if (raw === false || (typeof raw === 'string' && raw.trim().toLowerCase() === 'false')) return false;
    }
  }
  if (typeof raw === 'string' && /^-?\d+\.?\d*$/.test(raw.trim()) && !/^0\d/.test(raw.trim())) {
    const n = Number(raw);
    if (!isNaN(n) && String(n) === raw.trim()) return n;
  }
  if (raw === 'true' || raw === 'TRUE') return true;
  if (raw === 'false' || raw === 'FALSE') return false;
  return raw;
}
