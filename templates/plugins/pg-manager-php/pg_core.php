<?php

declare(strict_types=1);

/**
 * Pure, dependency-free PostgreSQL full-CRUD & benchmark handler core for SERVANT PHP 8.6.
 * Accepts an injected $pools map: ['readonly' => $pool, 'operator' => $pool, 'pg-admin' => $pool]
 * where each pool implements:
 *   - query(string $sql, array $params = []): array{rows: list<array<string, mixed>>, rowCount: int}
 *   - optional withTx(callable $fn): mixed
 */

final class PgPluginError extends \RuntimeException
{
    public function __construct(
        public readonly int $status,
        public readonly string $errorCode,
        string $message
    ) {
        parent::__construct($message);
    }
}

final class PgPdoPool
{
    private readonly \PDO $pdo;

    public function __construct(string $dsn, ?string $user = null, ?string $password = null)
    {
        $this->pdo = new \PDO($dsn, $user, $password, [
            \PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION,
            \PDO::ATTR_DEFAULT_FETCH_MODE => \PDO::FETCH_ASSOC,
            \PDO::ATTR_EMULATE_PREPARES => false,
        ]);
    }

    /**
     * @param list<mixed> $params
     * @return array{rows: list<array<string, mixed>>, rowCount: int}
     */
    public function query(string $sql, array $params = []): array
    {
        $stmt = $this->pdo->prepare($sql);
        $stmt->execute(array_values($params));
        $rows = $stmt->columnCount() > 0 ? $stmt->fetchAll() : [];
        return ['rows' => is_array($rows) ? $rows : [], 'rowCount' => $stmt->rowCount()];
    }

    /**
     * @template T
     * @param callable(self): T $fn
     * @return T
     */
    public function withTx(callable $fn): mixed
    {
        $this->pdo->beginTransaction();
        try {
            $out = $fn($this);
            $this->pdo->commit();
            return $out;
        } catch (\Throwable $e) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $e;
        }
    }
}

final class PgManagerCore
{
    private const string IDENT_RE = '/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/';
    private const string DSN_RE = '/postgres(ql)?:\/\/[^\s\'"]+/i';

    private const array ROLE_RANK = [
        'readonly' => 0,
        'operator' => 1,
        'pg-admin' => 2,
    ];

    private const array PROTECTED_DBS = ['postgres', 'template0', 'template1'];
    private const array PROTECTED_SCHEMAS = ['pg_catalog', 'information_schema', 'pg_toast'];
    private const array PROTECTED_ROLES = ['postgres', 'servant_ro', 'servant_rw', 'servant_admin'];

    private const array ALLOWED_COL_TYPES = [
        'BIGINT', 'BIGSERIAL', 'INTEGER', 'SERIAL', 'SMALLINT', 'TEXT',
        'BOOLEAN', 'TIMESTAMPTZ', 'TIMESTAMP', 'DATE', 'JSONB', 'JSON',
        'UUID', 'NUMERIC', 'DOUBLE PRECISION', 'BYTEA',
    ];

    private const array ALLOWED_PRIVILEGES = [
        'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'USAGE', 'CREATE', 'ALL PRIVILEGES',
    ];

    private const array READONLY_SQL_KEYWORDS = [
        'SELECT', 'WITH', 'VALUES', 'TABLE', 'SHOW', 'EXPLAIN',
    ];

    private const array DDL_SQL_KEYWORDS = [
        'CREATE', 'ALTER', 'DROP', 'ANALYZE', 'REINDEX', 'COMMENT', 'VACUUM', 'CLUSTER',
    ];

    private const string MUTATING_CTE_RE = '/\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|COPY|CALL|DO|SET|RESET|LOCK|EXECUTE|PREPARE|DEALLOCATE|INTO)\b/i';
    private const string INTO_RE = '/\bINTO\b/i';
    private const string ROW_LOCK_RE = '/\b(?:FOR\s+(?:NO\s+KEY\s+UPDATE|UPDATE|KEY\s+SHARE|SHARE)|LOCK\s+IN\s+SHARE\s+MODE)\b/i';
    private const string LEADING_WORDS_RE = '/^[A-Za-z_]+(?:\s+[A-Za-z_]+)?/';
    private const string DOLLAR_TAG_RE = '/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/';

    private static function isSqlIdentChar(string $ch): bool
    {
        return $ch !== '' && preg_match('/^[A-Za-z0-9_$]$/', $ch) === 1;
    }

