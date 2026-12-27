// Package an5adapters provides TableClient for dynamic map-based table queries.
package an5adapters

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"

	"an5adapters/base"
	"an5adapters/vector"
)

// TableClient provides table-scoped CRUD, aggregate, and vector search operations for dynamic map rows.
type TableClient struct {
	Adapter   *An5Adapter
	TableName string
}

// Table returns a TableClient for the specified table name.
func (a *An5Adapter) Table(tableName string) *TableClient {
	return &TableClient{
		Adapter:   a,
		TableName: tableName,
	}
}

// ViewClient provides read-only view operations.
type ViewClient struct {
	table *TableClient
}

// View returns a ViewClient for the specified view name.
func (a *An5Adapter) View(viewName string) *ViewClient {
	return &ViewClient{
		table: a.Table(viewName),
	}
}

func (v *ViewClient) FindMany(ctx context.Context, args *FindManyArgs) ([]map[string]interface{}, error) {
	return v.table.FindMany(ctx, args)
}

func (v *ViewClient) FindFirst(ctx context.Context, args *FindManyArgs) (map[string]interface{}, error) {
	return v.table.FindFirst(ctx, args)
}

func (v *ViewClient) FindUnique(ctx context.Context, args *FindManyArgs) (map[string]interface{}, error) {
	return v.table.FindUnique(ctx, args)
}

func (v *ViewClient) Count(ctx context.Context, args *CountArgs) (int64, error) {
	return v.table.Count(ctx, args)
}

func (v *ViewClient) Aggregate(ctx context.Context, args *AggregateArgs) (map[string]interface{}, error) {
	return v.table.Aggregate(ctx, args)
}

func (v *ViewClient) GroupBy(ctx context.Context, args *GroupByArgs) ([]map[string]interface{}, error) {
	return v.table.GroupBy(ctx, args)
}

func (v *ViewClient) VectorSearch(ctx context.Context, args *VectorSearchArgs) ([]map[string]interface{}, error) {
	return v.table.VectorSearch(ctx, args)
}

// ─── Args types (ORM-standard structured args, mirrors TypeScript AdapterTableClient) ──

// FindManyArgs configures a FindMany / FindFirst / FindUnique query.
type FindManyArgs struct {
	Where   interface{} // map[string]interface{} ORM-style where object
	OrderBy interface{} // map[string]interface{}, []interface{}, []map[string]interface{} or string
	Skip    int
	Take    int
	Select  interface{} // []string or map[string]bool
	Include interface{} // map[string]interface{} relation keys to eager-load
}

// CountArgs configures a Count query.
type CountArgs struct {
	Where interface{}
}

// DeleteManyArgs configures a DeleteMany query.
type DeleteManyArgs struct {
	Where interface{}
}

// CreateArgs configures a Create query.
type CreateArgs struct {
	Data    map[string]interface{}
	Include interface{}
	Select  interface{}
}

// CreateManyArgs configures a CreateMany query.
type CreateManyArgs struct {
	Data           []map[string]interface{}
	SkipDuplicates bool
}

// UpdateArgs configures an Update query.
type UpdateArgs struct {
	Where   interface{}
	Data    map[string]interface{} // supports {increment,decrement,multiply,divide,set} field ops
	Include interface{}
	Select  interface{}
}

// UpdateManyArgs configures an UpdateMany query.
type UpdateManyArgs struct {
	Where interface{}
	Data  map[string]interface{}
}

// DeleteArgs configures a Delete query.
type DeleteArgs struct {
	Where   interface{}
	Include interface{}
	Select  interface{}
}

// UpsertArgs configures an Upsert query.
type UpsertArgs struct {
	Where   interface{}
	Create  map[string]interface{}
	Update  map[string]interface{}
	Include interface{}
	Select  interface{}
}

// AggregateArgs configures an Aggregate query.
type AggregateArgs struct {
	Where interface{}
	Count interface{} // true, or object/list/array of fields to count
	Sum   interface{}
	Avg   interface{}
	Min   interface{}
	Max   interface{}
}

// GroupByArgs configures a GroupBy query.
type GroupByArgs struct {
	By      interface{} // string or []string
	Where   interface{}
	Having  interface{}
	OrderBy interface{}
	Skip    int
	Take    int
	Count   interface{} // bool, []string, or map[string]bool / map[string]interface{}
	Sum     interface{}
	Avg     interface{}
	Min     interface{}
	Max     interface{}
}

// VectorSearchArgs configures a VectorSearch query.
type VectorSearchArgs struct {
	Vector         []float64
	Text           string
	Take           int
	Where          interface{}
	VectorField    string
	DistanceMetric string
	Collection     string
	Namespace      string
	Alpha          *float64
	RrfK           *int
	Rerank         *bool
	IncludeText    bool
}

// IndexVectorsArgs configures an IndexVectors batch indexing run into the attached VectorStore.
type IndexVectorsArgs struct {
	VectorField string
	TextField   string
	Where       interface{}
	Take        int
	BatchSize   int
	Collection  string
	Namespace   string
}

func (t *TableClient) quotedTable() string {
	return base.QuoteTable(base.ResolveTable(t.TableName), t.Adapter.Dialect)
}

func (t *TableClient) nolock() string {
	if t.Adapter.Dialect == base.DialectMssql {
		return " WITH (NOLOCK)"
	}
	return ""
}

func (t *TableClient) placeholders(count int) string {
	phs := make([]string, count)
	offset := 0
	for i := 0; i < count; i++ {
		phs[i] = placeholder(t.Adapter.Dialect, i+offset+1)
	}
	return strings.Join(phs, ", ")
}

func (t *TableClient) buildWhereWithOffsetE(where interface{}, offset int) (string, []interface{}, error) {
	if where == nil {
		return "", nil, nil
	}
	m, ok := where.(map[string]interface{})
	if !ok {
		return "", nil, fmt.Errorf("where clause for '%s' must be a map[string]interface{}", t.TableName)
	}
	if m == nil {
		return "", nil, nil
	}
	return base.TryBuildWhereWithModel(m, t.TableName, t.Adapter.Dialect, func(n int) string {
		return placeholder(t.Adapter.Dialect, n+offset)
	})
}

func (t *TableClient) buildWhereE(where interface{}) (string, []interface{}, error) {
	return t.buildWhereWithOffsetE(where, 0)
}

func (t *TableClient) buildHavingWithOffsetE(having interface{}, byFields []string, offset int) (string, []interface{}, error) {
	if having == nil {
		return "", nil, nil
	}
	m, ok := having.(map[string]interface{})
	if !ok {
		return "", nil, fmt.Errorf("having clause for '%s' must be a map[string]interface{}", t.TableName)
	}
	if m == nil {
		return "", nil, nil
	}
	return base.TryBuildHavingWithModel(m, byFields, t.TableName, t.Adapter.Dialect, func(n int) string {
		return placeholder(t.Adapter.Dialect, n+offset)
	})
}

// buildWhere converts an ORM-style where object into SQL clause + bound args.
func (t *TableClient) buildWhere(where interface{}) (string, []interface{}) {
	clause, args, err := t.buildWhereE(where)
	if err != nil {
		return "", nil
	}
	return clause, args
}

func (t *TableClient) orderSql(orderBy interface{}) string {
	return base.BuildOrderBy(orderBy, t.Adapter.Dialect)
}

// selectedFields extracts scalar column names from a select object ([]string or map with truthy values).
func selectedFields(selectVal interface{}) (keys []string, hasRelationSelect bool) {
	switch v := selectVal.(type) {
	case nil:
		return nil, false
	case []string:
		return append([]string{}, v...), false
	case []interface{}:
		for _, item := range v {
			if s, ok := item.(string); ok {
				keys = append(keys, s)
			}
		}
		return keys, false
	case map[string]interface{}:
		for k, val := range v {
			if b, ok := val.(bool); ok && b {
				if k == "_count" || strings.Contains(k, "_") {
					hasRelationSelect = true
				}
				keys = append(keys, k)
			}
		}
		return keys, hasRelationSelect
	case map[string]bool:
		for k, val := range v {
			if val {
				if k == "_count" || strings.Contains(k, "_") {
					hasRelationSelect = true
				}
				keys = append(keys, k)
			}
		}
		return keys, hasRelationSelect
	}
	return nil, false
}

