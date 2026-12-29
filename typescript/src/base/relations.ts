import {
  describeRelationDirection,
  getRelationsForModel,
  getFieldsForModel,
  resolveModelRelation,
  resolveRelationKeys,
  type RelationDef,
} from './metadata';
import { An5NotFoundError, normalizeOmitFields } from './sql';

export interface TableReaderProvider {
  table(modelName: string): {
    findMany(args?: any): Promise<any[]>;
  };
}

export interface TableWriteClient {
  findMany(args?: any): Promise<any[]>;
  findFirst(args?: any): Promise<any | null>;
  create(args: { data: any }): Promise<any>;
  update(args: { where: any; data: any }): Promise<any>;
  updateMany(args: { where?: any; data: any }): Promise<{ count: number }>;
  deleteMany(args?: { where?: any }): Promise<{ count: number }>;
}

export interface TableWriteProvider {
  table(modelName: string): TableWriteClient;
}

export interface PendingParentFkDelete {
  relClient: TableWriteClient;
  where: any;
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

function scopeRelationWhere(fkKey: string, fkValue: unknown, subWhere: any): any {
  const baseWhere = { [fkKey]: fkValue };
  if (subWhere && typeof subWhere === 'object' && Object.keys(subWhere).length > 0) {
    return { AND: [baseWhere, subWhere] };
  }
  return baseWhere;
}

function unwrapConnectOrCreateWhere(where: any): any {
  return where && typeof where === 'object' && Object.keys(where).length > 0 ? where : undefined;
}

/**
 * Resolve nested writes for FK-holding to-one relations (e.g. `Order.user` where
 * `Order` stores `userId`) BEFORE writing the parent row so foreign-key columns
 * and constraints are satisfied atomically on INSERT/UPDATE.
 */
export async function prepareParentFkRelationWrites(
  modelName: string,
  relationWrites: Record<string, any>,
  scalarData: Record<string, any>,
  provider: TableWriteProvider,
  existingParent: Record<string, any> | null,
  isUpdate: boolean,
): Promise<PendingParentFkDelete[]> {
  const modelRelations = getRelationsForModel(modelName);
  const pendingDeletes: PendingParentFkDelete[] = [];

  for (const [relKey, relWrite] of Object.entries(relationWrites)) {
    const relation = modelRelations[relKey];
    if (!relation || !relWrite || typeof relWrite !== 'object') continue;
    const { childHoldsFk, childKey, parentKey } = describeRelationDirection(modelName, relation);
    if (childHoldsFk) continue;

    const relClient = provider.table(relation.modelName);

    if (relWrite.create !== undefined && relWrite.create !== null) {
      const created = await relClient.create({ data: relWrite.create });
      if (created && created[childKey] !== undefined) {
        scalarData[parentKey] = created[childKey];
      }
      continue;
    }

    if (relWrite.connect !== undefined && relWrite.connect !== null) {
      const target = await relClient.findFirst({ where: relWrite.connect });
      if (!target) {
        throw new An5NotFoundError(relation.modelName);
      }
      scalarData[parentKey] = target[childKey];
      continue;
    }

    if (relWrite.connectOrCreate !== undefined && relWrite.connectOrCreate !== null) {
      const spec = relWrite.connectOrCreate;
      const whereObj = unwrapConnectOrCreateWhere(spec?.where);
      const existing = whereObj ? await relClient.findFirst({ where: whereObj }) : null;
      if (existing) {
        scalarData[parentKey] = existing[childKey];
      } else {
        const created = await relClient.create({ data: spec?.create ?? {} });
        if (created && created[childKey] !== undefined) {
          scalarData[parentKey] = created[childKey];
        }
      }
      continue;
    }

    if (!isUpdate) continue;

    if (Object.prototype.hasOwnProperty.call(relWrite, 'set')) {
      if (relWrite.set === null) {
        scalarData[parentKey] = null;
      } else if (relWrite.set && typeof relWrite.set === 'object') {
        const target = await relClient.findFirst({ where: relWrite.set });
        if (!target) {
          throw new An5NotFoundError(relation.modelName);
        }
        scalarData[parentKey] = target[childKey];
      }
    }

    if (relWrite.disconnect !== undefined && relWrite.disconnect !== null && relWrite.disconnect !== false) {
      if (relWrite.disconnect === true) {
        scalarData[parentKey] = null;
      } else if (typeof relWrite.disconnect === 'object') {
        const fkVal = existingParent ? existingParent[parentKey] : undefined;
        if (fkVal !== undefined && fkVal !== null) {
          const matched = await relClient.findFirst({ where: scopeRelationWhere(childKey, fkVal, relWrite.disconnect) });
          if (matched) scalarData[parentKey] = null;
        }
      }
    }

    if (relWrite.delete !== undefined && relWrite.delete !== null && relWrite.delete !== false) {
      const fkVal = existingParent ? existingParent[parentKey] : undefined;
      if (fkVal !== undefined && fkVal !== null) {
        if (relWrite.delete === true) {
          scalarData[parentKey] = null;
          pendingDeletes.push({ relClient, where: { [childKey]: fkVal } });
        } else if (typeof relWrite.delete === 'object') {
          const delWhere = scopeRelationWhere(childKey, fkVal, relWrite.delete);
          const matched = await relClient.findFirst({ where: delWhere });
          if (matched) {
            scalarData[parentKey] = null;
            pendingDeletes.push({ relClient, where: delWhere });
          }
        }
      }
    }
  }

  return pendingDeletes;
}

/**
 * Execute post-write nested relation operations (`create`, `connect`, `connectOrCreate`,
 * `set`, `update`, `updateMany`, `upsert`, `disconnect`, `delete`, `deleteMany`) across
 * both child-FK and parent-FK relations.
 */
export async function applyNestedRelationWrites(
  modelName: string,
  parentRecord: Record<string, any>,
  relationWrites: Record<string, any>,
  provider: TableWriteProvider,
  pendingParentDeletes: PendingParentFkDelete[] = [],
  options: { isUpdate?: boolean } = {},
): Promise<void> {
  const modelRelations = getRelationsForModel(modelName);
  const isUpdate = Boolean(options.isUpdate);

  for (const pending of pendingParentDeletes) {
    await pending.relClient.deleteMany({ where: pending.where });
  }

  for (const [relKey, relWrite] of Object.entries(relationWrites)) {
    const relation = modelRelations[relKey];
    if (!relation || !relWrite || typeof relWrite !== 'object') continue;

    const { childHoldsFk, childKey, parentKey } = describeRelationDirection(modelName, relation);
    const childClient = provider.table(relation.modelName);

    if (!childHoldsFk) {
      if (!isUpdate) continue;
      const linkedFk = parentRecord[parentKey];
      const selfClient = provider.table(modelName);
      const parentFields = getFieldsForModel(modelName);
      const idCol = Object.keys(parentFields).find(k => parentFields[k]?.isId) || (parentRecord.id !== undefined ? 'id' : parentKey);

      if (relWrite.update !== undefined && relWrite.update !== null) {
        if (linkedFk === undefined || linkedFk === null) {
          throw new An5NotFoundError(relation.modelName);
        }
        const entry = Array.isArray(relWrite.update) ? relWrite.update[0] : relWrite.update;
        const updateData = entry && typeof entry === 'object' && 'data' in entry && entry.data && typeof entry.data === 'object'
          ? entry.data
          : entry;
        const updateWhere = entry && typeof entry === 'object' && 'where' in entry && entry.where
          ? scopeRelationWhere(childKey, linkedFk, entry.where)
          : { [childKey]: linkedFk };
        const updatedChild = await childClient.update({ where: updateWhere, data: updateData });
        if (!updatedChild) throw new An5NotFoundError(relation.modelName);
      }

      if (relWrite.upsert !== undefined && relWrite.upsert !== null) {
        const up = Array.isArray(relWrite.upsert) ? relWrite.upsert[0] : relWrite.upsert;
        const targetWhere = linkedFk !== undefined && linkedFk !== null
          ? (up?.where ? scopeRelationWhere(childKey, linkedFk, up.where) : { [childKey]: linkedFk })
          : null;
        const existingChild = targetWhere ? await childClient.findFirst({ where: targetWhere }) : null;
        if (existingChild && targetWhere) {
          await childClient.update({ where: targetWhere, data: up?.update ?? {} });
        } else {
          const createdChild = await childClient.create({ data: up?.create ?? {} });
          if (createdChild && createdChild[childKey] !== undefined && parentRecord[idCol] !== undefined) {
            await selfClient.update({
              where: { [idCol]: parentRecord[idCol] },
              data: { [parentKey]: createdChild[childKey] },
            });
            parentRecord[parentKey] = createdChild[childKey];
          }
        }
      }
      continue;
    }

    const parentVal = parentRecord[parentKey];

    if (relWrite.set !== undefined && isUpdate) {
      await childClient.updateMany({
        where: { [childKey]: parentVal },
        data: { [childKey]: null },
      });
      if (relWrite.set !== null) {
        const setItems = Array.isArray(relWrite.set) ? relWrite.set : [relWrite.set];
        for (const item of setItems) {
          const updated = await childClient.update({
            where: item,
            data: { [childKey]: parentVal },
          });
          if (!updated) throw new An5NotFoundError(relation.modelName);
        }
      }
    }

    if (relWrite.create !== undefined && relWrite.create !== null) {
      const createItems = Array.isArray(relWrite.create) ? relWrite.create : [relWrite.create];
      for (const item of createItems) {
        await childClient.create({
          data: {
            ...item,
            [childKey]: parentVal,
          },
        });
      }
    }

    if (relWrite.connect !== undefined && relWrite.connect !== null) {
      const connectItems = Array.isArray(relWrite.connect) ? relWrite.connect : [relWrite.connect];
      for (const item of connectItems) {
        const updated = await childClient.update({
          where: item,
          data: { [childKey]: parentVal },
        });
        if (!updated) throw new An5NotFoundError(relation.modelName);
      }
    }

    if (relWrite.connectOrCreate !== undefined && relWrite.connectOrCreate !== null) {
      const entries = Array.isArray(relWrite.connectOrCreate) ? relWrite.connectOrCreate : [relWrite.connectOrCreate];
      for (const entry of entries) {
        const whereObj = unwrapConnectOrCreateWhere(entry?.where);
        const existing = whereObj ? await childClient.findFirst({ where: whereObj }) : null;
        if (existing) {
          await childClient.update({ where: whereObj, data: { [childKey]: parentVal } });
        } else {
          await childClient.create({
            data: {
              ...(entry?.create ?? {}),
              [childKey]: parentVal,
            },
          });
        }
      }
    }

    if (!isUpdate) continue;

    if (relWrite.update !== undefined && relWrite.update !== null) {
      const updates = Array.isArray(relWrite.update) ? relWrite.update : [relWrite.update];
      for (const u of updates) {
        if (!u || typeof u !== 'object') continue;
        await childClient.update({
          where: scopeRelationWhere(childKey, parentVal, u.where),
          data: u.data,
        });
      }
    }

    if (relWrite.updateMany !== undefined && relWrite.updateMany !== null) {
      const updates = Array.isArray(relWrite.updateMany) ? relWrite.updateMany : [relWrite.updateMany];
      for (const u of updates) {
        if (!u || typeof u !== 'object') continue;
        await childClient.updateMany({
          where: scopeRelationWhere(childKey, parentVal, u.where),
          data: u.data,
        });
      }
    }

    if (relWrite.upsert !== undefined && relWrite.upsert !== null) {
      const upserts = Array.isArray(relWrite.upsert) ? relWrite.upsert : [relWrite.upsert];
      for (const up of upserts) {
        if (!up || typeof up !== 'object') continue;
        const scopedWhere = scopeRelationWhere(childKey, parentVal, up.where);
        const existing = await childClient.findFirst({ where: scopedWhere });
        if (existing) {
          await childClient.update({ where: scopedWhere, data: up.update });
        } else {
          await childClient.create({
            data: {
              ...(up.create ?? {}),
              [childKey]: parentVal,
            },
          });
        }
      }
    }

    if (relWrite.disconnect !== undefined && relWrite.disconnect !== null && relWrite.disconnect !== false) {
      if (relWrite.disconnect === true) {
        await childClient.updateMany({
          where: { [childKey]: parentVal },
          data: { [childKey]: null },
        });
      } else {
        const discs = Array.isArray(relWrite.disconnect) ? relWrite.disconnect : [relWrite.disconnect];
        for (const disc of discs) {
          await childClient.updateMany({
            where: scopeRelationWhere(childKey, parentVal, disc),
            data: { [childKey]: null },
          });
        }
      }
    }

    if (relWrite.delete !== undefined && relWrite.delete !== null && relWrite.delete !== false) {
      if (relWrite.delete === true) {
        await childClient.deleteMany({
          where: { [childKey]: parentVal },
        });
      } else {
        const dels = Array.isArray(relWrite.delete) ? relWrite.delete : [relWrite.delete];
        for (const delItem of dels) {
          await childClient.deleteMany({
            where: scopeRelationWhere(childKey, parentVal, delItem),
          });
        }
      }
    }

    if (relWrite.deleteMany !== undefined && relWrite.deleteMany !== null) {
      const dels = Array.isArray(relWrite.deleteMany) ? relWrite.deleteMany : [relWrite.deleteMany];
      for (const delWhere of dels) {
        await childClient.deleteMany({
          where: scopeRelationWhere(childKey, parentVal, delWhere),
        });
      }
    }
  }
}
