<?php

declare(strict_types=1);

require_once __DIR__ . '/pg_core.php';

final class FakePgPool
{
    /** @var list<string> */
    public array $queries = [];
    public ?\Throwable $throwError = null;

    /**
     * @param list<mixed> $params
     * @return array{rows: list<array<string, mixed>>, rowCount: int}
     */
    public function query(string $sql, array $params = []): array
    {
        $this->queries[] = $sql;
        if ($this->throwError !== null) {
            throw $this->throwError;
        }
        return [
            'rows' => [['id' => 1, 'slug' => 'item-1', 'counter' => 2]],
            'rowCount' => 1,
        ];
    }

    /**
     * @template T
     * @param callable(self): T $fn
     * @return T
     */
    public function withTx(callable $fn): mixed
    {
        return $fn($this);
    }
}

function assertEq(mixed $expected, mixed $actual, string $label): void
{
    if ($expected !== $actual) {
        fwrite(STDERR, "FAIL [{$label}]: expected " . json_encode($expected) . ', got ' . json_encode($actual) . "\n");
        exit(1);
    }
}

$ro = new FakePgPool();
$rw = new FakePgPool();
$admin = new FakePgPool();
$pools = ['readonly' => $ro, 'operator' => $rw, 'pg-admin' => $admin];

// 1. RBAC & protected resource guards
$r1 = PgManagerCore::handle([
    'method' => 'POST',
    'path' => '/dbs',
    'headers' => ['x-servant-mcp-role' => 'readonly'],
    'body' => ['name' => 'appdb'],
], $pools);
assertEq(403, $r1['status'], 'readonly cannot create db');
assertEq('INSUFFICIENT_ROLE', $r1['body']['code'], 'insufficient role code');

$r2 = PgManagerCore::handle([
    'method' => 'DELETE',
    'path' => '/dbs/postgres',
    'headers' => ['x-servant-mcp-role' => 'pg-admin', 'x-servant-confirm' => 'postgres'],
], $pools);
assertEq(403, $r2['status'], 'protected db refused');

$r3 = PgManagerCore::handle([
    'method' => 'POST',
    'path' => '/sql',
    'headers' => ['x-servant-mcp-role' => 'pg-admin', 'x-servant-confirm' => 'WRONG'],
    'body' => ['sql' => 'SELECT 1'],
], $pools);
assertEq(400, $r3['status'], 'sql confirm mismatch');

$r4 = PgManagerCore::handle([
    'method' => 'POST',
    'path' => '/sql',
    'headers' => ['x-servant-mcp-role' => 'pg-admin', 'x-servant-confirm' => 'EXECUTE'],
    'body' => ['sql' => 'SELECT 1'],
], $pools);
assertEq(200, $r4['status'], 'sql execute ok');
assertEq('SET LOCAL statement_timeout = 2000', $admin->queries[0] ?? '', 'timeout guard enforced');

// 2. Identifier validation & secret redaction
$r5 = PgManagerCore::handle([
    'method' => 'GET',
    'path' => '/rows/users;DROP%20TABLE%20x',
    'headers' => ['x-servant-mcp-role' => 'readonly'],
], $pools);
assertEq(400, $r5['status'], 'reject bad identifier');

$ro->throwError = new \RuntimeException('connect failed: postgres://servant_admin:secretpass@postgres:5432/servant');
$r6 = PgManagerCore::handle([
    'method' => 'GET',
    'path' => '/status',
    'headers' => ['x-servant-mcp-role' => 'readonly'],
], $pools);
assertEq(500, $r6['status'], 'db error status');
assertEq(false, str_contains((string) $r6['body']['message'], 'secretpass'), 'password redacted');
assertEq(true, str_contains((string) $r6['body']['message'], 'postgres://[REDACTED]'), 'dsn redacted');

// 3. Benchmark transaction route
$r7 = PgManagerCore::handle([
    'method' => 'POST',
    'path' => '/bench/tx',
    'headers' => ['x-servant-mcp-role' => 'operator'],
    'body' => ['itemId' => 3],
], $pools);
assertEq(200, $r7['status'], 'bench tx status');
assertEq(true, $r7['body']['txOk'], 'bench tx ok');

