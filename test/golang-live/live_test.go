package golanglive_test

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"
	"testing"

	an5adapters "an5adapters"
	"an5adapters/base"
	_ "github.com/go-sql-driver/mysql"
	_ "github.com/jackc/pgx/v5/stdlib"
	_ "github.com/microsoft/go-mssqldb"
)

func randomHex(nBytes int) string {
	buf := make([]byte, nBytes)
	if _, err := rand.Read(buf); err != nil {
		return "fallback0001"
	}
	return hex.EncodeToString(buf)
}

func intVal(v interface{}) int64 {
	switch n := v.(type) {
	case int64:
		return n
	case int32:
		return int64(n)
	case int:
		return int64(n)
	case float64:
		return int64(n)
	case float32:
		return int64(n)
	case []byte:
		var out int64
		_, _ = fmt.Sscanf(string(n), "%d", &out)
		return out
	case string:
		var out int64
		_, _ = fmt.Sscanf(n, "%d", &out)
		return out
	default:
		return 0
	}
}

func strVal(v interface{}) string {
	if v == nil {
		return ""
	}
	if b, ok := v.([]byte); ok {
		return string(b)
	}
	return fmt.Sprintf("%v", v)
}

func sortedNames(rows []map[string]interface{}, key string) []string {
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		if r[key] != nil {
			out = append(out, strVal(r[key]))
		}
	}
	sort.Strings(out)
	return out
}

func assertNames(t *testing.T, label string, rows []map[string]interface{}, key string, want ...string) {
	t.Helper()
	got := sortedNames(rows, key)
	wantSorted := append([]string(nil), want...)
	sort.Strings(wantSorted)
	if strings.Join(got, ",") != strings.Join(wantSorted, ",") {
		t.Fatalf("%s: got %v, want %v", label, got, wantSorted)
	}
}

func TestLivePostgresAndMssqlAdapter(t *testing.T) {
	requireLive := os.Getenv("REQUIRE_LIVE_DB") == "1"
	pgUrl := strings.TrimSpace(os.Getenv("POSTGRES_DATABASE_URL"))
	mysqlUrl := strings.TrimSpace(os.Getenv("MYSQL_DATABASE_URL"))
	mssqlUrl := strings.TrimSpace(os.Getenv("MSSQL_DATABASE_URL"))

	if pgUrl == "" && mysqlUrl == "" && mssqlUrl == "" && !requireLive {
		t.Skip("POSTGRES_DATABASE_URL / MYSQL_DATABASE_URL / MSSQL_DATABASE_URL not set")
	}

	if pgUrl != "" {
		t.Run("PostgreSQL", func(t *testing.T) {
			runLiveAdapterSuite(t, "PostgreSQL", pgUrl, base.DialectPostgres, "pgx")
		})
	} else if requireLive {
		t.Fatal("POSTGRES_DATABASE_URL is required when REQUIRE_LIVE_DB=1")
	}

	if mysqlUrl != "" {
		t.Run("MySQL", func(t *testing.T) {
			runLiveAdapterSuite(t, "MySQL", mysqlUrl, base.DialectMysql, "mysql")
		})
	} else if requireLive {
		t.Fatal("MYSQL_DATABASE_URL is required when REQUIRE_LIVE_DB=1")
	}

	if mssqlUrl != "" {
		t.Run("SQLServer", func(t *testing.T) {
			runLiveAdapterSuite(t, "SQL Server", mssqlUrl, base.DialectMssql, "sqlserver")
		})
	} else if requireLive {
		t.Fatal("MSSQL_DATABASE_URL is required when REQUIRE_LIVE_DB=1")
	}
}

