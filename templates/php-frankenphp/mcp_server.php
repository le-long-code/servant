<?php

declare(strict_types=1);

final class McpServer
{
    public const string PROTOCOL_REVISION = '2026-07-28';
    public const string SERVER_VERSION = '2.5.0';
    public const int MAX_BODY_BYTES = 1048576; // 1 MiB
    public const int MAX_LOG_ENTRIES = 50;
    public const int MAX_LATENCY_SAMPLES = 200;

    private const array STRIPPED_HEADERS = [
        'authorization',
        'cookie',
        'proxy-authorization',
        'x-admin-token',
        'x-forwarded-authorization',
        'x-servant-mcp-role',
        'x-servant-confirm',
    ];

    private const array ROLE_RANK = [
        'readonly' => 0,
        'operator' => 1,
        'pg-admin' => 2,
    ];

    private const array ALLOWED_INVOKE_METHODS = [
        'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS',
    ];

    private const array READONLY_METHODS = [
        'GET', 'HEAD', 'OPTIONS',
    ];

    private const array ALLOWED_RUNTIMES = [
        'node-26', 'python-3.15', 'go-1.27', 'php-8.6',
    ];

    private const array ALLOWED_ROUTE_METHODS = [
        'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'ALL',
    ];

    private readonly PluginManager $pluginManager;
    private readonly string $runtime;
    private readonly string $tier;
    /** @var callable(): ?string */
    private $getMcpToken;
    /** @var callable(): ?string */
    private $getAllowedOrigins;
    /** @var callable(): ?string */
    private $getMcpTokenPrevious;
    /** @var callable(): ?string */
    private $getMcpReadOnlyToken;
    /** @var callable(): ?string */
    private $getPgAdminToken;
    private readonly float $startedAt;

    private int $totalRequests = 0;
    private int $totalToolCalls = 0;
    private int $totalErrors = 0;
    /** @var list<float> */
    private array $latencySamples = [];
    /** @var list<array<string, mixed>> */
    private array $logBuffer = [];

    /**
     * @param (callable(): ?string)|null $getMcpToken
     * @param (callable(): ?string)|null $getAllowedOrigins
     * @param (callable(): ?string)|null $getMcpTokenPrevious
     * @param (callable(): ?string)|null $getMcpReadOnlyToken
     * @param (callable(): ?string)|null $getPgAdminToken
     */
    public function __construct(
        PluginManager $pluginManager,
        string $runtime = 'php-8.6-frankenphp',
        string $tier = 'production',
        ?callable $getMcpToken = null,
        ?callable $getAllowedOrigins = null,
        ?callable $getMcpTokenPrevious = null,
        ?callable $getMcpReadOnlyToken = null,
        ?callable $getPgAdminToken = null
    ) {
        $this->pluginManager = $pluginManager;
        $this->runtime = $runtime;
        $this->tier = $tier;
        $this->startedAt = microtime(true);

        $this->getMcpToken = $getMcpToken ?? static function (): ?string {
            return self::readEnv('MCP_TOKEN');
        };
        $this->getAllowedOrigins = $getAllowedOrigins ?? static function (): ?string {
            return self::readEnv('MCP_ALLOWED_ORIGINS');
        };
        $this->getMcpTokenPrevious = $getMcpTokenPrevious ?? static function (): ?string {
            return self::readEnv('MCP_TOKEN_PREVIOUS');
        };
        $this->getMcpReadOnlyToken = $getMcpReadOnlyToken ?? static function (): ?string {
            return self::readEnv('MCP_READONLY_TOKEN');
        };
        $this->getPgAdminToken = $getPgAdminToken ?? static function (): ?string {
            return self::readEnv('PG_ADMIN_TOKEN');
        };
    }

    private static function readEnv(string $name): ?string
    {
        $val = getenv($name);
        if ($val !== false) {
            return $val;
        }
        if (isset($_ENV[$name])) {
            return (string) $_ENV[$name];
        }
        if (isset($_SERVER[$name])) {
            return (string) $_SERVER[$name];
        }
        return null;
    }

    private static function constantTimeEqual(?string $expected, ?string $provided): bool
    {
        if ($expected === null || $expected === '' || $provided === null || $provided === '') {
            return false;
        }
        return hash_equals($expected, $provided);
    }

    /**
     * @param array<string, mixed> $headers
     */
    private static function getHeader(array $headers, string $name): string
    {
        $target = strtolower($name);
        foreach ($headers as $k => $v) {
            if (strtolower((string) $k) === $target && $v !== null) {
                return (string) $v;
            }
        }
        return '';
    }

    /**
     * @param array<string, mixed> $headers
     * @return array<string, string>
     */
    private static function sanitizeHeaders(array $headers): array
    {
        $clean = [];
        foreach ($headers as $k => $v) {
            $lower = strtolower((string) $k);
            if ($v === null || in_array($lower, self::STRIPPED_HEADERS, true)) {
                continue;
            }
            $clean[$lower] = (string) $v;
        }
        return $clean;
    }

    private static function normalizeOrigin(string $raw): string
    {
        $trimmed = trim($raw);
        if ($trimmed === '') {
            return '';
        }
        return rtrim($trimmed, '/');
    }

    private static function isOriginAllowed(string $origin, ?string $allowlistEnv): bool
    {
        $norm = self::normalizeOrigin($origin);
        if ($norm === '') {
            return true;
        }
        $parts = explode(',', (string) ($allowlistEnv ?? ''));
        foreach ($parts as $part) {
            if (self::normalizeOrigin($part) === $norm) {
                return true;
            }
        }
        return false;
    }

    /**
     * @return array<string, bool>
     */
    private static function readOnlyAnnotations(): array
    {
        return [
            'readOnlyHint' => true,
            'destructiveHint' => false,
            'idempotentHint' => true,
            'openWorldHint' => false,
        ];
    }

    /**
     * @return array<string, bool>
     */
    private static function mutatingAnnotations(): array
    {
        return [
            'readOnlyHint' => false,
            'destructiveHint' => false,
            'idempotentHint' => false,
            'openWorldHint' => false,
        ];
    }

    /**
     * @return array<string, bool>
     */
    private static function routeAnnotations(string $routeMethod, mixed $explicitReadOnly, mixed $explicitDestructive = null): array
    {
        $dest = is_bool($explicitDestructive) ? $explicitDestructive : ($routeMethod === 'DELETE');
        if (is_bool($explicitReadOnly)) {
            return [
                'readOnlyHint' => $explicitReadOnly,
                'destructiveHint' => is_bool($explicitDestructive) ? $explicitDestructive : ((!$explicitReadOnly) && $routeMethod === 'DELETE'),
                'idempotentHint' => $explicitReadOnly || $routeMethod === 'PUT' || $routeMethod === 'DELETE',
                'openWorldHint' => false,
            ];
        }
        if (in_array($routeMethod, self::READONLY_METHODS, true)) {
            $ann = self::readOnlyAnnotations();
            if ($explicitDestructive === true) {
                $ann['destructiveHint'] = true;
                $ann['readOnlyHint'] = false;
            }
            return $ann;
        }
        if ($routeMethod === 'DELETE') {
            return [
                'readOnlyHint' => false,
                'destructiveHint' => $dest,
                'idempotentHint' => true,
                'openWorldHint' => false,
            ];
        }
        if ($routeMethod === 'PUT') {
            return [
                'readOnlyHint' => false,
                'destructiveHint' => $dest,
                'idempotentHint' => true,
                'openWorldHint' => false,
            ];
        }
        $ann = self::mutatingAnnotations();
        $ann['destructiveHint'] = $dest;
        return $ann;
    }