func collectIncludeKeys(include interface{}) []string {
	var keys []string
	switch v := include.(type) {
	case map[string]interface{}:
		for k, val := range v {
			if val == nil {
				continue
			}
			if b, ok := val.(bool); ok && !b {
				continue
			}
			keys = append(keys, k)
		}
	case map[string]bool:
		for k, b := range v {
			if b {
				keys = append(keys, k)
			}
		}
	}
	sort.Strings(keys)
	return keys
}

// projectFields keeps only selected fields on a row (mirrors TypeScript projectFields).
func projectFields(row map[string]interface{}, selectVal interface{}, extraKeys ...string) map[string]interface{} {
	if row == nil || selectVal == nil {
		return row
	}
	projected := map[string]interface{}{}
	truthy := func(k string, v interface{}) bool {
		switch b := v.(type) {
		case bool:
			return b
		case interface{}:
			return b != nil
		}
		return false
	}
	switch sel := selectVal.(type) {
	case []string:
		for _, k := range sel {
			if v, ok := row[k]; ok {
				projected[k] = v
			}
		}
	case []interface{}:
		for _, item := range sel {
			if k, ok := item.(string); ok {
				if v, had := row[k]; had {
					projected[k] = v
				}
			}
		}
	case map[string]interface{}:
		for k, v := range sel {
			if truthy(k, v) {
				projected[k] = row[k]
			}
		}
	case map[string]bool:
		for k, v := range sel {
			if v {
				projected[k] = row[k]
			}
		}
	default:
		return row
	}
	for _, extra := range extraKeys {
		if v, ok := row[extra]; ok {
			if _, exists := projected[extra]; !exists {
				projected[extra] = v
			}
		}
	}
	if rcount, ok := row["_count"]; ok {
		projected["_count"] = rcount
	}
	return projected
}

// vectorFields returns the `VECTOR(n)` columns of this model, from the generated
// metadata.
func (t *TableClient) vectorFields() map[string]bool {
	fields, _ := base.GetFieldsForModel(t.TableName).(map[string]interface{})
	names := map[string]bool{}
	for name, def := range fields {
		if base.IsVectorField(def) {
			names[name] = true
		}
	}
	return names
}

// encodeVectorFields encodes every `VECTOR(n)` value on its way into SQLite.
//
// The column holds a float32 BLOB, which is a third of the size of the JSON text
// it replaces and is what the in-database distance functions read. Values that
// already arrived as text or bytes are left alone, so rows written by an older
// version stay readable.
func (t *TableClient) encodeVectorFields(data map[string]interface{}) map[string]interface{} {
	if t.Adapter == nil || t.Adapter.Dialect != base.DialectSqlite {
		return data
	}
	names := t.vectorFields()
	if len(names) == 0 {
		return data
	}
	out := make(map[string]interface{}, len(data))
	for key, value := range data {
		out[key] = value
		if names[key] && base.NeedsVectorEncoding(value) {
			if decoded := base.DecodeVector(value); decoded != nil {
				out[key] = base.EncodeVector(decoded)
			}
		}
	}
	return out
}

// decodeVectorRows decodes `VECTOR(n)` columns back into float64 slices after a read.
func (t *TableClient) decodeVectorRows(rows []map[string]interface{}) []map[string]interface{} {
	if t.Adapter == nil || t.Adapter.Dialect != base.DialectSqlite || len(rows) == 0 {
		return rows
	}
	names := t.vectorFields()
	if len(names) == 0 {
		return rows
	}
	for _, row := range rows {
		for key, value := range row {
			if !names[key] {
				continue
			}
			if decoded := base.DecodeVector(value); decoded != nil {
				row[key] = decoded
			}
		}
	}
	return rows
}

// FindMany fetches rows matching structured ORM args (where/orderBy/skip/take/select/include).
func (t *TableClient) FindMany(ctx context.Context, args *FindManyArgs) ([]map[string]interface{}, error) {
	if args == nil {
		args = &FindManyArgs{}
	}
	whereCond, queryArgs, err := t.buildWhereE(args.Where)
	if err != nil {
		return nil, err
	}
	order := t.orderSql(args.OrderBy)
	take := args.Take
	skip := args.Skip
	hasSkip := skip != 0

	cols := "*"
	hasInclude := len(collectIncludeKeys(args.Include)) > 0
	if keys, hasRel := selectedFields(args.Select); len(keys) > 0 && !hasRel && !hasInclude {
		quoted := make([]string, len(keys))
		for i, k := range keys {
			quoted[i] = base.QuoteIdentifier(k, t.Adapter.Dialect)
		}
		cols = strings.Join(quoted, ", ")
	}

	var query string
	switch {
	case take > 0 && !hasSkip:
		if t.Adapter.Dialect == base.DialectPostgres || t.Adapter.Dialect == base.DialectSqlite || t.Adapter.Dialect == base.DialectMysql {
			query = fmt.Sprintf("SELECT %s FROM %s", cols, t.quotedTable())
			if whereCond != "" {
				query += " WHERE " + whereCond
			}
			if order != "" {
				query += " " + order
			}
			query += fmt.Sprintf(" LIMIT %d", take)
		} else {
			query = fmt.Sprintf("SELECT TOP (%d) %s FROM %s%s", take, cols, t.quotedTable(), t.nolock())
			if whereCond != "" {
				query += " WHERE " + whereCond
			}
			if order != "" {
				query += " " + order
			}
		}
	case hasSkip:
		if t.Adapter.Dialect == base.DialectPostgres || t.Adapter.Dialect == base.DialectSqlite || t.Adapter.Dialect == base.DialectMysql {
			query = fmt.Sprintf("SELECT %s FROM %s", cols, t.quotedTable())
			if whereCond != "" {
				query += " WHERE " + whereCond
			}
			if order != "" {
				query += " " + order
			}
			if take > 0 {
				query += fmt.Sprintf(" LIMIT %d", take)
			} else if t.Adapter.Dialect == base.DialectSqlite {
				query += " LIMIT -1"
			} else if t.Adapter.Dialect == base.DialectMysql {
				query += " LIMIT 18446744073709551615"
			} else {
				query += " LIMIT ALL"
			}
			query += fmt.Sprintf(" OFFSET %d", skip)
		} else {
			query = fmt.Sprintf("SELECT %s FROM %s%s", cols, t.quotedTable(), t.nolock())
			if whereCond != "" {
				query += " WHERE " + whereCond
			}
			if order != "" {
				query += " " + order
			} else {
				query += " ORDER BY (SELECT NULL)"
			}
			query += fmt.Sprintf(" OFFSET %d ROWS", skip)
			if take > 0 {
				query += fmt.Sprintf(" FETCH NEXT %d ROWS ONLY", take)
			}
		}
	default:
		query = fmt.Sprintf("SELECT %s FROM %s%s", cols, t.quotedTable(), t.nolock())
		if whereCond != "" {
			query += " WHERE " + whereCond
		}
		if order != "" {
			query += " " + order
		}
	}

	rows, err := t.Adapter.QueryRaw(ctx, query, queryArgs...)
	if err != nil {
		return nil, err
	}

	if args.Include != nil {
		if err := resolveIncludes(ctx, t.TableName, rows, args.Include, t.Adapter); err != nil {
			return nil, err
		}
	}
	if args.Select != nil {
		if _, hasRel := selectedFields(args.Select); hasRel {
			if err := resolveIncludes(ctx, t.TableName, rows, args.Select, t.Adapter); err != nil {
				return nil, err
			}
		}
		extraKeys := collectIncludeKeys(args.Include)
		for i := range rows {
			rows[i] = projectFields(rows[i], args.Select, extraKeys...)
		}
	}
	return t.decodeVectorRows(rows), nil
}

// FindFirst fetches the first row matching structured ORM args.
func (t *TableClient) FindFirst(ctx context.Context, args *FindManyArgs) (map[string]interface{}, error) {
	if args == nil {
		args = &FindManyArgs{}
	}
	copied := *args
	copied.Take = 1
	rows, err := t.FindMany(ctx, &copied)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return rows[0], nil
}

// FindUnique fetches a single row by its unique where criteria.
func (t *TableClient) FindUnique(ctx context.Context, args *FindManyArgs) (map[string]interface{}, error) {
	return t.FindFirst(ctx, args)
}

