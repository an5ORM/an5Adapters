// Package base provides core dialect types, quoting utilities, and vector math for AN5 Go Adapters.
package base

import (
	"math"
	"net"
	"net/url"
	"regexp"
	"strings"
)

var (
	sqliteAdoRe   = regexp.MustCompile(`(?i)(?:^|;)\s*(?:data\s*source|datasource)\s*=\s*(?::memory:|[^;]*\.(?:sqlite|sqlite3|db))(?:\s*(?:;|$))`)
	mysqlAdoRe    = regexp.MustCompile(`(?i)(?:^|;)\s*(?:port\s*=\s*3306\b|(?:allowpublickeyretrieval|allowuservariables)\s*=)`)
	pgPortRe      = regexp.MustCompile(`(?i)(?:^|;|\s)port\s*=\s*5432\b`)
	pgHostRe      = regexp.MustCompile(`(?i)(?:^|;|\s)host\s*=`)
	pgHintRe      = regexp.MustCompile(`(?i)(?:^|;|\s)(?:dbname|sslmode|ssl\s*mode|username|database|user|user\s*id|uid|password|pwd)\s*=`)
)

// Dialect represents supported database engines.
type Dialect string

const (
	DialectMssql    Dialect = "mssql"
	DialectPostgres Dialect = "postgres"
	DialectSqlite   Dialect = "sqlite"
	DialectMysql    Dialect = "mysql"
)

// DetectDialect parses connection string to determine database dialect.
func DetectDialect(connStr string) Dialect {
	trimmed := strings.TrimSpace(connStr)
	lower := strings.ToLower(trimmed)
	if lower == "" {
		return DialectMssql
	}
	if strings.HasPrefix(lower, "postgres://") || strings.HasPrefix(lower, "postgresql://") {
		return DialectPostgres
	}
	if strings.HasPrefix(lower, "mysql://") || strings.HasPrefix(lower, "mysql2://") || strings.HasPrefix(lower, "mariadb://") || strings.Contains(lower, "@tcp(") || strings.Contains(lower, "@unix(") {
		return DialectMysql
	}
	if strings.HasPrefix(lower, "mssql://") || strings.HasPrefix(lower, "sqlserver://") {
		return DialectMssql
	}
	basePath := lower
	if qIdx := strings.IndexByte(basePath, '?'); qIdx >= 0 {
		basePath = basePath[:qIdx]
	}
	if lower == "sqlite" || lower == ":memory:" || strings.HasPrefix(lower, "sqlite://") || strings.HasPrefix(lower, "sqlite:") || strings.HasPrefix(lower, "file:") || strings.HasSuffix(basePath, ".db") || strings.HasSuffix(basePath, ".sqlite") || strings.HasSuffix(basePath, ".sqlite3") || sqliteAdoRe.MatchString(trimmed) {
		return DialectSqlite
	}
	if mysqlAdoRe.MatchString(trimmed) {
		return DialectMysql
	}
	if pgPortRe.MatchString(trimmed) || (pgHostRe.MatchString(trimmed) && pgHintRe.MatchString(trimmed)) {
		return DialectPostgres
	}
	return DialectMssql
}

// NormalizeDsn detects the dialect and normalizes connStr into a Go database/sql driver DSN.
func NormalizeDsn(connStr string) (string, Dialect) {
	dialect := DetectDialect(connStr)
	switch dialect {
	case DialectPostgres:
		return NormalizePostgresDsn(connStr), dialect
	case DialectMysql:
		return NormalizeMysqlDsn(connStr), dialect
	case DialectSqlite:
		return NormalizeSqliteDsn(connStr), dialect
	default:
		return NormalizeMssqlDsn(connStr), dialect
	}
}

