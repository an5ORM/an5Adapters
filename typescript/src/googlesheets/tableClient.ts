import { generateUUID } from '../base/uuid';
import { getFieldsForModel, resolveIdField } from '../base/metadata';
import type { An5SheetsAdapter } from './adapter';
import { buildOrderBy, coerceCell, computeGroupAggregates, esc, matchHaving, matchWhere, resolveSheetName, sortRows } from './helpers';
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
    if (existing.length > 0) return existing as string[];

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

  private projectRow(row: Record<string, any>, select?: Record<string, any>): T {
    const { __row, ...rest } = row;
    if (!select) return rest as T;
    const selectedKeys = Object.keys(select).filter(k => select[k] === true);
    if (selectedKeys.length === 0) return rest as T;
    const out: Record<string, any> = {};
    for (const k of selectedKeys) {
      out[k] = rest[k];
    }
    return out as T;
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

  async findMany(args?: { where?: any; orderBy?: any; skip?: number; take?: number; select?: any }): Promise<T[]> {
    const { headers, rows } = await this.readAllRows();
    if (headers.length === 0) return [];

    let filtered = rows.filter(r => matchWhere(r, args?.where));
    const orderSql = buildOrderBy(args?.orderBy);
    if (orderSql) filtered = sortRows(filtered, orderSql);

    const skip = args?.skip ?? 0;
    if (args?.take !== undefined) {
      filtered = filtered.slice(skip, skip + args.take);
    } else if (skip > 0) {
      filtered = filtered.slice(skip);
    }

    const select = args?.select;
    return filtered.map(r => this.projectRow(r, select));
  }

  async findFirst(args?: { where?: any; orderBy?: any; select?: any }): Promise<T | null> {
    const rows = await this.findMany({ ...args, take: 1 });
    return rows[0] ?? null;
  }

  async findUnique(args: { where: any; select?: any }): Promise<T | null> {
    return this.findFirst({ where: args.where, select: args.select });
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

  async create(args: { data: Partial<T>; select?: any }): Promise<T> {
    const data: Record<string, any> = { ...((args.data || {}) as Record<string, any>) };
    await this.assignIds([data]);

    const definedCols = Object.keys(data).filter(k => data[k] !== undefined);
    const headers = await this.getOrCreateHeaders(this.mergeHeaderColumns(definedCols));

    for (const h of headers) {
      if (data[h] === undefined) data[h] = null;
    }

    await this.adapter.appendRange(`${this.escSheetName}!A:A`, [
      this.rowToValues(data, headers),
    ]);

    return this.projectRow(data, args.select);
  }

  async createMany(args: { data: Partial<T>[]; skipDuplicates?: boolean }): Promise<{ count: number }> {
    if (args.data.length === 0) return { count: 0 };

    const prepared: Record<string, any>[] = args.data.map(item => ({ ...((item || {}) as Record<string, any>) }));
    await this.assignIds(prepared);

    const allKeys = new Set<string>();
    for (const row of prepared) {
      for (const k of Object.keys(row)) {
        if (row[k] !== undefined) allKeys.add(k);
      }
    }
    const headers = await this.getOrCreateHeaders(this.mergeHeaderColumns([...allKeys]));
    const batchValues = prepared.map(data => {
      for (const h of headers) { if (data[h] === undefined) data[h] = null; }
      return this.rowToValues(data, headers);
    });

    // Sheets has no unique constraints. An append failure must propagate;
    // retrying individual rows could duplicate a batch the service accepted.
    await this.adapter.appendRange(`${this.escSheetName}!A:A`, batchValues);
    return { count: batchValues.length };
  }

  async update(args: { where: any; data: Partial<T>; select?: any }): Promise<T> {
    const { headers, rows } = await this.readAllRows();
    const matching = rows.filter(r => matchWhere(r, args.where));
    if (matching.length === 0) throw new Error('No record found matching where clause');

    const target = matching[0];
    if (target === undefined) throw new Error('No record found matching where clause');
    const updated = { ...target, ...args.data as any, __row: target.__row };
    await this.adapter.writeRange(`${this.escSheetName}!A${target.__row}`, [
      this.rowToValues(updated, headers),
    ]);

    return this.projectRow(updated, args.select);
  }

  async updateMany(args: { where?: any; data: Partial<T> }): Promise<{ count: number }> {
    const { headers, rows } = await this.readAllRows();
    const matching = rows.filter(r => matchWhere(r, args.where));
    if (matching.length === 0) return { count: 0 };

    // Batch all writes into a single batchUpdate call
    const api = await this.adapter.getSheets();
    const spreadsheetId = this.adapter.config.spreadsheetId;
    const valueRanges = matching.map(target => {
      const updated = { ...target, ...args.data as any };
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
    return { count: matching.length };
  }

  async delete(args: { where: any; select?: any }): Promise<T> {
    const { rows } = await this.readAllRows();
    const matching = rows.filter(r => matchWhere(r, args.where));
    if (matching.length === 0) throw new Error('No record found matching where clause');

    const target = matching[0];
    if (target === undefined) throw new Error('No record found matching where clause');
    const meta = await this.adapter.getSheetMeta(this.sheetName);
    if (!meta) throw new Error(`Sheet "${this.sheetName}" not found`);
    await this.deleteRowByIndex(target.__row, meta.sheetId);

    return this.projectRow(target, args.select);
  }

  async deleteMany(args?: { where?: any }): Promise<{ count: number }> {
    const { rows } = await this.readAllRows();
    const matching = rows.filter(r => matchWhere(r, args?.where));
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
                endIndex: 999999,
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

  async upsert(args: { where: any; create: Partial<T>; update: Partial<T>; select?: any }): Promise<T> {
    const existing = await this.findFirst({ where: args.where });
    if (existing) {
      return this.update({ where: args.where, data: args.update, select: args.select });
    }
    return this.create({ data: args.create, select: args.select });
  }

  async aggregate(args: any): Promise<any> {
    const rows = await this.findMany({ where: args?.where });

    const result: any = {};
    if (args._count !== undefined) result._count = rows.length;
    if (args._sum) {
      for (const f of Object.keys(args._sum)) {
        const nums = rows.map((r: any) => Number(r[f])).filter(n => !isNaN(n));
        result[`_sum_${f}`] = nums.length > 0 ? nums.reduce((s, n) => s + n, 0) : null;
      }
    }
    if (args._avg) {
      for (const f of Object.keys(args._avg)) {
        const nums = rows.map((r: any) => Number(r[f])).filter(n => !isNaN(n));
        result[`_avg_${f}`] = nums.length > 0 ? nums.reduce((s, n) => s + n, 0) / nums.length : null;
      }
    }
    if (args._min) {
      for (const f of Object.keys(args._min)) {
        const nums = rows.map((r: any) => Number(r[f])).filter(n => !isNaN(n));
        result[`_min_${f}`] = nums.length > 0 ? Math.min(...nums) : null;
      }
    }
    if (args._max) {
      for (const f of Object.keys(args._max)) {
        const nums = rows.map((r: any) => Number(r[f])).filter(n => !isNaN(n));
        result[`_max_${f}`] = nums.length > 0 ? Math.max(...nums) : null;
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

    const selected = (map: any): string[] =>
      map && typeof map === 'object' ? Object.keys(map).filter(k => Boolean(map[k])) : [];

    let results: any[] = [];
    for (const group of groups.values()) {
      if (!matchHaving(group.rows, byCols, args?.having)) continue;
      const entry: any = { ...group.keys };
      const hasAggs = args?._count || args?._sum || args?._avg || args?._min || args?._max;
      if (!hasAggs) {
        entry._count = group.rows.length;
      } else {
        if (args?._count) {
          if (typeof args._count === 'object') {
            entry._count = { _all: group.rows.length };
            for (const f of selected(args._count)) {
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
            for (const f of selected(args[aggKey])) {
              entry[aggKey][f] = computeGroupAggregates(group.rows, aggKey, f);
            }
          }
        }
      }
      results.push(entry);
    }

    const orderSql = buildOrderBy(args?.orderBy);
    if (orderSql) results = sortRows(results, orderSql);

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
  }): Promise<(T & { distance: number })[]> {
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
      scored.push({ row, dist });
    }

    scored.sort((a, b) => a.dist - b.dist);
    return scored.slice(0, args.take ?? 10).map(s => ({ ...s.row, distance: s.dist }));
  }
}
