package an5.adapters;

import an5.adapters.base.Dialect;
import an5.adapters.base.JdbcUrls;
import an5.adapters.vector.VectorStoreProvider;
import java.io.IOException;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Types;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Properties;

/**
 * The AN5 runtime adapter for Java: a connection holder plus raw SQL execution.
 *
 * <p>Model knowledge lives in {@link an5.adapters.base.Metadata}, which the generated
 * client fills in at start-up. Queries go through {@link #table(String)}; this class is
 * only the layer underneath that needs to know about connections and dialect.
 *
 * <p>Instances are not thread-safe, exactly like the other AN5 adapters: the transaction
 * slot below holds one open connection that every statement has to share.
 */
public class An5Adapter implements AutoCloseable {

  /** The unit of work a {@link #transaction} runs. */
  public interface TransactionWork<T> {
    T run(An5Adapter adapter) throws SQLException;
  }

  private final Dialect dialect;
  private final String connectionString;
  private VectorStoreProvider vectorStore;
  private final boolean vectorStoreOnly;

  /**
   * Pins one SQLite vector strategy instead of probing for the fastest one available:
   * {@code sqlite-vec}, {@code udf}, {@code sql} or {@code memory}. Empty probes.
   */
  private String vectorStrategy = "";

  /**
   * What this SQLite connection can do, probed once with cheap {@code SELECT}s.
   *
   * <p>JDBC has no API for registering a user function or loading an extension, so a stock
   * adapter normally reports only JSON1. That is enough to rank with {@code json_each}; the
   * sqlite-vec and UDF strategies need a driver built for them (the Xerial driver, for
   * instance, loads an extension through a {@code _load_extension} connection property).
   */
  private an5.adapters.base.SqliteVectors.Capabilities sqliteCapabilities;

  /** The SQLite vector strategy to pin, or {@code null} to probe. */
  public String vectorStrategy() {
    return vectorStrategy;
  }

  /** Pins one SQLite vector strategy instead of probing. */
  public void setVectorStrategy(String strategy) {
    this.vectorStrategy = strategy == null ? "" : strategy;
  }

  /** What this SQLite connection can do for vector search. */
  public an5.adapters.base.SqliteVectors.Capabilities sqliteVectorCapabilities() {
    if (dialect != Dialect.SQLITE) {
      return new an5.adapters.base.SqliteVectors.Capabilities(false, false, false);
    }
    if (sqliteCapabilities == null) {
      sqliteCapabilities =
          new an5.adapters.base.SqliteVectors.Capabilities(
              probe("SELECT vec_version()"),
              // The probe has to reach a real distance: a driver that only knows the name
              // would still fail on the arguments.
              probe("SELECT an5_vec_cosine(zeroblob(4), zeroblob(4))"),
              probe("SELECT json_valid('[1]')"));
    }
    return sqliteCapabilities;
  }

  /** A vector column's declared DDL type, or {@code null} when it cannot be read. */
  public String sqliteColumnType(String table, String column) {
    try {
      List<Map<String, Object>> rows =
          exec(
              "SELECT type FROM pragma_table_info(?) WHERE name = ?",
              java.util.Arrays.<Object>asList(table, column));
      if (!rows.isEmpty()) {
        Object type = rows.get(0).get("type");
        if (type != null) {
          return String.valueOf(type);
        }
      }
    } catch (SQLException ignored) {
      // An older SQLite without table-valued pragmas just means no declared type, and the
      // caller then keeps every strategy in the plan.
    }
    return null;
  }

  /** True when a probe statement ran, whatever it returned. */
  private boolean probe(String sql) {
    try {
      exec(sql);
      return true;
    } catch (SQLException ignored) {
      return false;
    }
  }

  /**
   * The open connection of {@link #transaction}, when there is one. Every statement in the
   * callback has to use this very connection, otherwise a rollback returns to a different,
   * already committed connection — that is "the error was raised but the data is still there".
   */
  private Connection transactionConnection;

  /** Long-lived connection for in-memory databases, where closing loses the data. */
  private Connection sharedConnection;