// NormalizeMysqlDsn converts MySQL/MariaDB URIs and keyword/value strings into a
// go-sql-driver/mysql compatible tcp(...) DSN with parseTime=true enabled by default.
func NormalizeMysqlDsn(connStr string) string {
	trimmed := strings.TrimSpace(connStr)
	lower := strings.ToLower(trimmed)
	if strings.Contains(lower, "@tcp(") || strings.Contains(lower, "@unix(") {
		if strings.Contains(lower, "parsetime=") {
			return trimmed
		}
		if strings.Contains(trimmed, "?") {
			return trimmed + "&parseTime=true"
		}
		return trimmed + "?parseTime=true"
	}

	if strings.HasPrefix(lower, "mysql://") || strings.HasPrefix(lower, "mysql2://") || strings.HasPrefix(lower, "mariadb://") {
		normalized := trimmed
		if strings.HasPrefix(lower, "mysql2://") {
			normalized = "mysql://" + trimmed[len("mysql2://"):]
		} else if strings.HasPrefix(lower, "mariadb://") {
			normalized = "mysql://" + trimmed[len("mariadb://"):]
		}
		parsed, err := url.Parse(normalized)
		if err != nil {
			return trimmed
		}
		host := parsed.Hostname()
		if host == "" {
			host = "localhost"
		}
		port := parsed.Port()
		if port == "" {
			port = "3306"
		}
		dbName := strings.TrimPrefix(parsed.Path, "/")
		var auth string
		if parsed.User != nil {
			user := parsed.User.Username()
			if pass, hasPass := parsed.User.Password(); hasPass {
				auth = user + ":" + pass + "@"
			} else if user != "" {
				auth = user + "@"
			}
		}
		query := parsed.Query()
		if !query.Has("parseTime") {
			query.Set("parseTime", "true")
		}
		dsn := auth + "tcp(" + net.JoinHostPort(host, port) + ")/" + dbName
		if encoded := query.Encode(); encoded != "" {
			dsn += "?" + encoded
		}
		return dsn
	}

	host := "localhost"
	port := "3306"
	database := ""
	user := ""
	password := ""
	query := url.Values{}

	for _, rawPart := range strings.Split(trimmed, ";") {
		part := strings.TrimSpace(rawPart)
		if part == "" {
			continue
		}
		eq := strings.IndexByte(part, '=')
		if eq < 0 {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(part[:eq]))
		val := strings.TrimSpace(part[eq+1:])
		switch key {
		case "host", "server", "data source":
			h, p := splitHostPort(val, ',', ':')
			if h != "" {
				host = h
			}
			if p != "" {
				port = p
			}
		case "port":
			if val != "" {
				port = val
			}
		case "database", "initial catalog":
			database = val
		case "username", "user", "user id", "uid":
			user = val
		case "password", "pwd":
			password = val
		default:
			if key != "" && val != "" {
				query.Set(strings.TrimSpace(part[:eq]), val)
			}
		}
	}

	if !query.Has("parseTime") {
		query.Set("parseTime", "true")
	}
	var auth string
	if user != "" && password != "" {
		auth = user + ":" + password + "@"
	} else if user != "" {
		auth = user + "@"
	}
	dsn := auth + "tcp(" + net.JoinHostPort(host, port) + ")/" + database
	if encoded := query.Encode(); encoded != "" {
		dsn += "?" + encoded
	}
	return dsn
}

// NormalizeSqliteDsn strips an5 SQLite prefixes such as "sqlite:", "sqlite:///", and ADO "Data Source=...".
func NormalizeSqliteDsn(connStr string) string {
	trimmed := strings.TrimSpace(connStr)
	lower := strings.ToLower(trimmed)
	if !strings.HasPrefix(lower, "sqlite:") && !strings.HasPrefix(lower, "file:") && (strings.HasPrefix(lower, "data source=") || strings.HasPrefix(lower, "datasource=") || (strings.Contains(trimmed, ";") && strings.Contains(trimmed, "="))) {
		for _, rawPart := range strings.Split(trimmed, ";") {
			part := strings.TrimSpace(rawPart)
			eq := strings.IndexByte(part, '=')
			if eq < 0 {
				continue
			}
			key := strings.ReplaceAll(strings.ToLower(strings.TrimSpace(part[:eq])), " ", "")
			if key == "datasource" {
				val := strings.TrimSpace(part[eq+1:])
				val = strings.Trim(val, "\"'")
				trimmed = val
				lower = strings.ToLower(trimmed)
				break
			}
		}
	}
	if strings.HasPrefix(lower, "sqlite://") {
		rest := trimmed[len("sqlite://"):]
		if rest == "/:memory:" || rest == ":memory:" {
			return ":memory:"
		}
		return rest
	}
	if strings.HasPrefix(lower, "sqlite:") {
		return trimmed[len("sqlite:"):]
	}
	return trimmed
}

