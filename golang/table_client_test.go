package an5adapters_test

import (
	"bytes"
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"

	an5adapters "an5adapters"
	"an5adapters/base"
	"an5adapters/vector"
)

type recordedQuery struct {
	sql  string
	args []interface{}
}

type mockExecResult int64

func (r mockExecResult) LastInsertId() (int64, error) { return int64(r), nil }
func (r mockExecResult) RowsAffected() (int64, error) { return 1, nil }

type recordingDriverState struct {
	mu         sync.Mutex
	queries    []recordedQuery
	execs      []recordedQuery
	queryFn    func(query string, args []driver.NamedValue) (cols []string, rows [][]driver.Value)
	queryErrFn func(query string) error
	execFn     func(query string, args []driver.NamedValue) (driver.Result, error)
}

var mockDriverStates = map[string]*recordingDriverState{}
var mockDriverOnce sync.Once

type mockSQLDriver struct{}

func (d *mockSQLDriver) Open(name string) (driver.Conn, error) {
	return &mockConn{stateKey: name}, nil
}

type mockConn struct {
	stateKey string
}

func (c *mockConn) state() *recordingDriverState {
	return mockDriverStates[c.stateKey]
}

func (c *mockConn) Prepare(query string) (driver.Stmt, error) { return nil, driver.ErrSkip }
func (c *mockConn) Close() error                              { return nil }
func (c *mockConn) Begin() (driver.Tx, error)                 { return &mockTx{}, nil }

func (c *mockConn) QueryContext(_ context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	st := c.state()
	vals := make([]interface{}, len(args))
	for i, a := range args {
		vals[i] = a.Value
	}
	st.mu.Lock()
	st.queries = append(st.queries, recordedQuery{sql: query, args: vals})
	fn := st.queryFn
	errFn := st.queryErrFn
	st.mu.Unlock()
	if errFn != nil {
		if err := errFn(query); err != nil {
			return nil, err
		}
	}
	if fn != nil {
		cols, rows := fn(query, args)
		return &mockRows{cols: cols, rows: rows}, nil
	}
	return &mockRows{cols: []string{"id"}, rows: nil}, nil
}

func (c *mockConn) ExecContext(_ context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	st := c.state()
	vals := make([]interface{}, len(args))
	for i, a := range args {
		vals[i] = a.Value
	}
	st.mu.Lock()
	st.execs = append(st.execs, recordedQuery{sql: query, args: vals})
	execFn := st.execFn
	st.mu.Unlock()
	if execFn != nil {
		return execFn(query, args)
	}
	return driver.RowsAffected(1), nil
}

type mockTx struct{}

func (t *mockTx) Commit() error   { return nil }
func (t *mockTx) Rollback() error { return nil }

type mockRows struct {
	cols []string
	rows [][]driver.Value
	idx  int
}

func (r *mockRows) Columns() []string { return r.cols }
func (r *mockRows) Close() error      { return nil }
func (r *mockRows) Next(dest []driver.Value) error {
	if r.idx >= len(r.rows) {
		return io.EOF
	}
	copy(dest, r.rows[r.idx])
	r.idx++
	return nil
}

func openMockAdapter(t *testing.T, key, dsn string, fn func(string, []driver.NamedValue) ([]string, [][]driver.Value)) (*an5adapters.An5Adapter, *recordingDriverState) {
	t.Helper()
	mockDriverOnce.Do(func() {
		sql.Register("an5mock", &mockSQLDriver{})
	})
	st := &recordingDriverState{queryFn: fn}
	mockDriverStates[key] = st
	db, err := sql.Open("an5mock", key)
	if err != nil {
		t.Fatalf("sql.Open(an5mock): %v", err)
	}
	t.Cleanup(func() {
		_ = db.Close()
		delete(mockDriverStates, key)
	})
	return &an5adapters.An5Adapter{
		DB:      db,
		Dialect: an5adapters.DetectDialect(dsn),
	}, st
}

func registerSampleRelationMetadata() func() {
	an5adapters.SetAdapterMetadata(an5adapters.AdapterMetadata{
		ModelToTable: map[string]string{
			"User":    "dbo.users",
			"Order":   "dbo.orders",
			"Profile": "dbo.profiles",
		},
		ModelFields: map[string]interface{}{
			"User":    map[string]interface{}{"id": true, "email": true, "name": true},
			"Order":   map[string]interface{}{"id": true, "user_id": true, "total": true, "status": true},
			"Profile": map[string]interface{}{"id": true, "user_id": true, "bio": true},
		},
		RelationMap: map[string]map[string]an5adapters.RelationDef{
			"User": {
				"orders":  {ModelName: "Order", RelationType: "many", ForeignKey: "user_id", LocalKey: "id"},
				"profile": {ModelName: "Profile", RelationType: "one", ForeignKey: "user_id", LocalKey: "id"},
			},
			"Order": {
				"user": {ModelName: "User", RelationType: "one", ForeignKey: "user_id", LocalKey: "id"},
			},
			"Profile": {
				"user": {ModelName: "User", RelationType: "one", ForeignKey: "user_id", LocalKey: "id"},
			},
		},
	})
	return func() {
		an5adapters.SetAdapterMetadata(an5adapters.AdapterMetadata{})
	}
}

func TestResolveRelationKeysCoverage(t *testing.T) {
	defer registerSampleRelationMetadata()()

	if childCol, parentCol := an5adapters.ResolveRelationKeys("User", an5adapters.RelationDef{
		ModelName: "Order", RelationType: "many", ForeignKey: "user_id", LocalKey: "id",
	}); childCol != "user_id" || parentCol != "id" {
		t.Fatalf("User.orders = (%s, %s), want (user_id, id)", childCol, parentCol)
	}

	if childCol, parentCol := an5adapters.ResolveRelationKeys("Order", an5adapters.RelationDef{
		ModelName: "User", RelationType: "one", ForeignKey: "user_id", LocalKey: "id",
	}); childCol != "id" || parentCol != "user_id" {
		t.Fatalf("Order.user = (%s, %s), want (id, user_id)", childCol, parentCol)
	}

	// Inverse 1-to-1: FK lives on child Profile, PK id lives on parent User.
	if childCol, parentCol := an5adapters.ResolveRelationKeys("User", an5adapters.RelationDef{
		ModelName: "Profile", RelationType: "one", ForeignKey: "user_id", LocalKey: "id",
	}); childCol != "user_id" || parentCol != "id" {
		t.Fatalf("User.profile inverse 1-to-1 = (%s, %s), want (user_id, id)", childCol, parentCol)
	}
}