    private static function matchRoutePath(string $pattern, string $actualPath): bool
    {
        $pTrim = trim($pattern, '/');
        $aTrim = trim($actualPath, '/');
        $pParts = $pTrim === '' ? [] : explode('/', $pTrim);
        $aParts = $aTrim === '' ? [] : explode('/', $aTrim);
        if (count($pParts) !== count($aParts)) {
            return false;
        }
        foreach ($pParts as $i => $seg) {
            if (str_starts_with($seg, ':') || $seg === '*') {
                continue;
            }
            if ($seg !== $aParts[$i]) {
                return false;
            }
        }
        return true;
    }

    private function record(
        string $event,
        int $status,
        float $startTime,
        ?string $tool = null,
        ?string $method = null,
        ?string $role = null,
        bool $isError = false,
        bool $incTool = false
    ): void {
        $durationMs = round(max(0.0, (microtime(true) - $startTime) * 1000.0), 2);
        if ($incTool) {
            $this->totalToolCalls++;
        }
        if ($isError) {
            $this->totalErrors++;
        }
        $this->latencySamples[] = $durationMs;
        if (count($this->latencySamples) > self::MAX_LATENCY_SAMPLES) {
            array_shift($this->latencySamples);
        }
        $this->logBuffer[] = [
            'timestamp' => PluginManager::utcNowIso(),
            'event' => $event,
            'tool' => $tool,
            'method' => $method,
            'status' => $status,
            'durationMs' => $durationMs,
            'role' => $role,
        ];
        if (count($this->logBuffer) > self::MAX_LOG_ENTRIES) {
            array_shift($this->logBuffer);
        }
    }

    /**
     * @param list<float> $samples
     * @return array{0: float, 1: float}
     */
    private static function computeLatencyStats(array $samples): array
    {
        $count = count($samples);
        if ($count === 0) {
            return [0.0, 0.0];
        }
        $avg = round(array_sum($samples) / $count, 2);
        sort($samples, SORT_NUMERIC);
        $idx = min($count - 1, max(0, (int) ceil($count * 0.95) - 1));
        return [$avg, round($samples[$idx], 2)];
    }

    /**
     * @param array<string, string> $extra
     * @return array<string, string>
     */
    private static function baseHeaders(array $extra = []): array
    {
        return array_merge([
            'content-type' => 'application/json; charset=utf-8',
            'mcp-protocol-version' => self::PROTOCOL_REVISION,
            'cache-control' => 'no-store',
        ], $extra);
    }

