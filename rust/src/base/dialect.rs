//! Dialect detection, identifier quoting and vector math.
//!
//! Mirrors the Go `an5adapters/base` package.

/// Supported database engines.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dialect {
    Mssql,
    Postgres,
    Mysql,
    Sqlite,
}

impl Dialect {
    /// Detect the dialect from a connection string.
    pub fn detect(conn_str: &str) -> Self {
        let trimmed = conn_str.trim();
        let l = trimmed.to_lowercase();
        if l.is_empty() {
            return Dialect::Mssql;
        }
        if l.starts_with("mysql://")
            || l.starts_with("mysql2://")
            || l.starts_with("mariadb://")
        {
            return Dialect::Mysql;
        }
        if l.starts_with("postgres://") || l.starts_with("postgresql://") {
            return Dialect::Postgres;
        }
        if l.starts_with("mssql://") || l.starts_with("sqlserver://") {
            return Dialect::Mssql;
        }

        let base_path = l.split('?').next().unwrap_or(&l);
        if l == ":memory:"
            || l.starts_with("sqlite://")
            || l.starts_with("sqlite:")
            || l.starts_with("file:")
            || base_path.ends_with(".db")
            || base_path.ends_with(".sqlite")
            || base_path.ends_with(".sqlite3")
            || has_sqlite_ado_data_source(&l)
        {
            return Dialect::Sqlite;
        }
        if l.contains("port=3306")
            || l.contains("allowpublickeyretrieval=")
            || l.contains("allowuservariables=")
        {
            return Dialect::Mysql;
        }
        if l.contains("port=5432")
            || (l.contains("host=")
                && (l.contains("username=")
                    || l.contains("user id=")
                    || l.contains("uid=")
                    || l.contains("user=")
                    || l.contains("sslmode=")
                    || l.contains("ssl mode=")
                    || l.contains("dbname=")
                    || l.contains("database=")
                    || l.contains("password=")
                    || l.contains("pwd=")))
        {
            return Dialect::Postgres;
        }
        Dialect::Mssql
    }

    /// Quote a single identifier (column or table part).
    pub fn quote_identifier(&self, name: &str) -> String {
        let raw = if name.starts_with('[') && name.ends_with(']') {
            strip_wrapping(name, "[", "]").replace("]]", "]")
        } else if name.starts_with('"') && name.ends_with('"') {
            strip_wrapping(name, "\"", "\"").replace("\"\"", "\"")
        } else if name.starts_with('`') && name.ends_with('`') {
            strip_wrapping(name, "`", "`").replace("``", "`")
        } else {
            name.to_string()
        };
        match self {
            Dialect::Postgres | Dialect::Sqlite => {
                format!("\"{}\"", raw.replace('"', "\"\""))
            }
            Dialect::Mysql => format!("`{}`", raw.replace('`', "``")),
            Dialect::Mssql => format!("[{}]", raw.replace(']', "]]")),
        }
    }

    /// Quote a possibly schema-qualified table name (`dbo.users`).
    pub fn quote_table(&self, table: &str) -> String {
        let mut parts = Vec::new();
        let mut part = String::new();
        let mut closing = None;
        let mut chars = table.trim().chars().peekable();
        while let Some(ch) = chars.next() {
            if let Some(close) = closing {
                part.push(ch);
                if ch == close {
                    if chars.peek() == Some(&close) {
                        part.push(chars.next().unwrap());
                    } else {
                        closing = None;
                    }
                }
            } else if ch == '[' || ch == '"' || ch == '`' {
                closing = Some(if ch == '[' { ']' } else { ch });
                part.push(ch);
            } else if ch == '.' {
                parts.push(std::mem::take(&mut part));
            } else {
                part.push(ch);
            }
        }
        parts.push(part);
        if matches!(self, Dialect::Sqlite | Dialect::Mysql) && parts.len() == 2 {
            let schema = strip_wrapping(
                strip_wrapping(strip_wrapping(parts[0].trim(), "[", "]"), "\"", "\""),
                "`",
                "`",
            );
            if schema.eq_ignore_ascii_case("dbo") {
                parts.remove(0);
            }
        }
        parts
            .iter()
            .map(|p| self.quote_identifier(p.trim()))
            .collect::<Vec<_>>()
            .join(".")
    }

    /// Positional placeholder: `$N` for Postgres, `?` otherwise.
    pub fn placeholder(&self, n: usize) -> String {
        match self {
            Dialect::Postgres => format!("${}", n),
            _ => "?".to_string(),
        }
    }

    /// MSSQL read hint used on every SELECT.
    pub fn nolock(&self) -> &'static str {
        match self {
            Dialect::Mssql => " WITH (NOLOCK)",
            _ => "",
        }
    }

    /// Dialects that use `LIMIT` / `OFFSET` instead of `TOP` / `FETCH NEXT`.
    pub fn supports_limit_offset(&self) -> bool {
        matches!(self, Dialect::Postgres | Dialect::Mysql | Dialect::Sqlite)
    }
}

