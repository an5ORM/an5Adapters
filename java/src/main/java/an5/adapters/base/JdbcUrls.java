package an5.adapters.base;

import java.io.UnsupportedEncodingException;
import java.net.URI;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.util.Locale;
import java.util.Properties;

/**
 * Connection strings to JDBC URLs.
 *
 * <p>A JDBC URL is mandatory and positional, while the connection strings the rest of AN5
 * takes are ADO-style or URI-style. Every environment spellings are accepted here so a
 * project can keep one {@code DATABASE_URL} across all its clients.
 */
public final class JdbcUrls {

  private JdbcUrls() {}

  /** The JDBC URL for a connection string, for the dialect it points at. */
  public static String url(String connectionString) {
    Dialect dialect = Dialect.detect(connectionString);
    String url = urlFor(dialect, connectionString);
    if (url != null) {
      return url;
    }
    throw new IllegalArgumentException(
        "Unsupported connection string for " + dialect.id() + ": " + connectionString);
  }

  private static String urlFor(Dialect dialect, String connectionString) {
    if (connectionString == null) {
      return null;
    }
    String value = connectionString.trim();
    if (dialect == Dialect.SQLITE) {
      return sqliteUrl(value);
    }
    if (dialect == Dialect.POSTGRES) {
      return postgresUrl(value);
    }
    if (dialect == Dialect.MYSQL) {
      return mysqlUrl(value);
    }
    return mssqlUrl(value);
  }

  /**
   * SQLite needs no server, so the path is the whole URL.
   *
   * <p>The {@code sqlite:} and {@code sqlite://} wrappers are stripped one at a time and
   * only then is {@code file:} looked for: {@code sqlite:file::memory:?cache=shared} is
   * only a URI after {@code sqlite:} is gone, so one combined check would miss it.
   */
  private static String sqliteUrl(String value) {
    String lower = value.toLowerCase(Locale.ROOT);
    if (!lower.startsWith("jdbc:")
        && !lower.startsWith("sqlite:")
        && !lower.startsWith("file:")
        && (lower.startsWith("data source=")
            || lower.startsWith("datasource=")
            || (value.indexOf(';') >= 0 && value.indexOf('=') >= 0))) {
      for (String rawPart : value.split(";")) {
        int eq = rawPart.indexOf('=');
        if (eq < 0) continue;
        String key = rawPart.substring(0, eq).trim().toLowerCase(Locale.ROOT).replace(" ", "");
        if ("datasource".equals(key)) {
          String extracted = rawPart.substring(eq + 1).trim();
          if ((extracted.startsWith("\"") && extracted.endsWith("\""))
              || (extracted.startsWith("'") && extracted.endsWith("'"))) {
            extracted = extracted.substring(1, extracted.length() - 1);
          }
          value = extracted;
          lower = value.toLowerCase(Locale.ROOT);
          break;
        }
      }
    }
    if (lower.startsWith("jdbc:sqlite:")) {
      return value;
    }
    String[] prefixes = {"sqlite:///", "sqlite://", "sqlite:"};
    for (String prefix : prefixes) {
      if (lower.startsWith(prefix)) {
        value = value.substring(prefix.length());
        break;
      }
    }
    // `sqlite:///C:/data/app.db` leaves a leading slash that belongs to the URL, not the
    // path, on Windows.
    if (value.length() > 2 && value.charAt(0) == '/' && value.charAt(2) == ':') {
      value = value.substring(1);
    }
    if (value.isEmpty()) {
      value = ":memory:";
    }
    return "jdbc:sqlite:" + value;
  }