// NormalizePostgresDsn normalizes PostgreSQL URIs or keyword/value strings into a URI DSN.
func NormalizePostgresDsn(connStr string) string {
	trimmed := strings.TrimSpace(connStr)
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "postgres://") || strings.HasPrefix(lower, "postgresql://") {
		parsed, err := url.Parse(trimmed)
		if err != nil {
			return trimmed
		}
		if parsed.Scheme == "postgresql" {
			parsed.Scheme = "postgres"
		}
		return parsed.String()
	}

	host := "localhost"
	port := ""
	database := ""
	user := ""
	password := ""
	query := url.Values{}

	for _, rawPart := range strings.Split(trimmed, ";") {
		part := strings.TrimSpace(rawPart)
		if part == "" {
			continue
		}
		eq := strings.IndexByte(part, '=')
		if eq < 0 {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(part[:eq]))
		val := strings.TrimSpace(part[eq+1:])
		switch key {
		case "host", "server", "data source":
			h, p := splitHostPort(val, ',', ':')
			if h != "" {
				host = h
			}
			if p != "" {
				port = p
			}
		case "port":
			port = val
		case "database", "initial catalog":
			database = val
		case "username", "user", "user id", "uid":
			user = val
		case "password", "pwd":
			password = val
		case "sslmode", "ssl mode":
			query.Set("sslmode", strings.ToLower(val))
		default:
			if key != "" && val != "" {
				query.Set(strings.TrimSpace(part[:eq]), val)
			}
		}
	}

	u := &url.URL{
		Scheme: "postgres",
		Host:   joinHostPortIfSet(host, port),
	}
	if user != "" {
		u.User = url.UserPassword(user, password)
	}
	if database != "" {
		u.Path = "/" + database
	}
	u.RawQuery = query.Encode()
	return u.String()
}

