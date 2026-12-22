package an5adapters_test

import (
	"testing"

	an5adapters "an5adapters"
	"an5adapters/base"
)

func TestSqliteDialectDetection(t *testing.T) {
	tests := []struct {
		connStr  string
		expected base.Dialect
	}{
		{"sqlite://data/test.db", base.DialectSqlite},
		{"sqlite:memory:", base.DialectSqlite},
		{"file:mydb.sqlite3", base.DialectSqlite},
		{"app.db", base.DialectSqlite},
		{":memory:", base.DialectSqlite},
		{"postgres://user:pass@localhost:5432/db", base.DialectPostgres},
		{"mysql://root:pass@localhost:3306/app", base.DialectMysql},
		{"mysql2://root:pass@localhost:3306/app", base.DialectMysql},
		{"mariadb://root:pass@localhost:3306/app", base.DialectMysql},
		{"root:pass@tcp(localhost:3306)/app", base.DialectMysql},
		{"Server=localhost;Port=3306;Database=app;Uid=root;Pwd=pass;", base.DialectMysql},
		{"Server=localhost;Database=master;", base.DialectMssql},
	}

	for _, tt := range tests {
		got := an5adapters.DetectDialect(tt.connStr)
		if got != tt.expected {
			t.Errorf("DetectDialect(%q) = %v, want %v", tt.connStr, got, tt.expected)
		}
	}
}

func TestSqliteQuoting(t *testing.T) {
	id := an5adapters.QuoteIdentifier("user_name", base.DialectSqlite)
	if id != `"user_name"` {
		t.Errorf("QuoteIdentifier() = %v, want %v", id, `"user_name"`)
	}

	tbl := an5adapters.QuoteTable("users", base.DialectSqlite)
	if tbl != `"users"` {
		t.Errorf("QuoteTable() = %v, want %v", tbl, `"users"`)
	}

	mysqlId := an5adapters.QuoteIdentifier("user`name", base.DialectMysql)
	if mysqlId != "`user``name`" {
		t.Errorf("QuoteIdentifier(mysql) = %v, want %v", mysqlId, "`user``name`")
	}

	mysqlTbl := an5adapters.QuoteTable("dbo.users", base.DialectMysql)
	if mysqlTbl != "`users`" {
		t.Errorf("QuoteTable(mysql dbo.users) = %v, want %v", mysqlTbl, "`users`")
	}
}