    public static function stripSqlCommentsAndLiterals(string $rawSql): string
    {
        if (str_contains($rawSql, "\0")) {
            throw new PgPluginError(400, 'INVALID_SQL', 'sql must not contain null bytes');
        }
        $len = strlen($rawSql);
        $i = 0;
        $out = '';

        while ($i < $len) {
            $ch = $rawSql[$i];
            $next = $i + 1 < $len ? $rawSql[$i + 1] : '';

            // Line comment: -- ...\n
            if ($ch === '-' && $next === '-') {
                $i += 2;
                while ($i < $len && $rawSql[$i] !== "\n") {
                    $i++;
                }
                $out .= "\n";
                continue;
            }

            // Block comment (supports PostgreSQL nested /* ... */)
            if ($ch === '/' && $next === '*') {
                $i += 2;
                $depth = 1;
                while ($i < $len && $depth > 0) {
                    if ($rawSql[$i] === '/' && $i + 1 < $len && $rawSql[$i + 1] === '*') {
                        $depth++;
                        $i += 2;
                    } elseif ($rawSql[$i] === '*' && $i + 1 < $len && $rawSql[$i + 1] === '/') {
                        $depth--;
                        $i += 2;
                    } else {
                        $i++;
                    }
                }
                if ($depth !== 0) {
                    throw new PgPluginError(400, 'INVALID_SQL', 'Unterminated SQL block comment');
                }
                $out .= ' ';
                continue;
            }

            // Single-quoted string literal ('...' or E'...')
            if ($ch === "'") {
                $prev = $i > 0 ? $rawSql[$i - 1] : '';
                $prevPrev = $i > 1 ? $rawSql[$i - 2] : '';
                $isEscape = ($prev === 'E' || $prev === 'e') && !self::isSqlIdentChar($prevPrev);
                $i++;
                $closed = false;
                while ($i < $len) {
                    if ($isEscape && $rawSql[$i] === '\\' && $i + 1 < $len) {
                        $i += 2;
                        continue;
                    }
                    if ($rawSql[$i] === "'") {
                        if ($i + 1 < $len && $rawSql[$i + 1] === "'") {
                            $i += 2;
                            continue;
                        }
                        $i++;
                        $closed = true;
                        break;
                    }
                    $i++;
                }
                if (!$closed) {
                    throw new PgPluginError(400, 'INVALID_SQL', 'Unterminated SQL string literal');
                }
                $out .= " ' ' ";
                continue;
            }

            // Double-quoted identifier ("...")
            if ($ch === '"') {
                $i++;
                $closed = false;
                while ($i < $len) {
                    if ($rawSql[$i] === '"') {
                        if ($i + 1 < $len && $rawSql[$i + 1] === '"') {
                            $i += 2;
                            continue;
                        }
                        $i++;
                        $closed = true;
                        break;
                    }
                    $i++;
                }
                if (!$closed) {
                    throw new PgPluginError(400, 'INVALID_SQL', 'Unterminated SQL quoted identifier');
                }
                $out .= ' "id" ';
                continue;
            }

            // Dollar-quoted string ($tag$...$tag$)
            if ($ch === '$') {
                if (preg_match(self::DOLLAR_TAG_RE, substr($rawSql, $i), $m) === 1) {
                    $tag = $m[0];
                    $closeIdx = strpos($rawSql, $tag, $i + strlen($tag));
                    if ($closeIdx === false) {
                        throw new PgPluginError(400, 'INVALID_SQL', 'Unterminated SQL dollar-quoted literal');
                    }
                    $i = $closeIdx + strlen($tag);
                    $out .= " ' ' ";
                    continue;
                }
            }

            $out .= $ch;
            $i++;
        }

        return $out;
    }

    /**
     * @return array{sql: string, kind: string, readOnly: bool}
     */
    public static function validateSqlStatement(mixed $rawSql, bool $readOnly = false): array
    {
        $rawStr = (string) ($rawSql ?? '');
        if (str_contains($rawStr, "\0")) {
            throw new PgPluginError(400, 'INVALID_SQL', 'sql must not contain null bytes');
        }
        $sql = trim($rawStr);
        if ($sql === '' || strlen($sql) > 4000) {
            throw new PgPluginError(400, 'INVALID_SQL', 'sql must be 1..4000 characters');
        }
        $stripped = trim(self::stripSqlCommentsAndLiterals($sql));
        if ($stripped === '') {
            throw new PgPluginError(400, 'INVALID_SQL', 'sql must contain an executable statement');
        }
        if (str_ends_with($stripped, ';')) {
            $stripped = trim(substr($stripped, 0, -1));
        }
        if ($stripped === '') {
            throw new PgPluginError(400, 'INVALID_SQL', 'sql must contain an executable statement');
        }
        if (str_contains($stripped, ';')) {
            throw new PgPluginError(400, 'STACKED_QUERY_FORBIDDEN', 'Multiple or stacked SQL statements are not allowed');
        }

        $tokens = [];
        if (preg_match(self::LEADING_WORDS_RE, $stripped, $m) === 1) {
            $tokens = preg_split('/\s+/', strtoupper(trim($m[0]))) ?: [];
        }
        $first = $tokens[0] ?? '';
        $second = $tokens[1] ?? '';

        if (in_array($first, self::READONLY_SQL_KEYWORDS, true)) {
            if ($first === 'WITH' && preg_match(self::MUTATING_CTE_RE, $stripped) === 1) {
                throw new PgPluginError(400, 'WRITABLE_CTE_FORBIDDEN', 'Writable or mutating WITH CTE statements are not allowed on /sql');
            }
            if (($first === 'SELECT' || $first === 'VALUES') && preg_match(self::INTO_RE, $stripped) === 1) {
                throw new PgPluginError(400, 'WRITE_SQL_FORBIDDEN', 'SELECT ... INTO is not allowed on /sql');
            }
            if ($first === 'EXPLAIN' && preg_match(self::MUTATING_CTE_RE, $stripped) === 1) {
                throw new PgPluginError(400, 'WRITE_SQL_FORBIDDEN', 'EXPLAIN wrapping a mutating or DDL statement is not allowed on /sql');
            }
            if (preg_match(self::ROW_LOCK_RE, $stripped) === 1) {
                throw new PgPluginError(
                    400,
                    $readOnly ? 'READ_ONLY_SQL_VIOLATION' : 'WRITE_SQL_FORBIDDEN',
                    'Row-locking clauses (FOR UPDATE/SHARE) are not allowed on /sql'
                );
            }
            return ['sql' => $sql, 'kind' => 'readonly', 'readOnly' => $readOnly];
        }

        if (in_array($first, self::DDL_SQL_KEYWORDS, true)) {
            if ($first === 'ALTER' && $second === 'SYSTEM') {
                throw new PgPluginError(400, 'SQL_NOT_ALLOWED', 'ALTER SYSTEM is not allowed via /sql');
            }
            if ($readOnly) {
                throw new PgPluginError(400, 'READ_ONLY_SQL_VIOLATION', "DDL statement \"{$first}\" is not allowed in read-only mode");
            }
            return ['sql' => $sql, 'kind' => 'ddl', 'readOnly' => false];
        }

        $shown = $first !== '' ? $first : 'unknown';
        throw new PgPluginError(
            400,
            'SQL_NOT_ALLOWED',
            "Statement \"{$shown}\" is not allowed on /sql (use dedicated parameterized routes for row DML, roles, and grants)"
        );
    }