// Count returns total row count matching structured where args.
func (t *TableClient) Count(ctx context.Context, args *CountArgs) (int64, error) {
	var whereCond string
	var queryArgs []interface{}
	if args != nil {
		var err error
		whereCond, queryArgs, err = t.buildWhereE(args.Where)
		if err != nil {
			return 0, err
		}
	}
	query := fmt.Sprintf("SELECT COUNT(*) AS cnt FROM %s%s", t.quotedTable(), t.nolock())
	if whereCond != "" {
		query += " WHERE " + whereCond
	}
	rows, err := t.Adapter.QueryRaw(ctx, query, queryArgs...)
	if err != nil || len(rows) == 0 {
		return 0, err
	}
	if cnt, ok := rows[0]["cnt"].(int64); ok {
		return cnt, nil
	}
	return int64(numberOrZero(rows[0]["cnt"])), nil
}

// generateUUID returns a random UUID v4 string.
func generateUUID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	h := hex.EncodeToString(b)
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:32]
}

// splitRelationWrites separates relation-write objects from scalar data using model metadata.
func splitRelationWrites(modelName string, data map[string]interface{}) (scalars map[string]interface{}, rels map[string]interface{}) {
	scalars = map[string]interface{}{}
	rels = map[string]interface{}{}
	relations := base.GetRelationsForModel(modelName)
	for k, v := range data {
		if _, isRel := relations[k]; isRel {
			rels[k] = v
		} else {
			scalars[k] = v
		}
	}
	return scalars, rels
}

func isStringIdType(rawType string) bool {
	normalized := strings.ToLower(strings.TrimSpace(rawType))
	normalized = strings.TrimPrefix(normalized, "*")
	normalized = strings.TrimSuffix(normalized, "?")
	if idx := strings.IndexByte(normalized, '('); idx >= 0 {
		normalized = normalized[:idx]
	}
	normalized = strings.TrimSpace(normalized)
	switch normalized {
	case "string", "uuid", "uniqueidentifier", "nvarchar", "varchar", "char", "nchar", "text", "ntext":
		return true
	default:
		return false
	}
}

func isDuplicateKeyError(err error, dialect base.Dialect) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	switch dialect {
	case base.DialectPostgres:
		return strings.Contains(msg, "23505") || strings.Contains(msg, "duplicate key value violates unique constraint")
	case base.DialectMysql:
		return strings.Contains(msg, "error 1062") || strings.Contains(msg, "duplicate entry")
	case base.DialectSqlite:
		return strings.Contains(msg, "unique constraint failed") ||
			strings.Contains(msg, "sqlite_constraint_unique") ||
			strings.Contains(msg, "sqlite_constraint_primarykey") ||
			strings.Contains(msg, "constraint failed: unique")
	case base.DialectMssql:
		return strings.Contains(msg, "2601") ||
			strings.Contains(msg, "2627") ||
			strings.Contains(msg, "cannot insert duplicate key") ||
			strings.Contains(msg, "violation of primary key constraint") ||
			strings.Contains(msg, "violation of unique key constraint")
	default:
		return false
	}
}

// Create inserts one map row and returns the created record.
func (t *TableClient) Create(ctx context.Context, args *CreateArgs) (map[string]interface{}, error) {
	if args == nil {
		return nil, fmt.Errorf("create requires CreateArgs")
	}

	rawData := make(map[string]interface{}, len(args.Data))
	for k, v := range args.Data {
		rawData[k] = v
	}

	idFieldName, idRawType := base.ResolveIdField(t.TableName)
	if idFieldName != "" && isStringIdType(idRawType) {
		if val, present := rawData[idFieldName]; !present || val == nil || val == "" {
			rawData[idFieldName] = generateUUID()
		}
	}
	hasExplicitOrGeneratedId := idFieldName != "" && rawData[idFieldName] != nil

	data, relationWrites := splitRelationWrites(t.TableName, rawData)
	data = t.encodeVectorFields(data)

	scalarKeys := make([]string, 0, len(data))
	for k, v := range data {
		if k == idFieldName && v == nil {
			continue
		}
		scalarKeys = append(scalarKeys, k)
	}
	sort.Strings(scalarKeys)

	var cols []string
	var vals []string
	var values []interface{}
	for _, col := range scalarKeys {
		cols = append(cols, base.QuoteIdentifier(col, t.Adapter.Dialect))
		vals = append(vals, placeholder(t.Adapter.Dialect, len(values)+1))
		values = append(values, data[col])
	}

	var baseInsertSql string
	if len(cols) > 0 {
		baseInsertSql = fmt.Sprintf("INSERT INTO %s (%s) VALUES (%s)",
			t.quotedTable(), strings.Join(cols, ", "), strings.Join(vals, ", "))
	} else if t.Adapter.Dialect == base.DialectMysql {
		baseInsertSql = fmt.Sprintf("INSERT INTO %s () VALUES ()", t.quotedTable())
	} else {
		baseInsertSql = fmt.Sprintf("INSERT INTO %s DEFAULT VALUES", t.quotedTable())
	}

	var created map[string]interface{}
	var err error
	if hasExplicitOrGeneratedId {
		if _, err = t.Adapter.ExecuteRaw(ctx, baseInsertSql, values...); err != nil {
			return nil, err
		}
		created, err = t.FindFirst(ctx, &FindManyArgs{
			Where: map[string]interface{}{idFieldName: rawData[idFieldName]},
		})
		if err != nil {
			return nil, err
		}
	} else {
		switch t.Adapter.Dialect {
		case base.DialectPostgres, base.DialectSqlite:
			rows, qErr := t.Adapter.QueryRaw(ctx, baseInsertSql+" RETURNING *", values...)
			if qErr != nil {
				return nil, qErr
			}
			if len(rows) > 0 && rows[0] != nil {
				created = t.decodeVectorRows(rows[:1])[0]
			}
		case base.DialectMssql:
			mssqlInsert := fmt.Sprintf("INSERT INTO %s (%s) OUTPUT INSERTED.* VALUES (%s)",
				t.quotedTable(), strings.Join(cols, ", "), strings.Join(vals, ", "))
			if len(cols) == 0 {
				mssqlInsert = fmt.Sprintf("INSERT INTO %s OUTPUT INSERTED.* DEFAULT VALUES", t.quotedTable())
			}
			rows, qErr := t.Adapter.QueryRaw(ctx, mssqlInsert, values...)
			if qErr != nil {
				if !strings.Contains(strings.ToLower(qErr.Error()), "output clause without an into clause") {
					return nil, qErr
				}
				if _, execErr := t.Adapter.ExecuteRaw(ctx, baseInsertSql, values...); execErr != nil {
					return nil, execErr
				}
			} else if len(rows) > 0 && rows[0] != nil {
				created = rows[0]
			}
		case base.DialectMysql:
			if t.Adapter.DB == nil {
				return nil, fmt.Errorf("database connection is nil")
			}
			res, execErr := t.Adapter.DB.ExecContext(ctx, baseInsertSql, values...)
			if execErr != nil {
				return nil, execErr
			}
			if lastID, idErr := res.LastInsertId(); idErr == nil && lastID != 0 && idFieldName != "" {
				created, err = t.FindFirst(ctx, &FindManyArgs{
					Where: map[string]interface{}{idFieldName: lastID},
				})
				if err != nil {
					return nil, err
				}
			}
		default:
			if _, execErr := t.Adapter.ExecuteRaw(ctx, baseInsertSql, values...); execErr != nil {
				return nil, execErr
			}
		}

		if created == nil {
			fallbackWhere := map[string]interface{}{}
			for _, col := range scalarKeys {
				val := data[col]
				if _, isBytes := val.([]byte); isBytes {
					continue
				}
				fallbackWhere[col] = val
			}
			var whereArg interface{}
			if len(fallbackWhere) > 0 {
				whereArg = fallbackWhere
			}
			var orderBy interface{}
			if idFieldName != "" {
				orderBy = map[string]interface{}{idFieldName: "desc"}
			}
			created, err = t.FindFirst(ctx, &FindManyArgs{
				Where:   whereArg,
				OrderBy: orderBy,
			})
			if err != nil {
				return nil, err
			}
		}
	}

	if created == nil {
		created = data
	}

	for relKey, relWrite := range relationWrites {
		relations := base.GetRelationsForModel(t.TableName)
		relation, ok := relations[relKey]
		if !ok {
			continue
		}
		rw, ok := relWrite.(map[string]interface{})
		if !ok {
			continue
		}
		if createVal, has := rw["create"]; has {
			childClient := t.Adapter.Table(relation.ModelName)
			items := normalizeItemList(createVal)
			for _, item := range items {
				if m, ok := item.(map[string]interface{}); ok && m != nil {
					merged := map[string]interface{}{}
					for k, v := range m {
						merged[k] = v
					}
					if local, ok := created[relation.LocalKey]; ok {
						merged[relation.ForeignKey] = local
					}
					if _, err := childClient.Create(ctx, &CreateArgs{Data: merged}); err != nil {
						return nil, err
					}
				}
			}
		}
	}

	if args.Include != nil {
		if err := resolveIncludes(ctx, t.TableName, []map[string]interface{}{created}, args.Include, t.Adapter); err != nil {
			return nil, err
		}
	}
	if args.Select != nil {
		if _, hasRel := selectedFields(args.Select); hasRel {
			if err := resolveIncludes(ctx, t.TableName, []map[string]interface{}{created}, args.Select, t.Adapter); err != nil {
				return nil, err
			}
		}
		return projectFields(created, args.Select, collectIncludeKeys(args.Include)...), nil
	}
	return created, nil
}