  private static String postgresUrl(String value) {
    String lower = value.toLowerCase(Locale.ROOT);
    if (lower.startsWith("jdbc:postgresql:") || lower.startsWith("jdbc:")) {
      return value;
    }
    if (!lower.startsWith("postgres://") && !lower.startsWith("postgresql://")) {
      return postgresAdoUrl(value);
    }
    String remainder =
        lower.startsWith("postgres://")
            ? value.substring("postgres://".length())
            : value.substring("postgresql://".length());
    try {
      URI uri = URI.create("postgres://" + remainder);
      if (uri.getHost() != null && !uri.getHost().isEmpty()) {
        StringBuilder url = new StringBuilder("jdbc:postgresql://").append(uri.getHost());
        if (uri.getPort() > 0) {
          url.append(':').append(uri.getPort());
        }
        String rawPath = uri.getRawPath();
        if (rawPath != null && !rawPath.isEmpty()) {
          url.append(rawPath);
        }
        String query = rewritePostgresQuery(uri.getRawQuery());
        if (query != null && !query.isEmpty()) {
          url.append('?').append(query);
        }
        return url.toString();
      }
    } catch (IllegalArgumentException ignored) {
      // Fall back to direct prefix rewrite when host formatting is non-standard.
    }
    return "jdbc:postgresql://" + remainder;
  }

  private static String postgresAdoUrl(String value) {
    String host = "";
    String port = "";
    String database = "";
    StringBuilder query = new StringBuilder();
    for (String rawPart : value.split(";")) {
      String part = rawPart.trim();
      if (part.isEmpty()) continue;
      int eq = part.indexOf('=');
      if (eq < 0) continue;
      String key = part.substring(0, eq).trim().toLowerCase(Locale.ROOT).replaceAll("[\\s_-]+", "");
      String entry = part.substring(eq + 1).trim();
      if (entry.isEmpty()) continue;
      if ("host".equals(key) || "server".equals(key) || "datasource".equals(key)) {
        if (entry.startsWith("[")) {
          int end = entry.indexOf(']');
          if (end > 0) {
            host = entry.substring(0, end + 1);
            if (end + 1 < entry.length() && entry.charAt(end + 1) == ':') {
              String maybePort = entry.substring(end + 2).trim();
              if (isNumeric(maybePort)) port = maybePort;
            }
          } else {
            host = entry;
          }
        } else {
          int sep = Math.max(entry.lastIndexOf(':'), entry.lastIndexOf(','));
          if (sep > 0 && isNumeric(entry.substring(sep + 1).trim())) {
            host = entry.substring(0, sep).trim();
            port = entry.substring(sep + 1).trim();
          } else {
            host = entry;
          }
        }
      } else if ("port".equals(key)) {
        port = entry;
      } else if ("database".equals(key) || "initialcatalog".equals(key) || "dbname".equals(key)) {
        database = entry;
      } else if ("user".equals(key)
          || "uid".equals(key)
          || "userid".equals(key)
          || "username".equals(key)
          || "password".equals(key)
          || "pwd".equals(key)) {
        // Credentials are returned via JdbcUrls.credentials().
      } else if ("sslmode".equals(key)) {
        appendQueryParam(query, "sslmode=" + encodeUrl(entry.toLowerCase(Locale.ROOT)));
      } else if ("searchpath".equals(key)) {
        appendQueryParam(query, "currentSchema=" + encodeUrl(entry));
      } else if ("connecttimeout".equals(key) || "connectiontimeout".equals(key) || "timeout".equals(key)) {
        if (isNumeric(entry)) {
          appendQueryParam(query, "connectTimeout=" + entry);
        }
      }
    }
    if (host.isEmpty()) {
      return null;
    }
    StringBuilder url = new StringBuilder("jdbc:postgresql://").append(host);
    if (!port.isEmpty()) {
      url.append(':').append(port);
    }
    if (!database.isEmpty()) {
      url.append('/').append(encodeUrl(database));
    }
    if (query.length() > 0) {
      url.append('?').append(query);
    }
    return url.toString();
  }

  private static String encodeUrl(String raw) {
    try {
      return URLEncoder.encode(raw, "UTF-8").replace("+", "%20");
    } catch (UnsupportedEncodingException error) {
      throw new IllegalStateException(error);
    }
  }