    public static function assertIdent(mixed $raw, string $label = 'identifier'): string
    {
        $val = trim((string) ($raw ?? ''));
        if (preg_match(self::IDENT_RE, $val) !== 1) {
            throw new PgPluginError(400, 'INVALID_IDENTIFIER', "Invalid {$label}: must match ^[a-zA-Z_][a-zA-Z0-9_]{0,62}$");
        }
        return $val;
    }

    public static function qIdent(mixed $raw, string $label = 'identifier'): string
    {
        return '"' . self::assertIdent($raw, $label) . '"';
    }

    public static function qTable(mixed $schemaRaw, mixed $tableRaw): string
    {
        $schema = self::assertIdent(($schemaRaw === null || $schemaRaw === '') ? 'public' : $schemaRaw, 'schema');
        $table = self::assertIdent($tableRaw, 'table');
        if (in_array(strtolower($schema), self::PROTECTED_SCHEMAS, true)) {
            throw new PgPluginError(403, 'PROTECTED_SCHEMA', "Cannot modify protected schema: {$schema}");
        }
        return '"' . $schema . '"."' . $table . '"';
    }

    public static function redactSecrets(string $input): string
    {
        return (string) preg_replace(self::DSN_RE, 'postgres://[REDACTED]', $input);
    }

    public static function assertRole(string $callerRole, string $minRole): void
    {
        $callerRank = self::ROLE_RANK[$callerRole] ?? -1;
        $minRank = self::ROLE_RANK[$minRole] ?? 99;
        if ($callerRank < $minRank) {
            $shown = $callerRole !== '' ? $callerRole : 'unknown';
            throw new PgPluginError(403, 'INSUFFICIENT_ROLE', "Role \"{$shown}\" requires \"{$minRole}\"");
        }
    }

    public static function assertConfirm(mixed $provided, string $expected): void
    {
        if (!is_string($provided) || $provided !== $expected) {
            throw new PgPluginError(400, 'CONFIRMATION_MISMATCH', "Destructive operation requires confirm=\"{$expected}\"");
        }
    }

    /**
     * @param array<string, mixed> $pools
     */
    private static function getPool(array $pools, string $role): object
    {
        $pool = $pools[$role] ?? null;
        if (!is_object($pool) || !method_exists($pool, 'query')) {
            $envSuffix = $role === 'readonly' ? 'RO' : ($role === 'operator' ? 'RW' : 'ADMIN');
            throw new PgPluginError(
                503,
                'POSTGRES_UNCONFIGURED',
                "PostgreSQL pool for role \"{$role}\" is not configured (set DATABASE_URL_{$envSuffix})"
            );
        }
        return $pool;
    }

    /**
     * @template T
     * @param callable(object): T $fn
     * @return T
     */
    private static function runInTx(object $pool, callable $fn): mixed
    {
        if (method_exists($pool, 'withTx')) {
            return $pool->withTx($fn);
        }
        $pool->query('BEGIN', []);
        try {
            $out = $fn($pool);
            $pool->query('COMMIT', []);
            return $out;
        } catch (\Throwable $e) {
            $pool->query('ROLLBACK', []);
            throw $e;
        }
    }

    /**
     * @return array<string, string>|null
     */
    private static function matchPath(string $pattern, string $actualPath): ?array
    {
        $pTrim = trim($pattern, '/');
        $aTrim = trim($actualPath, '/');
        $pParts = $pTrim === '' ? [] : explode('/', $pTrim);
        $aParts = $aTrim === '' ? [] : explode('/', $aTrim);
        if (count($pParts) !== count($aParts)) {
            return null;
        }
        $params = [];
        foreach ($pParts as $i => $seg) {
            if (str_starts_with($seg, ':')) {
                $params[substr($seg, 1)] = rawurldecode($aParts[$i]);
            } elseif ($seg !== $aParts[$i]) {
                return null;
            }
        }
        return $params;
    }

    /**
     * @param array<string, mixed> $headers
     */
    private static function headerValue(array $headers, string $name): string
    {
        $target = strtolower($name);
        foreach ($headers as $k => $v) {
            if (strtolower((string) $k) === $target) {
                return (string) ($v ?? '');
            }
        }
        return '';
    }

    private static function validateColType(mixed $raw): string
    {
        $upper = strtoupper(trim((string) ($raw ?? '')));
        if (!in_array($upper, self::ALLOWED_COL_TYPES, true)) {
            throw new PgPluginError(400, 'INVALID_COLUMN_TYPE', 'Unsupported column type: ' . (string) $raw);
        }
        return $upper;
    }