func TestTableClientRejectsInvalidWhereBeforeExecution(t *testing.T) {
	defer registerSampleRelationMetadata()()
	ctx := context.Background()
	adapter, st := openMockAdapter(t, "invalid-where", "sqlite://test.db", nil)
	users := adapter.Table("User")

	invalidWheres := []struct {
		name  string
		where interface{}
	}{
		{"unknown scalar op", map[string]interface{}{"email": map[string]interface{}{"bogus": "x"}}},
		{"relation op on scalar", map[string]interface{}{"email": map[string]interface{}{"some": map[string]interface{}{"id": "1"}}}},
		{"mismatched relation op on many", map[string]interface{}{"orders": map[string]interface{}{"is": map[string]interface{}{"status": "paid"}}}},
		{"unknown field on model", map[string]interface{}{"nonexistentCol": "x"}},
		{"non-slice in operator", map[string]interface{}{"email": map[string]interface{}{"in": "not-a-slice"}}},
		{"non-map where", "raw-invalid"},
	}

	for _, tc := range invalidWheres {
		if _, err := users.FindMany(ctx, &an5adapters.FindManyArgs{Where: tc.where}); err == nil {
			t.Errorf("FindMany(%s) succeeded, want validation error", tc.name)
		}
		if _, err := users.Count(ctx, &an5adapters.CountArgs{Where: tc.where}); err == nil {
			t.Errorf("Count(%s) succeeded, want validation error", tc.name)
		}
		if _, err := users.UpdateMany(ctx, &an5adapters.UpdateManyArgs{Where: tc.where, Data: map[string]interface{}{"name": "x"}}); err == nil {
			t.Errorf("UpdateMany(%s) succeeded, want validation error", tc.name)
		}
		if _, err := users.DeleteMany(ctx, &an5adapters.DeleteManyArgs{Where: tc.where}); err == nil {
			t.Errorf("DeleteMany(%s) succeeded, want validation error", tc.name)
		}
		if _, err := users.Aggregate(ctx, &an5adapters.AggregateArgs{Where: tc.where, Count: true}); err == nil {
			t.Errorf("Aggregate(%s) succeeded, want validation error", tc.name)
		}
		if _, err := users.GroupBy(ctx, &an5adapters.GroupByArgs{By: []string{"email"}, Where: tc.where}); err == nil {
			t.Errorf("GroupBy(%s) succeeded, want validation error", tc.name)
		}
	}

	if len(st.queries) != 0 || len(st.execs) != 0 {
		t.Fatalf("validation failures should not execute SQL, got queries=%d execs=%d", len(st.queries), len(st.execs))
	}
}