// 4. Hardened /sql lexical guard tests
$runSql = static function (array $body) use ($pools): array {
    return PgManagerCore::handle([
        'method' => 'POST',
        'path' => '/sql',
        'headers' => ['x-servant-mcp-role' => 'pg-admin', 'x-servant-confirm' => 'EXECUTE'],
        'body' => $body,
    ], $pools);
};

$blockedSql = [
    ['SELECT 1; DROP TABLE users', 'STACKED_QUERY_FORBIDDEN'],
    ['SELECT 1; ;', 'STACKED_QUERY_FORBIDDEN'],
    ['/* lead */ CREATE TABLE t (id int); DROP TABLE u', 'STACKED_QUERY_FORBIDDEN'],
    ["SELECT E'it\\'s'; DROP TABLE users", 'STACKED_QUERY_FORBIDDEN'],
    ['SELECT $$ok$$; DROP TABLE users', 'STACKED_QUERY_FORBIDDEN'],
    ['WITH d AS (DELETE FROM items RETURNING *) SELECT * FROM d', 'WRITABLE_CTE_FORBIDDEN'],
    ['/* sneaky */ WITH u AS (UPDATE items SET x = 1 RETURNING *) SELECT * FROM u', 'WRITABLE_CTE_FORBIDDEN'],
    ["-- line comment\n/* /* nested */ */\nWITH i AS (INSERT INTO items VALUES (1) RETURNING *) SELECT * FROM i", 'WRITABLE_CTE_FORBIDDEN'],
    ['/* comment */ SELECT * FROM items INTO backup_items', 'WRITE_SQL_FORBIDDEN'],
    ['EXPLAIN ANALYZE DELETE FROM items', 'WRITE_SQL_FORBIDDEN'],
    ['/* bypass */ SET statement_timeout = 0', 'SQL_NOT_ALLOWED'],
    ["-- bypass\nALTER SYSTEM SET shared_buffers = '1GB'", 'SQL_NOT_ALLOWED'],
    ['DELETE FROM items WHERE id = 1', 'SQL_NOT_ALLOWED'],
    ['/* only a comment */', 'INVALID_SQL'],
    ['/* unterminated comment SELECT 1', 'INVALID_SQL'],
    ["SELECT 1\0", 'INVALID_SQL'],
];
foreach ($blockedSql as [$sql, $expectedCode]) {
    $res = $runSql(['sql' => $sql]);
    assertEq(400, $res['status'], "sql blocked status: {$sql}");
    assertEq($expectedCode, $res['body']['code'], "sql blocked code: {$sql}");
}

$roDdl = $runSql(['sql' => '/* ok */ CREATE TABLE temp_items (id int)', 'readOnly' => true]);
assertEq(400, $roDdl['status'], 'ddl rejected in readOnly');
assertEq('READ_ONLY_SQL_VIOLATION', $roDdl['body']['code'], 'ddl readOnly code');

$okDdl = $runSql(['sql' => '/* migration */ CREATE INDEX idx_items ON public.items (id);']);
assertEq(200, $okDdl['status'], 'ddl allowed in admin mode');
assertEq('ddl', $okDdl['body']['sqlKind'], 'ddl sqlKind');

$okQueries = [
    "/* lead */ /* /* nested */ */ SELECT 'DELETE; DROP TABLE x' AS \"insert\", created_at FROM items; -- trailing",
    "-- header\nWITH RECURSIVE t AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM t WHERE n < 3) SELECT * FROM t",
    'EXPLAIN SELECT id FROM items WHERE id = ?',
];
foreach ($okQueries as $sql) {
    $admin->queries = [];
    $res = $runSql(['sql' => $sql, 'readOnly' => true]);
    assertEq(200, $res['status'], "sql allowed status: {$sql}");
    assertEq('readonly', $res['body']['sqlKind'], "sql allowed kind: {$sql}");
    assertEq(true, in_array('SET LOCAL transaction_read_only = on', $admin->queries, true), 'transaction_read_only enforced');
}

echo "PASS: 4/4 pg-manager-php test groups passed\n";

