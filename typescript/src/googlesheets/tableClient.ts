import { generateUUID } from '../base/uuid';
import { getFieldsForModel, getRelationsForModel, resolveIdField } from '../base/metadata';
import {
  applyNestedRelationWrites,
  collectIncludeKeys,
  hasRelationSelection,
  joinKeyToken,
  omitFields,
  prepareParentFkRelationWrites,
  projectFields,
  resolveIncludes,
} from '../base/relations';
import { An5NotFoundError, normalizeAggregateFields, normalizeCursorPagination, normalizeDistinctFields, normalizeOmitFields, normalizeSortSpec, resolveCountFieldTargets } from '../base/sql';
import { normalizeMaxDistance } from '../sqlite/vector';
import type { An5SheetsAdapter } from './adapter';
import {
  applyScalarUpdateOperations,
  buildOrderBy,
  coerceCell,
  computeGroupAggregates,
  esc,
  filterRowsWithRelations,
  hasNonEmptyWhere,
  isPlainObject,
  matchHaving,
  matchWhere,
  resolveSheetName,
  sortRows,
} from './helpers';
import { withRetry } from './retry';

// ─── Utility ──────────────────────────────────────────────────────────────────

// ─── Table Client ─────────────────────────────────────────────────────────────

export class SheetsTableClient<T = any> {
  constructor(
    private adapter: An5SheetsAdapter,
    private modelName: string,
    private sheetMapping?: Record<string, string>,
  ) {}

  private get sheetName(): string {
    return resolveSheetName(this.modelName, this.sheetMapping);
  }

  private get escSheetName(): string {
    return esc(this.sheetName);
  }

  private get fields(): Record<string, { ts: string; sql: string }> {
    return getFieldsForModel(this.modelName);
  }

  private childClient(modelName: string): SheetsTableClient<any> {
    if (typeof (this.adapter as any).table === 'function') {
      return (this.adapter as any).table(modelName);
    }
    return new SheetsTableClient(this.adapter, modelName, this.sheetMapping);
  }

  private get tableProvider() {
    return {
      table: (name: string) => this.childClient(name),
    };
  }

  private splitRelationWrites(raw: Record<string, any>): { scalarData: Record<string, any>; relationWrites: Record<string, any> } {
    const modelRelations = getRelationsForModel(this.modelName);
    const scalarData: Record<string, any> = { ...raw };
    const relationWrites: Record<string, any> = {};
    for (const key of Object.keys(scalarData)) {
      if (modelRelations[key] && isPlainObject(scalarData[key])) {
        relationWrites[key] = scalarData[key];
        delete scalarData[key];
      }
    }
    return { scalarData, relationWrites };
  }

  private async applyNestedWrites(
    parentRow: Record<string, any>,
    relationWrites: Record<string, any>,
    pendingDeletes: Awaited<ReturnType<typeof prepareParentFkRelationWrites>> = [],
    isUpdate = false,
  ): Promise<void> {
    await applyNestedRelationWrites(this.modelName, parentRow, relationWrites, this.tableProvider, pendingDeletes, { isUpdate });
  }

  private async filterRows(rows: Record<string, any>[], where: any): Promise<Record<string, any>[]> {
    return filterRowsWithRelations(rows, where, this.modelName, async (targetModel) => {
      const { rows: targetRows } = await this.childClient(targetModel).readAllRows();
      return targetRows.map(({ __row, ...clean }) => clean);
    });
  }

  private async finalizeRows(rows: Record<string, any>[], args?: { include?: any; select?: any; omit?: any }): Promise<T[]> {
    const omittedCols = normalizeOmitFields(args?.omit, this.modelName, this.fields, args?.select);
    if (rows.length === 0) return [];
    if (args?.include) {
      await resolveIncludes(this.modelName, rows, args.include, this.tableProvider);
    }
    if (args?.select && typeof args.select === 'object') {
      if (hasRelationSelection(this.modelName, args.select)) {
        await resolveIncludes(this.modelName, rows, args.select, this.tableProvider);
      }
      return rows.map(r => projectFields(r, args.select, collectIncludeKeys(args?.include)));
    }
    if (omittedCols.length > 0) {
      return rows.map(r => omitFields(r, omittedCols));
    }
    return rows as T[];
  }

  private async ensureSheetExists(): Promise<void> {
    const existing = await this.adapter.getSheetMeta(this.sheetName);
    if (existing) return;

    const api = await this.adapter.getSheets();
    await withRetry(() =>
      api.spreadsheets.batchUpdate({
        spreadsheetId: this.adapter.config.spreadsheetId,
        requestBody: {
          requests: [{ addSheet: { properties: { title: this.sheetName } } }],
        },
      })
    );
    this.adapter.invalidateCache();
  }