fn has_sqlite_ado_data_source(lower: &str) -> bool {
    for raw_part in lower.split(';') {
        let part = raw_part.trim();
        let Some((raw_key, raw_val)) = part.split_once('=') else {
            continue;
        };
        let key: String = raw_key
            .trim()
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect();
        if key == "datasource" {
            let val = raw_val
                .trim()
                .trim_matches('"')
                .trim_matches('\'');
            let base = val.split('?').next().unwrap_or(val);
            if val == ":memory:"
                || base.ends_with(".db")
                || base.ends_with(".sqlite")
                || base.ends_with(".sqlite3")
            {
                return true;
            }
        }
    }
    false
}

fn strip_wrapping<'a>(name: &'a str, left: &str, right: &str) -> &'a str {
    if name.starts_with(left) && name.ends_with(right) && name.len() >= left.len() + right.len() {
        &name[left.len()..name.len() - right.len()]
    } else {
        name
    }
}

fn percent_encode_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

/// Normalize PostgreSQL URIs (`postgres://` / `postgresql://`) and ADO-style
/// semicolon strings (`Host=...;Port=5432;Database=...;Username=...;Password=...`)
/// into a `postgres://` URI accepted by `sqlx`.
pub fn normalize_postgres_connection_string(conn_str: &str) -> String {
    let trimmed = conn_str.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("postgresql://") {
        return format!("postgres://{}", &trimmed["postgresql://".len()..]);
    }
    if lower.starts_with("postgres://") {
        return format!("postgres://{}", &trimmed["postgres://".len()..]);
    }
    if !trimmed.contains('=') {
        return trimmed.to_string();
    }

    let mut host = String::new();
    let mut port = String::from("5432");
    let mut database = String::new();
    let mut username = String::new();
    let mut password = String::new();
    let mut query_params: Vec<(String, String)> = Vec::new();

    for segment in trimmed.split(';') {
        let part = segment.trim();
        if part.is_empty() {
            continue;
        }
        let Some((k, v)) = part.split_once('=') else {
            continue;
        };
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim();
        match key.as_str() {
            "host" | "server" => host = val.to_string(),
            "port" if !val.is_empty() => port = val.to_string(),
            "database" | "initial catalog" => database = val.to_string(),
            "username" | "user" | "uid" | "user id" => username = val.to_string(),
            "password" | "pwd" => password = val.to_string(),
            "ssl mode" | "sslmode" if !val.is_empty() => {
                query_params.push(("sslmode".to_string(), val.to_ascii_lowercase()));
            }
            "search path" | "searchpath" | "search_path" if !val.is_empty() => {
                query_params.push(("options".to_string(), format!("-c search_path={}", val)));
            }
            _ => {}
        }
    }

    if host.is_empty() {
        return trimmed.to_string();
    }

    let mut uri = String::from("postgres://");
    if !username.is_empty() {
        uri.push_str(&percent_encode_component(&username));
        if !password.is_empty() {
            uri.push(':');
            uri.push_str(&percent_encode_component(&password));
        }
        uri.push('@');
    }
    uri.push_str(&host);
    if !port.is_empty() {
        uri.push(':');
        uri.push_str(&port);
    }
    if !database.is_empty() {
        uri.push('/');
        uri.push_str(&percent_encode_component(&database));
    }
    if !query_params.is_empty() {
        uri.push('?');
        let encoded: Vec<String> = query_params
            .into_iter()
            .map(|(k, v)| format!("{}={}", percent_encode_component(&k), percent_encode_component(&v)))
            .collect();
        uri.push_str(&encoded.join("&"));
    }
    uri
}

/// Normalize MySQL URIs (`mysql://`, `mysql2://`, `mariadb://`) into `mysql://`.
pub fn normalize_mysql_connection_string(conn_str: &str) -> String {
    let trimmed = conn_str.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("mysql2://") {
        return format!("mysql://{}", &trimmed["mysql2://".len()..]);
    }
    if lower.starts_with("mariadb://") {
        return format!("mysql://{}", &trimmed["mariadb://".len()..]);
    }
    trimmed.to_string()
}

/// Normalize a database connection string according to its detected dialect.
pub fn normalize_connection_string(conn_str: &str) -> String {
    let trimmed = conn_str.trim();
    match Dialect::detect(trimmed) {
        Dialect::Postgres => normalize_postgres_connection_string(trimmed),
        Dialect::Mysql => normalize_mysql_connection_string(trimmed),
        _ => trimmed.to_string(),
    }
}

/// Cosine similarity between two vectors (1.0 = identical direction).
pub fn cosine_similarity(a: &[f64], b: &[f64]) -> f64 {
    if a.len() != b.len() || a.is_empty() {
        return 0.0;
    }
    let mut dot = 0.0;
    let mut m1 = 0.0;
    let mut m2 = 0.0;
    for i in 0..a.len() {
        dot += a[i] * b[i];
        m1 += a[i] * a[i];
        m2 += b[i] * b[i];
    }
    if m1 == 0.0 || m2 == 0.0 {
        return 0.0;
    }
    dot / (m1.sqrt() * m2.sqrt())
}