  /**
   * Maps {@code options=-c search_path=<schema>} into pgjdbc's {@code currentSchema=<schema>}
   * parameter when present while preserving standard query options verbatim.
   */
  private static String rewritePostgresQuery(String rawQuery) {
    if (rawQuery == null || rawQuery.isEmpty()) {
      return null;
    }
    StringBuilder out = new StringBuilder();
    String[] pairs = rawQuery.split("&");
    for (int i = 0; i < pairs.length; i++) {
      String pair = pairs[i];
      if (pair.isEmpty()) continue;
      int eq = pair.indexOf('=');
      String rawKey = eq >= 0 ? pair.substring(0, eq) : pair;
      String rawVal = eq >= 0 ? pair.substring(eq + 1) : "";
      String key = decodeUrl(rawKey.replace('+', ' '));
      String val = decodeUrl(rawVal.replace('+', ' '));
      if ("user".equalsIgnoreCase(key) || "password".equalsIgnoreCase(key)) {
        // Credentials are passed via Properties so special characters never need URL re-encoding.
        continue;
      }
      if ("options".equalsIgnoreCase(key)) {
        String schema = extractSearchPath(val);
        if (schema != null && !schema.isEmpty()) {
          appendQueryParam(out, "currentSchema=" + schema);
          continue;
        }
      }
      appendQueryParam(out, pair);
    }
    return out.length() == 0 ? null : out.toString();
  }

  private static String extractSearchPath(String optionsValue) {
    if (optionsValue == null) return null;
    String lower = optionsValue.toLowerCase(Locale.ROOT);
    String marker = "-c search_path=";
    int idx = lower.indexOf(marker);
    if (idx < 0) return null;
    String rest = optionsValue.substring(idx + marker.length()).trim();
    int space = rest.indexOf(' ');
    return space >= 0 ? rest.substring(0, space) : rest;
  }

  private static void appendQueryParam(StringBuilder out, String param) {
    if (out.length() > 0) {
      out.append('&');
    }
    out.append(param);
  }

  /**
   * MySQL and MariaDB URIs ({@code mysql://}, {@code mysql2://}, {@code mariadb://}) or
   * keyword/value strings become {@code jdbc:mysql://...}, defaulting
   * {@code allowPublicKeyRetrieval=true} when TLS or public-key options are not specified so
   * MySQL 8+ {@code caching_sha2_password} connections succeed over non-TLS localhost sockets.
   */
  private static String mysqlUrl(String value) {
    String lower = value.toLowerCase(Locale.ROOT);
    if (lower.startsWith("jdbc:mysql:") || lower.startsWith("jdbc:mariadb:") || lower.startsWith("jdbc:")) {
      return value;
    }
    String remainder = null;
    if (lower.startsWith("mysql://")) {
      remainder = value.substring("mysql://".length());
    } else if (lower.startsWith("mysql2://")) {
      remainder = value.substring("mysql2://".length());
    } else if (lower.startsWith("mariadb://")) {
      remainder = value.substring("mariadb://".length());
    }
    if (remainder != null) {
      try {
        URI uri = URI.create("http://" + remainder);
        if (uri.getHost() != null && !uri.getHost().isEmpty()) {
          StringBuilder url = new StringBuilder("jdbc:mysql://").append(uri.getHost());
          if (uri.getPort() > 0) {
            url.append(':').append(uri.getPort());
          }
          String rawPath = uri.getRawPath();
          if (rawPath != null && !rawPath.isEmpty()) {
            url.append(rawPath);
          } else {
            url.append('/');
          }
          String query = rewriteMysqlQuery(uri.getRawQuery());
          if (query != null && !query.isEmpty()) {
            url.append('?').append(query);
          }
          return url.toString();
        }
      } catch (IllegalArgumentException ignored) {
        // Fall through to keyword/value or prefix fallback below.
      }
      return "jdbc:mysql://" + remainder;
    }

    String host = "localhost";
    String port = "3306";
    String database = "";
    StringBuilder query = new StringBuilder();
    boolean hasPublicKeyOrSsl = false;
    for (String rawPart : value.split(";")) {
      String part = rawPart.trim();
      int at = part.indexOf('=');
      if (at < 0) continue;
      String key = part.substring(0, at).trim().toLowerCase(Locale.ROOT);
      String entry = part.substring(at + 1).trim();
      if (key.equals("server") || key.equals("host") || key.equals("data source") || key.equals("address")) {
        int colon = entry.lastIndexOf(':');
        int comma = entry.lastIndexOf(',');
        int sep = Math.max(colon, comma);
        if (sep > 0 && isNumeric(entry.substring(sep + 1))) {
          host = entry.substring(0, sep);
          port = entry.substring(sep + 1);
        } else if (!entry.isEmpty()) {
          host = entry;
        }
      } else if (key.equals("port") && !entry.isEmpty()) {
        port = entry;
      } else if ((key.equals("database") || key.equals("databasename") || key.equals("initial catalog")) && !entry.isEmpty()) {
        database = entry;
      } else if (key.equals("user") || key.equals("username") || key.equals("uid") || key.equals("user id") || key.equals("password") || key.equals("pwd")) {
        // Handled via credentials(connectionString) -> Properties.
      } else if (!key.isEmpty() && !entry.isEmpty()) {
        if (key.equals("allowpublickeyretrieval") || key.equals("sslmode") || key.equals("usessl")) {
          hasPublicKeyOrSsl = true;
        }
        appendQueryParam(query, part.substring(0, at).trim() + "=" + entry);
      }
    }
    if (!hasPublicKeyOrSsl) {
      appendQueryParam(query, "allowPublicKeyRetrieval=true");
    }
    StringBuilder out = new StringBuilder("jdbc:mysql://").append(host).append(':').append(port).append('/').append(database);
    if (query.length() > 0) {
      out.append('?').append(query);
    }
    return out.toString();
  }