func TestTableClientInverseOneToOneIncludeAndPostgresUpdateOffsets(t *testing.T) {
	defer registerSampleRelationMetadata()()
	ctx := context.Background()

	// 1. SQLite include for inverse 1-to-1 relation User.profile + dbo stripping.
	sqliteAdapter, sqliteState := openMockAdapter(t, "include-sqlite", "sqlite://test.db", func(query string, _ []driver.NamedValue) ([]string, [][]driver.Value) {
		if strings.Contains(query, `"users"`) {
			return []string{"id", "email"}, [][]driver.Value{{"u1", "a@example.com"}}
		}
		if strings.Contains(query, `"profiles"`) {
			return []string{"id", "user_id", "bio"}, [][]driver.Value{{"p1", "u1", "hello"}}
		}
		return []string{"id"}, nil
	})
	rows, err := sqliteAdapter.Table("User").FindMany(ctx, &an5adapters.FindManyArgs{
		Where: map[string]interface{}{
			"profile": map[string]interface{}{
				"is": map[string]interface{}{"bio": "hello"},
			},
		},
		Include: map[string]interface{}{"profile": true},
	})
	if err != nil {
		t.Fatalf("FindMany with inverse 1-to-1 include failed: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("expected 1 user row, got %d", len(rows))
	}
	prof, ok := rows[0]["profile"].(map[string]interface{})
	if !ok || prof["bio"] != "hello" {
		t.Fatalf("expected attached inverse 1-to-1 profile, got %#v", rows[0]["profile"])
	}
	if len(sqliteState.queries) < 2 {
		t.Fatalf("expected parent and include queries, got %d", len(sqliteState.queries))
	}
	if strings.Contains(sqliteState.queries[0].sql, "dbo") {
		t.Fatalf("SQLite query must strip dbo prefix: %s", sqliteState.queries[0].sql)
	}
	if !strings.Contains(sqliteState.queries[0].sql, `EXISTS (SELECT 1 FROM "profiles" AS r_profile_is WHERE r_profile_is."user_id" = "users"."id"`) {
		t.Fatalf("unexpected inverse 1-to-1 EXISTS SQL: %s", sqliteState.queries[0].sql)
	}
	if !strings.Contains(sqliteState.queries[1].sql, `"user_id" IN (`) {
		t.Fatalf("include query should match on profile.user_id: %s", sqliteState.queries[1].sql)
	}

	// 2. Postgres UpdateMany placeholder offsets ($1 in SET, $2 in WHERE).
	pgAdapter, pgState := openMockAdapter(t, "pg-update", "postgres://localhost/test", nil)
	if _, err := pgAdapter.Table("User").UpdateMany(ctx, &an5adapters.UpdateManyArgs{
		Data:  map[string]interface{}{"name": "Updated"},
		Where: map[string]interface{}{"email": "a@example.com"},
	}); err != nil {
		t.Fatalf("Postgres UpdateMany failed: %v", err)
	}
	if len(pgState.execs) != 1 {
		t.Fatalf("expected 1 exec, got %d", len(pgState.execs))
	}
	pgSQL := pgState.execs[0].sql
	if !strings.Contains(pgSQL, `SET "name" = $1`) || !strings.Contains(pgSQL, `WHERE "email" = $2`) {
		t.Fatalf("unexpected Postgres placeholder numbering: %s", pgSQL)
	}

	// 2b. MSSQL UpdateMany placeholder offsets (@p1 in SET, @p2 in WHERE).
	mssqlAdapter, mssqlState := openMockAdapter(t, "mssql-update", "sqlserver://localhost:1433;database=tempdb;user=sa;password=pw", nil)
	if _, err := mssqlAdapter.Table("User").UpdateMany(ctx, &an5adapters.UpdateManyArgs{
		Data:  map[string]interface{}{"name": "Updated"},
		Where: map[string]interface{}{"email": "a@example.com"},
	}); err != nil {
		t.Fatalf("MSSQL UpdateMany failed: %v", err)
	}
	if len(mssqlState.execs) != 1 {
		t.Fatalf("expected 1 mssql exec, got %d", len(mssqlState.execs))
	}
	mssqlSQL := mssqlState.execs[0].sql
	if !strings.Contains(mssqlSQL, `SET [name] = @p1`) || !strings.Contains(mssqlSQL, `WHERE [email] = @p2`) {
		t.Fatalf("unexpected MSSQL placeholder numbering: %s", mssqlSQL)
	}

	// 2c. MySQL UpdateMany placeholder offsets (? in SET and WHERE) and backtick quoting with dbo stripped.
	mysqlAdapter, mysqlState := openMockAdapter(t, "mysql-update", "mysql://root:pass@localhost:3306/app", nil)
	if _, err := mysqlAdapter.Table("User").UpdateMany(ctx, &an5adapters.UpdateManyArgs{
		Data:  map[string]interface{}{"name": "Updated"},
		Where: map[string]interface{}{"email": "a@example.com"},
	}); err != nil {
		t.Fatalf("MySQL UpdateMany failed: %v", err)
	}
	if len(mysqlState.execs) != 1 {
		t.Fatalf("expected 1 mysql exec, got %d", len(mysqlState.execs))
	}
	mysqlSQL := mysqlState.execs[0].sql
	if !strings.Contains(mysqlSQL, "UPDATE `users` SET `name` = ? WHERE `email` = ?") {
		t.Fatalf("unexpected MySQL UpdateMany SQL: %s", mysqlSQL)
	}

	// 3. Base dialect helper smoke check.
	if base.ToSnakeCase("UserID") != "user_id" {
		t.Fatalf("ToSnakeCase(UserID) = %q, want user_id", base.ToSnakeCase("UserID"))
	}
}

func TestTableClientGroupByHavingPerFieldCountAndPagination(t *testing.T) {
	defer registerSampleRelationMetadata()()
	ctx := context.Background()

	// 1. Postgres GroupBy with Where + Having sequential placeholders, per-field count, and reshaping.
	pgAdapter, pgState := openMockAdapter(t, "pg-groupby", "postgres://localhost/test", func(query string, _ []driver.NamedValue) ([]string, [][]driver.Value) {
		return []string{"status", "_count", "cnt_user_id", "sum_total"}, [][]driver.Value{
			{"paid", int64(3), int64(2), int64(500)},
		}
	})
	grouped, err := pgAdapter.Table("Order").GroupBy(ctx, &an5adapters.GroupByArgs{
		By:     []string{"status"},
		Where:  map[string]interface{}{"total": map[string]interface{}{"gte": 10}},
		Having: map[string]interface{}{"_sum": map[string]interface{}{"total": map[string]interface{}{"gt": 100}}, "status": "paid"},
		Count:  map[string]bool{"_all": true, "user_id": true},
		Sum:    []string{"total"},
		Skip:   1,
	})
	if err != nil {
		t.Fatalf("Postgres GroupBy failed: %v", err)
	}
	if len(pgState.queries) != 1 {
		t.Fatalf("expected 1 Postgres query, got %d", len(pgState.queries))
	}
	pgQuery := pgState.queries[0]
	wantSQL := `SELECT "status", COUNT(*) AS _count, COUNT("user_id") AS cnt_user_id, SUM("total") AS sum_total FROM "dbo"."orders" WHERE "total" >= $1 GROUP BY "status" HAVING SUM("total") > $2 AND "status" = $3 ORDER BY "status" LIMIT ALL OFFSET 1`
	if pgQuery.sql != wantSQL {
		t.Fatalf("Postgres GroupBy SQL:\n got: %s\nwant: %s", pgQuery.sql, wantSQL)
	}
	if len(pgQuery.args) != 3 || pgQuery.args[0] != int64(10) || pgQuery.args[1] != int64(100) || pgQuery.args[2] != "paid" {
		t.Fatalf("unexpected Postgres GroupBy args: %#v", pgQuery.args)
	}
	if len(grouped) != 1 {
		t.Fatalf("expected 1 grouped row, got %d", len(grouped))
	}
	cntMap, ok := grouped[0]["_count"].(map[string]interface{})
	if !ok || cntMap["_all"] != float64(3) || cntMap["user_id"] != float64(2) {
		t.Fatalf("unexpected reshaped _count: %#v", grouped[0]["_count"])
	}
	sumMap, ok := grouped[0]["_sum"].(map[string]interface{})
	if !ok || sumMap["total"] != float64(500) {
		t.Fatalf("unexpected reshaped _sum: %#v", grouped[0]["_sum"])
	}

	// 2. SQLite offset-only pagination emits LIMIT -1 OFFSET 1 in both FindMany and GroupBy.
	sqliteAdapter, sqliteState := openMockAdapter(t, "sqlite-offset", "sqlite://test.db", nil)
	if _, err := sqliteAdapter.Table("Order").FindMany(ctx, &an5adapters.FindManyArgs{Skip: 2}); err != nil {
		t.Fatalf("SQLite FindMany offset-only failed: %v", err)
	}
	if _, err := sqliteAdapter.Table("Order").GroupBy(ctx, &an5adapters.GroupByArgs{By: []string{"status"}, Skip: 1}); err != nil {
		t.Fatalf("SQLite GroupBy offset-only failed: %v", err)
	}
	if !strings.Contains(sqliteState.queries[0].sql, "LIMIT -1 OFFSET 2") {
		t.Fatalf("SQLite FindMany must emit LIMIT -1 OFFSET 2, got: %s", sqliteState.queries[0].sql)
	}
	if !strings.Contains(sqliteState.queries[1].sql, "LIMIT -1 OFFSET 1") {
		t.Fatalf("SQLite GroupBy must emit LIMIT -1 OFFSET 1, got: %s", sqliteState.queries[1].sql)
	}

	// 2b. MySQL offset-only pagination emits LIMIT 18446744073709551615 OFFSET N in FindMany and GroupBy.
	mysqlAdapter, mysqlState := openMockAdapter(t, "mysql-offset", "mysql://root:pass@localhost:3306/app", nil)
	if _, err := mysqlAdapter.Table("Order").FindMany(ctx, &an5adapters.FindManyArgs{Skip: 2}); err != nil {
		t.Fatalf("MySQL FindMany offset-only failed: %v", err)
	}
	if _, err := mysqlAdapter.Table("Order").GroupBy(ctx, &an5adapters.GroupByArgs{By: []string{"status"}, Skip: 1}); err != nil {
		t.Fatalf("MySQL GroupBy offset-only failed: %v", err)
	}
	if !strings.Contains(mysqlState.queries[0].sql, "LIMIT 18446744073709551615 OFFSET 2") {
		t.Fatalf("MySQL FindMany must emit LIMIT 18446744073709551615 OFFSET 2, got: %s", mysqlState.queries[0].sql)
	}
	if !strings.Contains(mysqlState.queries[1].sql, "LIMIT 18446744073709551615 OFFSET 1") {
		t.Fatalf("MySQL GroupBy must emit LIMIT 18446744073709551615 OFFSET 1, got: %s", mysqlState.queries[1].sql)
	}

	// 3. Invalid HAVING clause must fail before querying DB.
	if _, err := sqliteAdapter.Table("Order").GroupBy(ctx, &an5adapters.GroupByArgs{
		By:     []string{"status"},
		Having: map[string]interface{}{"total": map[string]interface{}{"gt": 10}},
	}); err == nil {
		t.Fatal("expected GroupBy error for ungrouped scalar field in Having")
	}
}

func TestIncludePaginationFilteredCountAndSelectPreservation(t *testing.T) {
	ctx := context.Background()
	defer registerSampleRelationMetadata()()

	adapter, st := openMockAdapter(t, "sqlite-include-parity", "sqlite://test.db", func(query string, _ []driver.NamedValue) ([]string, [][]driver.Value) {
		switch {
		case strings.Contains(query, `FROM "users"`):
			return []string{"id", "email"}, [][]driver.Value{
				{int64(1), "alice@example.com"},
				{int64(2), "bob@example.com"},
			}
		case strings.Contains(query, `FROM "orders"`):
			if strings.Contains(query, `"status" = ?`) {
				return []string{"id", "user_id", "total", "status"}, [][]driver.Value{
					{int64(10), int64(1), int64(200), "paid"},
					{int64(12), int64(1), int64(300), "paid"},
					{int64(21), int64(2), int64(150), "paid"},
				}
			}
			return []string{"id", "user_id", "total", "status"}, [][]driver.Value{
				{int64(10), int64(1), int64(200), "paid"},
				{int64(11), int64(1), int64(50), "open"},
				{int64(12), int64(1), int64(300), "paid"},
				{int64(20), int64(2), int64(80), "open"},
				{int64(21), int64(2), int64(150), "paid"},
			}
		default:
			return nil, nil
		}
	})

	rows, err := adapter.Table("User").FindMany(ctx, &an5adapters.FindManyArgs{
		OrderBy: map[string]interface{}{"id": "asc"},
		Select:  []string{"email"},
		Include: map[string]interface{}{
			"orders": map[string]interface{}{
				"where":   map[string]interface{}{"user_id": map[string]interface{}{"in": []interface{}{1, 2}}},
				"orderBy": map[string]interface{}{"id": "asc"},
				"skip":    1,
				"take":    1,
				"select":  []string{"id", "total"},
				"include": map[string]interface{}{
					"user": map[string]interface{}{
						"select": []string{"email"},
					},
				},
			},
			"_count": map[string]interface{}{
				"select": map[string]interface{}{
					"orders": map[string]interface{}{
						"where": map[string]interface{}{"status": "paid"},
					},
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("FindMany with include/select/_count failed: %v", err)
	}
	if len(rows) != 2 {
		t.Fatalf("expected 2 users, got %d", len(rows))
	}

	// Verify parent SQL kept all columns so join key `id` remained available before projection.
	if !strings.HasPrefix(st.queries[0].sql, `SELECT * FROM "users"`) {
		t.Fatalf("parent query with Select+Include must fetch *, got: %s", st.queries[0].sql)
	}
	// Verify child query wrapped nested `where` in AND and did NOT emit global LIMIT/OFFSET.
	var orderIncludeSQL string
	for _, q := range st.queries {
		if strings.Contains(q.sql, `FROM "orders"`) && !strings.Contains(q.sql, `"status" = ?`) {
			orderIncludeSQL = q.sql
			break
		}
	}
	if orderIncludeSQL == "" || !strings.Contains(orderIncludeSQL, "AND") || strings.Contains(orderIncludeSQL, "LIMIT") || strings.Contains(orderIncludeSQL, "OFFSET") {
		t.Fatalf("unexpected child batch SQL: %s", orderIncludeSQL)
	}

	// Top-level Select must strip `id` while preserving included `orders` and `_count`.
	if _, hasID := rows[0]["id"]; hasID {
		t.Fatalf("expected top-level Select to omit `id`, got %#v", rows[0])
	}
	u0Count := rows[0]["_count"].(map[string]interface{})
	if u0Count["orders"] != 2 {
		t.Fatalf("expected filtered u0 _count.orders == 2, got %#v", u0Count)
	}
	u1Count := rows[1]["_count"].(map[string]interface{})
	if u1Count["orders"] != 1 {
		t.Fatalf("expected filtered u1 _count.orders == 1, got %#v", u1Count)
	}

	u0Orders := rows[0]["orders"].([]map[string]interface{})
	u1Orders := rows[1]["orders"].([]map[string]interface{})
	if len(u0Orders) != 1 || u0Orders[0]["id"] != int64(11) {
		t.Fatalf("expected u0 per-parent skip=1,take=1 to yield [order 11], got %#v", u0Orders)
	}
	if _, hasUID := u0Orders[0]["user_id"]; hasUID {
		t.Fatalf("expected nested Select to omit `user_id`, got %#v", u0Orders[0])
	}
	if nestedUser, ok := u0Orders[0]["user"].(map[string]interface{}); !ok || nestedUser["email"] != "alice@example.com" {
		t.Fatalf("expected preserved nested `user` relation on projected order, got %#v", u0Orders[0])
	}
	if len(u1Orders) != 1 || u1Orders[0]["id"] != int64(21) {
		t.Fatalf("expected u1 per-parent skip=1,take=1 to yield [order 21], got %#v", u1Orders)
	}

	// Verify take=0 short-circuits without querying child table.
	st.mu.Lock()
	st.queries = nil
	st.mu.Unlock()
	zeroRows, err := adapter.Table("User").FindMany(ctx, &an5adapters.FindManyArgs{
		Include: map[string]interface{}{"orders": map[string]interface{}{"take": 0}},
	})
	if err != nil {
		t.Fatalf("take=0 include failed: %v", err)
	}
	if len(zeroRows[0]["orders"].([]map[string]interface{})) != 0 || len(st.queries) != 1 {
		t.Fatalf("expected empty slice and only 1 parent query for take=0, got %d queries", len(st.queries))
	}

	// Negative take and unknown _count relation must fail.
	if _, err := adapter.Table("User").FindMany(ctx, &an5adapters.FindManyArgs{
		Include: map[string]interface{}{"orders": map[string]interface{}{"take": -1}},
	}); err == nil {
		t.Fatal("expected error for negative include.take")
	}
	if _, err := adapter.Table("User").FindMany(ctx, &an5adapters.FindManyArgs{
		Include: map[string]interface{}{"_count": map[string]interface{}{"select": map[string]interface{}{"bogus": true}}},
	}); err == nil {
		t.Fatal("expected error for unknown _count relation")
	}
}

func TestResolveIdFieldAndAutoIncrementCreate(t *testing.T) {
	defer func() { an5adapters.SetAdapterMetadata(an5adapters.AdapterMetadata{}) }()
	an5adapters.SetAdapterMetadata(an5adapters.AdapterMetadata{
		ModelToTable: map[string]string{"User": "users", "Order": "orders", "Custom": "customs"},
		ModelFields: map[string]interface{}{
			"Custom": map[string]interface{}{
				"ownerId": map[string]interface{}{"ts": "string"},
				"key":     map[string]interface{}{"ts": "string", "isId": true},
			},
			"User": []interface{}{
				map[string]interface{}{"name": "id", "ts": "number", "isId": true},
				map[string]interface{}{"name": "name", "ts": "string"},
			},
			"Order": []interface{}{
				map[string]interface{}{"name": "id", "ts": "number", "isId": true},
				map[string]interface{}{"name": "userId", "ts": "number"},
				map[string]interface{}{"name": "label", "ts": "string"},
			},
		},
		RelationMap: map[string]map[string]an5adapters.RelationDef{
			"User": {
				"orders": {ModelName: "Order", RelationType: "many", ForeignKey: "userId", LocalKey: "id"},
			},
		},
	})

	if name, typ := base.ResolveIdField("Custom"); name != "key" || typ != "string" {
		t.Fatalf("ResolveIdField(Custom) = (%q, %q), want (key, string)", name, typ)
	}
	if name, typ := base.ResolveIdField("User"); name != "id" || typ != "number" {
		t.Fatalf("ResolveIdField(User) = (%q, %q), want (id, number)", name, typ)
	}

	ctx := context.Background()

	// PostgreSQL: RETURNING * + nested child write + empty DEFAULT VALUES (does not mutate caller map)
	pgAdapter, pgState := openMockAdapter(t, "autoinc-pg", "postgres://u:p@localhost:5432/db", func(query string, _ []driver.NamedValue) ([]string, [][]driver.Value) {
		switch {
		case strings.Contains(query, `"users"`) && strings.Contains(query, "RETURNING *") && strings.Contains(query, "DEFAULT VALUES"):
			return []string{"id", "name"}, [][]driver.Value{{int64(3), "anon"}}
		case strings.Contains(query, `"users"`) && strings.Contains(query, "RETURNING *"):
			return []string{"id", "name"}, [][]driver.Value{{int64(2), "Repeat"}}
		case strings.Contains(query, `"orders"`) && strings.Contains(query, "RETURNING *"):
			return []string{"id", "userId", "label"}, [][]driver.Value{{int64(10), int64(2), "second-order"}}
		case strings.Contains(query, `FROM "orders"`):
			return []string{"id", "userId", "label"}, [][]driver.Value{{int64(10), int64(2), "second-order"}}
		default:
			return []string{"id"}, nil
		}
	})
	inputData := map[string]interface{}{
		"name":   "Repeat",
		"orders": map[string]interface{}{"create": []map[string]interface{}{{"label": "second-order"}}},
	}
	pgUser, err := pgAdapter.Table("User").Create(ctx, &an5adapters.CreateArgs{
		Data:    inputData,
		Include: map[string]interface{}{"orders": true},
	})
	if err != nil {
		t.Fatalf("postgres autoinc Create failed: %v", err)
	}
	if pgUser["id"] != int64(2) {
		t.Fatalf("postgres autoinc id = %#v, want 2", pgUser["id"])
	}
	if _, mutated := inputData["id"]; mutated {
		t.Fatal("Create must not mutate caller input map")
	}
	pgDefault, err := pgAdapter.Table("User").Create(ctx, &an5adapters.CreateArgs{Data: map[string]interface{}{}})
	if err != nil || pgDefault["id"] != int64(3) || pgDefault["name"] != "anon" {
		t.Fatalf("postgres empty DEFAULT VALUES = %#v, err=%v", pgDefault, err)
	}
	if !strings.Contains(pgState.queries[0].sql, `INSERT INTO "users" ("name") VALUES ($1) RETURNING *`) {
		t.Fatalf("unexpected postgres RETURNING SQL: %s", pgState.queries[0].sql)
	}
	if len(pgState.queries) < 2 || len(pgState.queries[1].args) < 2 || pgState.queries[1].args[1] != int64(2) && pgState.queries[1].args[0] != int64(2) {
		t.Fatalf("expected child insert to bind parent id 2, got args=%#v", pgState.queries[1])
	}

	// MSSQL: OUTPUT INSERTED.* and trigger fallback -> INSERT + DESC fallback
	mssqlAdapter, mssqlState := openMockAdapter(t, "autoinc-mssql", "Server=localhost;Database=app;", func(query string, _ []driver.NamedValue) ([]string, [][]driver.Value) {
		if strings.Contains(query, "OUTPUT INSERTED.*") {
			return []string{"id", "name"}, [][]driver.Value{{int64(12), "Grace"}}
		}
		return []string{"id"}, nil
	})
	mssqlUser, err := mssqlAdapter.Table("User").Create(ctx, &an5adapters.CreateArgs{Data: map[string]interface{}{"name": "Grace"}})
	if err != nil || mssqlUser["id"] != int64(12) {
		t.Fatalf("mssql OUTPUT INSERTED Create = %#v, err=%v", mssqlUser, err)
	}
	if !strings.Contains(mssqlState.queries[0].sql, "OUTPUT INSERTED.* VALUES (@p1)") {
		t.Fatalf("unexpected mssql OUTPUT INSERTED sql: %s", mssqlState.queries[0].sql)
	}

	mssqlTriggerAdapter, mssqlTriggerState := openMockAdapter(t, "autoinc-mssql-trigger", "Server=localhost;Database=app;", func(query string, _ []driver.NamedValue) ([]string, [][]driver.Value) {
		if strings.HasPrefix(query, "SELECT") {
			return []string{"id", "name"}, [][]driver.Value{{int64(15), "Triggered"}}
		}
		return []string{"id"}, nil
	})
	mssqlTriggerState.queryErrFn = func(query string) error {
		if strings.Contains(query, "OUTPUT INSERTED.*") {
			return contextError("The target table 'users' of the DML statement cannot have any enabled triggers if the statement contains an OUTPUT clause without an INTO clause.")
		}
		return nil
	}
	triggered, err := mssqlTriggerAdapter.Table("User").Create(ctx, &an5adapters.CreateArgs{Data: map[string]interface{}{"name": "Triggered"}})
	if err != nil || triggered["id"] != int64(15) {
		t.Fatalf("mssql trigger fallback Create = %#v, err=%v", triggered, err)
	}
	if len(mssqlTriggerState.execs) != 1 || mssqlTriggerState.execs[0].sql != "INSERT INTO [users] ([name]) VALUES (@p1)" {
		t.Fatalf("unexpected mssql fallback execs: %#v", mssqlTriggerState.execs)
	}
	if len(mssqlTriggerState.queries) < 2 || !strings.Contains(mssqlTriggerState.queries[1].sql, "ORDER BY [id] DESC") {
		t.Fatalf("expected mssql fallback SELECT to order DESC by id: %#v", mssqlTriggerState.queries)
	}

	// MySQL: LastInsertId() lookup and () VALUES () for empty Data
	mysqlAdapter, mysqlState := openMockAdapter(t, "autoinc-mysql", "mysql://root:pass@localhost:3306/app", func(query string, args []driver.NamedValue) ([]string, [][]driver.Value) {
		return []string{"id", "name"}, [][]driver.Value{{args[0].Value, "Linus"}}
	})
	mysqlState.execFn = func(query string, _ []driver.NamedValue) (driver.Result, error) {
		if strings.Contains(query, "() VALUES ()") {
			return mockExecResult(6), nil
		}
		return mockExecResult(5), nil
	}
	mysqlUser, err := mysqlAdapter.Table("User").Create(ctx, &an5adapters.CreateArgs{Data: map[string]interface{}{"name": "Linus"}})
	if err != nil || mysqlUser["id"] != int64(5) {
		t.Fatalf("mysql LastInsertId Create = %#v, err=%v", mysqlUser, err)
	}
	mysqlEmpty, err := mysqlAdapter.Table("User").Create(ctx, &an5adapters.CreateArgs{Data: map[string]interface{}{}})
	if err != nil || mysqlEmpty["id"] != int64(6) {
		t.Fatalf("mysql empty Create = %#v, err=%v", mysqlEmpty, err)
	}
	if mysqlState.execs[1].sql != "INSERT INTO `users` () VALUES ()" {
		t.Fatalf("unexpected mysql empty insert sql: %s", mysqlState.execs[1].sql)
	}

	// SQLite stub returning empty rows on INSERT ... RETURNING * -> falls back with ORDER BY id DESC
	sqliteStub, sqliteState := openMockAdapter(t, "autoinc-sqlite-stub", "sqlite://test.db", func(query string, _ []driver.NamedValue) ([]string, [][]driver.Value) {
		if strings.HasPrefix(query, "SELECT") {
			return []string{"id", "name"}, [][]driver.Value{{int64(2), "Dup"}}
		}
		return []string{"id"}, nil
	})
	sqliteUser, err := sqliteStub.Table("User").Create(ctx, &an5adapters.CreateArgs{Data: map[string]interface{}{"name": "Dup"}})
	if err != nil || sqliteUser["id"] != int64(2) {
		t.Fatalf("sqlite stub fallback Create = %#v, err=%v", sqliteUser, err)
	}
	if len(sqliteState.queries) < 2 || !strings.Contains(sqliteState.queries[1].sql, `ORDER BY "id" DESC`) {
		t.Fatalf("expected sqlite fallback SELECT to order DESC by id: %#v", sqliteState.queries)
	}
}

func TestWriteParityProjectionsSkipDuplicatesAndStringIdTypes(t *testing.T) {
	ctx := context.Background()

	// SkipDuplicates skips only dialect-specific unique/primary-key errors.
	dupCases := []struct {
		name string
		dsn  string
		dup  string
		non  string
	}{
		{"postgres", "postgres://u:p@localhost:5432/app", "ERROR: duplicate key value violates unique constraint (23505)", "connection reset by peer"},
		{"mysql", "mysql://u:p@localhost:3306/app", "Error 1062: Duplicate entry 'a' for key 'PRIMARY'", "Error 1048: Column 'name' cannot be null"},
		{"mssql", "sqlserver://localhost:1433;database=app", "Violation of PRIMARY KEY constraint (2627)", "Cannot insert the value NULL into column 'name'"},
	}
	for _, tc := range dupCases {
		adapter, state := openMockAdapter(t, "dup-"+tc.name, tc.dsn, nil)
		base.SetAdapterMetadata(base.AdapterMetadata{
			ModelToTable: map[string]string{"Item": "items"},
			ModelFields: map[string]interface{}{
				"Item": []map[string]interface{}{{"name": "id", "sql": "INT", "isId": true}},
			},
		})
		state.execFn = func(string, []driver.NamedValue) (driver.Result, error) {
			return nil, contextError(tc.dup)
		}
		state.queryFn = func(string, []driver.NamedValue) ([]string, [][]driver.Value) {
			return []string{"id"}, nil
		}
		res, err := adapter.Table("Item").CreateMany(ctx, &an5adapters.CreateManyArgs{
			Data:           []map[string]interface{}{{"id": 1}},
			SkipDuplicates: true,
		})
		if err != nil || res["count"] != int64(0) {
			t.Fatalf("%s expected duplicate error skipped, got res=%#v err=%v", tc.name, res, err)
		}
		state.execFn = func(string, []driver.NamedValue) (driver.Result, error) {
			return nil, contextError(tc.non)
		}
		if _, err := adapter.Table("Item").CreateMany(ctx, &an5adapters.CreateManyArgs{
			Data:           []map[string]interface{}{{"id": 1}},
			SkipDuplicates: true,
		}); err == nil {
			t.Fatalf("%s expected non-duplicate error %q to propagate", tc.name, tc.non)
		}
	}

	// Non-string/substring-only PK types must not trigger UUID generation.
	base.SetAdapterMetadata(base.AdapterMetadata{
		ModelToTable: map[string]string{"StructItem": "struct_items"},
		ModelFields: map[string]interface{}{
			"StructItem": []map[string]interface{}{
				{"name": "id", "sql": "struct", "isId": true},
				{"name": "label", "sql": "TEXT"},
			},
		},
	})
	nonStrAdapter, nonStrState := openMockAdapter(t, "non-str-pk", "sqlite://test.db", func(string, []driver.NamedValue) ([]string, [][]driver.Value) {
		return []string{"id", "label"}, [][]driver.Value{{int64(1), "ok"}}
	})
	if _, err := nonStrAdapter.Table("StructItem").Create(ctx, &an5adapters.CreateArgs{Data: map[string]interface{}{"label": "ok"}}); err != nil {
		t.Fatalf("StructItem Create: %v", err)
	}
	if len(nonStrState.queries) == 0 || !strings.Contains(nonStrState.queries[0].sql, "RETURNING *") {
		t.Fatalf("expected non-string PK type 'struct' to use RETURNING * without UUID generation: %#v", nonStrState.queries)
	}

	base.SetAdapterMetadata(base.AdapterMetadata{
		ModelToTable: map[string]string{"Author": "authors", "Book": "books"},
		ModelFields: map[string]interface{}{
			"Author": []map[string]interface{}{
				{"name": "id", "sql": "NVARCHAR(64)", "isId": true},
				{"name": "name", "sql": "TEXT"},
			},
			"Book": []map[string]interface{}{
				{"name": "id", "sql": "CHAR(36)?", "isId": true},
				{"name": "title", "sql": "TEXT"},
				{"name": "authorId", "sql": "NVARCHAR(64)"},
			},
		},
		RelationMap: map[string]map[string]base.RelationDef{
			"Author": {
				"books": {ModelName: "Book", RelationType: "many", ForeignKey: "authorId", LocalKey: "id"},
			},
		},
	})
	defer base.SetAdapterMetadata(base.AdapterMetadata{})

	var lastBookInsertArgs []driver.NamedValue
	var adaID string
	authorRows := map[string]map[string]interface{}{}
	adapter, state := openMockAdapter(t, "write-parity-sqlite", "sqlite://test.db", nil)
	state.queryFn = func(query string, args []driver.NamedValue) ([]string, [][]driver.Value) {
		switch {
		case strings.HasPrefix(query, `INSERT INTO "authors"`) && strings.Contains(query, "RETURNING *"):
			id := args[0].Value.(string)
			name := args[1].Value.(string)
			authorRows[id] = map[string]interface{}{"id": id, "name": name}
			return []string{"id", "name"}, [][]driver.Value{{id, name}}
		case strings.HasPrefix(query, `SELECT`) && strings.Contains(query, `"authors"`):
			if len(args) > 0 {
				id := args[0].Value.(string)
				if r, ok := authorRows[id]; ok {
					return []string{"id", "name"}, [][]driver.Value{{r["id"], r["name"]}}
				}
				return []string{"id", "name"}, nil
			}
			var out [][]driver.Value
			for _, r := range authorRows {
				out = append(out, []driver.Value{r["id"], r["name"]})
			}
			return []string{"id", "name"}, out
		case strings.HasPrefix(query, `SELECT`) && strings.Contains(query, `"books"`):
			if adaID != "" && len(args) > 0 && args[0].Value == adaID {
				return []string{"id", "title", "authorId"}, [][]driver.Value{
					{"b2", "Engines", adaID},
					{"b1", "Notes", adaID},
				}
			}
			return []string{"id", "title", "authorId"}, nil
		}
		return []string{"id"}, nil
	}
	state.execFn = func(query string, args []driver.NamedValue) (driver.Result, error) {
		if strings.HasPrefix(query, `INSERT INTO "authors"`) {
			if len(args) < 2 {
				return nil, contextError("NOT NULL constraint failed: authors.name")
			}
			id := args[0].Value.(string)
			name := args[1].Value.(string)
			authorRows[id] = map[string]interface{}{"id": id, "name": name}
			return mockExecResult(1), nil
		}
		if strings.HasPrefix(query, `INSERT INTO "books"`) {
			lastBookInsertArgs = args
			for _, a := range args {
				if a.Value == "dup" {
					return nil, contextError("UNIQUE constraint failed: books.id")
				}
			}
			return mockExecResult(1), nil
		}
		if strings.HasPrefix(query, `UPDATE "authors"`) {
			if len(args) >= 2 {
				id := args[len(args)-1].Value.(string)
				if r, ok := authorRows[id]; ok {
					r["name"] = args[0].Value.(string)
				}
			}
			return mockExecResult(1), nil
		}
		if strings.HasPrefix(query, `DELETE FROM "authors"`) {
			if len(args) > 0 {
				delete(authorRows, args[0].Value.(string))
			}
			return mockExecResult(1), nil
		}
		return mockExecResult(1), nil
	}

	authors := adapter.Table("Author")
	books := adapter.Table("Book")

	ada, err := authors.Create(ctx, &an5adapters.CreateArgs{Data: map[string]interface{}{"name": "Ada"}})
	var ok bool
	adaID, ok = ada["id"].(string)
	if err != nil || !ok || len(adaID) != 36 {
		t.Fatalf("expected generated UUID PK for NVARCHAR(64), got %#v err=%v", ada, err)
	}

	res, err := books.CreateMany(ctx, &an5adapters.CreateManyArgs{
		Data: []map[string]interface{}{
			{"id": "b1", "title": "Notes", "authorId": adaID},
			{"id": "dup", "title": "Dup", "authorId": adaID},
			{"title": "Engines", "authorId": adaID},
		},
		SkipDuplicates: true,
	})
	if err != nil || res["count"] != int64(2) {
		t.Fatalf("CreateMany skipDuplicates = %#v err=%v", res, err)
	}
	if len(lastBookInsertArgs) == 0 {
		t.Fatalf("expected CHAR(36)? Book row to execute INSERT with generated UUID")
	}

	if _, err := authors.CreateMany(ctx, &an5adapters.CreateManyArgs{
		Data:           []map[string]interface{}{{"id": "bad-author"}},
		SkipDuplicates: true,
	}); err == nil {
		t.Fatalf("expected NOT NULL constraint error to propagate even with SkipDuplicates=true")
	}

	upsertedNew, err := authors.Upsert(ctx, &an5adapters.UpsertArgs{
		Where:  map[string]interface{}{"id": "grace-id"},
		Create: map[string]interface{}{"id": "grace-id", "name": "Grace"},
		Update: map[string]interface{}{"name": "Grace Updated"},
		Select: map[string]bool{"name": true},
	})
	if err != nil || len(upsertedNew) != 1 || upsertedNew["name"] != "Grace" {
		t.Fatalf("Upsert create select = %#v err=%v", upsertedNew, err)
	}

	upsertedExisting, err := authors.Upsert(ctx, &an5adapters.UpsertArgs{
		Where:   map[string]interface{}{"id": "grace-id"},
		Create:  map[string]interface{}{"id": "grace-id", "name": "Ignored"},
		Update:  map[string]interface{}{"name": "Grace Updated"},
		Include: map[string]interface{}{"books": true},
	})
	if err != nil || upsertedExisting["name"] != "Grace Updated" {
		t.Fatalf("Upsert update include = %#v err=%v", upsertedExisting, err)
	}
	if _, ok := upsertedExisting["books"]; !ok {
		t.Fatalf("expected books key on upserted author: %#v", upsertedExisting)
	}

	deleted, err := authors.Delete(ctx, &an5adapters.DeleteArgs{
		Where:   map[string]interface{}{"id": adaID},
		Include: map[string]interface{}{"books": map[string]interface{}{"orderBy": map[string]interface{}{"title": "asc"}}},
	})
	if err != nil || deleted["name"] != "Ada" {
		t.Fatalf("Delete include = %#v err=%v", deleted, err)
	}
	if gotBooks, ok := deleted["books"].([]map[string]interface{}); !ok || len(gotBooks) != 2 || gotBooks[0]["title"] != "Engines" || gotBooks[1]["title"] != "Notes" {
		t.Fatalf("expected hydrated books before delete, got %#v", deleted["books"])
	}

	if _, err := authors.Delete(ctx, &an5adapters.DeleteArgs{Where: map[string]interface{}{}}); err == nil {
		t.Fatalf("expected empty Delete where filter to return error")
	}
}

type contextError string

func (e contextError) Error() string { return string(e) }

type vectorStubCall struct {
	method string
	uri    string
	body   map[string]interface{}
}

type vectorMockHTTP struct {
	calls   []vectorStubCall
	handler func(req *http.Request, body map[string]interface{}) (int, string)
}

func (m *vectorMockHTTP) Do(req *http.Request) (*http.Response, error) {
	var body map[string]interface{}
	if req.Body != nil {
		raw, _ := io.ReadAll(req.Body)
		if len(raw) > 0 {
			_ = json.Unmarshal(raw, &body)
		}
	}
	m.calls = append(m.calls, vectorStubCall{method: req.Method, uri: req.URL.RequestURI(), body: body})
	status, payload := m.handler(req, body)
	return &http.Response{
		StatusCode: status,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(bytes.NewBufferString(payload)),
	}, nil
}

func TestVectorStoreIntegrationOnlySidecarAndFallback(t *testing.T) {
	ctx := context.Background()

	// 1. Vector-only adapter (nil *sql.DB): Connect/VectorSearch succeed without panicking,
	//    while relational-only calls fail cleanly instead of dereferencing a nil DB.
	onlyHTTP := &vectorMockHTTP{
		handler: func(req *http.Request, body map[string]interface{}) (int, string) {
			switch req.URL.RequestURI() {
			case "/health":
				return 200, `{"status":"ok"}`
			case "/api/search", "/api/collections/docs_only/search":
				return 200, `{"results":[{"id":42,"distance":0.12,"metadata":{"an5Id":"d42","an5Model":"Document","title":"Guide"}}]}`
			default:
				return 404, `{"error":"unexpected route"}`
			}
		},
	}
	onlyStore := vector.NewNBaseClient("http://localhost:1307", "", onlyHTTP)
	onlyAdapter := &an5adapters.An5Adapter{
		Dialect:         an5adapters.DialectSqlite,
		VectorStore:     onlyStore,
		VectorStoreOnly: true,
	}
	if err := onlyAdapter.Connect(ctx); err != nil {
		t.Fatalf("VectorStoreOnly Connect failed: %v", err)
	}
	if _, err := onlyAdapter.QueryRaw(ctx, "SELECT 1"); err == nil {
		t.Fatalf("expected QueryRaw on vector-only adapter to fail cleanly")
	}
	if _, err := onlyAdapter.ExecuteRaw(ctx, "DELETE FROM docs"); err == nil {
		t.Fatalf("expected ExecuteRaw on vector-only adapter to fail cleanly")
	}
	if err := onlyAdapter.Transaction(ctx, func(_ *sql.Tx) error { return nil }); err == nil {
		t.Fatalf("expected Transaction on vector-only adapter to fail cleanly")
	}
	if _, err := onlyAdapter.Table("Document").IndexVectors(ctx, nil); err == nil {
		t.Fatalf("expected IndexVectors on vector-only adapter to fail cleanly")
	}

	onlyHits, err := onlyAdapter.Table("Document").VectorSearch(ctx, &an5adapters.VectorSearchArgs{
		Vector:     []float64{1, 0, 0},
		Take:       3,
		Collection: "docs_only",
	})
	if err != nil {
		t.Fatalf("VectorStoreOnly VectorSearch failed: %v", err)
	}
	if len(onlyHits) != 1 || onlyHits[0]["id"] != "Document:d42" || onlyHits[0]["title"] != "Guide" || onlyHits[0]["distance"] != 0.12 {
		t.Fatalf("unexpected VectorStoreOnly hits: %#v", onlyHits)
	}

	// Direct An5Adapter.VectorSearch must also avoid nil-DB panics in VectorStoreOnly mode.
	directHits, err := onlyAdapter.VectorSearch(ctx, "Document", []float64{1, 0, 0}, 2, "", "embedding", "cosine")
	if err != nil {
		t.Fatalf("direct VectorStoreOnly VectorSearch error: %v", err)
	}
	if len(directHits) != 1 {
		t.Fatalf("expected 1 direct hit on vector-only adapter, got %#v", directHits)
	}

	// 2. Sidecar relational DB + attached VectorStore: IndexVectors & hydrated VectorSearch.
	base.SetAdapterMetadata(base.AdapterMetadata{
		ModelToTable: map[string]string{"Document": "documents"},
		ModelFields: map[string]interface{}{
			"Document": map[string]interface{}{
				"id":        map[string]interface{}{"ts": "string", "sql": "TEXT", "isId": true},
				"title":     map[string]interface{}{"ts": "string", "sql": "TEXT"},
				"embedding": map[string]interface{}{"ts": "number[] | string", "sql": "VECTOR(3)"},
			},
		},
	})
	defer base.SetAdapterMetadata(base.AdapterMetadata{})

	sidecarAdapter, st := openMockAdapter(t, "vector-sidecar", "sqlite:vector-sidecar.db", nil)
	defer sidecarAdapter.Disconnect()
	embA := base.EncodeVector([]float64{1, 0, 0})
	embB := base.EncodeVector([]float64{0, 1, 0})
	st.queryFn = func(query string, args []driver.NamedValue) ([]string, [][]driver.Value) {
		if strings.Contains(query, "WHERE") && strings.Contains(query, "IN (") {
			// Intentionally return d1 before d2 to verify VectorSearch restores vector rank order [d2, d1].
			return []string{"id", "title", "embedding"}, [][]driver.Value{
				{"d1", "Doc One", embA},
				{"d2", "Doc Two", embB},
			}
		}
		return []string{"id", "title", "embedding"}, [][]driver.Value{
			{"d1", "Doc One", embA},
			{"d2", "Doc Two", embB},
		}
	}

	sidecarFail := false
	sidecarHTTP := &vectorMockHTTP{
		handler: func(req *http.Request, body map[string]interface{}) (int, string) {
			if sidecarFail {
				return 503, `{"error":"nbase temporarily unavailable"}`
			}
			switch req.URL.RequestURI() {
			case "/api/collections/docs_col/vectors":
				return 200, `{"added":1}`
			case "/api/collections/docs_col/search":
				return 200, `{"results":[{"id":2,"distance":0.05,"metadata":{"an5Id":"d2","an5Model":"Document"}},{"id":1,"distance":0.25,"metadata":{"an5Id":"d1","an5Model":"Document"}}]}`
			case "/api/collections/docs_col/search/text":
				return 200, `{"results":[{"id":1,"distance":0.11,"metadata":{"an5Id":"d1","an5Model":"Document"}}]}`
			case "/api/collections/docs_col/search/hybrid":
				return 200, `{"results":[{"id":2,"distance":0.02,"metadata":{"an5Id":"d2","an5Model":"Document"}},{"id":1,"distance":0.09,"metadata":{"an5Id":"d1","an5Model":"Document"}}]}`
			default:
				return 404, `{"error":"unexpected route"}`
			}
		},
	}
	sidecarStore := vector.NewNBaseClient("http://localhost:1307", "", sidecarHTTP)
	sidecarAdapter.SetVectorStore(sidecarStore)

	idxRes, err := sidecarAdapter.Table("Document").IndexVectors(ctx, &an5adapters.IndexVectorsArgs{
		VectorField: "embedding",
		TextField:   "title",
		BatchSize:   1,
		Collection:  "docs_col",
	})
	if err != nil {
		t.Fatalf("IndexVectors failed: %v", err)
	}
	if idxRes["indexed"] != 2 {
		t.Fatalf("expected 2 indexed vectors across 2 batches, got %#v", idxRes)
	}
	if len(sidecarHTTP.calls) != 2 || sidecarHTTP.calls[0].uri != "/api/collections/docs_col/vectors" {
		t.Fatalf("unexpected IndexVectors HTTP calls: %#v", sidecarHTTP.calls)
	}
	if vectorsSlice, ok := sidecarHTTP.calls[0].body["vectors"].([]interface{}); !ok || vectorsSlice[0].(map[string]interface{})["text"] != "Doc One" {
		t.Fatalf("expected IndexVectors TextField forwarded as text: %#v", sidecarHTTP.calls[0].body)
	}

	sidecarHits, err := sidecarAdapter.Table("Document").VectorSearch(ctx, &an5adapters.VectorSearchArgs{
		Vector:     []float64{0, 1, 0},
		Take:       2,
		Collection: "docs_col",
	})
	if err != nil {
		t.Fatalf("sidecar VectorSearch failed: %v", err)
	}
	if len(sidecarHits) != 2 || sidecarHits[0]["id"] != "d2" || sidecarHits[1]["id"] != "d1" {
		t.Fatalf("expected vector rank order [d2, d1], got %#v", sidecarHits)
	}
	if sidecarHits[0]["distance"] != 0.05 || sidecarHits[0]["title"] != "Doc Two" {
		t.Fatalf("expected hydrated row fields and distance on first hit: %#v", sidecarHits[0])
	}
	if vec, ok := sidecarHits[0]["embedding"].([]float64); !ok || len(vec) != 3 || vec[1] != 1 {
		t.Fatalf("expected decoded embedding vector on hydrated hit: %#v", sidecarHits[0]["embedding"])
	}

	rerank := true
	alpha := 0.7
	rrfK := 60
	txtHits, err := sidecarAdapter.Table("Document").VectorSearch(ctx, &an5adapters.VectorSearchArgs{
		Text:        "Doc One",
		Take:        2,
		Rerank:      &rerank,
		IncludeText: true,
		Collection:  "docs_col",
	})
	if err != nil || len(txtHits) != 1 || txtHits[0]["id"] != "d1" {
		t.Fatalf("text VectorSearch failed: %#v err=%v", txtHits, err)
	}
	hybHits, err := sidecarAdapter.Table("Document").VectorSearch(ctx, &an5adapters.VectorSearchArgs{
		Vector:      []float64{0, 1, 0},
		Text:        "Doc Two",
		Take:        2,
		Alpha:       &alpha,
		RrfK:        &rrfK,
		Rerank:      &rerank,
		IncludeText: true,
		Collection:  "docs_col",
	})
	if err != nil || len(hybHits) != 2 || hybHits[0]["id"] != "d2" {
		t.Fatalf("hybrid VectorSearch failed: %#v err=%v", hybHits, err)
	}
	lastCall := sidecarHTTP.calls[len(sidecarHTTP.calls)-1]
	if lastCall.uri != "/api/collections/docs_col/search/hybrid" || lastCall.body["alpha"] != 0.7 {
		t.Fatalf("expected hybrid payload alpha=0.7, got %#v", lastCall)
	}

	// Non-NBase stores reject text/hybrid queries rather than silently ignoring text.
	sidecarAdapter.SetVectorStore(vector.NewQdrantClient("http://localhost:6333", "docs", "", sidecarHTTP))
	if _, err := sidecarAdapter.Table("Document").VectorSearch(ctx, &an5adapters.VectorSearchArgs{
		Vector: []float64{1, 0, 0},
		Text:   "Doc One",
	}); err == nil {
		t.Fatalf("expected non-NBase hybrid VectorSearch to return an error")
	}
	sidecarAdapter.SetVectorStore(sidecarStore)

	// 3. VectorProviderError fallback: if external store fails, sidecar falls back to SQL/in-memory ranking.
	sidecarFail = true
	fallbackHits, err := sidecarAdapter.Table("Document").VectorSearch(ctx, &an5adapters.VectorSearchArgs{
		Vector:         []float64{1, 0, 0},
		Take:           1,
		VectorField:    "embedding",
		DistanceMetric: "cosine",
		Collection:     "docs_col",
	})
	if err != nil {
		t.Fatalf("fallback VectorSearch failed: %v", err)
	}
	if len(fallbackHits) != 1 || fallbackHits[0]["id"] != "d1" {
		t.Fatalf("expected SQL/in-memory fallback to rank d1 closest to [1,0,0], got %#v", fallbackHits)
	}
}