// normalizeItemList accepts a single map or []interface{} and returns a flat []interface{}.
func normalizeItemList(value interface{}) []interface{} {
	switch v := value.(type) {
	case []interface{}:
		return v
	case []map[string]interface{}:
		out := make([]interface{}, len(v))
		for i, m := range v {
			out[i] = m
		}
		return out
	case map[string]interface{}:
		return []interface{}{v}
	}
	return nil
}

// CreateMany inserts rows one by one and optionally skips duplicate-key errors.
func (t *TableClient) CreateMany(ctx context.Context, args *CreateManyArgs) (map[string]interface{}, error) {
	if args == nil {
		args = &CreateManyArgs{}
	}
	var count int64
	for _, row := range args.Data {
		_, err := t.Create(ctx, &CreateArgs{Data: row})
		if err != nil {
			if args.SkipDuplicates && isDuplicateKeyError(err, t.Adapter.Dialect) {
				continue
			}
			return map[string]interface{}{"count": count}, err
		}
		count++
	}
	return map[string]interface{}{"count": count}, nil
}

// appendUpdateSet handles set expressions including {increment,decrement,multiply,divide,set} field ops.
func appendUpdateSet(setParts *[]string, values *[]interface{}, col string, val interface{}, dialect base.Dialect) {
	quoted := base.QuoteIdentifier(col, dialect)
	if m, ok := val.(map[string]interface{}); ok {
		for _, op := range []string{"increment", "decrement", "multiply", "divide", "set"} {
			if opval, has := m[op]; has {
				*values = append(*values, opval)
				p := placeholder(dialect, len(*values))
				switch op {
				case "increment":
					*setParts = append(*setParts, fmt.Sprintf("%s = %s + %s", quoted, quoted, p))
				case "decrement":
					*setParts = append(*setParts, fmt.Sprintf("%s = %s - %s", quoted, quoted, p))
				case "multiply":
					*setParts = append(*setParts, fmt.Sprintf("%s = %s * %s", quoted, quoted, p))
				case "divide":
					*setParts = append(*setParts, fmt.Sprintf("%s = %s / %s", quoted, quoted, p))
				case "set":
					*setParts = append(*setParts, fmt.Sprintf("%s = %s", quoted, p))
				}
				return
			}
		}
	}
	*values = append(*values, val)
	*setParts = append(*setParts, fmt.Sprintf("%s = %s", quoted, placeholder(dialect, len(*values))))
}

// Update updates rows matching where criteria and returns the first updated record.
func (t *TableClient) Update(ctx context.Context, args *UpdateArgs) (map[string]interface{}, error) {
	if args == nil {
		return nil, fmt.Errorf("update requires args")
	}
	data, relationWrites := splitRelationWrites(t.TableName, args.Data)
	data = t.encodeVectorFields(data)

	setParts := []string{}
	setValues := []interface{}{}
	for col, val := range data {
		appendUpdateSet(&setParts, &setValues, col, val, t.Adapter.Dialect)
	}
	whereCond, whereArgs, err := t.buildWhereWithOffsetE(args.Where, len(setValues))
	if err != nil {
		return nil, err
	}

	if len(setParts) > 0 {
		query := fmt.Sprintf("UPDATE %s SET %s", t.quotedTable(), strings.Join(setParts, ", "))
		if whereCond != "" {
			query += " WHERE " + whereCond
		}
		allValues := append(setValues, whereArgs...)
		if _, err := t.Adapter.ExecuteRaw(ctx, query, allValues...); err != nil {
			return nil, err
		}
	}

	updated, err := t.FindFirst(ctx, &FindManyArgs{Where: args.Where})
	if err != nil || updated == nil {
		return nil, err
	}

	for relKey, relWrite := range relationWrites {
		relations := base.GetRelationsForModel(t.TableName)
		relation, ok := relations[relKey]
		if !ok {
			continue
		}
		rw, ok := relWrite.(map[string]interface{})
		if !ok {
			continue
		}
		childClient := t.Adapter.Table(relation.ModelName)
		if createVal, has := rw["create"]; has {
			for _, item := range normalizeItemList(createVal) {
				if m, ok := item.(map[string]interface{}); ok && m != nil {
					merged := map[string]interface{}{}
					for k, v := range m {
						merged[k] = v
					}
					if local, ok := updated[relation.LocalKey]; ok {
						merged[relation.ForeignKey] = local
					}
					if _, err := childClient.Create(ctx, &CreateArgs{Data: merged}); err != nil {
						return nil, err
					}
				}
			}
		}
		if updateVal, has := rw["update"]; has {
			if m, ok := updateVal.(map[string]interface{}); ok && m != nil {
				if _, err := childClient.Update(ctx, &UpdateArgs{Where: m["where"], Data: m["data"].(map[string]interface{})}); err != nil {
					return nil, err
				}
			}
		}
		if disconnectVal, has := rw["disconnect"]; has {
			if m, ok := disconnectVal.(map[string]interface{}); ok && m != nil {
				if _, err := childClient.UpdateMany(ctx, &UpdateManyArgs{Where: m, Data: map[string]interface{}{relation.ForeignKey: nil}}); err != nil {
					return nil, err
				}
			}
		}
	}

	if args.Include != nil {
		if err := resolveIncludes(ctx, t.TableName, []map[string]interface{}{updated}, args.Include, t.Adapter); err != nil {
			return nil, err
		}
	}
	if args.Select != nil {
		if _, hasRel := selectedFields(args.Select); hasRel {
			if err := resolveIncludes(ctx, t.TableName, []map[string]interface{}{updated}, args.Select, t.Adapter); err != nil {
				return nil, err
			}
		}
		return projectFields(updated, args.Select, collectIncludeKeys(args.Include)...), nil
	}
	return updated, nil
}

// UpdateMany updates rows matching where criteria and returns affected count.
func (t *TableClient) UpdateMany(ctx context.Context, args *UpdateManyArgs) (map[string]interface{}, error) {
	if args == nil || len(args.Data) == 0 {
		return map[string]interface{}{"count": 0}, nil
	}
	data := t.encodeVectorFields(args.Data)
	setParts := []string{}
	setValues := []interface{}{}
	for col, val := range data {
		appendUpdateSet(&setParts, &setValues, col, val, t.Adapter.Dialect)
	}
	whereCond, whereArgs, err := t.buildWhereWithOffsetE(args.Where, len(setValues))
	if err != nil {
		return nil, err
	}
	if len(setParts) == 0 {
		return map[string]interface{}{"count": 0}, nil
	}
	query := fmt.Sprintf("UPDATE %s SET %s", t.quotedTable(), strings.Join(setParts, ", "))
	if whereCond != "" {
		query += " WHERE " + whereCond
	}
	allValues := append(setValues, whereArgs...)
	affected, err := t.Adapter.ExecuteRaw(ctx, query, allValues...)
	if err != nil {
		return nil, err
	}
	return map[string]interface{}{"count": affected}, nil
}

