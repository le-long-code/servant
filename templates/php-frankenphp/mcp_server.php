<?php

declare(strict_types=1);

final class McpServer
{
    public const string PROTOCOL_REVISION = '2026-07-28';
    public const string SERVER_VERSION = '2.4.0';
    public const int MAX_BODY_BYTES = 1048576; // 1 MiB

    private const array STRIPPED_HEADERS = [
        'authorization',
        'cookie',
        'proxy-authorization',
        'x-admin-token',
        'x-forwarded-authorization',
    ];

    private const array ALLOWED_INVOKE_METHODS = [
        'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS',
    ];

    private readonly PluginManager $pluginManager;
    private readonly string $runtime;
    private readonly string $tier;
    /** @var callable(): ?string */
    private $getMcpToken;
    /** @var callable(): ?string */
    private $getAllowedOrigins;
    private readonly float $startedAt;

    /**
     * @param (callable(): ?string)|null $getMcpToken
     * @param (callable(): ?string)|null $getAllowedOrigins
     */
    public function __construct(
        PluginManager $pluginManager,
        string $runtime = 'php-8.6-frankenphp',
        string $tier = 'production',
        ?callable $getMcpToken = null,
        ?callable $getAllowedOrigins = null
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

                $props = [
                    'query' => [
                        'type' => 'object',
                        'additionalProperties' => ['type' => 'string'],
                        'description' => 'Optional URL query parameters.',
                    ],
                    'body' => [
                        'description' => 'Optional JSON or text request body.',
                    ],
                ];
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

                $entries[] = [
                    'pluginId' => $pluginId,
                    'routeMethod' => $routeMethod,
                    'routePath' => $routePath,
                    'tool' => [
                        'name' => $toolName,
                        'description' => "Invoke active plugin \"{$pluginId}\" route {$routeMethod} {$routePath}.",
                        'inputSchema' => [
                            'type' => 'object',
                            'properties' => $props,
                            'additionalProperties' => false,
                        ],
                    ],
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
     * @return list<array<string, mixed>>
     */
    private static function coreToolSpecs(): array
    {
        return [
            [
                'name' => 'servant_server_info',
                'description' => 'Return SERVANT variant metadata, runtime identifier, tier, MCP protocol revision, and capabilities.',
                'inputSchema' => ['type' => 'object', 'properties' => (object) [], 'additionalProperties' => false],
            ],
            [
                'name' => 'servant_health_check',
                'description' => 'Return live server health status, uptime seconds, active plugin count, and registry revision.',
                'inputSchema' => ['type' => 'object', 'properties' => (object) [], 'additionalProperties' => false],
            ],
            [
                'name' => 'servant_list_plugins',
                'description' => 'List installed V2.2 plugins with status, version, routes, and auto-exposed MCP tool names.',
                'inputSchema' => ['type' => 'object', 'properties' => (object) [], 'additionalProperties' => false],
            ],
            [
                'name' => 'servant_invoke_plugin',
                'description' => 'Invoke any active V2.2 plugin route through the credential-stripped dispatcher.',
                'inputSchema' => [
                    'type' => 'object',
                    'required' => ['pluginId', 'path'],
                    'properties' => [
                        'pluginId' => ['type' => 'string', 'description' => 'Target plugin ID.'],
                        'method' => ['type' => 'string', 'enum' => self::ALLOWED_INVOKE_METHODS, 'default' => 'GET'],
                        'path' => ['type' => 'string', 'description' => 'Route subpath starting with /.'],
                        'query' => ['type' => 'object', 'additionalProperties' => ['type' => 'string']],
                        'body' => ['description' => 'Optional JSON or text body.'],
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
        ];
    }

    /**
     * @param array<string, mixed> $httpReq
     * @return array{status: int, headers: array<string, string>, body: string}
     */
    public function handle(array $httpReq): array
    {
        $method = strtoupper((string) ($httpReq['method'] ?? 'GET'));
        if ($method !== 'POST') {
            return self::jsonHttp(
                405,
                self::jsonRpcError(null, -32600, 'Only POST is supported on /mcp (stateless Streamable HTTP)', 'METHOD_NOT_ALLOWED'),
                ['allow' => 'POST']
            );
        }

        $configuredToken = trim((string) (($this->getMcpToken)() ?? ''));
        if ($configuredToken === '') {
            return self::jsonHttp(
                503,
                self::jsonRpcError(null, -32003, 'MCP_TOKEN is not configured', 'MCP_TOKEN_UNCONFIGURED')
            );
        }

        $headers = is_array($httpReq['headers'] ?? null) ? $httpReq['headers'] : [];
        $authHeader = self::getHeader($headers, 'authorization');
        if (!str_starts_with($authHeader, 'Bearer ')) {
            return self::jsonHttp(
                401,
                self::jsonRpcError(null, -32001, 'Missing or invalid Bearer token', 'UNAUTHORIZED')
            );
        }
        $providedToken = trim(substr($authHeader, strlen('Bearer ')));
        if (!self::constantTimeEqual($configuredToken, $providedToken)) {
            return self::jsonHttp(
                401,
                self::jsonRpcError(null, -32001, 'Invalid Bearer token', 'UNAUTHORIZED')
            );
        }

        $origin = self::getHeader($headers, 'origin');
        if (!self::isOriginAllowed($origin, ($this->getAllowedOrigins)())) {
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
            return self::jsonHttp(
                413,
                self::jsonRpcError(null, -32600, 'Payload exceeds ' . self::MAX_BODY_BYTES . ' byte limit', 'PAYLOAD_TOO_LARGE')
            );
        }

        if (trim($rawBody) === '') {
            return self::jsonHttp(
                400,
                self::jsonRpcError(null, -32700, 'Empty JSON-RPC payload', 'PARSE_ERROR')
            );
        }

        try {
            $message = json_decode($rawBody, true, 512, JSON_THROW_ON_ERROR);
        } catch (\Throwable) {
            return self::jsonHttp(
                400,
                self::jsonRpcError(null, -32700, 'Invalid JSON payload', 'PARSE_ERROR')
            );
        }

        if (!is_array($message) || array_is_list($message)) {
            return self::jsonHttp(
                400,
                self::jsonRpcError(null, -32600, 'Expected a single JSON-RPC 2.0 request object', 'INVALID_REQUEST')
            );
        }

        $hasId = array_key_exists('id', $message);
        $id = $hasId ? $message['id'] : null;
        $rpcMethodRaw = $message['method'] ?? null;
        if (($message['jsonrpc'] ?? null) !== '2.0' || !is_string($rpcMethodRaw) || trim($rpcMethodRaw) === '') {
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
            return self::jsonHttp(
                200,
                self::jsonRpcError($id, -32602, 'params must be an object', 'INVALID_PARAMS')
            );
        }

        $mirroredMethod = trim(self::getHeader($headers, 'mcp-method'));
        if ($mirroredMethod !== '' && $mirroredMethod !== $rpcMethod) {
            return self::jsonHttp(
                200,
                self::jsonRpcError($id, -32602, 'Mcp-Method header does not match JSON-RPC method', 'INVALID_PARAMS')
            );
        }

        $mirroredName = trim(self::getHeader($headers, 'mcp-name'));
        if ($mirroredName !== '') {
            if ($rpcMethod === 'tools/call' && is_string($params['name'] ?? null) && $mirroredName !== $params['name']) {
                return self::jsonHttp(
                    200,
                    self::jsonRpcError($id, -32602, 'Mcp-Name header does not match tool name', 'INVALID_PARAMS')
                );
            }
            if ($rpcMethod === 'resources/read' && is_string($params['uri'] ?? null) && $mirroredName !== $params['uri']) {
                return self::jsonHttp(
                    200,
                    self::jsonRpcError($id, -32602, 'Mcp-Name header does not match resource URI', 'INVALID_PARAMS')
                );
            }
        }

        if (str_starts_with($rpcMethod, 'notifications/')) {
            if (!$hasId) {
                return [
                    'status' => 202,
                    'headers' => self::baseHeaders(),
                    'body' => '',
                ];
            }
            return self::jsonHttp(200, self::jsonRpcResult($id, (object) []));
        }

        return match ($rpcMethod) {
            'initialize' => self::jsonHttp(200, self::jsonRpcResult($id, [
                'protocolVersion' => self::PROTOCOL_REVISION,
                'capabilities' => [
                    'tools' => ['listChanged' => false],
                    'resources' => ['subscribe' => false, 'listChanged' => false],
                ],
                'serverInfo' => [
                    'name' => 'servant-' . $this->runtime,
                    'version' => self::SERVER_VERSION,
                ],
            ])),
            'ping' => self::jsonHttp(200, self::jsonRpcResult($id, (object) [])),
            'tools/list' => $this->handleToolsList($id),
            'resources/list' => self::jsonHttp(200, self::jsonRpcResult($id, ['resources' => self::resourceSpecs()])),
            'resources/read' => $this->handleResourcesRead($id, $params),
            'tools/call' => $this->handleToolsCall($id, $params, $headers),
            default => self::jsonHttp(200, self::jsonRpcError($id, -32601, "Method not found: {$rpcMethod}", 'METHOD_NOT_FOUND')),
        };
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
    private function handleResourcesRead(mixed $id, array $params): array
    {
        $uri = is_string($params['uri'] ?? null) ? $params['uri'] : '';
        if ($uri === 'servant://server/info') {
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
        return self::jsonHttp(200, self::jsonRpcError($id, -32602, "Unknown resource URI: {$uri}", 'RESOURCE_NOT_FOUND'));
    }

    /**
     * @param array<string, mixed> $params
     * @param array<string, mixed> $headers
     * @return array{status: int, headers: array<string, string>, body: string}
     */
    private function handleToolsCall(mixed $id, array $params, array $headers): array
    {
        $toolName = is_string($params['name'] ?? null) ? $params['name'] : '';
        $args = $params['arguments'] ?? [];
        if ($args === null) {
            $args = [];
        }
        if ($toolName === '' || !is_array($args) || (count($args) > 0 && array_is_list($args))) {
            return self::jsonHttp(
                200,
                self::jsonRpcError($id, -32602, 'tools/call requires string name and object arguments', 'INVALID_PARAMS')
            );
        }

        if ($toolName === 'servant_server_info') {
            return self::jsonHttp(200, self::jsonRpcResult($id, self::toolResult($this->buildServerInfo())));
        }
        if ($toolName === 'servant_health_check') {
            return self::jsonHttp(200, self::jsonRpcResult($id, self::toolResult($this->buildHealthInfo())));
        }
        if ($toolName === 'servant_list_plugins') {
            return self::jsonHttp(200, self::jsonRpcResult($id, self::toolResult($this->sanitizePluginList())));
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
                return self::jsonHttp(
                    200,
                    self::jsonRpcError($id, -32602, 'Invalid pluginId, method, or path for servant_invoke_plugin', 'INVALID_PARAMS')
                );
            }
            return $this->dispatchTool($id, $pluginId, $invokeMethod, $rawPath, self::normalizeQuery($args['query'] ?? null), self::sanitizeHeaders($headers), $args['body'] ?? null);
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
                    return self::jsonHttp(
                        200,
                        self::jsonRpcError($id, -32602, "Invalid HTTP method: {$dispatchMethod}", 'INVALID_PARAMS')
                    );
                }
                $targetPath = self::materializePath((string) $entry['routePath'], $args['pathParams'] ?? null);
                if (str_contains($targetPath, '..')) {
                    return self::jsonHttp(
                        200,
                        self::jsonRpcError($id, -32602, 'Invalid route path parameters', 'INVALID_PARAMS')
                    );
                }
                return $this->dispatchTool($id, (string) $entry['pluginId'], $dispatchMethod, $targetPath, self::normalizeQuery($args['query'] ?? null), self::sanitizeHeaders($headers), $args['body'] ?? null);
            }
        }

        return self::jsonHttp(200, self::jsonRpcError($id, -32602, "Unknown tool: {$toolName}", 'TOOL_NOT_FOUND'));
    }

    /**
     * @param array<string, string> $query
     * @param array<string, string> $headers
     * @return array{status: int, headers: array<string, string>, body: string}
     */
    private function dispatchTool(
        mixed $id,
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
            $isErr = (int) ($res['status'] ?? 200) >= 400;
            return self::jsonHttp(200, self::jsonRpcResult($id, self::toolResult($res, $isErr)));
        } catch (PluginHttpError $err) {
            return self::jsonHttp(200, self::jsonRpcResult($id, self::toolResult($err->toEnvelope(), true)));
        } catch (\Throwable) {
            return self::jsonHttp(200, self::jsonRpcResult($id, self::toolResult([
                'error' => true,
                'code' => 'PLUGIN_LOAD_FAILED',
                'message' => 'Plugin invocation failed',
            ], true)));
        }
    }
}