// NormalizeMssqlDsn converts sqlserver://, mssql://, RFC URIs, and ADO strings
// into a canonical go-mssqldb connection URL (with ?database=... instead of a /db instance path).
func NormalizeMssqlDsn(connStr string) string {
	trimmed := strings.TrimSpace(connStr)
	lower := strings.ToLower(trimmed)

	work := trimmed
	hasUriScheme := false
	if strings.HasPrefix(lower, "sqlserver://") {
		work = trimmed[len("sqlserver://"):]
		hasUriScheme = true
	} else if strings.HasPrefix(lower, "mssql://") {
		work = trimmed[len("mssql://"):]
		hasUriScheme = true
	}

	host := ""
	port := "1433"
	database := ""
	user := ""
	password := ""
	encrypt := "true"
	trust := "true"
	extra := url.Values{}

	parts := strings.Split(work, ";")
	kvStart := 0
	if hasUriScheme && len(parts) > 0 && isLeadingUriAuthority(parts[0]) {
		leading := strings.TrimSpace(parts[0])
		kvStart = 1
		if leading != "" {
			if parsed, err := url.Parse("sqlserver://" + leading); err == nil && parsed.Host != "" {
				if h := parsed.Hostname(); h != "" {
					host = h
				}
				if p := parsed.Port(); p != "" {
					port = p
				}
				if parsed.User != nil {
					user = parsed.User.Username()
					if pw, ok := parsed.User.Password(); ok {
						password = pw
					}
				}
				if dbPath := strings.TrimLeft(parsed.Path, "/"); dbPath != "" {
					database = dbPath
				}
				for k, vals := range parsed.Query() {
					if len(vals) == 0 {
						continue
					}
					v := vals[0]
					switch strings.ToLower(k) {
					case "database", "databasename":
						database = v
					case "user", "user id", "uid":
						user = v
					case "password", "pwd":
						password = v
					case "encrypt":
						encrypt = v
					case "trustservercertificate":
						trust = v
					default:
						extra.Set(k, v)
					}
				}
			} else {
				h, p := splitHostPort(leading, ':', ',')
				if h != "" {
					host = h
				}
				if p != "" {
					port = p
				}
			}
		}
	}

	for i := kvStart; i < len(parts); i++ {
		part := strings.TrimSpace(parts[i])
		if part == "" {
			continue
		}
		eq := strings.IndexByte(part, '=')
		if eq < 0 {
			continue
		}
		rawKey := strings.TrimSpace(part[:eq])
		key := strings.ToLower(rawKey)
		val := strings.TrimSpace(part[eq+1:])
		switch key {
		case "server", "data source", "host", "address":
			h, p := splitHostPort(val, ',', ':')
			if h != "" {
				host = h
			}
			if p != "" {
				port = p
			}
		case "port":
			if val != "" {
				port = val
			}
		case "database", "databasename", "initial catalog":
			database = val
		case "user", "user id", "uid":
			user = val
		case "password", "pwd":
			password = val
		case "encrypt":
			encrypt = val
		case "trustservercertificate":
			trust = val
		default:
			if rawKey != "" && val != "" {
				extra.Set(rawKey, val)
			}
		}
	}

	if host == "" {
		return trimmed
	}

	encNorm := normalizeMssqlEncrypt(encrypt)
	trustNorm := normalizeMssqlBool(trust, "true")

	u := &url.URL{
		Scheme: "sqlserver",
		Host:   joinHostPortIfSet(host, port),
	}
	if user != "" {
		u.User = url.UserPassword(user, password)
	}
	if database != "" {
		extra.Set("database", database)
	}
	extra.Set("encrypt", encNorm)
	extra.Set("TrustServerCertificate", trustNorm)
	u.RawQuery = extra.Encode()
	return u.String()
}

func isLeadingUriAuthority(part string) bool {
	eq := strings.IndexByte(part, '=')
	if eq < 0 {
		return true
	}
	for _, sep := range []byte{'?', '/', '@'} {
		if idx := strings.IndexByte(part, sep); idx >= 0 && idx < eq {
			return true
		}
	}
	return false
}

func splitHostPort(raw string, sepA, sepB byte) (string, string) {
	idxA := strings.LastIndexByte(raw, sepA)
	idxB := strings.LastIndexByte(raw, sepB)
	sep := idxA
	if idxB > sep {
		sep = idxB
	}
	if sep > 0 && isDigits(raw[sep+1:]) {
		return strings.TrimSpace(raw[:sep]), strings.TrimSpace(raw[sep+1:])
	}
	return strings.TrimSpace(raw), ""
}

func joinHostPortIfSet(host, port string) string {
	if port != "" {
		return net.JoinHostPort(host, port)
	}
	return host
}

func isDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func normalizeMssqlEncrypt(val string) string {
	switch strings.ToLower(strings.TrimSpace(val)) {
	case "false", "no", "disable":
		return "disable"
	case "true", "yes", "":
		return "true"
	default:
		return strings.TrimSpace(val)
	}
}

func normalizeMssqlBool(val, def string) string {
	switch strings.ToLower(strings.TrimSpace(val)) {
	case "true", "yes":
		return "true"
	case "false", "no":
		return "false"
	case "":
		return def
	default:
		return strings.TrimSpace(val)
	}
}