// DeleteMany deletes rows matching where criteria and returns affected count.
func (t *TableClient) DeleteMany(ctx context.Context, args *DeleteManyArgs) (map[string]interface{}, error) {
	if args == nil {
		args = &DeleteManyArgs{}
	}
	whereCond, queryArgs, err := t.buildWhereE(args.Where)
	if err != nil {
		return nil, err
	}
	query := fmt.Sprintf("DELETE FROM %s", t.quotedTable())
	if whereCond != "" {
		query += " WHERE " + whereCond
	}
	affected, err := t.Adapter.ExecuteRaw(ctx, query, queryArgs...)
	if err != nil {
		return nil, err
	}
	return map[string]interface{}{"count": affected}, nil
}

// Delete deletes one record matching where criteria and returns the deleted record.
func (t *TableClient) Delete(ctx context.Context, args *DeleteArgs) (map[string]interface{}, error) {
	if args == nil {
		return nil, fmt.Errorf("delete requires where")
	}
	whereCond, queryArgs, err := t.buildWhereE(args.Where)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(whereCond) == "" {
		return nil, fmt.Errorf("delete requires a non-empty where filter")
	}
	existing, err := t.FindFirst(ctx, &FindManyArgs{
		Where:   args.Where,
		Include: args.Include,
		Select:  args.Select,
	})
	if err != nil {
		return nil, err
	}
	query := fmt.Sprintf("DELETE FROM %s WHERE %s", t.quotedTable(), whereCond)
	affected, err := t.Adapter.ExecuteRaw(ctx, query, queryArgs...)
	if err != nil {
		return nil, err
	}
	boolish := affected > 0
	if !boolish {
		return nil, nil
	}
	return existing, nil
}

// Upsert creates a record if none matches where, otherwise updates it.
func (t *TableClient) Upsert(ctx context.Context, args *UpsertArgs) (map[string]interface{}, error) {
	if args == nil {
		return nil, fmt.Errorf("upsert requires args")
	}
	existing, err := t.FindFirst(ctx, &FindManyArgs{Where: args.Where})
	if err != nil {
		return nil, err
	}
	if existing != nil {
		return t.Update(ctx, &UpdateArgs{
			Where:   args.Where,
			Data:    args.Update,
			Include: args.Include,
			Select:  args.Select,
		})
	}
	return t.Create(ctx, &CreateArgs{
		Data:    args.Create,
		Include: args.Include,
		Select:  args.Select,
	})
}

// AggregateOptions defines aggregation expressions keyed by output alias.
// Deprecated: use AggregateArgs with _count/_sum/_avg/_min/_max keys.
type AggregateOptions map[string]string

func buildAggregateSelectParts(countVal, sumVal, avgVal, minVal, maxVal interface{}, alwaysIncludeAllCount bool, allCountAlias string, dialect base.Dialect) []string {
	var aggs []string
	if countVal != nil || alwaysIncludeAllCount {
		aggs = append(aggs, "COUNT(*) AS "+allCountAlias)
		for _, f := range selectedAggregateFields(countVal) {
			if f != "_all" {
				aggs = append(aggs, fmt.Sprintf("COUNT(%s) AS cnt_%s", base.QuoteIdentifier(f, dialect), sanitizeParamName(f)))
			}
		}
	}
	for _, aggTuple := range []struct {
		kind  string
		value interface{}
	}{
		{"SUM", sumVal},
		{"AVG", avgVal},
		{"MIN", minVal},
		{"MAX", maxVal},
	} {
		for _, f := range selectedAggregateFields(aggTuple.value) {
			aggs = append(aggs, fmt.Sprintf("%s(%s) AS %s_%s", aggTuple.kind, base.QuoteIdentifier(f, dialect), strings.ToLower(aggTuple.kind), sanitizeParamName(f)))
		}
	}
	return aggs
}

func scalarAggregateValue(v interface{}) interface{} {
	if v == nil {
		return nil
	}
	switch x := v.(type) {
	case int64:
		return float64(x)
	case int:
		return float64(x)
	case float64:
		return x
	case []byte:
		var f float64
		if _, err := fmt.Sscanf(string(x), "%f", &f); err == nil {
			return f
		}
		return string(x)
	case string:
		var f float64
		if _, err := fmt.Sscanf(x, "%f", &f); err == nil {
			return f
		}
		return x
	default:
		return v
	}
}

func shapeAggregateSections(dst, row map[string]interface{}, countVal, sumVal, avgVal, minVal, maxVal interface{}, stripAliases bool) {
	if stripAliases {
		for k, v := range row {
			dst[k] = v
		}
	}
	if countVal != nil {
		countFields := selectedAggregateFields(countVal)
		allCount := numberOrZero(row["cnt_all"], row["_count"])
		if len(countFields) > 0 {
			cmap := map[string]interface{}{"_all": allCount}
			for _, f := range countFields {
				if f == "_all" {
					continue
				}
				key := "cnt_" + sanitizeParamName(f)
				if stripAliases {
					delete(dst, key)
				}
				if v, ok := row[key]; ok && v != nil {
					cmap[f] = numberOrZero(v)
				} else {
					cmap[f] = allCount
				}
			}
			dst["_count"] = cmap
		} else {
			if !stripAliases {
				dst["_count"] = map[string]interface{}{"_all": allCount}
			} else {
				dst["_count"] = allCount
			}
		}
		if stripAliases {
			delete(dst, "cnt_all")
		}
	}
	for _, aggTuple := range []struct {
		kind  string
		value interface{}
	}{
		{"sum", sumVal},
		{"avg", avgVal},
		{"min", minVal},
		{"max", maxVal},
	} {
		fields := selectedAggregateFields(aggTuple.value)
		if len(fields) == 0 {
			continue
		}
		sub := map[string]interface{}{}
		for _, f := range fields {
			key := aggTuple.kind + "_" + sanitizeParamName(f)
			if stripAliases {
				delete(dst, key)
			}
			v := row[key]
			if aggTuple.kind == "sum" || aggTuple.kind == "avg" {
				sub[f] = numberOrNil(v)
			} else {
				sub[f] = scalarAggregateValue(v)
			}
		}
		dst["_"+aggTuple.kind] = sub
	}
}

// Aggregate executes aggregation queries (SUM, AVG, MIN, MAX, COUNT) and returns a single row result.
func (t *TableClient) Aggregate(ctx context.Context, args *AggregateArgs) (map[string]interface{}, error) {
	if args == nil {
		args = &AggregateArgs{}
	}
	whereCond, queryArgs, err := t.buildWhereE(args.Where)
	if err != nil {
		return nil, err
	}
	aggs := buildAggregateSelectParts(args.Count, args.Sum, args.Avg, args.Min, args.Max, false, "cnt_all", t.Adapter.Dialect)
	if len(aggs) == 0 {
		return nil, fmt.Errorf("aggregate requires at least one aggregator field")
	}

	query := fmt.Sprintf("SELECT %s FROM %s%s", strings.Join(aggs, ", "), t.quotedTable(), t.nolock())
	if whereCond != "" {
		query += " WHERE " + whereCond
	}
	rows, err := t.Adapter.QueryRaw(ctx, query, queryArgs...)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return map[string]interface{}{}, nil
	}
	result := map[string]interface{}{}
	shapeAggregateSections(result, rows[0], args.Count, args.Sum, args.Avg, args.Min, args.Max, false)
	return result, nil
}

