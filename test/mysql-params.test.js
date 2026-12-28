const assert = require('assert');
const { test } = require('node:test');
const { buildMysqlPoolOptions, transformMysqlParams } = require('../dist/mysql/engine.js');

// ─── buildMysqlPoolOptions ─────────────────────────────────────────────────────────

test('buildMysqlPoolOptions forwards poolMax and connectionTimeout for URIs', () => {
  const opts = buildMysqlPoolOptions({
    connectionString: 'mysql://user:pass@db.example.com:3307/app',
    poolMax: 20,
    connectionTimeout: 4500,
  });
  assert.strictEqual(opts.uri, 'mysql://user:pass@db.example.com:3307/app');
  assert.strictEqual(opts.connectionLimit, 20);
  assert.strictEqual(opts.connectTimeout, 4500);
  assert.strictEqual(opts.allowPublicKeyRetrieval, undefined);
});

test('buildMysqlPoolOptions enables allowPublicKeyRetrieval for unencrypted loopback URIs only', () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    const opts = buildMysqlPoolOptions({
      connectionString: `mysql://root:pass@${host}:3306/app`,
    });
    assert.strictEqual(opts.allowPublicKeyRetrieval, true, host);
  }

  const withSsl = buildMysqlPoolOptions({
    connectionString: 'mysql://root:pass@localhost:3306/app?ssl=true',
  });
  assert.strictEqual(withSsl.allowPublicKeyRetrieval, undefined);

  const withExplicitFlag = buildMysqlPoolOptions({
    connectionString: 'mysql://root:pass@localhost:3306/app?allowPublicKeyRetrieval=false',
  });
  assert.strictEqual(withExplicitFlag.allowPublicKeyRetrieval, undefined);
});

test('buildMysqlPoolOptions parses ADO strings including IPv6 hosts and ports', () => {
  const bracketed = buildMysqlPoolOptions({
    connectionString: 'Server=[::1]:3307;Database=app;Uid=root;Pwd=secret;Connection Timeout=9;',
  });
  assert.strictEqual(bracketed.host, '::1');
  assert.strictEqual(bracketed.port, 3307);
  assert.strictEqual(bracketed.database, 'app');
  assert.strictEqual(bracketed.user, 'root');
  assert.strictEqual(bracketed.password, 'secret');
  assert.strictEqual(bracketed.connectTimeout, 9000);
  assert.strictEqual(bracketed.allowPublicKeyRetrieval, true);

  const unbracketed = buildMysqlPoolOptions({
    connectionString: 'Server=::1;Port=3308;Database=app;Uid=root;Pwd=;',
  });
  assert.strictEqual(unbracketed.host, '::1');
  assert.strictEqual(unbracketed.port, 3308);
  assert.strictEqual(unbracketed.password, '');
  assert.strictEqual(unbracketed.allowPublicKeyRetrieval, true);

  const ipv6Remote = buildMysqlPoolOptions({
    connectionString: 'Server=2001:db8::1;Database=app;Uid=root;Pwd=secret;',
  });
  assert.strictEqual(ipv6Remote.host, '2001:db8::1');
  assert.strictEqual(ipv6Remote.port, undefined);
  assert.strictEqual(ipv6Remote.allowPublicKeyRetrieval, undefined);

  const ipv6CommaPort = buildMysqlPoolOptions({
    connectionString: 'Server=::1,3309;Database=app;Uid=root;Pwd=secret;',
  });
  assert.strictEqual(ipv6CommaPort.host, '::1');
  assert.strictEqual(ipv6CommaPort.port, 3309);
});

test('buildMysqlPoolOptions honors ADO SSL modes and disables loopback auto-retrieval', () => {
  const verify = buildMysqlPoolOptions({
    connectionString: 'Server=localhost;Database=app;Uid=root;Pwd=secret;SslMode=Verify-Full;',
  });
  assert.deepStrictEqual(verify.ssl, { rejectUnauthorized: true });
  assert.strictEqual(verify.allowPublicKeyRetrieval, undefined);

  const required = buildMysqlPoolOptions({
    connectionString: 'Server=localhost;Database=app;Uid=root;Pwd=secret;SslMode=Required;',
  });
  assert.deepStrictEqual(required.ssl, { rejectUnauthorized: false });
  assert.strictEqual(required.allowPublicKeyRetrieval, undefined);

  const disabled = buildMysqlPoolOptions({
    connectionString: 'Server=localhost;Database=app;Uid=root;Pwd=secret;SslMode=Disabled;',
  });
  assert.strictEqual(disabled.ssl, undefined);
  assert.strictEqual(disabled.allowPublicKeyRetrieval, undefined);
});

// ─── transformMysqlParams ──────────────────────────────────────────────────────────

test('transformMysqlParams expands repeated @name placeholders positionally', () => {
  const result = transformMysqlParams(
    'SELECT * FROM users WHERE email = @email OR backup_email = @email AND active = @active',
    { email: 'ada@example.com', active: true },
  );
  assert.strictEqual(
    result.text,
    'SELECT * FROM users WHERE email = ? OR backup_email = ? AND active = ?',
  );
  assert.deepStrictEqual(result.values, ['ada@example.com', 'ada@example.com', true]);
});

test('transformMysqlParams ignores @name inside literals (including backslash escapes), comments, and identifiers', () => {
  const query = [
    "SELECT '@name', 'it\\'s @name', 'it''s @name', `@name`, \"@name\", @name -- @name",
    '/* @name */',
    'FROM users WHERE id = @id',
  ].join('\n');
  const result = transformMysqlParams(query, { name: 'Ada', id: 7 });
  assert.strictEqual(
    result.text,
    [
      "SELECT '@name', 'it\\'s @name', 'it''s @name', `@name`, \"@name\", ? -- @name",
      '/* @name */',
      'FROM users WHERE id = ?',
    ].join('\n'),
  );
  assert.deepStrictEqual(result.values, ['Ada', 7]);
});

test('transformMysqlParams preserves @@system vars, unknown @tokens, and maps undefined to null', () => {
  const result = transformMysqlParams(
    'SELECT @@version, @missing, @zero, @empty, @flag, @undef',
    { zero: 0, empty: '', flag: false, undef: undefined },
  );
  assert.strictEqual(
    result.text,
    'SELECT @@version, @missing, ?, ?, ?, ?',
  );
  assert.deepStrictEqual(result.values, [0, '', false, null]);
});

test('transformMysqlParams returns query unchanged when params are omitted or empty', () => {
  const query = 'SELECT * FROM users WHERE id = @id';
  assert.deepStrictEqual(transformMysqlParams(query), { text: query, values: [] });
  assert.deepStrictEqual(transformMysqlParams(query, {}), { text: query, values: [] });
});