  private async readAllRows(): Promise<{ headers: string[]; rows: Record<string, any>[] }> {
    const api = await this.adapter.getSheets();
    const res: any = await withRetry(() =>
      api.spreadsheets.values.get({
        spreadsheetId: this.adapter.config.spreadsheetId,
        range: `${this.escSheetName}!A:ZZ`,
      })
    );
    const values = res.data.values || [];
    if (values.length < 1) return { headers: [], rows: [] };

    const headers = values[0] as string[];
    const rows: Record<string, any>[] = [];
    for (let i = 1; i < values.length; i++) {
      const row: Record<string, any> = { __row: i + 1 };
      for (let j = 0; j < headers.length; j++) {
        const h = headers[j];
        if (h === undefined) continue;
        row[h] = coerceCell(values[i]?.[j], this.fields[h]);
      }
      rows.push(row);
    }
    return { headers, rows };
  }

  private async getOrCreateHeaders(cols: string[]): Promise<string[]> {
    const api = await this.adapter.getSheets();
    await this.ensureSheetExists();

    const res: any = await withRetry(() =>
      api.spreadsheets.values.get({
        spreadsheetId: this.adapter.config.spreadsheetId,
        range: `${this.escSheetName}!A1:ZZ1`,
      })
    );
    const existing = (res.data.values || [])[0] || [];
    if (existing.length > 0) {
      const existingCols = existing as string[];
      const missing = cols.filter(col => !existingCols.includes(col));
      if (missing.length > 0) {
        const merged = [...existingCols, ...missing];
        await withRetry(() =>
          api.spreadsheets.values.update({
            spreadsheetId: this.adapter.config.spreadsheetId,
            range: `${this.escSheetName}!A1`,
            valueInputOption: 'RAW',
            requestBody: { values: [merged] },
          })
        );
        return merged;
      }
      return existingCols;
    }

    await withRetry(() =>
      api.spreadsheets.values.update({
        spreadsheetId: this.adapter.config.spreadsheetId,
        range: `${this.escSheetName}!A1`,
        valueInputOption: 'RAW',
        requestBody: { values: [cols] },
      })
    );
    return cols;
  }

  private rowToValues(data: Record<string, any>, headers: string[]): any[] {
    return headers.map(h => {
      const v = data[h];
      if (v instanceof Date) return v.toISOString();
      if (v === null || v === undefined) return '';
      if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
      if (typeof v === 'object') return JSON.stringify(v);
      return String(v);
    });
  }

  private async deleteRowByIndex(rowIdx: number, sheetIdVal: number): Promise<void> {
    const api = await this.adapter.getSheets();
    await withRetry(() =>
      api.spreadsheets.batchUpdate({
        spreadsheetId: this.adapter.config.spreadsheetId,
        requestBody: {
          requests: [{
            deleteDimension: {
              range: {
                sheetId: sheetIdVal,
                dimension: 'ROWS',
                startIndex: rowIdx - 1,
                endIndex: rowIdx,
              },
            },
          }],
        },
      })
    );
  }

  private resolveIdKind(): { idFieldName: string; kind: 'string' | 'numeric' | 'other' } | null {
    const fields = this.fields;
    const idFieldName = resolveIdField(fields);
    if (!idFieldName) return null;
    const fieldDef = fields[idFieldName];
    const normalize = (raw: string) =>
      raw
        .trim()
        .toLowerCase()
        .replace(/\([^)]*\)/g, '')
        .replace(/\?$/, '')
        .trim();
    const meta = typeof fieldDef === 'string' ? null : (fieldDef as Record<string, any>);
    const sqlBase = normalize(meta?.sql || '');
    const tsBase = normalize(typeof fieldDef === 'string' ? fieldDef : (meta?.ts || meta?.type || ''));
    const numericTokens = ['int', 'integer', 'bigint', 'smallint', 'tinyint', 'serial', 'bigserial', 'smallserial', 'identity', 'numeric', 'decimal', 'real', 'float', 'double', 'number'];
    const stringTokens = ['string', 'uuid', 'uniqueidentifier', 'nvarchar', 'varchar', 'text', 'char'];
    const matchesAny = (val: string, tokens: string[]) => val.length > 0 && tokens.some(t => val === t || val.includes(t));