// GroupBy executes a GROUP BY query and returns grouped result rows.
func (t *TableClient) GroupBy(ctx context.Context, args *GroupByArgs) ([]map[string]interface{}, error) {
	if args == nil {
		args = &GroupByArgs{}
	}
	byFields := normalizeByFields(args.By)
	if len(byFields) == 0 {
		return nil, fmt.Errorf("groupBy requires at least one group field")
	}
	whereCond, queryArgs, err := t.buildWhereE(args.Where)
	if err != nil {
		return nil, err
	}
	havingCond, havingArgs, err := t.buildHavingWithOffsetE(args.Having, byFields, len(queryArgs))
	if err != nil {
		return nil, err
	}
	queryArgs = append(queryArgs, havingArgs...)

	quotedGroups := make([]string, len(byFields))
	for i, f := range byFields {
		quotedGroups[i] = base.QuoteIdentifier(f, t.Adapter.Dialect)
	}

	aggs := buildAggregateSelectParts(args.Count, args.Sum, args.Avg, args.Min, args.Max, true, "_count", t.Adapter.Dialect)

	query := fmt.Sprintf("SELECT %s, %s FROM %s",
		strings.Join(quotedGroups, ", "), strings.Join(aggs, ", "), t.quotedTable())
	if whereCond != "" {
		query += " WHERE " + whereCond
	}
	query += " GROUP BY " + strings.Join(quotedGroups, ", ")
	if havingCond != "" {
		query += " HAVING " + havingCond
	}

	order := t.orderSql(args.OrderBy)
	hasSkip := args.Skip > 0
	hasTake := args.Take > 0
	if order != "" {
		query += " " + order
	} else if hasSkip || hasTake {
		query += " ORDER BY " + strings.Join(quotedGroups, ", ")
	}
	if hasSkip || hasTake {
		skip := args.Skip
		if skip < 0 {
			skip = 0
		}
		take := args.Take
		if t.Adapter.Dialect == base.DialectPostgres || t.Adapter.Dialect == base.DialectSqlite || t.Adapter.Dialect == base.DialectMysql {
			if hasTake {
				query += fmt.Sprintf(" LIMIT %d", take)
			} else if t.Adapter.Dialect == base.DialectSqlite {
				query += " LIMIT -1"
			} else if t.Adapter.Dialect == base.DialectMysql {
				query += " LIMIT 18446744073709551615"
			} else {
				query += " LIMIT ALL"
			}
			query += fmt.Sprintf(" OFFSET %d", skip)
		} else {
			query += fmt.Sprintf(" OFFSET %d ROWS", skip)
			if hasTake {
				query += fmt.Sprintf(" FETCH NEXT %d ROWS ONLY", take)
			}
		}
	}

	rows, err := t.Adapter.QueryRaw(ctx, query, queryArgs...)
	if err != nil {
		return nil, err
	}
	if args.Count == nil && args.Sum == nil && args.Avg == nil && args.Min == nil && args.Max == nil {
		return rows, nil
	}
	reshaped := make([]map[string]interface{}, len(rows))
	for i, r := range rows {
		item := map[string]interface{}{}
		shapeAggregateSections(item, r, args.Count, args.Sum, args.Avg, args.Min, args.Max, true)
		reshaped[i] = item
	}
	return reshaped, nil
}

func resolveRowFieldValue(row map[string]interface{}, field string) (interface{}, bool) {
	if v, ok := row[field]; ok {
		return v, true
	}
	for k, v := range row {
		if strings.EqualFold(k, field) {
			return v, true
		}
	}
	return nil, false
}

// IndexVectors reads vector columns from the relational table and upserts them into the attached VectorStore.
func (t *TableClient) IndexVectors(ctx context.Context, args *IndexVectorsArgs) (map[string]int, error) {
	if t.Adapter.VectorStore == nil {
		return nil, fmt.Errorf("no vector store configured on this adapter")
	}
	if err := t.Adapter.requireRelationalDB(); err != nil {
		return nil, fmt.Errorf("index_vectors requires a relational database, but this adapter is vector-only")
	}
	if args == nil {
		args = &IndexVectorsArgs{}
	}
	vectorField := args.VectorField
	if vectorField == "" {
		vectorField = "embedding"
	}
	batchSize := args.BatchSize
	if batchSize <= 0 {
		batchSize = 200
	}
	pk, _ := base.ResolveIdField(t.TableName)
	if pk == "" {
		pk = "id"
	}
	rows, err := t.FindMany(ctx, &FindManyArgs{
		Where: args.Where,
		Take:  args.Take,
	})
	if err != nil {
		return nil, err
	}
	indexed := 0
	for start := 0; start < len(rows); start += batchSize {
		end := start + batchSize
		if end > len(rows) {
			end = len(rows)
		}
		records := make([]vector.VectorRecord, 0, end-start)
		for _, row := range rows[start:end] {
			rawVec, ok := resolveRowFieldValue(row, vectorField)
			if !ok || rawVec == nil {
				continue
			}
			vec := base.DecodeVector(rawVec)
			if len(vec) == 0 {
				continue
			}
			rawID, hasID := resolveRowFieldValue(row, pk)
			if !hasID || rawID == nil {
				continue
			}
			rid := fmt.Sprint(rawID)
			if rid == "" {
				continue
			}
			rec := vector.VectorRecord{
				ID:     fmt.Sprintf("%s:%s", t.TableName, rid),
				Vector: vec,
				Metadata: map[string]interface{}{
					t.Adapter.VectorStore.IDField():    rid,
					t.Adapter.VectorStore.ModelField(): t.TableName,
				},
			}
			if args.TextField != "" {
				if rawText, hasText := resolveRowFieldValue(row, args.TextField); hasText && rawText != nil {
					rec.Text = fmt.Sprint(rawText)
				}
			}
			records = append(records, rec)
		}
		if len(records) > 0 {
			count, err := t.Adapter.VectorStore.Upsert(ctx, records, &vector.UpsertOptions{
				Collection: args.Collection,
				Namespace:  args.Namespace,
			})
			if err != nil {
				return nil, err
			}
			indexed += count
		}
	}
	return map[string]int{"indexed": indexed}, nil
}

func (t *TableClient) searchViaVectorStore(
	ctx context.Context,
	store vector.VectorStoreProvider,
	targetVector []float64,
	opts *vector.SearchOptions,
) ([]map[string]interface{}, error) {
	includeMeta := true
	copied := vector.SearchOptions{}
	if opts != nil {
		copied = *opts
	}
	copied.IncludeMetadata = &includeMeta
	take := copied.K
	if take <= 0 {
		take = 10
		copied.K = take
	}
	hits, err := runVectorStoreSearch(ctx, store, targetVector, &copied)
	if err != nil {
		return nil, err
	}

	ids := make([]string, 0, len(hits))
	distances := make(map[string]float64, len(hits))
	for _, h := range hits {
		var rid string
		if h.Metadata != nil {
			if rawID, ok := h.Metadata[store.IDField()]; ok && rawID != nil {
				rid = fmt.Sprint(rawID)
			}
		}
		if rid == "" {
			if idx := strings.Index(h.ID, ":"); idx >= 0 {
				rid = h.ID[idx+1:]
			} else {
				rid = h.ID
			}
		}
		if rid == "" {
			continue
		}
		if _, seen := distances[rid]; !seen {
			ids = append(ids, rid)
			distances[rid] = h.Distance
		}
	}
	if len(ids) == 0 {
		return []map[string]interface{}{}, nil
	}

	pk, idType := base.ResolveIdField(t.TableName)
	if pk == "" {
		pk = "id"
	}
	parseNumericID := idType != "" && !isStringIdType(idType)
	phs := make([]string, len(ids))
	queryArgs := make([]interface{}, len(ids))
	for i, rid := range ids {
		phs[i] = placeholder(t.Adapter.Dialect, i+1)
		if parseNumericID {
			if numID, parseErr := strconv.ParseInt(rid, 10, 64); parseErr == nil {
				queryArgs[i] = numID
				continue
			}
		}
		queryArgs[i] = rid
	}

	sqlQuery := fmt.Sprintf(
		"SELECT * FROM %s%s WHERE %s IN (%s)",
		t.quotedTable(),
		t.nolock(),
		base.QuoteIdentifier(pk, t.Adapter.Dialect),
		strings.Join(phs, ", "),
	)
	rows, err := t.Adapter.QueryRaw(ctx, sqlQuery, queryArgs...)
	if err != nil {
		return nil, err
	}

	byKey := make(map[string]map[string]interface{}, len(rows))
	for _, row := range rows {
		if rawID, ok := resolveRowFieldValue(row, pk); ok && rawID != nil {
			byKey[fmt.Sprint(rawID)] = row
		}
	}

	hydrated := make([]map[string]interface{}, 0, len(ids))
	for _, rid := range ids {
		row, ok := byKey[rid]
		if !ok {
			continue
		}
		copied := make(map[string]interface{}, len(row)+1)
		for k, v := range row {
			copied[k] = v
		}
		copied["distance"] = distances[rid]
		hydrated = append(hydrated, copied)
		if len(hydrated) >= take {
			break
		}
	}
	return t.decodeVectorRows(hydrated), nil
}