  public An5Adapter(String connectionString) {
    this.connectionString = connectionString;
    if (VectorStoreProvider.isVectorConnectionString(connectionString)) {
      this.vectorStore = VectorStoreProvider.fromConnectionString(connectionString);
      this.vectorStoreOnly = true;
      this.dialect = Dialect.SQLITE;
    } else {
      this.vectorStore = null;
      this.vectorStoreOnly = false;
      this.dialect = Dialect.detect(connectionString);
    }
  }

  /** Creates a vector-only adapter backed by a pre-built {@link VectorStoreProvider}. */
  public An5Adapter(VectorStoreProvider vectorStore, String connectionString) {
    if (vectorStore == null) {
      throw new IllegalArgumentException("vectorStore must not be null");
    }
    this.vectorStore = vectorStore;
    this.vectorStoreOnly = true;
    this.dialect = Dialect.SQLITE;
    this.connectionString =
        connectionString != null && !connectionString.trim().isEmpty()
            ? connectionString
            : vectorStore.getEndpoint();
  }

  /** Creates a vector-only adapter from an external vector DB connection string. */
  public static An5Adapter createVector(String connectionString) {
    return new An5Adapter(connectionString);
  }

  /** Returns the attached external vector store provider, if any. */
  public VectorStoreProvider vectorStore() {
    return vectorStore;
  }

  /** Attaches or replaces the external vector store provider for sidecar search and indexing. */
  public void setVectorStore(VectorStoreProvider store) {
    this.vectorStore = store;
  }

  /** True when configured with an external vector connection string and no SQL engine. */
  public boolean isVectorStoreOnly() {
    return vectorStoreOnly;
  }

  /** True when this adapter can execute SQL statements against a relational database. */
  public boolean hasRelationalEngine() {
    return !vectorStoreOnly;
  }

  /** Checks health of the attached external vector store. */
  public Map<String, Object> vectorHealth() {
    Map<String, Object> out = new LinkedHashMap<String, Object>();
    if (vectorStore == null) {
      out.put("ok", Boolean.FALSE);
      out.put("error", "No vector store configured.");
      return out;
    }
    boolean healthy = vectorStore.health();
    out.put("ok", Boolean.valueOf(healthy));
    out.put("provider", vectorStore.getKind().id());
    out.put("endpoint", vectorStore.getEndpoint());
    return out;
  }

  /**
   * Lists collections or namespaces reported by the attached external vector store,
   * falling back to its configured collection/namespace when empty.
   */
  public List<String> listVectorCollections() throws IOException, InterruptedException {
    if (vectorStore == null) {
      return Collections.emptyList();
    }
    List<String> names = vectorStore.listVectorCollections();
    if (!names.isEmpty()) {
      return names;
    }
    String fallback = vectorStore.getKind() == VectorStoreProvider.Kind.PINECONE
        ? vectorStore.namespace()
        : vectorStore.collection();
    if (fallback != null && !fallback.trim().isEmpty()) {
      return Collections.singletonList(fallback.trim());
    }
    return Collections.emptyList();
  }

  private void requireRelationalDb() {
    if (vectorStoreOnly) {
      throw new IllegalStateException(
          "Adapter is configured in vector-only mode and has no relational database connection.");
    }
  }

  public Dialect dialect() {
    return dialect;
  }

  /** Opens and returns a fresh connection; the caller closes it. */
  public Connection connect() throws SQLException {
    requireRelationalDb();
    String url = JdbcUrls.url(connectionString);
    String[] credentials = JdbcUrls.credentials(connectionString);
    Properties properties = JdbcUrls.properties(credentials[0], credentials[1]);
    Connection connection = DriverManager.getConnection(url, properties);
    if (dialect == Dialect.SQLITE) {
      // SQLite defaults foreign keys OFF, unlike every other dialect, so a schema that
      // relies on them would silently accept rows nothing points at.
      try {
        connection.createStatement().execute("PRAGMA foreign_keys = ON");
      } catch (SQLException ignored) {
        // A driver without PRAGMA support is not a reason to fail the connection.
      }
    }
    return connection;
  }

