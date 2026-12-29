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

echo "PASS: 3/3 pg-manager-php test groups passed\n";