// VectorSearch ranks table rows by vector distance using an attached VectorStore, native SQL, or in-memory fallback.
func (t *TableClient) VectorSearch(ctx context.Context, args *VectorSearchArgs) ([]map[string]interface{}, error) {
	if args == nil {
		args = &VectorSearchArgs{}
	}
	take := args.Take
	if take <= 0 {
		take = 10
	}
	vectorField := args.VectorField
	if vectorField == "" {
		vectorField = "embedding"
	}
	distanceMetric := args.DistanceMetric
	if distanceMetric == "" {
		distanceMetric = "cosine"
	}

	if len(args.Vector) == 0 && strings.TrimSpace(args.Text) == "" {
		return nil, fmt.Errorf("vectorSearch requires a query vector or non-empty text")
	}

	if store := t.Adapter.VectorStore; store != nil {
		searchOpts := &vector.SearchOptions{
			K:              take,
			DistanceMetric: distanceMetric,
			Collection:     args.Collection,
			Namespace:      args.Namespace,
			Text:           args.Text,
			Alpha:          args.Alpha,
			RrfK:           args.RrfK,
			Rerank:         args.Rerank,
			IncludeText:    args.IncludeText,
		}
		if t.Adapter.VectorStoreOnly || t.Adapter.DB == nil {
			return t.Adapter.searchVectorStoreHitsOnly(ctx, args.Vector, searchOpts)
		}
		hydrated, err := t.searchViaVectorStore(ctx, store, args.Vector, searchOpts)
		if err == nil {
			return hydrated, nil
		}
		var vpErr *vector.VectorProviderError
		if !errors.As(err, &vpErr) || len(args.Vector) == 0 {
			return nil, err
		}
	}
	if len(args.Vector) == 0 {
		return nil, fmt.Errorf("text/hybrid vectorSearch requires an NBase vector store")
	}
	if err := t.Adapter.requireRelationalDB(); err != nil {
		return nil, err
	}

	whereCond, queryArgs, err := t.buildWhereE(args.Where)
	if err != nil {
		return nil, err
	}

	clause := ""
	if whereCond != "" {
		clause = whereCond
	}
	return t.Adapter.VectorSearch(ctx, t.TableName, args.Vector, take, clause, vectorField, distanceMetric, queryArgs...)
}

func normalizeAdapterJoinKey(v interface{}) (string, bool) {
	if v == nil {
		return "", false
	}
	switch k := v.(type) {
	case string:
		return "s:" + k, true
	case []byte:
		return "s:" + string(k), true
	case int:
		return fmt.Sprintf("i:%d", k), true
	case int32:
		return fmt.Sprintf("i:%d", int64(k)), true
	case int64:
		return fmt.Sprintf("i:%d", k), true
	case uint:
		return fmt.Sprintf("u:%d", uint64(k)), true
	case uint32:
		return fmt.Sprintf("u:%d", uint64(k)), true
	case uint64:
		return fmt.Sprintf("u:%d", k), true
	case float32:
		return fmt.Sprintf("n:%g", float64(k)), true
	case float64:
		if k == float64(int64(k)) {
			return fmt.Sprintf("i:%d", int64(k)), true
		}
		return fmt.Sprintf("n:%g", k), true
	case bool:
		return fmt.Sprintf("b:%t", k), true
	default:
		return fmt.Sprintf("v:%T:%v", v, v), true
	}
}

func parseIncludePageBound(raw interface{}, field string, relKey string) (bool, int, error) {
	if raw == nil {
		return false, 0, nil
	}
	switch n := raw.(type) {
	case int:
		if n < 0 {
			return false, 0, fmt.Errorf("include.%s for relation '%s' cannot be negative: %d", field, relKey, n)
		}
		return true, n, nil
	case int32:
		if n < 0 {
			return false, 0, fmt.Errorf("include.%s for relation '%s' cannot be negative: %d", field, relKey, n)
		}
		return true, int(n), nil
	case int64:
		if n < 0 {
			return false, 0, fmt.Errorf("include.%s for relation '%s' cannot be negative: %d", field, relKey, n)
		}
		return true, int(n), nil
	case float64:
		if n < 0 || n != float64(int(n)) {
			return false, 0, fmt.Errorf("include.%s for relation '%s' must be a non-negative integer", field, relKey)
		}
		return true, int(n), nil
	default:
		return false, 0, fmt.Errorf("include.%s for relation '%s' must be a non-negative integer, got %T", field, relKey, raw)
	}
}

type adapterCountTarget struct {
	relKey   string
	relation base.RelationDef
	where    interface{}
}