  /**
   * The connection a statement runs on, and whether this call opened it.
   *
   * <p>An in-memory SQLite database is gone once every connection is closed, so
   * {@link #sharedConnection} is kept open for its whole lifetime.
   */
  private Connection acquire(boolean[] owned) throws SQLException {
    if (transactionConnection != null) {
      owned[0] = false;
      return transactionConnection;
    }
    if (dialect == Dialect.SQLITE && JdbcUrls.isMemory(connectionString)) {
      if (sharedConnection == null) {
        sharedConnection = connect();
      }
      owned[0] = false;
      return sharedConnection;
    }
    owned[0] = true;
    return connect();
  }

  @Override
  public void close() {
    if (sharedConnection != null) {
      try {
        sharedConnection.close();
      } catch (SQLException ignored) {
        // Closing is best effort; the pool owner reports real failures.
      }
      sharedConnection = null;
    }
  }

  /** Runs a query and returns its rows as ordered maps keyed by column label. */
  public List<Map<String, Object>> exec(String query) throws SQLException {
    return exec(query, Collections.<Object>emptyList());
  }

  public List<Map<String, Object>> exec(String query, List<Object> params) throws SQLException {
    boolean[] owned = new boolean[1];
    Connection connection = acquire(owned);
    try {
      PreparedStatement statement = prepare(connection, query, params);
      try {
        ResultSet results = statement.executeQuery();
        try {
          return readRows(results);
        } finally {
          results.close();
        }
      } finally {
        statement.close();
      }
    } finally {
      if (owned[0]) {
        connection.close();
      }
    }
  }

  /** Runs a statement that returns no rows and gives back the affected row count. */
  public int execute(String query) throws SQLException {
    return execute(query, Collections.<Object>emptyList());
  }

  public int execute(String query, List<Object> params) throws SQLException {
    boolean[] owned = new boolean[1];
    Connection connection = acquire(owned);
    try {
      PreparedStatement statement = prepare(connection, query, params);
      try {
        return statement.executeUpdate();
      } finally {
        statement.close();
      }
    } finally {
      if (owned[0]) {
        connection.close();
      }
    }
  }

  /** Executes an INSERT statement and returns the first database-generated numeric key, if any. */
  public Long executeInsert(String query, List<Object> params) throws SQLException {
    boolean[] owned = new boolean[1];
    Connection connection = acquire(owned);
    try {
      PreparedStatement statement =
          connection.prepareStatement(query, Statement.RETURN_GENERATED_KEYS);
      try {
        bindParams(statement, params);
        statement.executeUpdate();
        ResultSet keys = statement.getGeneratedKeys();
        try {
          if (keys != null && keys.next()) {
            Object val = keys.getObject(1);
            if (val instanceof Number) {
              return Long.valueOf(((Number) val).longValue());
            }
          }
        } finally {
          if (keys != null) {
            keys.close();
          }
        }
        return null;
      } finally {
        statement.close();
      }
    } finally {
      if (owned[0]) {
        connection.close();
      }
    }
  }

  public List<Map<String, Object>> queryRaw(String query, Object... params) throws SQLException {
    return exec(query, toList(params));
  }

  public int executeRaw(String query, Object... params) throws SQLException {
    return execute(query, toList(params));
  }

  /** The table client for a model, or for a view name on {@link #view(String)}. */
  public An5TableClient table(String modelName) {
    return new An5TableClient(this, modelName);
  }

  /** A read-only client for a database view. */
  public An5ViewClient view(String viewName) {
    return new An5ViewClient(this, viewName);
  }