    /**
     * @param array<string, mixed> $payload
     * @param array<string, string> $extraHeaders
     * @return array{status: int, headers: array<string, string>, body: string}
     */
    private static function jsonHttp(int $status, array $payload, array $extraHeaders = []): array
    {
        $encoded = json_encode($payload, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
        return [
            'status' => $status,
            'headers' => self::baseHeaders($extraHeaders),
            'body' => $encoded,
        ];
    }

    /**
     * @return array<string, mixed>
     */
    private static function jsonRpcError(mixed $id, int $code, string $message, ?string $errorCode = null): array
    {
        $err = [
            'code' => $code,
            'message' => $message,
        ];
        if ($errorCode !== null && $errorCode !== '') {
            $err['data'] = ['code' => $errorCode];
        }
        return [
            'jsonrpc' => '2.0',
            'id' => $id,
            'error' => $err,
        ];
    }

    /**
     * @return array<string, mixed>
     */
    private static function jsonRpcResult(mixed $id, mixed $result): array
    {
        return [
            'jsonrpc' => '2.0',
            'id' => $id,
            'result' => $result,
        ];
    }

    /**
     * @return array<string, mixed>
     */
    private static function toolResult(mixed $data, bool $isError = false): array
    {
        return [
            'content' => [
                [
                    'type' => 'text',
                    'text' => json_encode($data, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR),
                ],
            ],
            'structuredContent' => $data,
            'isError' => $isError,
        ];
    }

    private static function slugifySegment(string $raw): string
    {
        $cleaned = preg_replace('/[^a-z0-9]+/', '_', strtolower($raw));
        $trimmed = trim((string) $cleaned, '_');
        return $trimmed !== '' ? $trimmed : 'root';
    }

    /**
     * @param array<string, bool> $used
     */
    private static function buildToolName(string $pluginId, string $routePath, string $method, array &$used): string
    {
        $pluginSlug = str_replace('-', '_', strtolower($pluginId));
        $routeSlug = self::slugifySegment($routePath);
        $base = "plugin_{$pluginSlug}_{$routeSlug}";
        $candidate = substr($base, 0, 64);
        if (!isset($used[$candidate])) {
            $used[$candidate] = true;
            return $candidate;
        }
        $suffix = '_' . strtolower($method !== '' ? $method : 'all');
        $candidate = substr($base, 0, max(1, 64 - strlen($suffix))) . $suffix;
        if (!isset($used[$candidate])) {
            $used[$candidate] = true;
            return $candidate;
        }
        $idx = 2;
        while (isset($used[substr($base, 0, 58) . "_{$idx}"])) {
            $idx++;
        }
        $candidate = substr($base, 0, 58) . "_{$idx}";
        $used[$candidate] = true;
        return $candidate;
    }

    /**
     * @return list<string>
     */
    private static function extractPathParams(string $routePath): array
    {
        if (preg_match_all('/:([a-zA-Z0-9_]+)/', $routePath, $matches) === false) {
            return [];
        }
        $names = [];
        foreach ($matches[1] as $name) {
            if (!in_array($name, $names, true)) {
                $names[] = $name;
            }
        }
        return $names;
    }

    private static function materializePath(string $routePath, mixed $rawParams): string
    {
        if (!is_array($rawParams)) {
            return $routePath;
        }
        $result = preg_replace_callback('/:([a-zA-Z0-9_]+)/', static function (array $m) use ($rawParams): string {
            $name = $m[1];
            if (array_key_exists($name, $rawParams) && $rawParams[$name] !== null) {
                return rawurlencode((string) $rawParams[$name]);
            }
            return $m[0];
        }, $routePath);
        return is_string($result) ? $result : $routePath;
    }

    /**
     * @return array<string, string>
     */
    private static function normalizeQuery(mixed $raw): array
    {
        $out = [];
        if (!is_array($raw)) {
            return $out;
        }
        foreach ($raw as $k => $v) {
            if ($v !== null) {
                $out[(string) $k] = (string) $v;
            }
        }
        return $out;
    }

    private static function normalizeHostRuntime(string $raw): string
    {
        if (str_starts_with($raw, 'node-')) {
            return 'node-26';
        }
        if (str_starts_with($raw, 'python-')) {
            return 'python-3.15';
        }
        if (str_starts_with($raw, 'go-')) {
            return 'go-1.27';
        }
        if (str_starts_with($raw, 'php-')) {
            return 'php-8.6';
        }
        return $raw;
    }

    private static function isValidEntryPath(mixed $entry): bool
    {
        if (!is_string($entry) || $entry === '' || strlen($entry) > 128) {
            return false;
        }
        if (str_starts_with($entry, '/') || str_starts_with($entry, '\\') || str_contains($entry, '..')) {
            return false;
        }
        if (strlen($entry) >= 2 && $entry[1] === ':' && ctype_alpha($entry[0])) {
            return false;
        }
        return preg_match('/^[a-zA-Z0-9._\/-]+\.(mjs|py|wasm|php)$/', $entry) === 1;
    }

    /**
     * @return array<string, mixed>
     */
    private static function validateCandidateManifest(mixed $manifest, string $hostRuntime): array
    {
        $normHost = self::normalizeHostRuntime($hostRuntime);
        if (!is_array($manifest) || (count($manifest) > 0 && array_is_list($manifest))) {
            return [
                'valid' => false,
                'errors' => ['manifest must be a JSON object'],
                'derivedTools' => [],
                'hostRuntime' => $normHost,
                'matchesHostRuntime' => false,
            ];
        }

        $errors = [];
        $pid = is_string($manifest['id'] ?? null) ? $manifest['id'] : '';
        if (preg_match('/^[a-z0-9][a-z0-9-]{1,48}$/', $pid) !== 1) {
            $errors[] = 'id must match ^[a-z0-9][a-z0-9-]{1,48}$';
        }
        $name = $manifest['name'] ?? null;
        if (!is_string($name) || trim($name) === '' || strlen($name) > 80) {
            $errors[] = 'name must be a non-empty string (max 80 chars)';
        }
        $ver = $manifest['version'] ?? null;
        if (!is_string($ver) || preg_match('/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/', $ver) !== 1) {
            $errors[] = 'version must be a valid SemVer 2.0.0 string';
        }
        $rt = is_string($manifest['runtime'] ?? null) ? $manifest['runtime'] : '';
        if (!in_array($rt, self::ALLOWED_RUNTIMES, true)) {
            $errors[] = 'runtime must be one of: node-26, python-3.15, go-1.27, php-8.6';
        }
        if (!self::isValidEntryPath($manifest['entry'] ?? null)) {
            $errors[] = 'entry must be a safe relative POSIX path ending in .mjs, .py, .wasm, or .php';
        }
        $checksum = $manifest['checksumSha256'] ?? null;
        if (!is_string($checksum) || preg_match('/^[a-f0-9]{64}$/', $checksum) !== 1) {
            $errors[] = 'checksumSha256 must be a 64-character lowercase hex SHA-256 digest';
        }

        $derivedTools = [];
        $used = [];
        $routes = $manifest['routes'] ?? null;
        if (!is_array($routes) || !array_is_list($routes) || count($routes) === 0 || count($routes) > 64) {
            $errors[] = 'routes must be a non-empty array (1-64 items)';
        } else {
            foreach ($routes as $idx => $route) {
                if (!is_array($route) || array_is_list($route)) {
                    $errors[] = "routes[{$idx}] must be an object";
                    continue;
                }
                $rm = is_string($route['method'] ?? null) ? strtoupper($route['method']) : '';
                $rp = is_string($route['path'] ?? null) ? $route['path'] : '';
                if (!in_array($rm, self::ALLOWED_ROUTE_METHODS, true)) {
                    $errors[] = "routes[{$idx}].method is invalid";
                }
                if (!str_starts_with($rp, '/') || str_contains($rp, '..')) {
                    $errors[] = "routes[{$idx}].path must start with / and not contain ..";
                }
                if ($pid !== '' && $rp !== '') {
                    $methodForName = $rm !== '' ? $rm : 'ALL';
                    $derivedTools[] = [
                        'name' => self::buildToolName($pid, $rp, $methodForName, $used),
                        'method' => $methodForName,
                        'path' => $rp,
                        'annotations' => self::routeAnnotations($methodForName, $route['readOnly'] ?? null, $route['destructive'] ?? null),
                    ];
                }
            }
        }

        return [
            'valid' => count($errors) === 0,
            'errors' => $errors,
            'derivedTools' => $derivedTools,
            'hostRuntime' => $normHost,
            'matchesHostRuntime' => $rt === $normHost,
        ];
    }

    /**
     * @param list<array<string, mixed>> $plugins
     * @return list<array<string, mixed>>
     */
    private static function buildDynamicTools(array $plugins): array
    {
        $used = [];
        $entries = [];
        foreach ($plugins as $plugin) {
            if (!is_array($plugin) || ($plugin['status'] ?? null) !== 'active') {
                continue;
            }
            $routes = $plugin['routes'] ?? null;
            if (!is_array($routes)) {
                continue;
            }
            $pluginId = (string) ($plugin['id'] ?? '');
            foreach ($routes as $route) {
                if (!is_array($route) || !is_string($route['path'] ?? null)) {
                    continue;
                }
                $routePath = $route['path'];
                $routeMethod = strtoupper((string) ($route['method'] ?? 'ALL'));
                $toolName = self::buildToolName($pluginId, $routePath, $routeMethod, $used);
                $paramNames = self::extractPathParams($routePath);
                $annotations = self::routeAnnotations($routeMethod, $route['readOnly'] ?? null, $route['destructive'] ?? null);
                $minRole = is_string($route['minRole'] ?? null) && isset(self::ROLE_RANK[$route['minRole']])
                    ? $route['minRole']
                    : ($annotations['readOnlyHint'] ? 'readonly' : 'operator');
                $requiresConfirm = ($route['requiresConfirm'] ?? false) === true;

                $inputSchema = $route['inputSchema'] ?? null;
                $props = [
                    'query' => [
                        'type' => 'object',
                        'additionalProperties' => ['type' => 'string'],
                        'description' => 'Optional URL query parameters.',
                    ],
                    'body' => is_array($inputSchema) && !array_is_list($inputSchema)
                        ? $inputSchema
                        : ['description' => 'Optional JSON or text request body.'],
                    'dry_run' => [
                        'type' => 'boolean',
                        'description' => 'Validate request and preview dispatch without executing plugin code.',
                        'default' => false,
                    ],
                ];
                if ($requiresConfirm) {
                    $props['confirm'] = [
                        'type' => 'string',
                        'description' => 'Explicit target confirmation string required for destructive execution.',
                    ];
                }
                if ($routeMethod === 'ALL') {
                    $props['method'] = [
                        'type' => 'string',
                        'enum' => self::ALLOWED_INVOKE_METHODS,
                        'default' => 'GET',
                    ];
                }
                if (count($paramNames) > 0) {
                    $paramProps = [];
                    foreach ($paramNames as $pn) {
                        $paramProps[$pn] = ['type' => 'string'];
                    }
                    $props['pathParams'] = [
                        'type' => 'object',
                        'properties' => $paramProps,
                        'required' => $paramNames,
                        'additionalProperties' => false,
                    ];
                }

                $rawDesc = $route['description'] ?? null;
                $desc = is_string($rawDesc) && trim($rawDesc) !== ''
                    ? trim($rawDesc) . " ({$routeMethod} {$routePath} on plugin \"{$pluginId}\")"
                    : "Invoke active plugin \"{$pluginId}\" route {$routeMethod} {$routePath}.";

                $toolDef = [
                    'name' => $toolName,
                    'description' => $desc,
                    'annotations' => $annotations,
                    'inputSchema' => [
                        'type' => 'object',
                        'properties' => $props,
                        'additionalProperties' => false,
                    ],
                ];
                $outputSchema = $route['outputSchema'] ?? null;
                if (is_array($outputSchema) && !array_is_list($outputSchema)) {
                    $toolDef['outputSchema'] = $outputSchema;
                }

                $entries[] = [
                    'pluginId' => $pluginId,
                    'routeMethod' => $routeMethod,
                    'routePath' => $routePath,
                    'readOnly' => $annotations['readOnlyHint'],
                    'minRole' => $minRole,
                    'requiresConfirm' => $requiresConfirm,
                    'tool' => $toolDef,
                ];
            }
        }
        return $entries;
    }

    /**
     * @return array<string, mixed>
     */
    private function sanitizePluginList(): array
    {
        $snapshot = $this->pluginManager->listPlugins();
        $plugins = is_array($snapshot['plugins'] ?? null) ? $snapshot['plugins'] : [];
        $dynamic = self::buildDynamicTools($plugins);
        $toolsByPlugin = [];
        foreach ($dynamic as $entry) {
            $pid = (string) $entry['pluginId'];
            $toolsByPlugin[$pid][] = (string) $entry['tool']['name'];
        }
        $sanitized = [];
        foreach ($plugins as $p) {
            if (!is_array($p)) {
                continue;
            }
            $pid = (string) ($p['id'] ?? '');
            $sanitized[] = [
                'id' => $pid,
                'name' => $p['name'] ?? $pid,
                'version' => $p['version'] ?? null,
                'runtime' => $p['runtime'] ?? PluginManager::HOST_RUNTIME,
                'status' => $p['status'] ?? 'inactive',
                'routes' => $p['routes'] ?? [],
                'activatedAt' => $p['activatedAt'] ?? null,
                'installedVersions' => $p['installedVersions'] ?? [],
                'mcpTools' => $toolsByPlugin[$pid] ?? [],
            ];
        }
        return [
            'revision' => (int) ($snapshot['revision'] ?? 0),
            'plugins' => $sanitized,
        ];
    }

    /**
     * @param array{role: string, rank: int, readOnly: bool, rotationSlot: string} $auth
     * @return array<string, mixed>
     */
    private function buildWhoAmI(array $auth): array
    {
        $scope = 'all core and active plugin tools';
        if ($auth['readOnly']) {
            $scope = 'read-only core and plugin tools';
        } elseif ($auth['rank'] >= self::ROLE_RANK['pg-admin']) {
            $scope = 'all core, plugin, and pg-admin tools';
        }
        return [
            'service' => 'servant',
            'runtime' => $this->runtime,
            'tier' => $this->tier,
            'role' => $auth['role'],
            'roleRank' => $auth['rank'],
            'readOnly' => $auth['readOnly'],
            'rotationSlot' => $auth['rotationSlot'],
            'mcpVersion' => self::SERVER_VERSION,
            'protocolVersion' => self::PROTOCOL_REVISION,
            'allowedToolsScope' => $scope,
        ];
    }

    /**
     * @return array<string, mixed>
     */
    private function buildServerInfo(): array
    {
        $snapshot = $this->pluginManager->listPlugins();
        $plugins = is_array($snapshot['plugins'] ?? null) ? $snapshot['plugins'] : [];
        $activeCount = 0;
        foreach ($plugins as $p) {
            if (is_array($p) && ($p['status'] ?? null) === 'active') {
                $activeCount++;
            }
        }
        return [
            'service' => 'servant',
            'runtime' => $this->runtime,
            'tier' => $this->tier,
            'protocolVersion' => self::PROTOCOL_REVISION,
            'mcpVersion' => self::SERVER_VERSION,
            'capabilities' => [
                'tools' => ['listChanged' => false],
                'resources' => ['subscribe' => false, 'listChanged' => false],
            ],
            'activePluginCount' => $activeCount,
            'registryRevision' => (int) ($snapshot['revision'] ?? 0),
            'timestamp' => PluginManager::utcNowIso(),
        ];
    }

    /**
     * @return array<string, mixed>
     */
    private function buildHealthInfo(): array
    {
        $snapshot = $this->pluginManager->listPlugins();
        $plugins = is_array($snapshot['plugins'] ?? null) ? $snapshot['plugins'] : [];
        $activeCount = 0;
        foreach ($plugins as $p) {
            if (is_array($p) && ($p['status'] ?? null) === 'active') {
                $activeCount++;
            }
        }
        return [
            'status' => 'healthy',
            'runtime' => $this->runtime,
            'protocolVersion' => self::PROTOCOL_REVISION,
            'uptimeSeconds' => max(0, (int) floor(microtime(true) - $this->startedAt)),
            'activePluginCount' => $activeCount,
            'registryRevision' => (int) ($snapshot['revision'] ?? 0),
        ];
    }

    /**
     * @return array<string, mixed>
     */
    private function buildMetricsInfo(): array
    {
        $snapshot = $this->pluginManager->listPlugins();
        $plugins = is_array($snapshot['plugins'] ?? null) ? $snapshot['plugins'] : [];
        $activeCount = 0;
        foreach ($plugins as $p) {
            if (is_array($p) && ($p['status'] ?? null) === 'active') {
                $activeCount++;
            }
        }
        [$avgMs, $p95Ms] = self::computeLatencyStats($this->latencySamples);
        $recentErr = 0;
        foreach ($this->logBuffer as $entry) {
            if (($entry['status'] ?? 0) >= 400 || ($entry['event'] ?? '') === 'tool_error') {
                $recentErr++;
            }
        }
        return [
            'runtime' => $this->runtime,
            'tier' => $this->tier,
            'mcpVersion' => self::SERVER_VERSION,
            'protocolVersion' => self::PROTOCOL_REVISION,
            'uptimeSeconds' => max(0, (int) floor(microtime(true) - $this->startedAt)),
            'rssBytes' => memory_get_usage(true),
            'activePluginCount' => $activeCount,
            'registryRevision' => (int) ($snapshot['revision'] ?? 0),
            'totalMcpRequests' => $this->totalRequests,
            'totalToolCalls' => $this->totalToolCalls,
            'totalErrors' => $this->totalErrors,
            'recentErrorCount' => $recentErr,
            'avgLatencyMs' => $avgMs,
            'p95LatencyMs' => $p95Ms,
        ];
    }

    /**
     * @return list<array<string, mixed>>
     */
    private static function coreToolSpecs(): array
    {
        return [
            [
                'name' => 'servant_whoami',
                'description' => 'Return active MCP token role, read-only state, rotation slot, and server scope.',
                'annotations' => self::readOnlyAnnotations(),
                'inputSchema' => ['type' => 'object', 'properties' => (object) [], 'additionalProperties' => false],
            ],
            [
                'name' => 'servant_server_info',
                'description' => 'Return SERVANT variant metadata, runtime identifier, tier, MCP protocol revision, and capabilities.',
                'annotations' => self::readOnlyAnnotations(),
                'inputSchema' => ['type' => 'object', 'properties' => (object) [], 'additionalProperties' => false],
            ],
            [
                'name' => 'servant_health_check',
                'description' => 'Return live server health status, uptime seconds, active plugin count, and registry revision.',
                'annotations' => self::readOnlyAnnotations(),
                'inputSchema' => ['type' => 'object', 'properties' => (object) [], 'additionalProperties' => false],
            ],
            [
                'name' => 'servant_list_plugins',
                'description' => 'List installed V2.2 plugins with status, version, routes, and auto-exposed MCP tool names.',
                'annotations' => self::readOnlyAnnotations(),
                'inputSchema' => ['type' => 'object', 'properties' => (object) [], 'additionalProperties' => false],
            ],
            [
                'name' => 'servant_invoke_plugin',
                'description' => 'Invoke any active V2.2 plugin route through the credential-stripped dispatcher (supports dry_run).',
                'annotations' => self::mutatingAnnotations(),
                'inputSchema' => [
                    'type' => 'object',
                    'required' => ['pluginId', 'path'],
                    'properties' => [
                        'pluginId' => ['type' => 'string', 'description' => 'Target plugin ID.'],
                        'method' => ['type' => 'string', 'enum' => self::ALLOWED_INVOKE_METHODS, 'default' => 'GET'],
                        'path' => ['type' => 'string', 'description' => 'Route subpath starting with /.'],
                        'query' => ['type' => 'object', 'additionalProperties' => ['type' => 'string']],
                        'body' => ['description' => 'Optional JSON or text body.'],
                        'dry_run' => ['type' => 'boolean', 'description' => 'Validate and preview invocation without executing.', 'default' => false],
                    ],
                    'additionalProperties' => false,
                ],
            ],
            [
                'name' => 'servant_plugin_validate',
                'description' => 'Validate a candidate plugin manifest.json and preview derived 64-char MCP tool names without writing to disk.',
                'annotations' => self::readOnlyAnnotations(),
                'inputSchema' => [
                    'type' => 'object',
                    'required' => ['manifest'],
                    'properties' => [
                        'manifest' => ['type' => 'object', 'description' => 'Candidate manifest.json object.'],
                    ],
                    'additionalProperties' => false,
                ],
            ],
            [
                'name' => 'servant_tail_logs',
                'description' => 'Return recent sanitized MCP invocation and error log entries from the in-memory ring buffer.',
                'annotations' => self::readOnlyAnnotations(),
                'inputSchema' => [
                    'type' => 'object',
                    'properties' => [
                        'limit' => ['type' => 'integer', 'minimum' => 1, 'maximum' => self::MAX_LOG_ENTRIES, 'default' => 20],
                    ],
                    'additionalProperties' => false,
                ],
            ],
        ];
    }

    /**
     * @return list<array<string, mixed>>
     */
    private static function resourceSpecs(): array
    {
        return [
            [
                'uri' => 'servant://server/info',
                'name' => 'SERVANT Server Info',
                'description' => 'Read-only JSON descriptor for the running SERVANT variant and MCP protocol revision.',
                'mimeType' => 'application/json',
            ],
            [
                'uri' => 'servant://plugins/registry',
                'name' => 'SERVANT Plugin Registry',
                'description' => 'Read-only sanitized projection of /app/data/registry.json.',
                'mimeType' => 'application/json',
            ],
            [
                'uri' => 'servant://server/metrics',
                'name' => 'SERVANT Server Metrics',
                'description' => 'Live runtime memory, MCP request/tool/error counters, and avg/p95 latency.',
                'mimeType' => 'application/json',
            ],
        ];
    }

    /**
     * @param array<string, mixed> $headers
     * @return array{0: array{role: string, rank: int, readOnly: bool, rotationSlot: string}|null, 1: array{status: int, headers: array<string, string>, body: string}|null}
     */
    private function authenticate(array $headers): array
    {
        $primary = trim((string) (($this->getMcpToken)() ?? ''));
        $previous = trim((string) (($this->getMcpTokenPrevious)() ?? ''));
        $readonly = trim((string) (($this->getMcpReadOnlyToken)() ?? ''));
        $pgAdmin = trim((string) (($this->getPgAdminToken)() ?? ''));
        if ($primary === '' && $readonly === '' && $pgAdmin === '') {
            return [
                null,
                self::jsonHttp(
                    503,
                    self::jsonRpcError(null, -32003, 'MCP_TOKEN is not configured', 'MCP_TOKEN_UNCONFIGURED')
                ),
            ];
        }

        $authHeader = self::getHeader($headers, 'authorization');
        if (!str_starts_with($authHeader, 'Bearer ')) {
            return [
                null,
                self::jsonHttp(
                    401,
                    self::jsonRpcError(null, -32001, 'Missing or invalid Bearer token', 'UNAUTHORIZED')
                ),
            ];
        }
        $provided = trim(substr($authHeader, strlen('Bearer ')));
        if ($pgAdmin !== '' && self::constantTimeEqual($pgAdmin, $provided)) {
            return [['role' => 'pg-admin', 'rank' => self::ROLE_RANK['pg-admin'], 'readOnly' => false, 'rotationSlot' => 'pg-admin'], null];
        }
        if ($primary !== '' && self::constantTimeEqual($primary, $provided)) {
            return [['role' => 'operator', 'rank' => self::ROLE_RANK['operator'], 'readOnly' => false, 'rotationSlot' => 'current'], null];
        }
        if ($previous !== '' && self::constantTimeEqual($previous, $provided)) {
            return [['role' => 'operator', 'rank' => self::ROLE_RANK['operator'], 'readOnly' => false, 'rotationSlot' => 'previous'], null];
        }
        if ($readonly !== '' && self::constantTimeEqual($readonly, $provided)) {
            return [['role' => 'readonly', 'rank' => self::ROLE_RANK['readonly'], 'readOnly' => true, 'rotationSlot' => 'readonly'], null];
        }
        return [
            null,
            self::jsonHttp(
                401,
                self::jsonRpcError(null, -32001, 'Invalid Bearer token', 'UNAUTHORIZED')
            ),
        ];
    }

    /**
     * @param array<string, mixed> $httpReq
     * @return array{status: int, headers: array<string, string>, body: string}
     */
    public function handle(array $httpReq): array
    {
        $startTime = microtime(true);
        $this->totalRequests++;

        $method = strtoupper((string) ($httpReq['method'] ?? 'GET'));
        if ($method !== 'POST') {
            $this->record('http_error', 405, $startTime, null, $method, null, true, false);
            return self::jsonHttp(
                405,
                self::jsonRpcError(null, -32600, 'Only POST is supported on /mcp (stateless Streamable HTTP)', 'METHOD_NOT_ALLOWED'),
                ['allow' => 'POST']
            );
        }

        $headers = is_array($httpReq['headers'] ?? null) ? $httpReq['headers'] : [];
        [$auth, $authErr] = $this->authenticate($headers);
        if ($authErr !== null || $auth === null) {
            $this->record('auth_error', $authErr['status'] ?? 401, $startTime, null, $method, null, true, false);
            return $authErr ?? self::jsonHttp(401, self::jsonRpcError(null, -32001, 'Unauthorized', 'UNAUTHORIZED'));
        }
        $role = $auth['role'];

        $origin = self::getHeader($headers, 'origin');
        if (!self::isOriginAllowed($origin, ($this->getAllowedOrigins)())) {
            $this->record('origin_denied', 403, $startTime, null, $method, $role, true, false);
            return self::jsonHttp(
                403,
                self::jsonRpcError(null, -32002, 'Origin is not allowed', 'ORIGIN_NOT_ALLOWED')
            );
        }

        $contentLength = isset($httpReq['contentLength']) && is_int($httpReq['contentLength'])
            ? $httpReq['contentLength']
            : null;
        $rawBody = (string) ($httpReq['rawBody'] ?? '');
        if (($contentLength !== null && $contentLength > self::MAX_BODY_BYTES) || strlen($rawBody) > self::MAX_BODY_BYTES) {
            $this->record('payload_too_large', 413, $startTime, null, null, $role, true, false);
            return self::jsonHttp(
                413,
                self::jsonRpcError(null, -32600, 'Payload exceeds ' . self::MAX_BODY_BYTES . ' byte limit', 'PAYLOAD_TOO_LARGE')
            );
        }

        if (trim($rawBody) === '') {
            $this->record('parse_error', 400, $startTime, null, null, $role, true, false);
            return self::jsonHttp(
                400,
                self::jsonRpcError(null, -32700, 'Empty JSON-RPC payload', 'PARSE_ERROR')
            );
        }

        try {
            $message = json_decode($rawBody, true, 512, JSON_THROW_ON_ERROR);
        } catch (\Throwable) {
            $this->record('parse_error', 400, $startTime, null, null, $role, true, false);
            return self::jsonHttp(
                400,
                self::jsonRpcError(null, -32700, 'Invalid JSON payload', 'PARSE_ERROR')
            );
        }

        if (!is_array($message) || array_is_list($message)) {
            $this->record('invalid_request', 400, $startTime, null, null, $role, true, false);
            return self::jsonHttp(
                400,
                self::jsonRpcError(null, -32600, 'Expected a single JSON-RPC 2.0 request object', 'INVALID_REQUEST')
            );
        }

        $hasId = array_key_exists('id', $message);
        $id = $hasId ? $message['id'] : null;
        $rpcMethodRaw = $message['method'] ?? null;
        if (($message['jsonrpc'] ?? null) !== '2.0' || !is_string($rpcMethodRaw) || trim($rpcMethodRaw) === '') {
            $this->record('invalid_request', 400, $startTime, null, null, $role, true, false);
            return self::jsonHttp(
                400,
                self::jsonRpcError($id, -32600, 'Request must specify jsonrpc "2.0" and string method', 'INVALID_REQUEST')
            );
        }

        $rpcMethod = trim($rpcMethodRaw);
        $params = $message['params'] ?? [];
        if ($params === null) {
            $params = [];
        }
        if (!is_array($params) || (count($params) > 0 && array_is_list($params))) {
            $this->record('invalid_params', 200, $startTime, null, $rpcMethod, $role, true, false);
            return self::jsonHttp(
                200,
                self::jsonRpcError($id, -32602, 'params must be an object', 'INVALID_PARAMS')
            );
        }

        $mirroredMethod = trim(self::getHeader($headers, 'mcp-method'));
        if ($mirroredMethod !== '' && $mirroredMethod !== $rpcMethod) {
            $this->record('header_mismatch', 200, $startTime, null, $rpcMethod, $role, true, false);
            return self::jsonHttp(
                200,
                self::jsonRpcError($id, -32602, 'Mcp-Method header does not match JSON-RPC method', 'INVALID_PARAMS')
            );
        }

        $mirroredName = trim(self::getHeader($headers, 'mcp-name'));
        if ($mirroredName !== '') {
            if ($rpcMethod === 'tools/call' && is_string($params['name'] ?? null) && $mirroredName !== $params['name']) {
                $this->record('header_mismatch', 200, $startTime, $params['name'], $rpcMethod, $role, true, false);
                return self::jsonHttp(
                    200,
                    self::jsonRpcError($id, -32602, 'Mcp-Name header does not match tool name', 'INVALID_PARAMS')
                );
            }
            if ($rpcMethod === 'resources/read' && is_string($params['uri'] ?? null) && $mirroredName !== $params['uri']) {
                $this->record('header_mismatch', 200, $startTime, null, $rpcMethod, $role, true, false);
                return self::jsonHttp(
                    200,
                    self::jsonRpcError($id, -32602, 'Mcp-Name header does not match resource URI', 'INVALID_PARAMS')
                );
            }
        }

        if (str_starts_with($rpcMethod, 'notifications/')) {
            if (!$hasId) {
                $this->record('notification', 202, $startTime, null, $rpcMethod, $role, false, false);
                return [
                    'status' => 202,
                    'headers' => self::baseHeaders(),
                    'body' => '',
                ];
            }
            $this->record('notification', 200, $startTime, null, $rpcMethod, $role, false, false);
            return self::jsonHttp(200, self::jsonRpcResult($id, (object) []));
        }

        if ($rpcMethod === 'initialize') {
            $this->record('initialize', 200, $startTime, null, $rpcMethod, $role, false, false);
            return self::jsonHttp(200, self::jsonRpcResult($id, [
                'protocolVersion' => self::PROTOCOL_REVISION,
                'capabilities' => [
                    'tools' => ['listChanged' => false],
                    'resources' => ['subscribe' => false, 'listChanged' => false],
                ],
                'serverInfo' => [
                    'name' => 'servant-' . $this->runtime,
                    'version' => self::SERVER_VERSION,
                ],
            ]));
        }
        if ($rpcMethod === 'ping') {
            $this->record('ping', 200, $startTime, null, $rpcMethod, $role, false, false);
            return self::jsonHttp(200, self::jsonRpcResult($id, (object) []));
        }
        if ($rpcMethod === 'tools/list') {
            $this->record('tools_list', 200, $startTime, null, $rpcMethod, $role, false, false);
            return $this->handleToolsList($id);
        }
        if ($rpcMethod === 'resources/list') {
            $this->record('resources_list', 200, $startTime, null, $rpcMethod, $role, false, false);
            return self::jsonHttp(200, self::jsonRpcResult($id, ['resources' => self::resourceSpecs()]));
        }
        if ($rpcMethod === 'resources/read') {
            return $this->handleResourcesRead($id, $params, $role, $startTime);
        }
        if ($rpcMethod === 'tools/call') {
            return $this->handleToolsCall($id, $params, $headers, $auth, $startTime);
        }

        $this->record('method_not_found', 200, $startTime, null, $rpcMethod, $role, true, false);
        return self::jsonHttp(200, self::jsonRpcError($id, -32601, "Method not found: {$rpcMethod}", 'METHOD_NOT_FOUND'));
    }

    /**
     * @return array{status: int, headers: array<string, string>, body: string}
     */
    private function handleToolsList(mixed $id): array
    {
        $snapshot = $this->pluginManager->listPlugins();
        $plugins = is_array($snapshot['plugins'] ?? null) ? $snapshot['plugins'] : [];
        $tools = self::coreToolSpecs();
        foreach (self::buildDynamicTools($plugins) as $entry) {
            $tools[] = $entry['tool'];
        }
        return self::jsonHttp(200, self::jsonRpcResult($id, ['tools' => $tools]));
    }

    /**
     * @param array<string, mixed> $params
     * @return array{status: int, headers: array<string, string>, body: string}
     */
    private function handleResourcesRead(mixed $id, array $params, string $role, float $startTime): array
    {
        $uri = is_string($params['uri'] ?? null) ? $params['uri'] : '';
        if ($uri === 'servant://server/info') {
            $this->record('resource_read', 200, $startTime, null, $uri, $role, false, false);
            return self::jsonHttp(200, self::jsonRpcResult($id, [
                'contents' => [
                    [
                        'uri' => $uri,
                        'mimeType' => 'application/json',
                        'text' => json_encode($this->buildServerInfo(), JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR),
                    ],
                ],
            ]));
        }
        if ($uri === 'servant://plugins/registry') {
            $this->record('resource_read', 200, $startTime, null, $uri, $role, false, false);
            return self::jsonHttp(200, self::jsonRpcResult($id, [
                'contents' => [
                    [
                        'uri' => $uri,
                        'mimeType' => 'application/json',
                        'text' => json_encode($this->sanitizePluginList(), JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR),
                    ],
                ],
            ]));
        }
        if ($uri === 'servant://server/metrics') {
            $this->record('resource_read', 200, $startTime, null, $uri, $role, false, false);
            return self::jsonHttp(200, self::jsonRpcResult($id, [
                'contents' => [
                    [
                        'uri' => $uri,
                        'mimeType' => 'application/json',
                        'text' => json_encode($this->buildMetricsInfo(), JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR),
                    ],
                ],
            ]));
        }
        $this->record('resource_not_found', 200, $startTime, null, $uri, $role, true, false);
        return self::jsonHttp(200, self::jsonRpcError($id, -32602, "Unknown resource URI: {$uri}", 'RESOURCE_NOT_FOUND'));
    }

    /**
     * @param array<string, mixed> $params
     * @param array<string, mixed> $headers
     * @param array{role: string, readOnly: bool, rotationSlot: string} $auth
     * @return array{status: int, headers: array<string, string>, body: string}
     */
    private function handleToolsCall(mixed $id, array $params, array $headers, array $auth, float $startTime): array
    {
        $role = $auth['role'];
        $toolName = is_string($params['name'] ?? null) ? $params['name'] : '';
        $args = $params['arguments'] ?? [];
        if ($args === null) {
            $args = [];
        }
        if ($toolName === '' || !is_array($args) || (count($args) > 0 && array_is_list($args))) {
            $this->record('invalid_params', 200, $startTime, $toolName !== '' ? $toolName : null, null, $role, true, true);
            return self::jsonHttp(
                200,
                self::jsonRpcError($id, -32602, 'tools/call requires string name and object arguments', 'INVALID_PARAMS')
            );
        }

        if ($toolName === 'servant_whoami') {
            $this->record('tool_call', 200, $startTime, $toolName, null, $role, false, true);
            return self::jsonHttp(200, self::jsonRpcResult($id, self::toolResult($this->buildWhoAmI($auth))));
        }
        if ($toolName === 'servant_server_info') {
            $this->record('tool_call', 200, $startTime, $toolName, null, $role, false, true);
            return self::jsonHttp(200, self::jsonRpcResult($id, self::toolResult($this->buildServerInfo())));
        }
        if ($toolName === 'servant_health_check') {
            $this->record('tool_call', 200, $startTime, $toolName, null, $role, false, true);
            return self::jsonHttp(200, self::jsonRpcResult($id, self::toolResult($this->buildHealthInfo())));
        }
        if ($toolName === 'servant_list_plugins') {
            $this->record('tool_call', 200, $startTime, $toolName, null, $role, false, true);
            return self::jsonHttp(200, self::jsonRpcResult($id, self::toolResult($this->sanitizePluginList())));
        }
        if ($toolName === 'servant_plugin_validate') {
            $res = self::validateCandidateManifest($args['manifest'] ?? null, $this->runtime);
            $this->record('tool_call', 200, $startTime, $toolName, null, $role, false, true);
            return self::jsonHttp(200, self::jsonRpcResult($id, self::toolResult($res, false)));
        }
        if ($toolName === 'servant_tail_logs') {
            $rawLimit = $args['limit'] ?? 20;
            $limit = is_int($rawLimit) || is_float($rawLimit) ? (int) $rawLimit : 20;
            $limit = max(1, min(self::MAX_LOG_ENTRIES, $limit));
            $totalBuf = count($this->logBuffer);
            $entries = array_slice($this->logBuffer, max(0, $totalBuf - $limit));
            $this->record('tool_call', 200, $startTime, $toolName, null, $role, false, true);
            return self::jsonHttp(200, self::jsonRpcResult($id, self::toolResult([
                'entries' => $entries,
                'totalBuffered' => $totalBuf,
            ])));
        }
        if ($toolName === 'servant_invoke_plugin') {
            $pluginId = is_string($args['pluginId'] ?? null) ? trim($args['pluginId']) : '';
            $rawPath = is_string($args['path'] ?? null) ? trim($args['path']) : '';
            $invokeMethod = strtoupper((string) ($args['method'] ?? 'GET'));
            if (
                $pluginId === ''
                || !str_starts_with($rawPath, '/')
                || str_contains($rawPath, '..')
                || !in_array($invokeMethod, self::ALLOWED_INVOKE_METHODS, true)
            ) {
                $this->record('invalid_params', 200, $startTime, $toolName, $invokeMethod, $role, true, true);
                return self::jsonHttp(
                    200,
                    self::jsonRpcError($id, -32602, 'Invalid pluginId, method, or path for servant_invoke_plugin', 'INVALID_PARAMS')
                );
            }
            if ($auth['readOnly'] && !in_array($invokeMethod, self::READONLY_METHODS, true)) {
                $this->record('readonly_denied', 403, $startTime, $toolName, $invokeMethod, $role, true, true);
                return self::jsonHttp(
                    200,
                    self::jsonRpcError($id, -32004, 'Read-only MCP token cannot invoke mutating methods', 'READ_ONLY_TOKEN')
                );
            }
            $snapshot = $this->pluginManager->listPlugins();
            $plugins = is_array($snapshot['plugins'] ?? null) ? $snapshot['plugins'] : [];
            $found = false;
            $matchedRoute = null;
            foreach ($plugins as $p) {
                if (is_array($p) && ($p['id'] ?? null) === $pluginId && ($p['status'] ?? null) === 'active') {
                    $found = true;
                    foreach (self::buildDynamicTools([$p]) as $dt) {
                        if (($dt['routeMethod'] === 'ALL' || $dt['routeMethod'] === $invokeMethod) && self::matchRoutePath((string) $dt['routePath'], $rawPath)) {
                            $matchedRoute = $dt;
                            break;
                        }
                    }
                    break;
                }
            }
            $confirmArg = is_string($args['confirm'] ?? null) ? $args['confirm'] : null;
            if ($matchedRoute !== null) {
                $requiredRank = self::ROLE_RANK[$matchedRoute['minRole']] ?? self::ROLE_RANK['operator'];
                if ($auth['rank'] < $requiredRank) {
                    $this->record('role_denied', 403, $startTime, $toolName, $invokeMethod, $role, true, true);
                    return self::jsonHttp(
                        200,
                        self::jsonRpcError($id, -32004, "Role \"{$role}\" cannot invoke route requiring \"{$matchedRoute['minRole']}\"", 'INSUFFICIENT_ROLE')
                    );
                }
                if (($args['dry_run'] ?? false) !== true && $matchedRoute['requiresConfirm'] && ($confirmArg === null || trim($confirmArg) === '')) {
                    $this->record('confirm_required', 200, $startTime, $toolName, $invokeMethod, $role, true, true);
                    return self::jsonHttp(
                        200,
                        self::jsonRpcError($id, -32602, 'Destructive route requires explicit confirm string (or dry_run: true)', 'CONFIRMATION_REQUIRED')
                    );
                }
            }
            $query = self::normalizeQuery($args['query'] ?? null);
            if (($args['dry_run'] ?? false) === true) {
                $this->record('tool_dry_run', $found ? 200 : 404, $startTime, $toolName, $invokeMethod, $role, false, true);
                return self::jsonHttp(200, self::jsonRpcResult($id, self::toolResult([
                    'dryRun' => true,
                    'pluginActive' => $found,
                    'wouldInvoke' => [
                        'pluginId' => $pluginId,
                        'method' => $invokeMethod,
                        'path' => $rawPath,
                        'query' => count($query) > 0 ? $query : (object) [],
                    ],
                    'role' => $role,
                    'readOnly' => $auth['readOnly'],
                ], !$found)));
            }
            $pluginHeaders = self::sanitizeHeaders($headers);
            $pluginHeaders['x-servant-mcp-role'] = $role;
            if ($confirmArg !== null) {
                $pluginHeaders['x-servant-confirm'] = $confirmArg;
            }
            return $this->dispatchTool($id, $toolName, $role, $startTime, $pluginId, $invokeMethod, $rawPath, $query, $pluginHeaders, $args['body'] ?? null);
        }

        $snapshot = $this->pluginManager->listPlugins();
        $plugins = is_array($snapshot['plugins'] ?? null) ? $snapshot['plugins'] : [];
        foreach (self::buildDynamicTools($plugins) as $entry) {
            if (($entry['tool']['name'] ?? '') === $toolName) {
                $routeMethod = (string) $entry['routeMethod'];
                $dispatchMethod = $routeMethod === 'ALL'
                    ? strtoupper((string) ($args['method'] ?? 'GET'))
                    : $routeMethod;
                if (!in_array($dispatchMethod, self::ALLOWED_INVOKE_METHODS, true)) {
                    $this->record('invalid_params', 200, $startTime, $toolName, $dispatchMethod, $role, true, true);
                    return self::jsonHttp(
                        200,
                        self::jsonRpcError($id, -32602, "Invalid HTTP method: {$dispatchMethod}", 'INVALID_PARAMS')
                    );
                }
                $effectiveRO = $routeMethod === 'ALL'
                    ? in_array($dispatchMethod, self::READONLY_METHODS, true)
                    : (bool) $entry['readOnly'];
                if ($auth['readOnly'] && !$effectiveRO) {
                    $this->record('readonly_denied', 403, $startTime, $toolName, $dispatchMethod, $role, true, true);
                    return self::jsonHttp(
                        200,
                        self::jsonRpcError($id, -32004, 'Read-only MCP token cannot invoke mutating plugin tools', 'READ_ONLY_TOKEN')
                    );
                }
                $requiredRank = self::ROLE_RANK[$entry['minRole']] ?? self::ROLE_RANK['operator'];
                if ($auth['rank'] < $requiredRank) {
                    $this->record('role_denied', 403, $startTime, $toolName, $dispatchMethod, $role, true, true);
                    return self::jsonHttp(
                        200,
                        self::jsonRpcError($id, -32004, "Role \"{$role}\" cannot invoke tool requiring \"{$entry['minRole']}\"", 'INSUFFICIENT_ROLE')
                    );
                }
                $confirmArg = is_string($args['confirm'] ?? null) ? $args['confirm'] : null;
                if (($args['dry_run'] ?? false) !== true && $entry['requiresConfirm'] && ($confirmArg === null || trim($confirmArg) === '')) {
                    $this->record('confirm_required', 200, $startTime, $toolName, $dispatchMethod, $role, true, true);
                    return self::jsonHttp(
                        200,
                        self::jsonRpcError($id, -32602, 'Destructive tool requires explicit confirm string (or dry_run: true)', 'CONFIRMATION_REQUIRED')
                    );
                }
                $targetPath = self::materializePath((string) $entry['routePath'], $args['pathParams'] ?? null);
                if (str_contains($targetPath, '..')) {
                    $this->record('invalid_params', 200, $startTime, $toolName, $dispatchMethod, $role, true, true);
                    return self::jsonHttp(
                        200,
                        self::jsonRpcError($id, -32602, 'Invalid route path parameters', 'INVALID_PARAMS')
                    );
                }
                $query = self::normalizeQuery($args['query'] ?? null);
                if (($args['dry_run'] ?? false) === true) {
                    $this->record('tool_dry_run', 200, $startTime, $toolName, $dispatchMethod, $role, false, true);
                    return self::jsonHttp(200, self::jsonRpcResult($id, self::toolResult([
                        'dryRun' => true,
                        'pluginActive' => true,
                        'wouldInvoke' => [
                            'pluginId' => (string) $entry['pluginId'],
                            'method' => $dispatchMethod,
                            'path' => $targetPath,
                            'query' => count($query) > 0 ? $query : (object) [],
                        ],
                        'role' => $role,
                        'minRole' => $entry['minRole'],
                        'requiresConfirm' => $entry['requiresConfirm'],
                        'readOnly' => $auth['readOnly'],
                    ])));
                }
                $pluginHeaders = self::sanitizeHeaders($headers);
                $pluginHeaders['x-servant-mcp-role'] = $role;
                if ($confirmArg !== null) {
                    $pluginHeaders['x-servant-confirm'] = $confirmArg;
                }
                return $this->dispatchTool($id, $toolName, $role, $startTime, (string) $entry['pluginId'], $dispatchMethod, $targetPath, $query, $pluginHeaders, $args['body'] ?? null);
            }
        }

        $this->record('tool_not_found', 200, $startTime, $toolName, null, $role, true, true);
        return self::jsonHttp(200, self::jsonRpcError($id, -32602, "Unknown tool: {$toolName}", 'TOOL_NOT_FOUND'));
    }

    /**
     * @param array<string, string> $query
     * @param array<string, string> $headers
     * @return array{status: int, headers: array<string, string>, body: string}
     */
    private function dispatchTool(
        mixed $id,
        string $toolName,
        string $role,
        float $startTime,
        string $pluginId,
        string $method,
        string $path,
        array $query,
        array $headers,
        mixed $body
    ): array {
        try {
            $res = $this->pluginManager->dispatch($pluginId, [
                'method' => $method,
                'path' => $path,
                'query' => $query,
                'headers' => $headers,
                'body' => $body,
            ]);
            $respStatus = (int) ($res['status'] ?? 200);
            $isErr = $respStatus >= 400;
            $this->record($isErr ? 'tool_error' : 'tool_call', $respStatus, $startTime, $toolName, $method, $role, $isErr, true);
            return self::jsonHttp(200, self::jsonRpcResult($id, self::toolResult($res, $isErr)));
        } catch (PluginHttpError $err) {
            $this->record('tool_error', 500, $startTime, $toolName, $method, $role, true, true);
            return self::jsonHttp(200, self::jsonRpcResult($id, self::toolResult($err->toEnvelope(), true)));
        } catch (\Throwable) {
            $this->record('tool_error', 500, $startTime, $toolName, $method, $role, true, true);
            return self::jsonHttp(200, self::jsonRpcResult($id, self::toolResult([
                'error' => true,
                'code' => 'PLUGIN_LOAD_FAILED',
                'message' => 'Plugin invocation failed',
            ], true)));
        }
    }
}