  private static String rewriteMysqlQuery(String rawQuery) {
    StringBuilder out = new StringBuilder();
    boolean hasPublicKeyOrSsl = false;
    if (rawQuery != null && !rawQuery.isEmpty()) {
      for (String pair : rawQuery.split("&")) {
        if (pair.isEmpty()) continue;
        int eq = pair.indexOf('=');
        String rawKey = eq >= 0 ? pair.substring(0, eq) : pair;
        String key = decodeUrl(rawKey.replace('+', ' ')).trim();
        if ("user".equalsIgnoreCase(key) || "password".equalsIgnoreCase(key)) {
          continue;
        }
        if ("allowPublicKeyRetrieval".equalsIgnoreCase(key)
            || "sslMode".equalsIgnoreCase(key)
            || "useSSL".equalsIgnoreCase(key)) {
          hasPublicKeyOrSsl = true;
        }
        appendQueryParam(out, pair);
      }
    }
    if (!hasPublicKeyOrSsl) {
      appendQueryParam(out, "allowPublicKeyRetrieval=true");
    }
    return out.length() == 0 ? null : out.toString();
  }

  /**
   * SQL Server is reached through a {@code jdbc:sqlserver:} URL, an ADO-style
   * {@code Server=...;Database=...} string, a semicolon {@code sqlserver://host:port;database=...}
   * string, or an RFC {@code sqlserver://user:pass@host:port/db?...} URI.
   */
  private static String mssqlUrl(String value) {
    String lower = value.toLowerCase(Locale.ROOT);
    if (lower.startsWith("jdbc:")) {
      return value;
    }
    if (lower.startsWith("sqlserver://")) {
      value = value.substring("sqlserver://".length());
    } else if (lower.startsWith("mssql://")) {
      value = value.substring("mssql://".length());
    }

    String host = "";
    String port = "1433";
    String database = "";
    String encrypt = "true";
    String trustServerCertificate = "true";

    String[] parts = value.split(";");
    int kvStart = 0;
    if (parts.length > 0 && isLeadingAuthority(parts[0])) {
      String leading = parts[0].trim();
      kvStart = 1;
      if (!leading.isEmpty()) {
        try {
          URI uri = URI.create("http://" + leading);
          if (uri.getHost() != null && !uri.getHost().isEmpty()) {
            host = uri.getHost();
            if (uri.getPort() > 0) {
              port = String.valueOf(uri.getPort());
            }
            String path = uri.getRawPath();
            if (path != null) {
              String trimmedPath = path.replaceAll("^/+", "");
              if (!trimmedPath.isEmpty()) {
                database = decodeUrl(trimmedPath);
              }
            }
            String q = uri.getRawQuery();
            if (q != null && !q.isEmpty()) {
              for (String pair : q.split("&")) {
                int eq = pair.indexOf('=');
                if (eq <= 0) continue;
                String qk = decodeUrl(pair.substring(0, eq)).trim().toLowerCase(Locale.ROOT);
                String qv = decodeUrl(pair.substring(eq + 1)).trim();
                if ("database".equals(qk) || "databasename".equals(qk)) {
                  database = qv;
                } else if ("encrypt".equals(qk)) {
                  encrypt = qv;
                } else if ("trustservercertificate".equals(qk)) {
                  trustServerCertificate = qv;
                }
              }
            }
          }
        } catch (IllegalArgumentException ignored) {
          // Handled by host/port splitting below.
        }
        if (host.isEmpty()) {
          int atIdx = leading.indexOf('@');
          String hostPort = atIdx >= 0 ? leading.substring(atIdx + 1) : leading;
          int colon = hostPort.lastIndexOf(':');
          if (colon > 0 && isNumeric(hostPort.substring(colon + 1))) {
            host = hostPort.substring(0, colon);
            port = hostPort.substring(colon + 1);
          } else {
            host = hostPort;
          }
        }
      }
    }

    for (int i = kvStart; i < parts.length; i++) {
      String part = parts[i].trim();
      int at = part.indexOf('=');
      if (at < 0) {
        continue;
      }
      String key = part.substring(0, at).trim().toLowerCase(Locale.ROOT);
      String entry = part.substring(at + 1).trim();
      if (key.equals("server") || key.equals("data source") || key.equals("host") || key.equals("address")) {
        // ADO spells the port as a comma (`Server=db,1433`); a JDBC URL as a colon. Both
        // reach this function, so both separators have to be read.
        int colon = entry.lastIndexOf(':');
        int comma = entry.lastIndexOf(',');
        int portSeparator = Math.max(colon, comma);
        if (portSeparator > 0 && isNumeric(entry.substring(portSeparator + 1))) {
          host = entry.substring(0, portSeparator);
          port = entry.substring(portSeparator + 1);
        } else {
          host = entry;
        }
      } else if (key.equals("port")) {
        port = entry;
      } else if (key.equals("database") || key.equals("databasename") || key.equals("initial catalog")) {
        database = entry;
      } else if (key.equals("encrypt")) {
        encrypt = entry;
      } else if (key.equals("trustservercertificate")) {
        trustServerCertificate = entry;
      }
    }
    if (host.isEmpty()) {
      return null;
    }
    String url = "jdbc:sqlserver://" + host + ":" + port;
    if (!database.isEmpty()) {
      url += ";databaseName=" + database;
    }
    return url + ";encrypt=" + encrypt + ";trustServerCertificate=" + trustServerCertificate;
  }