func TestNormalizeDsn(t *testing.T) {
	if got := an5adapters.NormalizeSqliteDsn("sqlite:///:memory:"); got != ":memory:" {
		t.Errorf("NormalizeSqliteDsn(sqlite:///:memory:) = %q, want :memory:", got)
	}
	if got := an5adapters.NormalizeSqliteDsn("sqlite::memory:"); got != ":memory:" {
		t.Errorf("NormalizeSqliteDsn(sqlite::memory:) = %q, want :memory:", got)
	}
	if got := an5adapters.NormalizeSqliteDsn("Data Source=./app.db;Mode=ReadWrite"); got != "./app.db" {
		t.Errorf("NormalizeSqliteDsn(ADO file) = %q, want ./app.db", got)
	}
	if got := an5adapters.NormalizeSqliteDsn("Data Source=:memory:"); got != ":memory:" {
		t.Errorf("NormalizeSqliteDsn(ADO memory) = %q, want :memory:", got)
	}
	if got := base.DetectDialect("Host=db.internal;Database=app;SSL Mode=Require"); got != base.DialectPostgres {
		t.Errorf("DetectDialect(PG ADO SSL Mode) = %v, want postgres", got)
	}
	if got := base.DetectDialect("Server=localhost;AllowPublicKeyRetrieval=True;Database=app"); got != base.DialectMysql {
		t.Errorf("DetectDialect(MySQL ADO flag) = %v, want mysql", got)
	}
	if got := base.DetectDialect("Data Source=./app.db;Mode=ReadWrite"); got != base.DialectSqlite {
		t.Errorf("DetectDialect(SQLite ADO) = %v, want sqlite", got)
	}
	if got := base.DetectDialect("Data Source=sqlhost,1433;Initial Catalog=app"); got != base.DialectMssql {
		t.Errorf("DetectDialect(MSSQL ADO) = %v, want mssql", got)
	}
	if got := an5adapters.NormalizePostgresDsn("postgresql://alice:s%40cret@db.internal:5433/app?sslmode=require"); got != "postgres://alice:s%40cret@db.internal:5433/app?sslmode=require" {
		t.Errorf("NormalizePostgresDsn(postgresql URI) = %q", got)
	}
	if got := an5adapters.NormalizePostgresDsn("Host=db.internal,5432;Database=app;Username=alice;Password=s@cret;SSL Mode=Require"); got != "postgres://alice:s%40cret@db.internal:5432/app?sslmode=require" {
		t.Errorf("NormalizePostgresDsn(ADO) = %q", got)
	}
	mysqlDsn, mysqlDialect := an5adapters.NormalizeDsn("mysql://root:an5_ci_mysql@localhost:3306/an5_ci")
	if mysqlDialect != base.DialectMysql {
		t.Errorf("mysql dialect = %v, want mysql", mysqlDialect)
	}
	if mysqlDsn != "root:an5_ci_mysql@tcp(localhost:3306)/an5_ci?parseTime=true" {
		t.Errorf("NormalizeDsn(mysql) = %q", mysqlDsn)
	}
	if got := an5adapters.NormalizeMysqlDsn("mariadb://alice:s%40cret@db.internal:3307/app?charset=utf8mb4"); got != "alice:s@cret@tcp(db.internal:3307)/app?charset=utf8mb4&parseTime=true" {
		t.Errorf("NormalizeMysqlDsn(mariadb) = %q", got)
	}
	if got := an5adapters.NormalizeMysqlDsn("root:pw@tcp(localhost:3306)/app"); got != "root:pw@tcp(localhost:3306)/app?parseTime=true" {
		t.Errorf("NormalizeMysqlDsn(native) = %q", got)
	}
	if got := an5adapters.NormalizeMysqlDsn("Server=db.internal;Port=3306;Database=app;Uid=root;Pwd=pw;"); got != "root:pw@tcp(db.internal:3306)/app?parseTime=true" {
		t.Errorf("NormalizeMysqlDsn(ADO) = %q", got)
	}

	mssqlSemicolon, dialect := an5adapters.NormalizeDsn("sqlserver://localhost:1433;database=tempdb;user=sa;password=An5_ci_Passw0rd!;encrypt=false;trustServerCertificate=true")
	if dialect != base.DialectMssql {
		t.Errorf("dialect = %v, want mssql", dialect)
	}
	wantSemicolon := "sqlserver://sa:An5_ci_Passw0rd%21@localhost:1433?TrustServerCertificate=true&database=tempdb&encrypt=disable"
	if mssqlSemicolon != wantSemicolon {
		t.Errorf("NormalizeDsn(mssql semicolon) = %q, want %q", mssqlSemicolon, wantSemicolon)
	}

	mssqlRfc := an5adapters.NormalizeMssqlDsn("mssql://sa:p%40ss@sql.internal:1435/app?encrypt=false")
	wantRfc := "sqlserver://sa:p%40ss@sql.internal:1435?TrustServerCertificate=true&database=app&encrypt=disable"
	if mssqlRfc != wantRfc {
		t.Errorf("NormalizeMssqlDsn(RFC URI) = %q, want %q", mssqlRfc, wantRfc)
	}

	mssqlAdo := an5adapters.NormalizeMssqlDsn("Server=db.internal,1434;Database=app;User Id=sa;Password=pw")
	wantAdo := "sqlserver://sa:pw@db.internal:1434?TrustServerCertificate=true&database=app&encrypt=true"
	if mssqlAdo != wantAdo {
		t.Errorf("NormalizeMssqlDsn(ADO) = %q, want %q", mssqlAdo, wantAdo)
	}
}
