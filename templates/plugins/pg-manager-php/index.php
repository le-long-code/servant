<?php

declare(strict_types=1);

require_once __DIR__ . '/pg_core.php';

/**
 * FrankenPHP worker-safe anonymous closure entrypoint for SERVANT PHP 8.6 plugins.
 * Pools are initialized lazily per role inside closure scope (no global mutable state).
 *
 * @return callable(array<string, mixed>): array{status: int, headers: array<string, string>, body: array<string, mixed>}
 */
return static function (): callable {
    /** @var array<string, PgPdoPool|null> $pools */
    $pools = [
        'readonly' => null,
        'operator' => null,
        'pg-admin' => null,
    ];

    $resolvePool = static function (string $envName): ?PgPdoPool {
        $raw = getenv($envName);
        if ($raw === false || trim($raw) === '') {
            return null;
        }
        $parts = parse_url(trim($raw));
        if (!is_array($parts) || !isset($parts['host'])) {
            return null;
        }
        $port = isset($parts['port']) ? (int) $parts['port'] : 5432;
        $db = ltrim((string) ($parts['path'] ?? 'postgres'), '/');
        $dsn = "pgsql:host={$parts['host']};port={$port};dbname={$db}";
        $user = isset($parts['user']) ? rawurldecode($parts['user']) : null;
        $pass = isset($parts['pass']) ? rawurldecode($parts['pass']) : null;
        return new PgPdoPool($dsn, $user, $pass);
    };

    $envMap = [
        'readonly' => 'DATABASE_URL_RO',
        'operator' => 'DATABASE_URL_RW',
        'pg-admin' => 'DATABASE_URL_ADMIN',
    ];

    return static function (array $req) use (&$pools, $resolvePool, $envMap): array {
        $headers = is_array($req['headers'] ?? null) ? $req['headers'] : [];
        $role = 'readonly';
        foreach ($headers as $k => $v) {
            if (strtolower((string) $k) === 'x-servant-mcp-role' && is_string($v) && $v !== '') {
                $role = $v;
                break;
            }
        }
        if (isset($envMap[$role]) && $pools[$role] === null) {
            $pools[$role] = $resolvePool($envMap[$role]);
        }
        if ($role === 'pg-admin' && $pools['pg-admin'] === null) {
            $pools['pg-admin'] = $resolvePool($envMap['pg-admin']);
        }
        return PgManagerCore::handle($req, $pools);
    };
};