  /**
   * The username and password from a connection string, or {@code null} for either when
   * the string carries none — Windows integrated authentication has both absent.
   */
  public static String[] credentials(String connectionString) {
    if (connectionString == null) {
      return new String[] {null, null};
    }
    String user = null;
    String password = null;

    String trimmed = connectionString.trim();
    String lower = trimmed.toLowerCase(Locale.ROOT);
    if (lower.startsWith("postgres://")
        || lower.startsWith("postgresql://")
        || lower.startsWith("mysql://")
        || lower.startsWith("mysql2://")
        || lower.startsWith("mariadb://")
        || lower.startsWith("sqlserver://")
        || lower.startsWith("mssql://")) {
      int schemeEnd = trimmed.indexOf("://") + 3;
      String authorityPlus = trimmed.substring(schemeEnd);
      int semi = authorityPlus.indexOf(';');
      String leading = semi >= 0 ? authorityPlus.substring(0, semi) : authorityPlus;
      try {
        URI uri = URI.create("http://" + leading);
        String userInfo = uri.getRawUserInfo();
        if (userInfo != null && !userInfo.isEmpty()) {
          int colon = userInfo.indexOf(':');
          if (colon >= 0) {
            user = decodeUrl(userInfo.substring(0, colon));
            password = decodeUrl(userInfo.substring(colon + 1));
          } else {
            user = decodeUrl(userInfo);
          }
        }
        String rawQuery = uri.getRawQuery();
        if (rawQuery != null && !rawQuery.isEmpty()) {
          for (String pair : rawQuery.split("&")) {
            int eq = pair.indexOf('=');
            if (eq <= 0) continue;
            String qk = decodeUrl(pair.substring(0, eq)).trim().toLowerCase(Locale.ROOT);
            String qv = decodeUrl(pair.substring(eq + 1));
            if ("user".equals(qk) || "username".equals(qk)) user = qv;
            else if ("password".equals(qk)) password = qv;
          }
        }
      } catch (IllegalArgumentException ignored) {
        // Fall through to semicolon key/value parsing below.
      }
    }

    for (String part : trimmed.split(";")) {
      int separator = part.indexOf('=');
      if (separator < 0) {
        continue;
      }
      String key = part.substring(0, separator).trim().toLowerCase(Locale.ROOT);
      String value = part.substring(separator + 1).trim();
      if (key.equals("user") || key.equals("username") || key.equals("uid") || key.equals("user id")) {
        user = value;
      } else if (key.equals("password") || key.equals("pwd")) {
        password = value;
      }
    }
    return new String[] {user, password};
  }