    /**
     * @return list<string>
     */
    private static function validatePrivileges(mixed $raw): array
    {
        if (!is_array($raw) || count($raw) === 0) {
            throw new PgPluginError(400, 'INVALID_PRIVILEGES', 'privileges must be a non-empty array');
        }
        $out = [];
        foreach ($raw as $p) {
            $upper = strtoupper(trim((string) $p));
            if (!in_array($upper, self::ALLOWED_PRIVILEGES, true)) {
                throw new PgPluginError(400, 'INVALID_PRIVILEGES', "Disallowed privilege: {$p}");
            }
            $out[] = $upper;
        }
        return $out;
    }

    /**
     * @param array<string, mixed> $body
     * @return array{status: int, headers: array<string, string>, body: array<string, mixed>}
     */
    private static function jsonResp(int $status, array $body): array
    {
        return ['status' => $status, 'headers' => ['content-type' => 'application/json'], 'body' => $body];
    }

    /**
     * @param array<string, mixed> $req
     * @param array<string, mixed> $pools
     * @return array{status: int, headers: array<string, string>, body: array<string, mixed>}
     */
    public static function handle(array $req, array $pools): array
    {
        $method = strtoupper((string) ($req['method'] ?? 'GET'));
        $rawPath = (string) ($req['path'] ?? '/');
        $reqPath = explode('?', $rawPath, 2)[0] ?: '/';
        $query = is_array($req['query'] ?? null) ? $req['query'] : [];
        $body = is_array($req['body'] ?? null) && !array_is_list($req['body']) ? $req['body'] : [];
        $headers = is_array($req['headers'] ?? null) ? $req['headers'] : [];
        $role = strtolower(trim(self::headerValue($headers, 'x-servant-mcp-role')));
        $confirm = self::headerValue($headers, 'x-servant-confirm') ?: (is_string($body['confirm'] ?? null) ? $body['confirm'] : '');

        try {
            // 1. Cluster status
            if ($method === 'GET' && $reqPath === '/status') {
                self::assertRole($role, 'readonly');
                $t0 = microtime(true);
                $res = self::getPool($pools, $role)->query(
                    'SELECT version() AS version, current_database() AS database, current_user AS active_user, (SELECT count(*)::int FROM pg_stat_activity) AS active_connections',
                    []
                );
                $first = is_array($res['rows'][0] ?? null) ? $res['rows'][0] : [];
                return self::jsonResp(200, array_merge([
                    'ok' => true,
                    'latencyMs' => (int) round((microtime(true) - $t0) * 1000),
                    'role' => $role,
                ], $first));
            }

            // 2. Databases CRUD
            if ($method === 'GET' && $reqPath === '/dbs') {
                self::assertRole($role, 'readonly');
                $res = self::getPool($pools, $role)->query(
                    'SELECT datname AS name, pg_get_userbyid(datdba) AS owner, pg_database_size(datname) AS size_bytes FROM pg_database WHERE datistemplate = false ORDER BY datname',
                    []
                );
                return self::jsonResp(200, ['databases' => $res['rows']]);
            }
            if ($method === 'POST' && $reqPath === '/dbs') {
                self::assertRole($role, 'pg-admin');
                $dbName = self::assertIdent($body['name'] ?? null, 'database name');
                if (in_array(strtolower($dbName), self::PROTECTED_DBS, true)) {
                    throw new PgPluginError(403, 'PROTECTED_DATABASE', "Database \"{$dbName}\" is protected");
                }
                $ownerSql = !empty($body['owner']) ? ' OWNER ' . self::qIdent($body['owner'], 'owner') : '';
                $sql = 'CREATE DATABASE ' . self::qIdent($dbName, 'database name') . $ownerSql;
                if (($body['dryRun'] ?? false) === true) {
                    return self::jsonResp(200, ['dryRun' => true, 'sql' => $sql]);
                }
                self::getPool($pools, 'pg-admin')->query($sql, []);
                return self::jsonResp(201, ['created' => true, 'name' => $dbName]);
            }
            if ($method === 'DELETE' && ($m = self::matchPath('/dbs/:name', $reqPath)) !== null) {
                self::assertRole($role, 'pg-admin');
                $dbName = self::assertIdent($m['name'], 'database name');
                if (in_array(strtolower($dbName), self::PROTECTED_DBS, true)) {
                    throw new PgPluginError(403, 'PROTECTED_DATABASE', "Refusing to drop system database \"{$dbName}\"");
                }
                self::assertConfirm($confirm, $dbName);
                self::getPool($pools, 'pg-admin')->query('DROP DATABASE IF EXISTS ' . self::qIdent($dbName, 'database name'), []);
                return self::jsonResp(200, ['dropped' => true, 'name' => $dbName]);
            }

            // 3. Schemas CRUD
            if ($method === 'GET' && $reqPath === '/schemas') {
                self::assertRole($role, 'readonly');
                $res = self::getPool($pools, $role)->query(
                    "SELECT schema_name AS name, schema_owner AS owner FROM information_schema.schemata WHERE schema_name NOT LIKE 'pg_%' AND schema_name <> 'information_schema' ORDER BY schema_name",
                    []
                );
                return self::jsonResp(200, ['schemas' => $res['rows']]);
            }
            if ($method === 'POST' && $reqPath === '/schemas') {
                self::assertRole($role, 'pg-admin');
                $schemaName = self::assertIdent($body['name'] ?? null, 'schema name');
                if (in_array(strtolower($schemaName), self::PROTECTED_SCHEMAS, true)) {
                    throw new PgPluginError(403, 'PROTECTED_SCHEMA', "Schema \"{$schemaName}\" is protected");
                }
                $authSql = !empty($body['owner']) ? ' AUTHORIZATION ' . self::qIdent($body['owner'], 'owner') : '';
                self::getPool($pools, 'pg-admin')->query('CREATE SCHEMA IF NOT EXISTS ' . self::qIdent($schemaName, 'schema name') . $authSql, []);
                return self::jsonResp(201, ['created' => true, 'name' => $schemaName]);
            }
            if ($method === 'DELETE' && ($m = self::matchPath('/schemas/:name', $reqPath)) !== null) {
                self::assertRole($role, 'pg-admin');
                $schemaName = self::assertIdent($m['name'], 'schema name');
                if (in_array(strtolower($schemaName), self::PROTECTED_SCHEMAS, true)) {
                    throw new PgPluginError(403, 'PROTECTED_SCHEMA', "Refusing to drop protected schema \"{$schemaName}\"");
                }
                self::assertConfirm($confirm, $schemaName);
                $cascade = ($body['cascade'] ?? false) === true ? ' CASCADE' : ' RESTRICT';
                self::getPool($pools, 'pg-admin')->query('DROP SCHEMA IF EXISTS ' . self::qIdent($schemaName, 'schema name') . $cascade, []);
                return self::jsonResp(200, ['dropped' => true, 'name' => $schemaName]);
            }

            // 4. Tables & Columns CRUD
            if ($method === 'GET' && $reqPath === '/tables') {
                self::assertRole($role, 'readonly');
                if (!empty($query['schema'])) {
                    $schema = self::assertIdent($query['schema'], 'schema');
                    $res = self::getPool($pools, $role)->query(
                        'SELECT schemaname AS schema, relname AS name, n_live_tup::bigint AS estimated_rows FROM pg_stat_user_tables WHERE schemaname = ? ORDER BY relname',
                        [$schema]
                    );
                } else {
                    $res = self::getPool($pools, $role)->query(
                        'SELECT schemaname AS schema, relname AS name, n_live_tup::bigint AS estimated_rows FROM pg_stat_user_tables ORDER BY schemaname, relname',
                        []
                    );
                }
                return self::jsonResp(200, ['tables' => $res['rows']]);
            }
            if ($method === 'GET' && ($m = self::matchPath('/tables/:name', $reqPath)) !== null) {
                self::assertRole($role, 'readonly');
                $schema = self::assertIdent($query['schema'] ?? 'public', 'schema');
                $table = self::assertIdent($m['name'], 'table');
                $cols = self::getPool($pools, $role)->query(
                    'SELECT column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS default_value FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position',
                    [$schema, $table]
                );
                $idxs = self::getPool($pools, $role)->query(
                    'SELECT indexname AS name, indexdef AS definition FROM pg_indexes WHERE schemaname = ? AND tablename = ? ORDER BY indexname',
                    [$schema, $table]
                );
                return self::jsonResp(200, ['schema' => $schema, 'name' => $table, 'columns' => $cols['rows'], 'indexes' => $idxs['rows']]);
            }
            if ($method === 'POST' && $reqPath === '/tables') {
                self::assertRole($role, 'operator');
                $schemaRaw = (string) ($body['schema'] ?? 'public');
                $tblSql = self::qTable($schemaRaw, $body['name'] ?? null);
                $columns = is_array($body['columns'] ?? null) ? $body['columns'] : [];
                if (count($columns) === 0 || count($columns) > 64) {
                    throw new PgPluginError(400, 'INVALID_COLUMNS', 'columns must contain 1..64 definitions');
                }
                $defs = [];
                foreach ($columns as $col) {
                    if (!is_array($col)) {
                        throw new PgPluginError(400, 'INVALID_COLUMNS', 'each column definition must be an object');
                    }
                    $parts = [self::qIdent($col['name'] ?? null, 'column name'), self::validateColType($col['type'] ?? null)];
                    if (($col['primaryKey'] ?? false) === true) {
                        $parts[] = 'PRIMARY KEY';
                    }
                    if (($col['unique'] ?? false) === true) {
                        $parts[] = 'UNIQUE';
                    }
                    if (($col['notNull'] ?? false) === true) {
                        $parts[] = 'NOT NULL';
                    }
                    $defs[] = implode(' ', $parts);
                }
                self::getPool($pools, $role)->query("CREATE TABLE IF NOT EXISTS {$tblSql} (" . implode(', ', $defs) . ')', []);
                return self::jsonResp(201, ['created' => true, 'table' => $body['name'] ?? '', 'schema' => $schemaRaw]);
            }
            if ($method === 'PATCH' && ($m = self::matchPath('/tables/:name', $reqPath)) !== null) {
                self::assertRole($role, 'operator');
                $tblSql = self::qTable($body['schema'] ?? 'public', $m['name']);
                $action = (string) ($body['action'] ?? 'add_column');
                if ($action === 'add_column') {
                    $col = is_array($body['column'] ?? null) ? $body['column'] : [];
                    $colName = self::qIdent($col['name'] ?? null, 'column name');
                    $colType = self::validateColType($col['type'] ?? null);
                    $nn = ($col['notNull'] ?? false) === true ? ' NOT NULL' : '';
                    self::getPool($pools, $role)->query("ALTER TABLE {$tblSql} ADD COLUMN IF NOT EXISTS {$colName} {$colType}{$nn}", []);
                    return self::jsonResp(200, ['altered' => true, 'table' => $m['name'], 'action' => $action]);
                }
                if ($action === 'rename_column') {
                    $fromCol = self::qIdent($body['from'] ?? null, 'column name');
                    $toCol = self::qIdent($body['to'] ?? null, 'new column name');
                    self::getPool($pools, $role)->query("ALTER TABLE {$tblSql} RENAME COLUMN {$fromCol} TO {$toCol}", []);
                    return self::jsonResp(200, ['altered' => true, 'table' => $m['name'], 'action' => $action]);
                }
                throw new PgPluginError(400, 'INVALID_ACTION', "Unsupported alter action: {$action}");
            }
            if ($method === 'DELETE' && ($m = self::matchPath('/tables/:name', $reqPath)) !== null) {
                self::assertRole($role, 'operator');
                $table = self::assertIdent($m['name'], 'table');
                self::assertConfirm($confirm, $table);
                $tblSql = self::qTable($body['schema'] ?? $query['schema'] ?? 'public', $table);
                self::getPool($pools, $role)->query("DROP TABLE IF EXISTS {$tblSql}", []);
                return self::jsonResp(200, ['dropped' => true, 'table' => $table]);
            }

            // 5. Indexes
            if ($method === 'POST' && $reqPath === '/indexes') {
                self::assertRole($role, 'operator');
                $idxName = self::qIdent($body['name'] ?? null, 'index name');
                $tblSql = self::qTable($body['schema'] ?? 'public', $body['table'] ?? null);
                $rawCols = is_array($body['columns'] ?? null) ? $body['columns'] : [];
                if (count($rawCols) === 0) {
                    throw new PgPluginError(400, 'INVALID_COLUMNS', 'columns must be a non-empty array');
                }
                $cols = array_map(static fn (mixed $c): string => self::qIdent($c, 'column'), $rawCols);
                $uniq = ($body['unique'] ?? false) === true ? 'UNIQUE ' : '';
                self::getPool($pools, $role)->query("CREATE {$uniq}INDEX IF NOT EXISTS {$idxName} ON {$tblSql} (" . implode(', ', $cols) . ')', []);
                return self::jsonResp(201, ['created' => true, 'name' => $body['name'] ?? '']);
            }
            if ($method === 'DELETE' && ($m = self::matchPath('/indexes/:name', $reqPath)) !== null) {
                self::assertRole($role, 'operator');
                $idxName = self::assertIdent($m['name'], 'index name');
                self::assertConfirm($confirm, $idxName);
                $schema = self::qIdent($body['schema'] ?? $query['schema'] ?? 'public', 'schema');
                self::getPool($pools, $role)->query("DROP INDEX IF EXISTS {$schema}." . self::qIdent($idxName, 'index name'), []);
                return self::jsonResp(200, ['dropped' => true, 'name' => $idxName]);
            }

            // 6. Roles / Users CRUD (passwords never echoed)
            if ($method === 'GET' && $reqPath === '/users') {
                self::assertRole($role, 'readonly');
                $res = self::getPool($pools, $role)->query(
                    "SELECT rolname AS name, rolsuper AS is_superuser, rolcreatedb AS can_create_db, rolcreaterole AS can_create_role, rolcanlogin AS can_login FROM pg_roles WHERE rolname NOT LIKE 'pg_%' ORDER BY rolname",
                    []
                );
                return self::jsonResp(200, ['users' => $res['rows']]);
            }
            if ($method === 'POST' && $reqPath === '/users') {
                self::assertRole($role, 'pg-admin');
                $userName = self::assertIdent($body['name'] ?? null, 'role name');
                if (in_array(strtolower($userName), self::PROTECTED_ROLES, true)) {
                    throw new PgPluginError(403, 'PROTECTED_ROLE', "Role \"{$userName}\" is protected");
                }
                $password = (string) ($body['password'] ?? '');
                if (strlen($password) < 12) {
                    throw new PgPluginError(400, 'WEAK_PASSWORD', 'password must be at least 12 characters');
                }
                $canLogin = ($body['canLogin'] ?? true) !== false;
                $loginFlag = $canLogin ? 'LOGIN' : 'NOLOGIN';
                $createDbFlag = ($body['canCreateDb'] ?? false) === true ? 'CREATEDB' : 'NOCREATEDB';
                $safePass = str_replace("'", "''", $password);
                self::getPool($pools, 'pg-admin')->query(
                    'CREATE ROLE ' . self::qIdent($userName, 'role name') . " {$loginFlag} NOSUPERUSER {$createDbFlag} NOCREATEROLE PASSWORD '{$safePass}'",
                    []
                );
                return self::jsonResp(201, ['created' => true, 'name' => $userName, 'canLogin' => $canLogin]);
            }
            if ($method === 'POST' && ($m = self::matchPath('/users/:name/rotate-password', $reqPath)) !== null) {
                self::assertRole($role, 'pg-admin');
                $userName = self::assertIdent($m['name'], 'role name');
                if (in_array(strtolower($userName), self::PROTECTED_ROLES, true)) {
                    throw new PgPluginError(403, 'PROTECTED_ROLE', "Refusing to rotate protected role \"{$userName}\" via plugin");
                }
                $password = (string) ($body['password'] ?? '');
                if (strlen($password) < 12) {
                    throw new PgPluginError(400, 'WEAK_PASSWORD', 'password must be at least 12 characters');
                }
                $safePass = str_replace("'", "''", $password);
                self::getPool($pools, 'pg-admin')->query(
                    'ALTER ROLE ' . self::qIdent($userName, 'role name') . " WITH PASSWORD '{$safePass}'",
                    []
                );
                return self::jsonResp(200, ['rotated' => true, 'name' => $userName]);
            }
            if ($method === 'DELETE' && ($m = self::matchPath('/users/:name', $reqPath)) !== null) {
                self::assertRole($role, 'pg-admin');
                $userName = self::assertIdent($m['name'], 'role name');
                if (in_array(strtolower($userName), self::PROTECTED_ROLES, true)) {
                    throw new PgPluginError(403, 'PROTECTED_ROLE', "Refusing to drop protected role \"{$userName}\"");
                }
                self::assertConfirm($confirm, $userName);
                self::getPool($pools, 'pg-admin')->query('DROP ROLE IF EXISTS ' . self::qIdent($userName, 'role name'), []);
                return self::jsonResp(200, ['dropped' => true, 'name' => $userName]);
            }

            // 7. Grants
            if ($method === 'GET' && $reqPath === '/grants') {
                self::assertRole($role, 'readonly');
                $res = self::getPool($pools, $role)->query(
                    "SELECT grantee, table_schema AS schema, table_name AS table, privilege_type AS privilege FROM information_schema.role_table_grants WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY grantee, table_schema, table_name LIMIT 200",
                    []
                );
                return self::jsonResp(200, ['grants' => $res['rows']]);
            }
            if ($method === 'POST' && ($reqPath === '/grants' || $reqPath === '/grants/revoke')) {
                self::assertRole($role, 'pg-admin');
                $isRevoke = $reqPath === '/grants/revoke';
                $privs = implode(', ', self::validatePrivileges($body['privileges'] ?? null));
                $targetRole = self::qIdent($body['role'] ?? null, 'role name');
                $tblSql = self::qTable($body['schema'] ?? 'public', $body['table'] ?? null);
                $sql = $isRevoke
                    ? "REVOKE {$privs} ON TABLE {$tblSql} FROM {$targetRole}"
                    : "GRANT {$privs} ON TABLE {$tblSql} TO {$targetRole}";
                self::getPool($pools, 'pg-admin')->query($sql, []);
                return self::jsonResp(200, ['ok' => true, 'action' => $isRevoke ? 'revoke' : 'grant', 'role' => $body['role'] ?? '', 'table' => $body['table'] ?? '']);
            }

            // 8. Rows CRUD
            if ($method === 'GET' && ($m = self::matchPath('/rows/:table', $reqPath)) !== null) {
                self::assertRole($role, 'readonly');
                $tblSql = self::qTable($query['schema'] ?? 'public', $m['table']);
                $limit = max(1, min(500, (int) ($query['limit'] ?? 50)));
                $offset = max(0, (int) ($query['offset'] ?? 0));
                $res = self::getPool($pools, $role)->query("SELECT * FROM {$tblSql} LIMIT ? OFFSET ?", [$limit, $offset]);
                return self::jsonResp(200, ['rows' => $res['rows'], 'count' => count($res['rows']), 'limit' => $limit, 'offset' => $offset]);
            }
            if ($method === 'POST' && ($m = self::matchPath('/rows/:table', $reqPath)) !== null) {
                self::assertRole($role, 'operator');
                $tblSql = self::qTable($body['schema'] ?? 'public', $m['table']);
                $data = is_array($body['data'] ?? null) && !array_is_list($body['data']) ? $body['data'] : [];
                if (count($data) === 0) {
                    throw new PgPluginError(400, 'INVALID_DATA', 'body.data must be a non-empty object');
                }
                $cols = [];
                $phs = [];
                $vals = [];
                foreach ($data as $k => $v) {
                    $cols[] = self::qIdent($k, 'column');
                    $phs[] = '?';
                    $vals[] = $v;
                }
                $res = self::getPool($pools, $role)->query(
                    "INSERT INTO {$tblSql} (" . implode(', ', $cols) . ') VALUES (' . implode(', ', $phs) . ') RETURNING *',
                    $vals
                );
                return self::jsonResp(201, ['row' => $res['rows'][0] ?? null]);
            }
            if ($method === 'PATCH' && ($m = self::matchPath('/rows/:table/:id', $reqPath)) !== null) {
                self::assertRole($role, 'operator');
                $tblSql = self::qTable($body['schema'] ?? 'public', $m['table']);
                $data = is_array($body['data'] ?? null) && !array_is_list($body['data']) ? $body['data'] : [];
                if (count($data) === 0) {
                    throw new PgPluginError(400, 'INVALID_DATA', 'body.data must be a non-empty object');
                }
                $assigns = [];
                $vals = [];
                foreach ($data as $k => $v) {
                    $assigns[] = self::qIdent($k, 'column') . ' = ?';
                    $vals[] = $v;
                }
                $vals[] = $m['id'];
                $res = self::getPool($pools, $role)->query(
                    "UPDATE {$tblSql} SET " . implode(', ', $assigns) . ' WHERE id = ? RETURNING *',
                    $vals
                );
                $updated = ((int) ($res['rowCount'] ?? 0)) > 0;
                return self::jsonResp($updated ? 200 : 404, ['row' => $res['rows'][0] ?? null, 'updated' => $updated]);
            }
            if ($method === 'DELETE' && ($m = self::matchPath('/rows/:table/:id', $reqPath)) !== null) {
                self::assertRole($role, 'operator');
                self::assertConfirm($confirm, $m['id']);
                $tblSql = self::qTable($body['schema'] ?? $query['schema'] ?? 'public', $m['table']);
                $res = self::getPool($pools, $role)->query("DELETE FROM {$tblSql} WHERE id = ?", [$m['id']]);
                return self::jsonResp(200, ['deleted' => ((int) ($res['rowCount'] ?? 0)) > 0, 'id' => $m['id']]);
            }

            // 9. Bounded SQL Escape Hatch (pg-admin only + confirm='EXECUTE' + lexical guard)
            if ($method === 'POST' && $reqPath === '/sql') {
                self::assertRole($role, 'pg-admin');
                self::assertConfirm($confirm, 'EXECUTE');
                $readOnly = ($body['readOnly'] ?? false) === true || strtolower((string) ($body['mode'] ?? '')) === 'readonly';
                $validated = self::validateSqlStatement($body['sql'] ?? '', $readOnly);
                $params = is_array($body['params'] ?? null) ? array_values($body['params']) : [];
                $res = self::runInTx(self::getPool($pools, 'pg-admin'), static function (object $tx) use ($validated, $params): array {
                    $tx->query('SET LOCAL statement_timeout = 2000', []);
                    if ($validated['readOnly']) {
                        $tx->query('SET LOCAL transaction_read_only = on', []);
                    }
                    return $tx->query($validated['sql'], $params);
                });
                $rows = is_array($res['rows'] ?? null) ? $res['rows'] : [];
                return self::jsonResp(200, [
                    'sqlKind' => $validated['kind'],
                    'rowCount' => (int) ($res['rowCount'] ?? count($rows)),
                    'rows' => array_slice($rows, 0, 500),
                    'truncated' => count($rows) > 500,
                ]);
            }

            // 10. Standardized Cross-Language Benchmark Routes
            if ($method === 'POST' && $reqPath === '/bench/seed') {
                self::assertRole($role, 'operator');
                $count = max(1, min(1000, (int) ($body['count'] ?? 100)));
                $res = self::getPool($pools, $role)->query(
                    "INSERT INTO bench.items (slug, title, payload, counter) SELECT 'item-' || g, 'Benchmark Item ' || g, jsonb_build_object('index', g), g FROM generate_series(1, ?) AS g ON CONFLICT (slug) DO NOTHING",
                    [$count]
                );
                return self::jsonResp(200, ['seeded' => true, 'requested' => $count, 'inserted' => (int) ($res['rowCount'] ?? 0)]);
            }
            if ($method === 'GET' && ($m = self::matchPath('/bench/point-read/:id', $reqPath)) !== null) {
                self::assertRole($role, 'readonly');
                if (preg_match('/^\d+$/', $m['id']) !== 1 || (int) $m['id'] < 1) {
                    throw new PgPluginError(400, 'INVALID_ID', 'id must be a positive integer');
                }
                $res = self::getPool($pools, $role)->query(
                    'SELECT id, slug, title, payload, counter, updated_at FROM bench.items WHERE id = ?',
                    [(int) $m['id']]
                );
                $row = $res['rows'][0] ?? null;
                return self::jsonResp($row !== null ? 200 : 404, ['item' => $row]);
            }
            if ($method === 'GET' && $reqPath === '/bench/list') {
                self::assertRole($role, 'readonly');
                $limit = max(1, min(500, (int) ($query['limit'] ?? 50)));
                $res = self::getPool($pools, $role)->query(
                    'SELECT id, slug, title, counter, updated_at FROM bench.items ORDER BY id ASC LIMIT ?',
                    [$limit]
                );
                return self::jsonResp(200, ['items' => $res['rows'], 'count' => count($res['rows'])]);
            }
            if ($method === 'POST' && $reqPath === '/bench/write') {
                self::assertRole($role, 'operator');
                $prefix = self::assertIdent($body['slugPrefix'] ?? 'bench', 'slugPrefix');
                $slug = $prefix . '_' . hrtime(true);
                $res = self::getPool($pools, $role)->query(
                    'INSERT INTO bench.items (slug, title, payload, counter) VALUES (?, ?, ?::jsonb, 1) RETURNING id, slug, counter',
                    [$slug, "Bench {$slug}", json_encode(['ts' => (int) (microtime(true) * 1000)], JSON_THROW_ON_ERROR)]
                );
                return self::jsonResp(201, ['item' => $res['rows'][0] ?? null]);
            }
            if ($method === 'POST' && $reqPath === '/bench/tx') {
                self::assertRole($role, 'operator');
                $itemId = max(1, (int) ($body['itemId'] ?? 1));
                $out = self::runInTx(self::getPool($pools, $role), static function (object $tx) use ($itemId): array {
                    $updated = $tx->query(
                        'UPDATE bench.items SET counter = counter + 1, updated_at = NOW() WHERE id = ? RETURNING id, counter',
                        [$itemId]
                    );
                    $fetched = $tx->query('SELECT id, slug, counter FROM bench.items WHERE id = ?', [$itemId]);
                    return [
                        'updated' => $updated['rows'][0] ?? null,
                        'item' => $fetched['rows'][0] ?? null,
                    ];
                });
                return self::jsonResp(200, array_merge(['txOk' => true], $out));
            }

            return self::jsonResp(404, ['error' => true, 'code' => 'ROUTE_NOT_FOUND', 'message' => "No route for {$method} {$reqPath}"]);
        } catch (PgPluginError $e) {
            return self::jsonResp($e->status, ['error' => true, 'code' => $e->errorCode, 'message' => self::redactSecrets($e->getMessage())]);
        } catch (\Throwable $e) {
            return self::jsonResp(500, ['error' => true, 'code' => 'PG_ERROR', 'message' => self::redactSecrets($e->getMessage())]);
        }
    }
}