func runLiveAdapterSuite(t *testing.T, label, connStr string, expectedDialect base.Dialect, driverName string) {
	t.Helper()
	ctx := context.Background()

	dsn, dialect := an5adapters.NormalizeDsn(connStr)
	if dialect != expectedDialect {
		t.Fatalf("%s: NormalizeDsn dialect = %v, want %v", label, dialect, expectedDialect)
	}

	db, err := sql.Open(driverName, dsn)
	if err != nil {
		t.Fatalf("%s: sql.Open(%s): %v", label, driverName, err)
	}
	defer db.Close()
	if err := db.PingContext(ctx); err != nil {
		t.Fatalf("%s: PingContext: %v", label, err)
	}

	suffix := randomHex(6)
	usersTbl := "an5_go_adap_users_" + suffix
	postsTbl := "an5_go_adap_posts_" + suffix
	profilesTbl := "an5_go_adap_profiles_" + suffix
	activeView := "an5_go_adap_active_" + suffix

	q := func(name string) string { return base.QuoteIdentifier(name, dialect) }
	qUsers, qPosts, qProfiles, qView := q(usersTbl), q(postsTbl), q(profilesTbl), q(activeView)

	t.Cleanup(func() {
		if dialect == base.DialectMssql {
			_, _ = db.ExecContext(ctx, fmt.Sprintf("IF OBJECT_ID('%s', 'V') IS NOT NULL DROP VIEW %s", activeView, qView))
			for _, tbl := range []string{postsTbl, profilesTbl, usersTbl} {
				_, _ = db.ExecContext(ctx, fmt.Sprintf("IF OBJECT_ID('%s', 'U') IS NOT NULL DROP TABLE %s", tbl, q(tbl)))
			}
		} else {
			_, _ = db.ExecContext(ctx, "DROP VIEW IF EXISTS "+qView)
			for _, tbl := range []string{qPosts, qProfiles, qUsers} {
				_, _ = db.ExecContext(ctx, "DROP TABLE IF EXISTS "+tbl)
			}
		}
		an5adapters.SetAdapterMetadata(an5adapters.AdapterMetadata{})
	})

	an5adapters.SetAdapterMetadata(an5adapters.AdapterMetadata{
		ModelToTable: map[string]string{
			"User":    usersTbl,
			"Post":    postsTbl,
			"Profile": profilesTbl,
		},
		ModelFields: map[string]interface{}{
			"User": []interface{}{
				map[string]interface{}{"name": "id", "isId": true},
				map[string]interface{}{"name": "name"},
				map[string]interface{}{"name": "score"},
			},
			"Post": []interface{}{
				map[string]interface{}{"name": "id", "isId": true},
				map[string]interface{}{"name": "title"},
				map[string]interface{}{"name": "published"},
				map[string]interface{}{"name": "authorId"},
			},
			"Profile": []interface{}{
				map[string]interface{}{"name": "id", "isId": true},
				map[string]interface{}{"name": "bio"},
				map[string]interface{}{"name": "userId"},
			},
		},
		RelationMap: map[string]map[string]an5adapters.RelationDef{
			"User": {
				"posts":   {ModelName: "Post", RelationType: "many", ForeignKey: "authorId", LocalKey: "id"},
				"profile": {ModelName: "Profile", RelationType: "one", ForeignKey: "userId", LocalKey: "id"},
			},
			"Post": {
				"author": {ModelName: "User", RelationType: "one", ForeignKey: "authorId", LocalKey: "id"},
			},
			"Profile": {
				"user": {ModelName: "User", RelationType: "one", ForeignKey: "userId", LocalKey: "id"},
			},
		},
	})

	strCol := "TEXT"
	if dialect == base.DialectMssql {
		strCol = "NVARCHAR(255)"
	} else if dialect == base.DialectMysql {
		strCol = "VARCHAR(191)"
	}

	if _, err := db.ExecContext(ctx, fmt.Sprintf("CREATE TABLE %s (%s %s PRIMARY KEY, %s %s, %s INT)", qUsers, q("id"), strCol, q("name"), strCol, q("score"))); err != nil {
		t.Fatalf("%s create users: %v", label, err)
	}
	if _, err := db.ExecContext(ctx, fmt.Sprintf("CREATE TABLE %s (%s %s PRIMARY KEY, %s %s, %s INT, %s %s)", qPosts, q("id"), strCol, q("title"), strCol, q("published"), q("authorId"), strCol)); err != nil {
		t.Fatalf("%s create posts: %v", label, err)
	}
	if _, err := db.ExecContext(ctx, fmt.Sprintf("CREATE TABLE %s (%s %s PRIMARY KEY, %s %s, %s %s)", qProfiles, q("id"), strCol, q("bio"), strCol, q("userId"), strCol)); err != nil {
		t.Fatalf("%s create profiles: %v", label, err)
	}
	if _, err := db.ExecContext(ctx, fmt.Sprintf("CREATE VIEW %s AS SELECT %s, %s, %s FROM %s WHERE %s >= 50", qView, q("id"), q("name"), q("score"), qUsers, q("score"))); err != nil {
		t.Fatalf("%s create view: %v", label, err)
	}

	adapter := an5adapters.NewAn5Adapter(db, connStr)
	users := adapter.Table("User")
	posts := adapter.Table("Post")
	profiles := adapter.Table("Profile")

	for _, u := range []map[string]interface{}{
		{"id": "u1", "name": "Alice", "score": 100},
		{"id": "u2", "name": "Bob", "score": 50},
		{"id": "u3", "name": "Charlie", "score": 10},
	} {
		if _, err := users.Create(ctx, &an5adapters.CreateArgs{Data: u}); err != nil {
			t.Fatalf("%s create user: %v", label, err)
		}
	}
	for _, pr := range []map[string]interface{}{
		{"id": "pr1", "bio": "Systems engineer", "userId": "u1"},
		{"id": "pr2", "bio": "Draft writer", "userId": "u2"},
	} {
		if _, err := profiles.Create(ctx, &an5adapters.CreateArgs{Data: pr}); err != nil {
			t.Fatalf("%s create profile: %v", label, err)
		}
	}
	for _, p := range []map[string]interface{}{
		{"id": "p1", "title": "Published One", "published": 1, "authorId": "u1"},
		{"id": "p2", "title": "Draft One", "published": 0, "authorId": "u1"},
		{"id": "p3", "title": "All Published", "published": 1, "authorId": "u2"},
		{"id": "p4", "title": "Orphan Post", "published": 1},
	} {
		if _, err := posts.Create(ctx, &an5adapters.CreateArgs{Data: p}); err != nil {
			t.Fatalf("%s create post: %v", label, err)
		}
	}

	// 1. Relation EXISTS filters: some / every (vacuous truth) / none / is / null / multi-hop.
	rows, err := users.FindMany(ctx, &an5adapters.FindManyArgs{
		Where: map[string]interface{}{"posts": map[string]interface{}{"some": map[string]interface{}{"published": 1}}},
	})
	if err != nil {
		t.Fatalf("%s some: %v", label, err)
	}
	assertNames(t, label+" some", rows, "name", "Alice", "Bob")

	rows, err = users.FindMany(ctx, &an5adapters.FindManyArgs{
		Where: map[string]interface{}{"posts": map[string]interface{}{"every": map[string]interface{}{"published": 1}}},
	})
	if err != nil {
		t.Fatalf("%s every: %v", label, err)
	}
	assertNames(t, label+" every", rows, "name", "Bob", "Charlie")

	rows, err = users.FindMany(ctx, &an5adapters.FindManyArgs{
		Where: map[string]interface{}{"posts": map[string]interface{}{"none": map[string]interface{}{"published": 0}}},
	})
	if err != nil {
		t.Fatalf("%s none: %v", label, err)
	}
	assertNames(t, label+" none", rows, "name", "Bob", "Charlie")

	rows, err = users.FindMany(ctx, &an5adapters.FindManyArgs{
		Where: map[string]interface{}{"profile": map[string]interface{}{"is": map[string]interface{}{"bio": "Systems engineer"}}},
	})
	if err != nil {
		t.Fatalf("%s to-one is: %v", label, err)
	}
	assertNames(t, label+" to-one is", rows, "name", "Alice")

	rows, err = posts.FindMany(ctx, &an5adapters.FindManyArgs{
		Where: map[string]interface{}{"author": map[string]interface{}{"is": nil}},
	})
	if err != nil {
		t.Fatalf("%s to-one is null: %v", label, err)
	}
	assertNames(t, label+" to-one is null", rows, "title", "Orphan Post")

	rows, err = users.FindMany(ctx, &an5adapters.FindManyArgs{
		Where: map[string]interface{}{
			"posts": map[string]interface{}{
				"some": map[string]interface{}{
					"author": map[string]interface{}{
						"is": map[string]interface{}{
							"profile": map[string]interface{}{
								"is": map[string]interface{}{"bio": "Systems engineer"},
							},
						},
					},
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("%s multi-hop: %v", label, err)
	}
	assertNames(t, label+" multi-hop", rows, "name", "Alice")

	// 2. Include pagination + filtered _count.
	included, err := users.FindMany(ctx, &an5adapters.FindManyArgs{
		Where:   map[string]interface{}{"name": map[string]interface{}{"in": []string{"Alice", "Bob"}}},
		OrderBy: map[string]interface{}{"name": "asc"},
		Include: map[string]interface{}{
			"posts": map[string]interface{}{
				"orderBy": map[string]interface{}{"id": "asc"},
				"skip":    1,
				"take":    1,
				"select":  []string{"id", "title"},
			},
			"_count": map[string]interface{}{
				"select": map[string]interface{}{
					"posts": map[string]interface{}{"where": map[string]interface{}{"published": 1}},
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("%s include: %v", label, err)
	}
	if len(included) != 2 {
		t.Fatalf("%s include len=%d, want 2", label, len(included))
	}
	alicePosts, ok := included[0]["posts"].([]map[string]interface{})
	if !ok || len(alicePosts) != 1 || strVal(alicePosts[0]["id"]) != "p2" {
		t.Fatalf("%s alicePosts=%#v, want [p2]", label, included[0]["posts"])
	}
	aliceCount, ok := included[0]["_count"].(map[string]interface{})
	if !ok || intVal(aliceCount["posts"]) != 1 {
		t.Fatalf("%s alice _count=%#v, want posts=1", label, included[0]["_count"])
	}

	// 3. Case-insensitive StringFilter & nested NOT.
	rows, err = users.FindMany(ctx, &an5adapters.FindManyArgs{
		Where: map[string]interface{}{
			"name": map[string]interface{}{"startsWith": "ali", "mode": "insensitive"},
		},
	})
	if err != nil {
		t.Fatalf("%s insensitive startsWith: %v", label, err)
	}
	assertNames(t, label+" insensitive startsWith", rows, "name", "Alice")

	rows, err = users.FindMany(ctx, &an5adapters.FindManyArgs{
		Where: map[string]interface{}{
			"name": map[string]interface{}{"not": map[string]interface{}{"equals": "ALICE"}, "mode": "insensitive"},
		},
	})
	if err != nil {
		t.Fatalf("%s insensitive not: %v", label, err)
	}
	assertNames(t, label+" insensitive not", rows, "name", "Bob", "Charlie")

	// 4. GroupBy + HAVING + View read.
	grouped, err := posts.GroupBy(ctx, &an5adapters.GroupByArgs{
		By:      []string{"authorId"},
		Where:   map[string]interface{}{"authorId": map[string]interface{}{"not": nil}},
		Count:   true,
		Sum:     []string{"published"},
		Having:  map[string]interface{}{"_sum": map[string]interface{}{"published": map[string]interface{}{"gte": 1}}},
		OrderBy: map[string]interface{}{"authorId": "asc"},
	})
	if err != nil {
		t.Fatalf("%s GroupBy: %v", label, err)
	}
	if len(grouped) != 2 || strVal(grouped[0]["authorId"]) != "u1" {
		t.Fatalf("%s GroupBy=%#v", label, grouped)
	}

	viewRows, err := adapter.View(activeView).FindMany(ctx, &an5adapters.FindManyArgs{
		OrderBy: map[string]interface{}{"name": "asc"},
	})
	if err != nil {
		t.Fatalf("%s View: %v", label, err)
	}
	if len(viewRows) != 2 || strVal(viewRows[0]["name"]) != "Alice" {
		t.Fatalf("%s viewRows=%#v", label, viewRows)
	}

	// 5. Transaction commit & rollback.
	ph := func(n int) string {
		if dialect == base.DialectPostgres {
			return fmt.Sprintf("$%d", n)
		}
		if dialect == base.DialectMssql {
			return fmt.Sprintf("@p%d", n)
		}
		return "?"
	}
	insertSql := fmt.Sprintf("INSERT INTO %s (%s, %s, %s) VALUES (%s, %s, %s)", qUsers, q("id"), q("name"), q("score"), ph(1), ph(2), ph(3))
	if err := adapter.Transaction(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, insertSql, "u_tx_ok", "Committed", 5)
		return err
	}); err != nil {
		t.Fatalf("%s tx commit: %v", label, err)
	}
	cnt, err := users.Count(ctx, nil)
	if err != nil || cnt != 4 {
		t.Fatalf("%s count after tx commit=%d err=%v", label, cnt, err)
	}

	if err := adapter.Transaction(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, insertSql, "u_tx_rb", "RolledBack", 9); err != nil {
			return err
		}
		return errors.New("force rollback")
	}); err == nil {
		t.Fatalf("%s expected rollback error", label)
	}
	cnt, err = users.Count(ctx, nil)
	if err != nil || cnt != 4 {
		t.Fatalf("%s count after tx rollback=%d err=%v", label, cnt, err)
	}

	// 6. Auto-increment Create(), nested create FK binding, and empty DEFAULT VALUES.
	autoSuffix := randomHex(6)
	autoUsers := "an5_go_autoinc_users_" + autoSuffix
	autoOrders := "an5_go_autoinc_orders_" + autoSuffix
	qAutoUsers, qAutoOrders := q(autoUsers), q(autoOrders)
	defer func() {
		if dialect == base.DialectMssql {
			_, _ = db.ExecContext(ctx, fmt.Sprintf("IF OBJECT_ID('%s', 'U') IS NOT NULL DROP TABLE %s", autoOrders, qAutoOrders))
			_, _ = db.ExecContext(ctx, fmt.Sprintf("IF OBJECT_ID('%s', 'U') IS NOT NULL DROP TABLE %s", autoUsers, qAutoUsers))
		} else {
			_, _ = db.ExecContext(ctx, "DROP TABLE IF EXISTS "+qAutoOrders)
			_, _ = db.ExecContext(ctx, "DROP TABLE IF EXISTS "+qAutoUsers)
		}
	}()

	var createAutoUsersSql, createAutoOrdersSql string
	switch dialect {
	case base.DialectPostgres:
		createAutoUsersSql = fmt.Sprintf("CREATE TABLE %s (%s SERIAL PRIMARY KEY, %s TEXT NOT NULL DEFAULT 'anon')", qAutoUsers, q("id"), q("name"))
		createAutoOrdersSql = fmt.Sprintf("CREATE TABLE %s (%s SERIAL PRIMARY KEY, %s INT NOT NULL, %s TEXT NOT NULL)", qAutoOrders, q("id"), q("userId"), q("label"))
	case base.DialectMssql:
		createAutoUsersSql = fmt.Sprintf("CREATE TABLE %s (%s INT IDENTITY(1,1) PRIMARY KEY, %s NVARCHAR(255) NOT NULL DEFAULT 'anon')", qAutoUsers, q("id"), q("name"))
		createAutoOrdersSql = fmt.Sprintf("CREATE TABLE %s (%s INT IDENTITY(1,1) PRIMARY KEY, %s INT NOT NULL, %s NVARCHAR(255) NOT NULL)", qAutoOrders, q("id"), q("userId"), q("label"))
	case base.DialectMysql:
		createAutoUsersSql = fmt.Sprintf("CREATE TABLE %s (%s INT AUTO_INCREMENT PRIMARY KEY, %s VARCHAR(191) NOT NULL DEFAULT 'anon')", qAutoUsers, q("id"), q("name"))
		createAutoOrdersSql = fmt.Sprintf("CREATE TABLE %s (%s INT AUTO_INCREMENT PRIMARY KEY, %s INT NOT NULL, %s VARCHAR(191) NOT NULL)", qAutoOrders, q("id"), q("userId"), q("label"))
	}
	if _, err := db.ExecContext(ctx, createAutoUsersSql); err != nil {
		t.Fatalf("%s create autoinc users: %v", label, err)
	}
	if _, err := db.ExecContext(ctx, createAutoOrdersSql); err != nil {
		t.Fatalf("%s create autoinc orders: %v", label, err)
	}

	an5adapters.SetAdapterMetadata(an5adapters.AdapterMetadata{
		ModelToTable: map[string]string{
			"AutoUser":  autoUsers,
			"AutoOrder": autoOrders,
		},
		ModelFields: map[string]interface{}{
			"AutoUser": []interface{}{
				map[string]interface{}{"name": "id", "ts": "number", "isId": true},
				map[string]interface{}{"name": "name", "ts": "string"},
			},
			"AutoOrder": []interface{}{
				map[string]interface{}{"name": "id", "ts": "number", "isId": true},
				map[string]interface{}{"name": "userId", "ts": "number"},
				map[string]interface{}{"name": "label", "ts": "string"},
			},
		},
		RelationMap: map[string]map[string]an5adapters.RelationDef{
			"AutoUser": {
				"orders": {ModelName: "AutoOrder", RelationType: "many", ForeignKey: "userId", LocalKey: "id"},
			},
		},
	})

	autoUserTbl := adapter.Table("AutoUser")
	firstAuto, err := autoUserTbl.Create(ctx, &an5adapters.CreateArgs{Data: map[string]interface{}{"name": "Repeat"}})
	if err != nil {
		t.Fatalf("%s first autoinc create: %v", label, err)
	}
	if intVal(firstAuto["id"]) != 1 || strVal(firstAuto["name"]) != "Repeat" {
		t.Fatalf("%s first autoinc got %#v, want id=1 name=Repeat", label, firstAuto)
	}

	secondAuto, err := autoUserTbl.Create(ctx, &an5adapters.CreateArgs{
		Data: map[string]interface{}{
			"name":   "Repeat",
			"orders": map[string]interface{}{"create": []map[string]interface{}{{"label": "second-user-order"}}},
		},
		Include: map[string]interface{}{"orders": true},
	})
	if err != nil {
		t.Fatalf("%s second autoinc create: %v", label, err)
	}
	if intVal(secondAuto["id"]) != 2 {
		t.Fatalf("%s second autoinc id = %#v, want 2", label, secondAuto)
	}
	secondOrders, ok := secondAuto["orders"].([]map[string]interface{})
	if !ok || len(secondOrders) != 1 || intVal(secondOrders[0]["userId"]) != 2 {
		t.Fatalf("%s second autoinc orders = %#v, want userId=2", label, secondAuto["orders"])
	}

	defaultAuto, err := autoUserTbl.Create(ctx, &an5adapters.CreateArgs{Data: map[string]interface{}{}})
	if err != nil {
		t.Fatalf("%s empty default autoinc create: %v", label, err)
	}
	if intVal(defaultAuto["id"]) != 3 || strVal(defaultAuto["name"]) != "anon" {
		t.Fatalf("%s empty default autoinc got %#v, want id=3 name=anon", label, defaultAuto)
	}
}