// QuoteIdentifier quotes column or identifier names according to dialect.
func QuoteIdentifier(name string, dialect Dialect) string {
	raw := stripWrapping(name, "[", "]")
	if dialect == DialectMysql {
		raw = stripWrapping(raw, "`", "`")
		return "`" + strings.ReplaceAll(raw, "`", "``") + "`"
	}
	if dialect == DialectPostgres || dialect == DialectSqlite {
		raw = stripWrapping(raw, `"`, `"`)
		return `"` + strings.ReplaceAll(raw, `"`, `""`) + `"`
	}
	return "[" + strings.ReplaceAll(raw, "]", "]]") + "]"
}

// QuoteTable quotes schema-qualified table names (e.g. "dbo.users" -> "[dbo].[users]").
// On SQLite and MySQL, a leading "dbo." schema qualifier is stripped because they do not use SQL Server's dbo schema.
func QuoteTable(tableName string, dialect Dialect) string {
	rawParts := strings.Split(tableName, ".")
	cleaned := make([]string, 0, len(rawParts))
	for _, p := range rawParts {
		seg := strings.TrimSpace(p)
		seg = stripWrapping(seg, "[", "]")
		seg = stripWrapping(seg, `"`, `"`)
		seg = stripWrapping(seg, "`", "`")
		if seg != "" {
			cleaned = append(cleaned, seg)
		}
	}
	if len(cleaned) == 0 {
		return QuoteIdentifier(tableName, dialect)
	}
	if (dialect == DialectSqlite || dialect == DialectMysql) && len(cleaned) == 2 && strings.EqualFold(cleaned[0], "dbo") {
		cleaned = cleaned[1:]
	}
	quoted := make([]string, len(cleaned))
	for i, p := range cleaned {
		quoted[i] = QuoteIdentifier(p, dialect)
	}
	return strings.Join(quoted, ".")
}

// ToSnakeCase converts camelCase/PascalCase identifiers to snake_case.
func ToSnakeCase(s string) string {
	if s == "" {
		return ""
	}
	runes := []rune(s)
	var b strings.Builder
	b.Grow(len(runes) + 4)
	for i, r := range runes {
		if r >= 'A' && r <= 'Z' {
			if i > 0 {
				prev := runes[i-1]
				hasNextLower := i+1 < len(runes) && runes[i+1] >= 'a' && runes[i+1] <= 'z'
				prevIsUpper := prev >= 'A' && prev <= 'Z'
				if prev != '_' && (!prevIsUpper || hasNextLower) {
					b.WriteByte('_')
				}
			}
			b.WriteRune(r + ('a' - 'A'))
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func stripWrapping(name, left, right string) string {
	if strings.HasPrefix(name, left) && strings.HasSuffix(name, right) {
		return strings.TrimSuffix(strings.TrimPrefix(name, left), right)
	}
	return name
}

// CosineSimilarity computes cosine similarity between two float64 vectors.
func CosineSimilarity(v1, v2 []float64) float64 {
	if len(v1) != len(v2) || len(v1) == 0 {
		return 0
	}
	var dot, m1, m2 float64
	for i := 0; i < len(v1); i++ {
		dot += v1[i] * v2[i]
		m1 += v1[i] * v1[i]
		m2 += v2[i] * v2[i]
	}
	if m1 == 0 || m2 == 0 {
		return 0
	}
	return dot / (math.Sqrt(m1) * math.Sqrt(m2))
}

// EuclideanDistance computes L2 distance between two float64 vectors.
func EuclideanDistance(v1, v2 []float64) float64 {
	if len(v1) != len(v2) || len(v1) == 0 {
		return 0
	}
	var sum float64
	for i := 0; i < len(v1); i++ {
		diff := v1[i] - v2[i]
		sum += diff * diff
	}
	return math.Sqrt(sum)
}

// DotProduct computes inner product of two float64 vectors.
func DotProduct(v1, v2 []float64) float64 {
	if len(v1) != len(v2) || len(v1) == 0 {
		return 0
	}
	var dot float64
	for i := 0; i < len(v1); i++ {
		dot += v1[i] * v2[i]
	}
	return dot
}
