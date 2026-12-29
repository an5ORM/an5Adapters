import {
  getRelationsForModel,
  getFieldsForModel,
  resolveModelRelation,
  resolveRelationKeys,
  type RelationDef,
} from './metadata';
import { normalizeOmitFields } from './sql';

export interface TableReaderProvider {
  table(modelName: string): {
    findMany(args?: any): Promise<any[]>;
  };
}

/** Normalize scalar join values so numeric, string, and boolean keys compare consistently. */
export function joinKeyToken(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'bigint') return `n:${value.toString()}`;
  if (typeof value === 'number') return Number.isFinite(value) ? `n:${value}` : null;
  if (typeof value === 'boolean') return `b:${value ? '1' : '0'}`;
  return `${typeof value}:${String(value)}`;
}

function parseIncludePageBound(value: unknown, field: 'take' | 'skip', relKey: string): { has: boolean; value: number } {
  if (value === undefined || value === null) return { has: false, value: 0 };
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Include.${field} for relation '${relKey}' must be a non-negative integer`);
  }
  return { has: true, value: n };
}

export function collectIncludeKeys(include: any): string[] {
  if (!include || typeof include !== 'object' || Array.isArray(include)) return [];
  return Object.entries(include)
    .filter(([, val]) => Boolean(val))
    .map(([key]) => key);
}

export function projectFields(row: any, select: any, extraKeys: string[] = []): any {
  if (!row || !select || typeof select !== 'object') return row;
  const projected: any = {};
  if (Array.isArray(select)) {
    for (const key of select) {
      if (typeof key === 'string' && Object.prototype.hasOwnProperty.call(row, key)) {
        projected[key] = row[key];
      }
    }
  } else {
    for (const [key, val] of Object.entries(select)) {
      if (val && Object.prototype.hasOwnProperty.call(row, key)) {
        projected[key] = row[key];
      }
    }
  }
  for (const extra of extraKeys) {
    if (extra && Object.prototype.hasOwnProperty.call(row, extra)) {
      projected[extra] = row[extra];
    }
  }
  if (row._count !== undefined && !Object.prototype.hasOwnProperty.call(projected, '_count')) {
    projected._count = row._count;
  }
  return projected;
}

/** Return a shallow copy of `row` with omitted scalar keys removed while preserving relations and `_count`. */
export function omitFields(row: any, omittedKeys: string[]): any {
  if (!row || typeof row !== 'object' || omittedKeys.length === 0) return row;
  const omittedSet = new Set(omittedKeys);
  const out: any = {};
  for (const [key, value] of Object.entries(row)) {
    if (!omittedSet.has(key)) {
      out[key] = value;
    }
  }
  return out;
}

/** Collect parent join keys needed to resolve `include` / `_count` so SQL `omit` pruning preserves them until hydration completes. */
export function collectIncludeJoinKeys(modelName: string, include: any): Set<string> {
  const keys = new Set<string>();
  if (!include || typeof include !== 'object' || Array.isArray(include)) return keys;
  const modelRelations = getRelationsForModel(modelName);
  for (const [key, value] of Object.entries(include)) {
    if (!value) continue;
    if (key === '_count') {
      const selection = typeof value === 'object' && value !== null && 'select' in (value as any)
        ? (value as any).select
        : value;
      const entries = selection === true
        ? Object.values(modelRelations).filter(rel => rel.relationType === 'many')
        : (selection && typeof selection === 'object'
          ? Object.entries(selection)
            .filter(([, spec]) => Boolean(spec))
            .map(([relKey]) => resolveModelRelation(modelName, relKey)?.relation)
            .filter((rel): rel is RelationDef => Boolean(rel))
          : []);
      for (const rel of entries) {
        const { parentKey } = resolveRelationKeys(modelName, rel, undefined, true);
        if (parentKey) keys.add(parentKey);
      }
      continue;
    }
    const relMatch = resolveModelRelation(modelName, key);
    if (!relMatch) continue;
    const { parentKey } = resolveRelationKeys(modelName, relMatch.relation, undefined, true);
    if (parentKey) keys.add(parentKey);
  }
  return keys;
}

export function hasRelationSelection(modelName: string, select: any): boolean {
  if (!select || typeof select !== 'object' || Array.isArray(select)) return false;
  const relationKeys = getRelationsForModel(modelName);
  return Object.keys(select).some(k => k === '_count' || Boolean(relationKeys[k]));
}

function resolveManyRelationCounts(
  modelName: string,
  modelRelations: Record<string, RelationDef>,
  countSpec: any,
): Array<{ relKey: string; relation: RelationDef; where?: any }> {
  if (!countSpec) return [];
  if (countSpec === true) {
    return Object.entries(modelRelations)
      .filter(([, rel]) => rel.relationType === 'many')
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([relKey, relation]) => ({ relKey, relation }));
  }
  if (typeof countSpec !== 'object') {
    throw new Error(`Invalid _count payload for model '${modelName}'`);
  }
  const selection = 'select' in countSpec ? countSpec.select : countSpec;
  if (!selection) return [];
  if (typeof selection !== 'object' || Array.isArray(selection)) {
    throw new Error(`_count.select for model '${modelName}' must be an object`);
  }
  const targets: Array<{ relKey: string; relation: RelationDef; where?: any }> = [];
  for (const [relKey, relSpec] of Object.entries(selection)) {
    if (!relSpec) continue;
    const match = resolveModelRelation(modelName, relKey);
    if (!match || match.relation.relationType !== 'many') {
      throw new Error(`Unknown or non-list relation '${relKey}' in _count for model '${modelName}'`);
    }
    const where = typeof relSpec === 'object' && relSpec !== null && 'where' in relSpec
      ? (relSpec as any).where
      : undefined;
    targets.push({ relKey: match.name || relKey, relation: match.relation, where });
  }
  return targets;
}

/**
 * Hydrate eager relation `include` payloads, recursive nested `select`/`include`,
 * and optional filtered `_count` selections via batched table reads.
 */
export async function resolveIncludes(
  modelName: string,
  rows: any[],
  include: any,
  provider: TableReaderProvider,
): Promise<void> {
  if (!rows || rows.length === 0 || !include || typeof include !== 'object') return;
  const modelRelations = getRelationsForModel(modelName);

  for (const [key, value] of Object.entries(include)) {
    if (!value) continue;

    if (key === '_count') {
      for (const row of rows) {
        if (!row._count || typeof row._count !== 'object') row._count = {};
      }
      const targets = resolveManyRelationCounts(modelName, modelRelations, value);
      for (const target of targets) {
        const { childKey, parentKey } = resolveRelationKeys(modelName, target.relation, undefined, true);
        const uniqueKeys = Array.from(new Set(rows.map(r => r[parentKey]).filter(k => k !== undefined && k !== null)));
        if (uniqueKeys.length > 0) {
          const baseWhere = { [childKey]: { in: uniqueKeys } };
          const countWhere = target.where && typeof target.where === 'object' && Object.keys(target.where).length > 0
            ? { AND: [baseWhere, target.where] }
            : baseWhere;
          const relClient = provider.table(target.relation.modelName);
          const relatedRows = await relClient.findMany({ where: countWhere });
          const countMap = new Map<string, number>();
          relatedRows.forEach((r: any) => {
            const token = joinKeyToken(r[childKey]);
            if (token !== null) countMap.set(token, (countMap.get(token) || 0) + 1);
          });
          rows.forEach(r => {
            const token = joinKeyToken(r[parentKey]);
            r._count[target.relKey] = token !== null ? (countMap.get(token) || 0) : 0;
          });
        } else {
          rows.forEach(r => { r._count[target.relKey] = 0; });
        }
      }
      continue;
    }

    const relMatch = resolveModelRelation(modelName, key);
    if (!relMatch) continue;
    const relation = relMatch.relation;

    const isMany = relation.relationType === 'many';
    const { childKey: matchKey, parentKey: joinKey } = resolveRelationKeys(modelName, relation, undefined, true);
    const subArgs: any = typeof value === 'object' ? { ...value } : {};
    const takeSpec = parseIncludePageBound(subArgs.take, 'take', key);
    const skipSpec = parseIncludePageBound(subArgs.skip, 'skip', key);
    const uniqueKeys = Array.from(new Set(rows.map(r => r[joinKey]).filter(k => k !== undefined && k !== null)));

    if (uniqueKeys.length === 0 || (isMany && takeSpec.has && takeSpec.value === 0)) {
      rows.forEach(r => { r[key] = isMany ? [] : null; });
      continue;
    }

    const nestedInclude = subArgs.include;
    const nestedSelect = subArgs.select;
    const nestedOmitCols = normalizeOmitFields(
      subArgs.omit,
      relation.modelName,
      getFieldsForModel(relation.modelName),
      nestedSelect,
    );
    const baseWhere = { [matchKey]: { in: uniqueKeys } };
    const subWhere: any = subArgs.where && typeof subArgs.where === 'object' && Object.keys(subArgs.where).length > 0
      ? { AND: [baseWhere, subArgs.where] }
      : baseWhere;

    const relClient = provider.table(relation.modelName);
    const relatedRows = await relClient.findMany({
      where: subWhere,
      orderBy: subArgs.orderBy,
    });

    const groupMap = new Map<string, any[]>();
    relatedRows.forEach((r: any) => {
      const token = joinKeyToken(r[matchKey]);
      if (token === null) return;
      if (!groupMap.has(token)) groupMap.set(token, []);
      groupMap.get(token)!.push(r);
    });

    const slicedByToken = new Map<string, any[]>();
    const survivingRows: any[] = [];
    const seenSurviving = new Set<any>();
    for (const [token, bucket] of groupMap.entries()) {
      const picked = isMany
        ? bucket.slice(skipSpec.value, takeSpec.has ? skipSpec.value + takeSpec.value : undefined)
        : bucket.slice(0, 1);
      slicedByToken.set(token, picked);
      for (const item of picked) {
        if (!seenSurviving.has(item)) {
          seenSurviving.add(item);
          survivingRows.push(item);
        }
      }
    }

    if (nestedInclude && survivingRows.length > 0) {
      await resolveIncludes(relation.modelName, survivingRows, nestedInclude, provider);
    }
    if (nestedSelect && typeof nestedSelect === 'object' && survivingRows.length > 0) {
      if (hasRelationSelection(relation.modelName, nestedSelect)) {
        await resolveIncludes(relation.modelName, survivingRows, nestedSelect, provider);
      }
    }

    const preserveKeys = collectIncludeKeys(nestedInclude);
    const projectedMap = new Map<any, any>();
    if (nestedSelect && typeof nestedSelect === 'object') {
      for (const item of survivingRows) {
        projectedMap.set(item, projectFields(item, nestedSelect, preserveKeys));
      }
    } else if (nestedOmitCols.length > 0) {
      for (const item of survivingRows) {
        projectedMap.set(item, omitFields(item, nestedOmitCols));
      }
    }

    rows.forEach(r => {
      const token = joinKeyToken(r[joinKey]);
      const rawMatches = token !== null ? (slicedByToken.get(token) || []) : [];
      const finalMatches = projectedMap.size > 0
        ? rawMatches.map(item => projectedMap.get(item))
        : rawMatches;
      if (isMany) {
        r[key] = finalMatches;
      } else {
        r[key] = finalMatches[0] || null;
      }
    });
  }
}