func parseAdapterCountTargets(modelName string, modelRelations map[string]base.RelationDef, raw interface{}) ([]adapterCountTarget, error) {
	if raw == nil {
		return nil, nil
	}
	if b, ok := raw.(bool); ok {
		if !b {
			return nil, nil
		}
		keys := make([]string, 0, len(modelRelations))
		for rk, rel := range modelRelations {
			if rel.RelationType == "many" {
				keys = append(keys, rk)
			}
		}
		sort.Strings(keys)
		targets := make([]adapterCountTarget, 0, len(keys))
		for _, rk := range keys {
			targets = append(targets, adapterCountTarget{relKey: rk, relation: modelRelations[rk]})
		}
		return targets, nil
	}

	var selRaw interface{}
	switch m := raw.(type) {
	case map[string]bool:
		conv := make(map[string]interface{}, len(m))
		for k, v := range m {
			conv[k] = v
		}
		selRaw = conv
	case map[string]interface{}:
		if s, hasSel := m["select"]; hasSel {
			if len(m) > 1 {
				return nil, fmt.Errorf("unknown option alongside 'select' in _count for model '%s'", modelName)
			}
			selRaw = s
		} else {
			selRaw = m
		}
	default:
		return nil, fmt.Errorf("invalid _count payload %T for model '%s'", raw, modelName)
	}

	if selRaw == nil {
		return nil, nil
	}
	selMap := map[string]interface{}{}
	switch s := selRaw.(type) {
	case map[string]bool:
		for k, v := range s {
			selMap[k] = v
		}
	case map[string]interface{}:
		selMap = s
	default:
		return nil, fmt.Errorf("_count.select for model '%s' must be a map, got %T", modelName, selRaw)
	}

	keys := make([]string, 0, len(selMap))
	for k := range selMap {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var targets []adapterCountTarget
	for _, k := range keys {
		sv := selMap[k]
		if sv == nil {
			continue
		}
		if b, ok := sv.(bool); ok && !b {
			continue
		}
		canonKey, rel, ok := base.ResolveRelationForModel(modelName, k)
		if !ok || rel.RelationType != "many" {
			return nil, fmt.Errorf("unknown or non-list relation '%s' in _count for model '%s'", k, modelName)
		}
		var countWhere interface{}
		if b, ok := sv.(bool); ok && b {
			countWhere = nil
		} else if om, ok := sv.(map[string]interface{}); ok {
			for optK, optV := range om {
				if !strings.EqualFold(optK, "where") {
					return nil, fmt.Errorf("unsupported option '%s' in _count.%s", optK, canonKey)
				}
				countWhere = optV
			}
		} else {
			return nil, fmt.Errorf("unsupported _count option %T for relation '%s'", sv, canonKey)
		}
		targets = append(targets, adapterCountTarget{relKey: canonKey, relation: rel, where: countWhere})
	}
	return targets, nil
}

// resolveIncludes resolves an include object against a set of rows using relation metadata.
func resolveIncludes(ctx context.Context, modelName string, rows []map[string]interface{}, include interface{}, adapter *An5Adapter) error {
	if len(rows) == 0 || include == nil {
		return nil
	}
	modelRelations := base.GetRelationsForModel(modelName)

	var im map[string]interface{}
	switch v := include.(type) {
	case map[string]interface{}:
		im = v
	case map[string]bool:
		im = make(map[string]interface{}, len(v))
		for k, b := range v {
			im[k] = b
		}
	default:
		return nil
	}

	keys := make([]string, 0, len(im))
	for k := range im {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	for _, key := range keys {
		val := im[key]
		if val == nil {
			continue
		}
		if b, ok := val.(bool); ok && !b {
			continue
		}

		if key == "_count" {
			for _, row := range rows {
				if row["_count"] == nil {
					row["_count"] = map[string]interface{}{}
				}
			}
			targets, err := parseAdapterCountTargets(modelName, modelRelations, val)
			if err != nil {
				return err
			}
			for _, target := range targets {
				matchKey, joinKey := base.ResolveRelationKeys(modelName, target.relation)
				uniqueKeys := uniqueSet(rows, joinKey)
				if len(uniqueKeys) > 0 {
					baseWhere := map[string]interface{}{
						matchKey: map[string]interface{}{"in": uniqueKeys},
					}
					var countWhere interface{} = baseWhere
					if wm, ok := target.where.(map[string]interface{}); ok && len(wm) > 0 {
						countWhere = map[string]interface{}{"AND": []interface{}{baseWhere, wm}}
					}
					relClient := adapter.Table(target.relation.ModelName)
					related, err := relClient.FindMany(ctx, &FindManyArgs{
						Where: countWhere,
					})
					if err != nil {
						return err
					}
					countMap := map[string]int{}
					for _, r := range related {
						if tok, ok := normalizeAdapterJoinKey(r[matchKey]); ok {
							countMap[tok]++
						}
					}
					for _, row := range rows {
						c := 0
						if tok, ok := normalizeAdapterJoinKey(row[joinKey]); ok {
							c = countMap[tok]
						}
						row["_count"].(map[string]interface{})[target.relKey] = c
					}
				} else {
					for _, row := range rows {
						row["_count"].(map[string]interface{})[target.relKey] = 0
					}
				}
			}
			continue
		}

		canonKey, relation, ok := base.ResolveRelationForModel(modelName, key)
		if !ok {
			continue
		}
		if canonKey == "" {
			canonKey = key
		}
		isMany := relation.RelationType == "many"
		matchKey, joinKey := base.ResolveRelationKeys(modelName, relation)

		subArgs := map[string]interface{}{}
		if m, ok := val.(map[string]interface{}); ok && m != nil {
			subArgs = m
		}
		hasTake, takeVal, err := parseIncludePageBound(subArgs["take"], "take", canonKey)
		if err != nil {
			return err
		}
		_, skipVal, err := parseIncludePageBound(subArgs["skip"], "skip", canonKey)
		if err != nil {
			return err
		}

		uniqueKeys := uniqueSet(rows, joinKey)
		if len(uniqueKeys) == 0 || (isMany && hasTake && takeVal == 0) {
			for _, row := range rows {
				if isMany {
					row[key] = []map[string]interface{}{}
				} else {
					row[key] = nil
				}
			}
			continue
		}

		baseWhere := map[string]interface{}{
			matchKey: map[string]interface{}{"in": uniqueKeys},
		}
		var subWhere interface{} = baseWhere
		if w, has := subArgs["where"]; has {
			if wm, ok := w.(map[string]interface{}); ok && len(wm) > 0 {
				subWhere = map[string]interface{}{"AND": []interface{}{baseWhere, wm}}
			}
		}

		relClient := adapter.Table(relation.ModelName)
		related, err := relClient.FindMany(ctx, &FindManyArgs{
			Where:   subWhere,
			OrderBy: subArgs["orderBy"],
		})
		if err != nil {
			return err
		}

		groupMap := map[string][]int{}
		for idx, r := range related {
			if tok, ok := normalizeAdapterJoinKey(r[matchKey]); ok {
				groupMap[tok] = append(groupMap[tok], idx)
			}
		}

		slicedByTok := map[string][]int{}
		var surviving []map[string]interface{}
		var survivingIdxs []int
		seenIdx := map[int]bool{}
		for tok, bucket := range groupMap {
			var picked []int
			if isMany {
				if skipVal < len(bucket) {
					for i := skipVal; i < len(bucket); i++ {
						if hasTake && len(picked) >= takeVal {
							break
						}
						picked = append(picked, bucket[i])
					}
				}
			} else if len(bucket) > 0 {
				picked = []int{bucket[0]}
			}
			slicedByTok[tok] = picked
			for _, idx := range picked {
				if !seenIdx[idx] {
					seenIdx[idx] = true
					surviving = append(surviving, related[idx])
					survivingIdxs = append(survivingIdxs, idx)
				}
			}
		}

		nested, hasNested := subArgs["include"]
		if hasNested && nested != nil && len(surviving) > 0 {
			if err := resolveIncludes(ctx, relation.ModelName, surviving, nested, adapter); err != nil {
				return err
			}
		}

		sel, hasSel := subArgs["select"]
		if hasSel && sel != nil && len(surviving) > 0 {
			if _, hasRel := selectedFields(sel); hasRel {
				if err := resolveIncludes(ctx, relation.ModelName, surviving, sel, adapter); err != nil {
					return err
				}
			}
		}

		extraPreserve := collectIncludeKeys(nested)
		projectedByIdx := map[int]map[string]interface{}{}
		if hasSel && sel != nil {
			for _, idx := range survivingIdxs {
				projectedByIdx[idx] = projectFields(related[idx], sel, extraPreserve...)
			}
		}

		for _, row := range rows {
			var matchedIdxs []int
			if tok, ok := normalizeAdapterJoinKey(row[joinKey]); ok {
				matchedIdxs = slicedByTok[tok]
			}
			if isMany {
				out := make([]map[string]interface{}, 0, len(matchedIdxs))
				for _, idx := range matchedIdxs {
					if hasSel && sel != nil {
						out = append(out, projectedByIdx[idx])
					} else {
						out = append(out, related[idx])
					}
				}
				row[key] = out
			} else if len(matchedIdxs) > 0 {
				idx := matchedIdxs[0]
				if hasSel && sel != nil {
					row[key] = projectedByIdx[idx]
				} else {
					row[key] = related[idx]
				}
			} else {
				row[key] = nil
			}
		}
	}
	return nil
}

func uniqueSet(rows []map[string]interface{}, key string) []interface{} {
	seen := map[string]bool{}
	var out []interface{}
	for _, r := range rows {
		v := r[key]
		tok, ok := normalizeAdapterJoinKey(v)
		if !ok {
			continue
		}
		if !seen[tok] {
			seen[tok] = true
			out = append(out, v)
		}
	}
	return out
}

func toPositiveInt(v interface{}) int {
	switch n := v.(type) {
	case int:
		if n > 0 {
			return n
		}
	case int64:
		if n > 0 {
			return int(n)
		}
	case float64:
		if n > 0 {
			return int(n)
		}
	}
	return 0
}

func sanitizeParamName(name string) string {
	var b strings.Builder
	for _, r := range name {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteRune('_')
		}
	}
	out := b.String()
	if !strings.HasPrefix(out, "_") && (out == "" || !(out[0] >= 'a' && out[0] <= 'z') && !(out[0] >= 'A' && out[0] <= 'Z')) {
		out = "p_" + out
	}
	return out
}

func selectedAggregateFields(fields interface{}) []string {
	switch v := fields.(type) {
	case nil:
		return nil
	case string:
		if v != "" {
			return []string{v}
		}
	case bool:
		return nil
	case []string:
		return append([]string{}, v...)
	case []interface{}:
		var out []string
		for _, item := range v {
			if s, ok := item.(string); ok && s != "" {
				out = append(out, s)
			}
		}
		return out
	case map[string]interface{}:
		var out []string
		for f, enabled := range v {
			if b, ok := enabled.(bool); ok && b {
				out = append(out, f)
			}
		}
		sort.Strings(out)
		return out
	case map[string]bool:
		var out []string
		for f, enabled := range v {
			if enabled {
				out = append(out, f)
			}
		}
		sort.Strings(out)
		return out
	}
	return nil
}

func normalizeByFields(by interface{}) []string {
	switch v := by.(type) {
	case string:
		if v != "" {
			return []string{v}
		}
	case []string:
		var out []string
		for _, f := range v {
			if f != "" {
				out = append(out, f)
			}
		}
		return out
	case []interface{}:
		var out []string
		for _, item := range v {
			if s, ok := item.(string); ok && s != "" {
				out = append(out, s)
			}
		}
		return out
	}
	return nil
}

func numberOrZero(values ...interface{}) float64 {
	for _, v := range values {
		switch n := v.(type) {
		case int64:
			return float64(n)
		case int:
			return float64(n)
		case float64:
			return n
		case []byte:
			var f float64
			if _, err := fmt.Sscanf(string(n), "%f", &f); err == nil {
				return f
			}
		case string:
			var f float64
			if _, err := fmt.Sscanf(n, "%f", &f); err == nil {
				return f
			}
		}
	}
	return 0
}

func numberOrNil(v interface{}) interface{} {
	if v == nil {
		return nil
	}
	return numberOrZero(v)
}

func placeholder(dialect base.Dialect, index int) string {
	if dialect == base.DialectPostgres {
		return fmt.Sprintf("$%d", index)
	}
	if dialect == base.DialectMssql {
		return fmt.Sprintf("@p%d", index)
	}
	return "?"
}