  /**
   * Runs work inside a transaction, committing on return and rolling back on failure.
   *
   * <p>Nesting is rejected rather than flattened: an inner commit would make the outer
   * rollback a partial save, which is the opposite of what the caller asked for.
   */
  public <T> T transaction(TransactionWork<T> work) throws SQLException {
    requireRelationalDb();
    if (transactionConnection != null) {
      throw new IllegalStateException("Nested transaction() is not supported");
    }
    boolean[] owned = new boolean[1];
    Connection connection = acquire(owned);
    boolean previousAutoCommit = connection.getAutoCommit();
    connection.setAutoCommit(false);
    transactionConnection = connection;
    try {
      T result = work.run(this);
      connection.commit();
      return result;
    } catch (SQLException error) {
      connection.rollback();
      throw error;
    } catch (RuntimeException error) {
      connection.rollback();
      throw error;
    } catch (Error error) {
      connection.rollback();
      throw error;
    } finally {
      transactionConnection = null;
      connection.setAutoCommit(previousAutoCommit);
      if (owned[0]) {
        connection.close();
      }
    }
  }

  public List<Map<String, Object>> queryProc(String procName, List<Object> params) throws SQLException {
    return exec(callStatement(procName, params, false), params);
  }

  public int executeProc(String procName, List<Object> params) throws SQLException {
    return execute(callStatement(procName, params, true), params);
  }

  /**
   * SQLite has no stored procedures.
   *
   * <p>This used to fall through to the MSSQL branch and emit {@code EXEC ...}, which is not
   * valid SQL anywhere; the error only surfaced at the call. Saying so beats sending wrong SQL.
   */
  private String callStatement(String procName, List<Object> params, boolean forExecute) {
    if (dialect == Dialect.SQLITE) {
      throw new UnsupportedOperationException(
          "SQLite has no stored procedures. Use the generated table client "
              + "(db.table(\"Model\").findMany()) or db.exec() with a parameterised query.");
    }
    int count = params == null ? 0 : params.size();
    List<String> placeholders = new ArrayList<String>();
    for (int i = 0; i < count; i++) {
      placeholders.add(dialect.placeholder());
    }
    String joined = placeholders.isEmpty() ? "" : join(placeholders, ", ");
    if (dialect == Dialect.POSTGRES || dialect == Dialect.MYSQL) {
      return joined.isEmpty()
          ? "CALL " + procName + "()"
          : "CALL " + procName + "(" + joined + ")";
    }
    return joined.isEmpty() ? "EXEC " + procName : "EXEC " + procName + " " + joined;
  }

  private PreparedStatement prepare(Connection connection, String query, List<Object> params)
      throws SQLException {
    PreparedStatement statement = connection.prepareStatement(query);
    bindParams(statement, params);
    return statement;
  }

  private static void bindParams(PreparedStatement statement, List<Object> params)
      throws SQLException {
    if (params != null) {
      for (int i = 0; i < params.size(); i++) {
        Object value = params.get(i);
        if (value == null) {
          statement.setNull(i + 1, Types.NULL);
        } else {
          statement.setObject(i + 1, value);
        }
      }
    }
  }

  private static List<Map<String, Object>> readRows(ResultSet results) throws SQLException {
    List<Map<String, Object>> rows = new ArrayList<Map<String, Object>>();
    ResultSetMetaData meta = results.getMetaData();
    int columns = meta.getColumnCount();
    while (results.next()) {
      // LinkedHashMap so a row keeps the column order of the SELECT, which is what makes a
      // serialised row read the same way every time.
      Map<String, Object> row = new LinkedHashMap<String, Object>();
      for (int i = 1; i <= columns; i++) {
        row.put(meta.getColumnLabel(i), results.getObject(i));
      }
      rows.add(row);
    }
    return rows;
  }

  private static List<Object> toList(Object[] params) {
    if (params == null || params.length == 0) {
      return Collections.emptyList();
    }
    List<Object> list = new ArrayList<Object>(params.length);
    for (Object param : params) {
      list.add(param);
    }
    return list;
  }

  private static String join(List<String> parts, String separator) {
    StringBuilder out = new StringBuilder();
    for (int i = 0; i < parts.size(); i++) {
      if (i > 0) {
        out.append(separator);
      }
      out.append(parts.get(i));
    }
    return out.toString();
  }
}