    if (sqlBase.length > 0) {
      if (matchesAny(sqlBase, numericTokens)) return { idFieldName, kind: 'numeric' };
      if (matchesAny(sqlBase, stringTokens)) return { idFieldName, kind: 'string' };
    }
    if (matchesAny(tsBase, numericTokens)) return { idFieldName, kind: 'numeric' };
    if (matchesAny(tsBase, stringTokens)) return { idFieldName, kind: 'string' };
    return { idFieldName, kind: 'other' };
  }

  private async assignIds(rows: Record<string, any>[]): Promise<void> {
    const info = this.resolveIdKind();
    if (!info) return;
    const { idFieldName, kind } = info;
    if (kind === 'string') {
      for (const data of rows) {
        if (data[idFieldName] === undefined || data[idFieldName] === null || data[idFieldName] === '') {
          data[idFieldName] = generateUUID();
        }
      }
      return;
    }
    if (kind === 'numeric') {
      const needsId = rows.some(data => data[idFieldName] === undefined || data[idFieldName] === null);
      if (!needsId) return;
      let maxId = 0;
      if (typeof (this.adapter as any).getSheets === 'function') {
        try {
          const existing = await this.readAllRows();
          for (const row of existing.rows) {
            const parsed = Number(row[idFieldName]);
            if (Number.isFinite(parsed) && parsed > maxId) maxId = Math.floor(parsed);
          }
        } catch {
          // Empty or uninitialized sheet starts sequence at 1.
        }
      }
      for (const data of rows) {
        const current = data[idFieldName];
        if (current !== undefined && current !== null) {
          const parsed = Number(current);
          if (Number.isFinite(parsed) && parsed > maxId) maxId = Math.floor(parsed);
        } else {
          maxId += 1;
          data[idFieldName] = maxId;
        }
      }
    }
  }

  // ── CRUD ────────────────────────────────────────────────────────────────────

  async findMany(args?: { where?: any; orderBy?: any; cursor?: any; skip?: number; take?: number; include?: any; select?: any; omit?: any; distinct?: string | string[] }): Promise<T[]> {
    const distinctCols = normalizeDistinctFields(args?.distinct, this.modelName, this.fields);
    normalizeOmitFields(args?.omit, this.modelName, this.fields, args?.select);
    const cursor = args?.cursor;
    const hasCursor = cursor !== undefined && cursor !== null;
    const cursorMeta = hasCursor ? normalizeCursorPagination(cursor, args?.skip, args?.take) : null;
    if (cursorMeta) {
      if (!isPlainObject(cursor) || Object.entries(cursor).every(([, v]) => v === undefined)) {
        throw new Error('cursor must be a non-empty filter object');
      }
      const fieldKeys = Object.keys(this.fields);
      if (fieldKeys.length > 0) {
        for (const [k, v] of Object.entries(cursor)) {
          if (v === undefined) continue;
          if (fieldKeys.includes(k)) continue;
          if (k.includes('_') && isPlainObject(v)) {
            const subKeys = Object.keys(v).filter(sk => (v as any)[sk] !== undefined);
            if (subKeys.length > 0 && subKeys.every(sk => fieldKeys.includes(sk))) continue;
          }
          throw new Error(`Unknown cursor field '${k}' on model '${this.modelName}'`);
        }
      }
    }

    const { headers, rows } = await this.readAllRows();
    if (headers.length === 0) return [];
    if (cursorMeta && cursorMeta.hasTake && cursorMeta.take === 0) return [];

    let filtered = await this.filterRows(rows, args?.where);
    let orderSql = buildOrderBy(args?.orderBy);
    if (!orderSql && cursorMeta) {
      const idCol = resolveIdField(this.fields) || Object.keys(this.fields)[0] || headers[0] || 'id';
      orderSql = `${idCol} ASC`;
    }
    if (orderSql) filtered = sortRows(filtered, orderSql);

    if (distinctCols.length > 0) {
      const seenKeys = new Set<string>();
      filtered = filtered.filter((row) => {
        const key = JSON.stringify(distinctCols.map(col => (row as any)[col] ?? null));
        if (seenKeys.has(key)) return false;
        seenKeys.add(key);
        return true;
      });
    }

    if (cursorMeta) {
      const pos = filtered.findIndex(row => {
        const { __row, ...clean } = row;
        return matchWhere(clean, cursor);
      });
      if (pos === -1) {
        filtered = [];
      } else if (cursorMeta.isBackward) {
        const end = Math.max(0, pos + 1 - cursorMeta.skip);
        const start = Math.max(0, end - cursorMeta.absTake);
        filtered = filtered.slice(start, end);
      } else {
        const start = pos + cursorMeta.skip;
        filtered = cursorMeta.hasTake ? filtered.slice(start, start + cursorMeta.take) : filtered.slice(start);
      }
    } else {
      const skip = typeof args?.skip === 'number' && Number.isFinite(args.skip) && args.skip >= 0
        ? Math.floor(args.skip)
        : 0;
      if (args?.take !== undefined && args?.take !== null) {
        const take = Math.max(0, Math.floor(Number(args.take)));
        filtered = filtered.slice(skip, skip + take);
      } else if (skip > 0) {
        filtered = filtered.slice(skip);
      }
    }

    const cleanRows = filtered.map(({ __row, ...rest }) => rest);
    return this.finalizeRows(cleanRows, args);
  }

  async findFirst(args?: { where?: any; orderBy?: any; cursor?: any; skip?: number; include?: any; select?: any; omit?: any; distinct?: string | string[] }): Promise<T | null> {
    const rows = await this.findMany({ ...args, take: 1 });
    return rows[0] ?? null;
  }

  async findFirstOrThrow(args?: { where?: any; orderBy?: any; cursor?: any; skip?: number; include?: any; select?: any; omit?: any; distinct?: string | string[] }): Promise<T> {
    const row = await this.findFirst(args);
    if (row === null) {
      throw new An5NotFoundError(`No ${this.modelName} record found`, this.modelName);
    }
    return row;
  }

  async findUnique(args: { where: any; include?: any; select?: any; omit?: any }): Promise<T | null> {
    return this.findFirst({ where: args.where, include: args.include, select: args.select, omit: args.omit });
  }

  async findUniqueOrThrow(args: { where: any; include?: any; select?: any; omit?: any }): Promise<T> {
    const row = await this.findUnique(args);
    if (row === null) {
      throw new An5NotFoundError(`No ${this.modelName} record found`, this.modelName);
    }
    return row;
  }

  async count(args?: { where?: any }): Promise<number> {
    const rows = await this.findMany({ where: args?.where });
    return rows.length;
  }

  private mergeHeaderColumns(definedCols: string[]): string[] {
    const merged = new Set<string>(definedCols);
    for (const col of Object.keys(this.fields)) {
      merged.add(col);
    }
    return merged.size > 0 ? [...merged] : ['id'];
  }

  async create(args: { data: Partial<T>; include?: any; select?: any; omit?: any }): Promise<T> {
    normalizeOmitFields(args.omit, this.modelName, this.fields, args.select);
    const { scalarData: data, relationWrites } = this.splitRelationWrites((args.data || {}) as Record<string, any>);
    if (Object.keys(relationWrites).length > 0) {
      await prepareParentFkRelationWrites(this.modelName, relationWrites, data, this.tableProvider, null, false);
    }
    await this.assignIds([data]);

    const definedCols = Object.keys(data).filter(k => data[k] !== undefined);
    const headers = await this.getOrCreateHeaders(this.mergeHeaderColumns(definedCols));

    for (const h of headers) {
      if (data[h] === undefined) data[h] = null;
    }

    await this.adapter.appendRange(`${this.escSheetName}!A:A`, [
      this.rowToValues(data, headers),
    ]);

    if (Object.keys(relationWrites).length > 0) {
      await this.applyNestedWrites(data, relationWrites);
    }

    const [result] = await this.finalizeRows([data], args);
    return result as T;
  }

  private async executeCreateMany(args: {
    data: Partial<T>[];
    skipDuplicates?: boolean;
  }): Promise<{ count: number; rows: Record<string, any>[] }> {
    if (args.data.length === 0) return { count: 0, rows: [] };

    const splitRows = args.data.map(item => this.splitRelationWrites((item || {}) as Record<string, any>));
    const prepared: Record<string, any>[] = splitRows.map(entry => entry.scalarData);
    await this.assignIds(prepared);

    let rowsToInsert = prepared;
    let relationRowsToApply = splitRows.map(entry => entry.relationWrites);
    if (args.skipDuplicates) {
      const idInfo = this.resolveIdKind();
      if (idInfo) {
        const seenIds = new Set<string>();
        if (typeof (this.adapter as any).getSheets === 'function') {
          try {
            const existing = await this.readAllRows();
            for (const row of existing.rows) {
              const token = joinKeyToken(row[idInfo.idFieldName]);
              if (token !== null) seenIds.add(token);
            }
          } catch {
            // Sheet does not exist yet or is empty; no pre-existing duplicate keys.
          }
        }
        const deduped: Record<string, any>[] = [];
        const dedupedRelations: Record<string, any>[] = [];
        prepared.forEach((row, idx) => {
          const token = joinKeyToken(row[idInfo.idFieldName]);
          if (token !== null && seenIds.has(token)) return;
          if (token !== null) seenIds.add(token);
          deduped.push(row);
          dedupedRelations.push(relationRowsToApply[idx] ?? {});
        });
        rowsToInsert = deduped;
        relationRowsToApply = dedupedRelations;
        if (rowsToInsert.length === 0) return { count: 0, rows: [] };
      }
    }

    const allKeys = new Set<string>();
    for (const row of rowsToInsert) {
      for (const k of Object.keys(row)) {
        if (row[k] !== undefined) allKeys.add(k);
      }
    }
    const headers = await this.getOrCreateHeaders(this.mergeHeaderColumns([...allKeys]));
    const batchValues = rowsToInsert.map(data => {
      for (const h of headers) { if (data[h] === undefined) data[h] = null; }
      return this.rowToValues(data, headers);
    });

    // Sheets has no unique constraints. An append failure must propagate;
    // retrying individual rows could duplicate a batch the service accepted.
    await this.adapter.appendRange(`${this.escSheetName}!A:A`, batchValues);
    for (let i = 0; i < rowsToInsert.length; i++) {
      const relWrites = relationRowsToApply[i];
      if (relWrites && Object.keys(relWrites).length > 0) {
        await this.applyNestedWrites(rowsToInsert[i]!, relWrites);
      }
    }
    return {
      count: batchValues.length,
      rows: rowsToInsert.map(row => ({ ...row })),
    };
  }

  async createMany(args: { data: Partial<T>[]; skipDuplicates?: boolean }): Promise<{ count: number }> {
    const { count } = await this.executeCreateMany(args);
    return { count };
  }

  async createManyAndReturn(args: {
    data: Partial<T>[];
    skipDuplicates?: boolean;
    include?: any;
    select?: any;
    omit?: any;
  }): Promise<T[]> {
    normalizeOmitFields(args.omit, this.modelName, this.fields, args.select);
    const { rows } = await this.executeCreateMany(args);
    if (rows.length === 0) return [];
    return (await this.finalizeRows(rows, args)) as T[];
  }

  async update(args: { where: any; data: Partial<T>; include?: any; select?: any; omit?: any }): Promise<T> {
    normalizeOmitFields(args.omit, this.modelName, this.fields, args.select);
    if (!hasNonEmptyWhere(args?.where)) {
      throw new Error('update requires a non-empty where filter');
    }
    const { headers, rows } = await this.readAllRows();
    const matching = await this.filterRows(rows, args.where);
    if (matching.length === 0) throw new Error('No record found matching where clause');

    const target = matching[0];
    if (target === undefined) throw new Error('No record found matching where clause');
    const { scalarData, relationWrites } = this.splitRelationWrites((args.data || {}) as Record<string, any>);
    const hasRelationWrites = Object.keys(relationWrites).length > 0;
    const pendingDeletes = hasRelationWrites
      ? await prepareParentFkRelationWrites(this.modelName, relationWrites, scalarData, this.tableProvider, target, true)
      : [];
    const updated = { ...applyScalarUpdateOperations(target, scalarData), __row: target.__row };
    await this.adapter.writeRange(`${this.escSheetName}!A${target.__row}`, [
      this.rowToValues(updated, headers),
    ]);

    if (hasRelationWrites || pendingDeletes.length > 0) {
      await this.applyNestedWrites(updated, relationWrites, pendingDeletes, true);
    }

    const { __row, ...cleanUpdated } = updated;
    const [result] = await this.finalizeRows([cleanUpdated], args);
    return result as T;
  }

  private async executeUpdateMany(args: {
    where?: any;
    data: Partial<T>;
  }): Promise<{ count: number; rows: Record<string, any>[] }> {
    const { headers, rows } = await this.readAllRows();
    const matching = await this.filterRows(rows, args.where);
    if (matching.length === 0) return { count: 0, rows: [] };

    const { scalarData } = this.splitRelationWrites((args.data || {}) as Record<string, any>);
    // Batch all writes into a single batchUpdate call
    const api = await this.adapter.getSheets();
    const spreadsheetId = this.adapter.config.spreadsheetId;
    const cleanUpdatedRows: Record<string, any>[] = [];
    const valueRanges = matching.map(target => {
      const updated = applyScalarUpdateOperations(target, scalarData);
      const { __row, ...cleanUpdated } = updated;
      cleanUpdatedRows.push(cleanUpdated);
      return {
        range: `${this.escSheetName}!A${target.__row}`,
        values: [this.rowToValues(updated, headers)],
      };
    });

    await withRetry(() =>
      (api as any).spreadsheets.values.batchUpdate({
        spreadsheetId,
        requestBody: { valueInputOption: 'RAW', data: valueRanges },
      })
    );
    return { count: matching.length, rows: cleanUpdatedRows };
  }

  async updateMany(args: { where?: any; data: Partial<T> }): Promise<{ count: number }> {
    const { count } = await this.executeUpdateMany(args);
    return { count };
  }

  async updateManyAndReturn(args: {
    where?: any;
    data: Partial<T>;
    include?: any;
    select?: any;
    omit?: any;
  }): Promise<T[]> {
    normalizeOmitFields(args.omit, this.modelName, this.fields, args.select);
    const { scalarData, relationWrites } = this.splitRelationWrites((args.data || {}) as Record<string, any>);
    if (Object.keys(relationWrites).length > 0) {
      throw new Error('updateManyAndReturn does not support nested relation writes');
    }
    if (Object.keys(scalarData).length === 0) return [];
    const { rows } = await this.executeUpdateMany(args);
    if (rows.length === 0) return [];
    return (await this.finalizeRows(rows, args)) as T[];
  }

  async delete(args: { where: any; include?: any; select?: any; omit?: any }): Promise<T> {
    normalizeOmitFields(args.omit, this.modelName, this.fields, args.select);
    if (!hasNonEmptyWhere(args?.where)) {
      throw new Error('delete requires a non-empty where filter');
    }
    const { rows } = await this.readAllRows();
    const matching = await this.filterRows(rows, args.where);
    if (matching.length === 0) throw new Error('No record found matching where clause');

    const target = matching[0];
    if (target === undefined) throw new Error('No record found matching where clause');
    const { __row, ...cleanTarget } = target;
    const [projected] = await this.finalizeRows([cleanTarget], args);

    const meta = await this.adapter.getSheetMeta(this.sheetName);
    if (!meta) throw new Error(`Sheet "${this.sheetName}" not found`);
    await this.deleteRowByIndex(target.__row, meta.sheetId);

    return projected as T;
  }

  async deleteMany(args?: { where?: any }): Promise<{ count: number }> {
    const { rows } = await this.readAllRows();
    const matching = await this.filterRows(rows, args?.where);
    if (matching.length === 0) return { count: 0 };

    const meta = await this.adapter.getSheetMeta(this.sheetName);
    if (!meta) throw new Error(`Sheet "${this.sheetName}" not found`);

    // Batch all deletes into a single batchUpdate (sorted DESC to keep row indices stable)
    const api = await this.adapter.getSheets();
    const sorted = [...matching].sort((a, b) => b.__row - a.__row);
    const requests = sorted.map(target => ({
      deleteDimension: {
        range: {
          sheetId: meta.sheetId,
          dimension: 'ROWS',
          startIndex: target.__row - 1,
          endIndex: target.__row,
        },
      },
    }));

    await withRetry(() =>
      api.spreadsheets.batchUpdate({
        spreadsheetId: this.adapter.config.spreadsheetId,
        requestBody: { requests },
      })
    );
    return { count: matching.length };
  }

  async deleteAll(): Promise<void> {
    const meta = await this.adapter.getSheetMeta(this.sheetName);
    if (!meta) return;
    let endIndex = typeof meta.rowCount === 'number' && meta.rowCount > 0
      ? meta.rowCount
      : undefined;
    if (endIndex === undefined) {
      const { rows } = await this.readAllRows();
      endIndex = rows.length + 1;
    }
    if (endIndex <= 1) return;
    const api = await this.adapter.getSheets();
    await withRetry(() =>
      api.spreadsheets.batchUpdate({
        spreadsheetId: this.adapter.config.spreadsheetId,
        requestBody: {
          requests: [{
            deleteDimension: {
              range: {
                sheetId: meta.sheetId,
                dimension: 'ROWS',
                startIndex: 1,
                endIndex,
              },
            },
          }],
        },
      })
    );
  }

  async clear(): Promise<void> {
    const api = await this.adapter.getSheets();
    await withRetry(() =>
      api.spreadsheets.values.clear({
        spreadsheetId: this.adapter.config.spreadsheetId,
        range: `${this.escSheetName}!A2:ZZ`,
      })
    );
  }

  async upsert(args: { where: any; create: Partial<T>; update: Partial<T>; include?: any; select?: any; omit?: any }): Promise<T> {
    normalizeOmitFields(args.omit, this.modelName, this.fields, args.select);
    if (!hasNonEmptyWhere(args?.where)) {
      throw new Error('upsert requires a non-empty where filter');
    }
    const projections = {
      ...(args.include !== undefined ? { include: args.include } : {}),
      ...(args.select !== undefined ? { select: args.select } : {}),
      ...(args.omit !== undefined ? { omit: args.omit } : {}),
    };
    const existing = await this.findFirst({ where: args.where });
    if (existing) {
      return this.update({ where: args.where, data: args.update, ...projections });
    }
    return this.create({ data: args.create, ...projections });
  }

  async aggregate(args: any): Promise<any> {
    const rows = await this.findMany({ where: args?.where });
    const rawRows = rows as Record<string, any>[];

    const result: any = {};
    if (args?._count) {
      const countTargets = resolveCountFieldTargets(args._count);
      if (countTargets) {
        const countResult: Record<string, number> = { _all: rawRows.length };
        for (const f of countTargets) {
          if (f === '_all') continue;
          countResult[f] = computeGroupAggregates(rawRows, '_count', f);
        }
        result._count = countResult;
      } else {
        result._count = rawRows.length;
      }
    }
    for (const aggKey of ['_sum', '_avg', '_min', '_max'] as const) {
      if (args?.[aggKey]) {
        for (const f of normalizeAggregateFields(args[aggKey])) {
          result[`${aggKey}_${f}`] = computeGroupAggregates(rawRows, aggKey, f);
        }
      }
    }
    return result;
  }

  async groupBy(args: any): Promise<any[]> {
    const byCols: string[] = Array.isArray(args?.by)
      ? args.by.filter((b: unknown): b is string => typeof b === 'string' && b.length > 0)
      : typeof args?.by === 'string' && args.by.length > 0
        ? [args.by]
        : [];
    if (byCols.length === 0) throw new Error("groupBy requires 'by' fields");

    const rows = await this.findMany({ where: args?.where });
    const groups = new Map<string, { keys: Record<string, any>; rows: Record<string, any>[] }>();

    for (const row of rows) {
      const keyTuple = byCols.map(c => (row as any)[c] ?? null);
      const bucketKey = JSON.stringify(keyTuple);
      let entry = groups.get(bucketKey);
      if (!entry) {
        const keys: Record<string, any> = {};
        byCols.forEach((c, i) => { keys[c] = keyTuple[i]; });
        entry = { keys, rows: [] };
        groups.set(bucketKey, entry);
      }
      entry.rows.push(row as Record<string, any>);
    }

    const groupItems: Array<{ entry: any; rows: Record<string, any>[] }> = [];
    for (const group of groups.values()) {
      if (!matchHaving(group.rows, byCols, args?.having)) continue;
      const entry: any = { ...group.keys };
      const hasAggs = args?._count || args?._sum || args?._avg || args?._min || args?._max;
      if (!hasAggs) {
        entry._count = group.rows.length;
      } else {
        if (args?._count) {
          const countTargets = resolveCountFieldTargets(args._count);
          if (countTargets) {
            entry._count = { _all: group.rows.length };
            for (const f of countTargets) {
              if (f === '_all') continue;
              entry._count[f] = computeGroupAggregates(group.rows, '_count', f);
            }
          } else {
            entry._count = group.rows.length;
          }
        }
        for (const aggKey of ['_sum', '_avg', '_min', '_max'] as const) {
          if (args?.[aggKey]) {
            entry[aggKey] = {};
            for (const f of normalizeAggregateFields(args[aggKey])) {
              entry[aggKey][f] = computeGroupAggregates(group.rows, aggKey, f);
            }
          }
        }
      }
      groupItems.push({ entry, rows: group.rows });
    }

    if (args?.orderBy) {
      const bySet = new Set(byCols.map(c => c.toLowerCase()));
      const entries = Array.isArray(args.orderBy) ? args.orderBy : [args.orderBy];
      const sortClauses: Array<{ extract: (item: { entry: any; rows: Record<string, any>[] }) => any; spec: { dir: 'ASC' | 'DESC'; nulls?: 'FIRST' | 'LAST' } }> = [];

      for (const orderObj of entries) {
        if (!orderObj) continue;
        if (!isPlainObject(orderObj)) {
          throw new Error('groupBy orderBy entries must be plain objects');
        }
        for (const [key, rawSpec] of Object.entries(orderObj)) {
          if (rawSpec === undefined || rawSpec === null) continue;
          if (key === '_count') {
            if (typeof rawSpec === 'string' || (isPlainObject(rawSpec) && Object.prototype.hasOwnProperty.call(rawSpec, 'sort') && Object.keys(rawSpec).every(k => k === 'sort' || k === 'nulls'))) {
              sortClauses.push({ extract: item => item.rows.length, spec: normalizeSortSpec(rawSpec) });
            } else if (isPlainObject(rawSpec)) {
              const subEntries = Object.entries(rawSpec).filter(([, v]) => v !== undefined && v !== null);
              if (subEntries.length === 0) throw new Error('orderBy._count must contain at least one field');
              for (const [f, fSpec] of subEntries) {
                const spec = normalizeSortSpec(fSpec);
                sortClauses.push({
                  extract: item => (f === '_all' ? item.rows.length : computeGroupAggregates(item.rows, '_count', f)),
                  spec,
                });
              }
            } else {
              throw new Error('orderBy._count must be a sort direction, SortOrderInput, or a field map');
            }
          } else if (key === '_sum' || key === '_avg' || key === '_min' || key === '_max') {
            if (!isPlainObject(rawSpec)) {
              throw new Error(`orderBy.${key} must be an object mapping field names to sort directions`);
            }
            const subEntries = Object.entries(rawSpec).filter(([, v]) => v !== undefined && v !== null);
            if (subEntries.length === 0) throw new Error(`orderBy.${key} must contain at least one field`);
            for (const [f, fSpec] of subEntries) {
              if (f === '_all') throw new Error(`orderBy.${key} does not support '_all'`);
              const spec = normalizeSortSpec(fSpec);
              sortClauses.push({
                extract: item => computeGroupAggregates(item.rows, key, f),
                spec,
              });
            }
          } else if (key.startsWith('_')) {
            throw new Error(`Unknown orderBy aggregate key '${key}'`);
          } else {
            if (!bySet.has(key.toLowerCase())) {
              throw new Error(`Field '${key}' in orderBy must be included in groupBy 'by' fields or wrapped in an aggregate (_count, _sum, _avg, _min, _max)`);
            }
            const spec = normalizeSortSpec(rawSpec);
            sortClauses.push({ extract: item => item.entry[key], spec });
          }
        }
      }

      if (sortClauses.length > 0) {
        groupItems.sort((a, b) => {
          for (const { extract, spec } of sortClauses) {
            const aVal = extract(a);
            const bVal = extract(b);
            if (aVal == null && bVal == null) continue;
            if (spec.nulls === 'FIRST') {
              if (aVal == null) return -1;
              if (bVal == null) return 1;
            } else if (spec.nulls === 'LAST') {
              if (aVal == null) return 1;
              if (bVal == null) return -1;
            } else {
              const dirFactor = spec.dir === 'DESC' ? -1 : 1;
              if (aVal == null) return 1 * dirFactor;
              if (bVal == null) return -1 * dirFactor;
            }
            const dirFactor = spec.dir === 'DESC' ? -1 : 1;
            if (aVal < bVal) return -1 * dirFactor;
            if (aVal > bVal) return 1 * dirFactor;
          }
          return 0;
        });
      }
    }

    let results: any[] = groupItems.map(item => item.entry);

    const skip = typeof args?.skip === 'number' && args.skip >= 0 ? Math.floor(args.skip) : 0;
    if (args?.take !== undefined && args?.take !== null) {
      const take = Math.max(0, Math.floor(Number(args.take)));
      results = results.slice(skip, skip + take);
    } else if (skip > 0) {
      results = results.slice(skip);
    }

    return results;
  }

  async vectorSearch(args: {
    vector: number[];
    take?: number;
    where?: any;
    vectorField?: string;
    distanceMetric?: 'cosine' | 'euclidean' | 'dot';
    maxDistance?: number;
  }): Promise<(T & { distance: number })[]> {
    const maxDistance = normalizeMaxDistance(args.maxDistance);
    const take = args.take !== undefined && args.take !== null ? Math.max(0, Math.floor(Number(args.take))) : 10;
    if (take <= 0) return [];
    for (const item of args.vector) {
      if (!Number.isFinite(Number(item))) {
        throw new TypeError('Vector elements must be finite numbers');
      }
    }
    const rows = await this.findMany({ where: args.where });
    const vectorField = args.vectorField || 'embedding';
    const metric = args.distanceMetric || 'cosine';

    const scored: { row: any; dist: number }[] = [];
    for (const raw of rows) {
      const row = raw as any;
      const rawVec = row[vectorField];
      if (!rawVec) continue;
      let vec: number[] = [];
      try { vec = typeof rawVec === 'string' ? JSON.parse(rawVec) : rawVec; } catch { continue; }
      if (!Array.isArray(vec) || vec.length !== args.vector.length) continue;

      let dot = 0, m1 = 0, m2 = 0;
      for (let i = 0; i < args.vector.length; i++) {
        const av = args.vector[i] ?? 0;
        const bv = vec[i] ?? 0;
        dot += av * bv;
        m1 += av ** 2;
        m2 += bv ** 2;
      }
      const cosine = m1 && m2 ? dot / (Math.sqrt(m1) * Math.sqrt(m2)) : 0;
      const dist = metric === 'cosine' ? 1 - cosine
        : metric === 'dot' ? -dot
        : Math.sqrt(args.vector.reduce((s, v, i) => s + (v - (vec[i] ?? 0)) ** 2, 0));
      if (maxDistance !== undefined && dist > maxDistance) continue;
      scored.push({ row, dist });
    }

    scored.sort((a, b) => a.dist - b.dist);
    return scored.slice(0, take).map(s => ({ ...s.row, distance: s.dist }));
  }
}