  private static String decodeUrl(String raw) {
    if (raw == null) return "";
    try {
      return URLDecoder.decode(raw, "UTF-8");
    } catch (UnsupportedEncodingException error) {
      throw new IllegalStateException(error);
    }
  }

  /**
   * The SQLite file path, or {@code null} for an in-memory database.
   *
   * <p>An in-memory database does not survive every connection being closed, so
   * {@code An5Adapter} keeps one connection open for exactly this case.
   */
  public static boolean isMemory(String connectionString) {
    if (connectionString == null) {
      return true;
    }
    String value = connectionString.trim().toLowerCase(Locale.ROOT);
    if (value.equals(":memory:")) {
      return true;
    }
    if (value.contains("mode=memory") || value.startsWith("sqlite::memory:")) {
      return true;
    }
    return "jdbc:sqlite::memory:".equals(sqliteUrl(connectionString).toLowerCase(Locale.ROOT));
  }

  /** The connection properties for a username and password, either of which may be {@code null}. */
  public static Properties properties(String username, String password) {
    Properties properties = new Properties();
    if (username != null) {
      properties.setProperty("user", username);
    }
    if (password != null) {
      properties.setProperty("password", password);
    }
    return properties;
  }

  private static boolean isLeadingAuthority(String part) {
    int eq = part.indexOf('=');
    if (eq < 0) {
      return true;
    }
    int q = part.indexOf('?');
    int slash = part.indexOf('/');
    int at = part.indexOf('@');
    return (q >= 0 && q < eq) || (slash >= 0 && slash < eq) || (at >= 0 && at < eq);
  }

  private static boolean isNumeric(String value) {
    if (value.isEmpty()) {
      return false;
    }
    for (int i = 0; i < value.length(); i++) {
      if (!Character.isDigit(value.charAt(i))) {
        return false;
      }
    }
    return true;
  }
}