/// Euclidean distance between two vectors.
pub fn euclidean_distance(a: &[f64], b: &[f64]) -> f64 {
    a.iter()
        .zip(b.iter())
        .map(|(x, y)| (x - y) * (x - y))
        .sum::<f64>()
        .sqrt()
}

/// Dot product of two vectors.
pub fn dot_product(a: &[f64], b: &[f64]) -> f64 {
    a.iter().zip(b.iter()).map(|(x, y)| x * y).sum()
}

/// Distance honouring the AN5 metric names (`cosine` / `euclidean` / `dot`).
pub fn vector_distance(a: &[f64], b: &[f64], metric: &str) -> f64 {
    match metric.to_lowercase().as_str() {
        "euclidean" => euclidean_distance(a, b),
        "dot" => -dot_product(a, b),
        _ => 1.0 - cosine_similarity(a, b),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_generated_table_names_for_sqlite_and_mysql() {
        assert_eq!(Dialect::Sqlite.quote_table("[dbo].[users]"), "\"users\"");
        assert_eq!(Dialect::Sqlite.quote_table("[main].[users]"), "\"main\".\"users\"");
        assert_eq!(Dialect::Sqlite.quote_table("[dot.name]"), "\"dot.name\"");
        assert_eq!(Dialect::Mysql.quote_table("[dbo].[users]"), "`users`");
        assert_eq!(Dialect::Mysql.quote_table("app.users"), "`app`.`users`");
        assert_eq!(Dialect::Mysql.quote_table("`a``b`"), "`a``b`");
        assert_eq!(Dialect::Postgres.quote_table("[dbo].[a]]b]"), "\"dbo\".\"a]b\"");
        assert_eq!(Dialect::Mssql.quote_table("[dbo].[a]]b]"), "[dbo].[a]]b]");
    }

    #[test]
    fn detects_dialects() {
        assert_eq!(
            Dialect::detect("postgres://localhost/db"),
            Dialect::Postgres
        );
        assert_eq!(
            Dialect::detect("mysql://root:pw@localhost:3306/app"),
            Dialect::Mysql
        );
        assert_eq!(
            Dialect::detect("mysql2://localhost/app"),
            Dialect::Mysql
        );
        assert_eq!(
            Dialect::detect("Host=db.internal;Database=app;Username=alice;Password=secret"),
            Dialect::Postgres
        );
        assert_eq!(
            Dialect::detect("Host=db.internal;Database=app;SSL Mode=Require"),
            Dialect::Postgres
        );
        assert_eq!(
            Dialect::detect("Server=localhost;AllowPublicKeyRetrieval=True;Database=app"),
            Dialect::Mysql
        );
        assert_eq!(Dialect::detect("app.db"), Dialect::Sqlite);
        assert_eq!(
            Dialect::detect("Data Source=./app.db;Mode=ReadWrite"),
            Dialect::Sqlite
        );
        assert_eq!(
            Dialect::detect("Data Source=sqlhost,1433;Initial Catalog=master"),
            Dialect::Mssql
        );
        assert_eq!(
            Dialect::detect("Server=localhost;Database=master;"),
            Dialect::Mssql
        );
    }

    #[test]
    fn normalizes_connection_strings() {
        assert_eq!(
            normalize_connection_string("postgresql://postgres:pw@localhost:5432/an5_ci"),
            "postgres://postgres:pw@localhost:5432/an5_ci"
        );
        assert_eq!(
            normalize_connection_string("mysql2://root:pw@localhost:3306/an5_ci"),
            "mysql://root:pw@localhost:3306/an5_ci"
        );
        assert_eq!(
            normalize_postgres_connection_string(
                "Host=db.internal;Port=5432;Database=app;Username=alice;Password=s@cret;SSL Mode=Require;"
            ),
            "postgres://alice:s%40cret@db.internal:5432/app?sslmode=require"
        );
    }

    #[test]
    fn quotes_identifiers_per_dialect() {
        assert_eq!(Dialect::Mssql.quote_identifier("id"), "[id]");
        assert_eq!(Dialect::Postgres.quote_identifier("id"), "\"id\"");
        assert_eq!(Dialect::Mysql.quote_identifier("id"), "`id`");
        assert_eq!(Dialect::Mysql.quote_identifier("a`b"), "`a``b`");
    }

    #[test]
    fn keeps_generator_quoted_table() {
        assert_eq!(Dialect::Mssql.quote_table("[dbo].[User]"), "[dbo].[User]");
        assert_eq!(Dialect::Postgres.quote_table("dbo.users"), "\"dbo\".\"users\"");
        assert_eq!(Dialect::Mysql.quote_table("`dbo`.`users`"), "`users`");
    }

    #[test]
    fn placeholders_per_dialect() {
        assert_eq!(Dialect::Postgres.placeholder(2), "$2");
        assert_eq!(Dialect::Mysql.placeholder(2), "?");
        assert_eq!(Dialect::Mssql.placeholder(2), "?");
    }

    #[test]
    fn cosine_identical_is_one() {
        let v = vec![1.0, 0.0];
        assert!((cosine_similarity(&v, &v) - 1.0).abs() < 1e-9);
    }
}
