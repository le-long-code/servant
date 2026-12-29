<?php

declare(strict_types=1);

final class PluginHttpError extends \RuntimeException
{
    public readonly int $status;
    public readonly string $errorCode;
    /** @var array<string, mixed>|null */
    public readonly ?array $details;

    /**
     * @param array<string, mixed>|null $details
     */
    public function __construct(int $status, string $errorCode, string $message, ?array $details = null)
    {
        parent::__construct($message);
        $this->status = $status;
        $this->errorCode = $errorCode;
        $this->details = $details;
    }

    /**
     * @return array<string, mixed>
     */
    public function toEnvelope(): array
    {
        $body = [
            'error' => true,
            'code' => $this->errorCode,
            'message' => $this->getMessage(),
        ];
        if ($this->details !== null) {
            $body['details'] = $this->details;
        }
        return $body;
    }
}

final class PluginManager
{
    public const string HOST_RUNTIME = 'php-8.6';

    public const int MAX_PLUGIN_ZIP_BYTES = 5242880; // 5 MiB default
    public const int MAX_PLUGIN_UNCOMPRESSED_BYTES = 26214400; // 25 MiB default
    public const int MAX_PLUGIN_ENTRY_COUNT = 200;
    public const int MAX_PLUGIN_COMPRESSION_RATIO = 100;
    public const int MAX_PLUGIN_ZIP_BYTES_CEILING = 26214400; // 25 MiB hard ceiling (use assetPacks for 100 MiB+)
    public const int MAX_PLUGIN_UNCOMPRESSED_BYTES_CEILING = 104857600; // 100 MiB hard ceiling
    public const int MAX_PLUGIN_ENTRY_COUNT_CEILING = 500;
    public const int MAX_ASSET_PACK_BYTES = 536870912; // 512 MiB

    private const string PLUGIN_ID_RE = '/^[a-z0-9][a-z0-9-]{1,48}$/';
    private const string SEMVER_RE = '/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/';
    private const string ENTRY_RE = '/^(?![\/\\\\])(?!.*\.\.)(?![A-Za-z]:)[a-zA-Z0-9._\/-]+\.(mjs|py|wasm|php)$/';
    private const string ROUTE_PATH_RE = '/^\/(?!.*\.\.)[a-zA-Z0-9\/_.:*-]*$/';
    private const string PERMISSION_RE = '/^(http:outbound|storage:plugin-rw|db:postgres|env:read:[A-Z][A-Z0-9_]{0,63})$/';
    private const string ASSET_SOURCE_RE = '/^(https:\/\/|agent-hub:\/\/)[^\s@#]+$/';
    private const string ASSET_MOUNT_RE = '/^(?!\/)(?!.*\.\.)[a-zA-Z0-9._\/-]+$/';
    private const string SHA256_RE = '/^[a-f0-9]{64}$/';

    private const array ALLOWED_RUNTIMES = ['node-26', 'python-3.15', 'go-1.27', 'php-8.6'];
    private const array ALLOWED_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'ALL'];
    private const array ALLOWED_MIN_ROLES = ['readonly', 'operator', 'pg-admin'];
    private const array STRIPPED_HEADERS = [
        'authorization',
        'cookie',
        'proxy-authorization',
        'x-admin-token',
        'x-forwarded-authorization',
    ];
    private const array ALLOWED_MANIFEST_KEYS = [
        'id',
        'name',
        'version',
        'runtime',
        'entry',
        'description',
        'routes',
        'permissions',
        'limits',
        'assetPacks',
        'checksumSha256',
    ];

    /**
     * @param array<string, mixed>|null $env
     * @return array{MAX_PLUGIN_ZIP_BYTES: int, MAX_PLUGIN_UNCOMPRESSED_BYTES: int, MAX_PLUGIN_ENTRY_COUNT: int, MAX_PLUGIN_COMPRESSION_RATIO: int}
     */
    public static function resolvePluginLimits(?array $env = null): array
    {
        $read = static function (string $name) use ($env): mixed {
            if ($env !== null) {
                return $env[$name] ?? null;
            }
            $val = getenv($name);
            if ($val !== false) {
                return $val;
            }
            return $_ENV[$name] ?? $_SERVER[$name] ?? null;
        };
        $clamp = static function (mixed $raw, int $fallback, int $min, int $max): int {
            if ($raw === null) {
                return $fallback;
            }
            $trimmed = trim((string) $raw);
            if ($trimmed === '' || preg_match('/^-?\d+$/', $trimmed) !== 1) {
                return $fallback;
            }
            $parsed = (int) $trimmed;
            if ($parsed < $min) {
                return $fallback;
            }
            return min($parsed, $max);
        };
        return [
            'MAX_PLUGIN_ZIP_BYTES' => $clamp($read('MAX_PLUGIN_ZIP_BYTES'), self::MAX_PLUGIN_ZIP_BYTES, 65536, self::MAX_PLUGIN_ZIP_BYTES_CEILING),
            'MAX_PLUGIN_UNCOMPRESSED_BYTES' => $clamp($read('MAX_PLUGIN_UNCOMPRESSED_BYTES'), self::MAX_PLUGIN_UNCOMPRESSED_BYTES, 262144, self::MAX_PLUGIN_UNCOMPRESSED_BYTES_CEILING),
            'MAX_PLUGIN_ENTRY_COUNT' => $clamp($read('MAX_PLUGIN_ENTRY_COUNT'), self::MAX_PLUGIN_ENTRY_COUNT, 1, self::MAX_PLUGIN_ENTRY_COUNT_CEILING),
            'MAX_PLUGIN_COMPRESSION_RATIO' => self::MAX_PLUGIN_COMPRESSION_RATIO,
        ];
    }

    public readonly string $dataDir;
    public readonly string $pluginsDir;
    public readonly string $registryPath;
    private readonly string $lockFilePath;
    /** @var callable(): ?string */
    private $getAdminToken;

    /** @var array<string, mixed> */
    private array $registry;
    private ?string $lastRawRegistry = null;
    private int $bootRevision = 0;

    /** @var array<string, array<string, mixed>> */
    private array $loadedPlugins = [];

    /**
     * @param (callable(): ?string)|null $getAdminToken
     */
    public function __construct(?string $dataDir = null, ?callable $getAdminToken = null)
    {
        $envDataDir = getenv('SERVANT_DATA_DIR');
        if ($envDataDir === false || $envDataDir === '') {
            $envDataDir = getenv('PLUGIN_DATA_DIR');
        }
        $resolved = $dataDir ?? ($envDataDir !== false && $envDataDir !== '' ? $envDataDir : '/app/data');
        $this->dataDir = rtrim($resolved, '/\\') ?: '/app/data';
        $this->pluginsDir = $this->dataDir . DIRECTORY_SEPARATOR . 'plugins';
        $this->registryPath = $this->dataDir . DIRECTORY_SEPARATOR . 'registry.json';
        $this->lockFilePath = $this->dataDir . DIRECTORY_SEPARATOR . '.registry.lock';

        $this->getAdminToken = $getAdminToken ?? static function (): ?string {
            $val = getenv('ADMIN_TOKEN');
            if ($val !== false) {
                return $val;
            }
            if (isset($_ENV['ADMIN_TOKEN'])) {
                return (string) $_ENV['ADMIN_TOKEN'];
            }
            if (isset($_SERVER['ADMIN_TOKEN'])) {
                return (string) $_SERVER['ADMIN_TOKEN'];
            }
            return null;
        };

        $this->registry = $this->emptyRegistry();
    }

    /**
     * @return array<string, mixed>
     */
    private function emptyRegistry(): array
    {
        return [
            'schemaVersion' => 1,
            'revision' => 0,
            'updatedAt' => self::utcNowIso(),
            'plugins' => [],
        ];
    }

    public static function utcNowIso(): string
    {
        $dt = new \DateTimeImmutable('now', new \DateTimeZone('UTC'));
        return $dt->format('Y-m-d\TH:i:s.v\Z');
    }

    public static function constantTimeTokenEqual(?string $expected, ?string $provided): bool
    {
        if ($expected === null || $expected === '' || $provided === null || $provided === '') {
            return false;
        }
        return hash_equals($expected, $provided);
    }

    /**
     * @return array<string, mixed>
     */
    public static function validateAdminBearerAuth(?string $adminTokenEnv, ?string $authHeader): array
    {
        $configured = trim((string) ($adminTokenEnv ?? ''));
        if ($configured === '') {
            return [
                'ok' => false,
                'status' => 503,
                'code' => 'ADMIN_TOKEN_UNCONFIGURED',
                'message' => 'ADMIN_TOKEN is not configured',
            ];
        }
        if (!is_string($authHeader) || !str_starts_with($authHeader, 'Bearer ')) {
            return [
                'ok' => false,
                'status' => 401,
                'code' => 'UNAUTHORIZED',
                'message' => 'Missing or invalid Bearer token',
            ];
        }
        $token = trim(substr($authHeader, strlen('Bearer ')));
        if (!self::constantTimeTokenEqual($configured, $token)) {
            return [
                'ok' => false,
                'status' => 401,
                'code' => 'UNAUTHORIZED',
                'message' => 'Invalid Bearer token',
            ];
        }
        return ['ok' => true];
    }

    /**
     * @return array<string, mixed>
     */
    public static function validateZipEntrySafety(string $entryName, int $externalAttr = 0, int $opsys = 3): array
    {
        if ($entryName === '' || str_contains($entryName, "\0")) {
            return ['ok' => false, 'code' => 'ZIP_SLIP_DETECTED', 'reason' => 'Empty or null-byte entry path'];
        }

        $unixMode = ($externalAttr >> 16) & 0o170000;
        if (($opsys === \ZipArchive::OPSYS_UNIX || $opsys === \ZipArchive::OPSYS_OSX || $opsys === 0) && $unixMode === 0o120000) {
            return ['ok' => false, 'code' => 'SYMLINK_REJECTED', 'reason' => "Symbolic link rejected: {$entryName}"];
        }

        if (
            str_starts_with($entryName, '/')
            || str_starts_with($entryName, '\\')
            || preg_match('/^[A-Za-z]:/', $entryName) === 1
        ) {
            return ['ok' => false, 'code' => 'ZIP_SLIP_DETECTED', 'reason' => "Absolute or drive path rejected: {$entryName}"];
        }

        $posix = str_replace('\\', '/', $entryName);
        $segments = explode('/', $posix);
        foreach ($segments as $seg) {
            if ($seg === '..') {
                return ['ok' => false, 'code' => 'ZIP_SLIP_DETECTED', 'reason' => "Parent traversal rejected: {$entryName}"];
            }
        }

        $clean = array_values(array_filter($segments, static fn(string $seg): bool => $seg !== '' && $seg !== '.'));
        $normalized = implode('/', $clean);
        if ($normalized === '') {
            return ['ok' => false, 'code' => 'ZIP_SLIP_DETECTED', 'reason' => "Empty normalized path: {$entryName}"];
        }

        return ['ok' => true, 'normalizedPath' => $normalized];
    }

    /**
     * @return array<string, mixed>
     */
    public static function validateManifest(mixed $data): array
    {
        $errors = [];
        if (!is_array($data) || array_is_list($data)) {
            return ['ok' => false, 'errors' => ['Manifest must be a JSON object']];
        }

        foreach (array_keys($data) as $key) {
            if (!in_array((string) $key, self::ALLOWED_MANIFEST_KEYS, true)) {
                $errors[] = "Unexpected property: {$key}";
            }
        }

        $id = $data['id'] ?? null;
        if (!is_string($id) || preg_match(self::PLUGIN_ID_RE, $id) !== 1) {
            $errors[] = 'id must match ^[a-z0-9][a-z0-9-]{1,48}$';
        }

        $name = $data['name'] ?? null;
        if (!is_string($name) || strlen($name) < 1 || strlen($name) > 80) {
            $errors[] = 'name must be 1..80 characters';
        }

        $version = $data['version'] ?? null;
        if (!is_string($version) || preg_match(self::SEMVER_RE, $version) !== 1) {
            $errors[] = 'version must be valid SemVer';
        }

        $runtime = $data['runtime'] ?? null;
        if (!is_string($runtime) || !in_array($runtime, self::ALLOWED_RUNTIMES, true)) {
            $errors[] = 'runtime must be node-26, python-3.15, go-1.27, or php-8.6';
        }

        $entry = $data['entry'] ?? null;
        if (!is_string($entry) || strlen($entry) > 128 || preg_match(self::ENTRY_RE, $entry) !== 1) {
            $errors[] = 'entry must be a safe relative .mjs, .py, .wasm, or .php path';
        }

        if (array_key_exists('description', $data) && $data['description'] !== null) {
            if (!is_string($data['description']) || strlen($data['description']) > 500) {
                $errors[] = 'description must be a string <= 500 chars';
            }
        }

        $routes = $data['routes'] ?? null;
        if (!is_array($routes) || !array_is_list($routes) || count($routes) < 1 || count($routes) > 64) {
            $errors[] = 'routes must be a non-empty array (max 64)';
        } else {
            foreach ($routes as $idx => $route) {
                if (!is_array($route) || array_is_list($route)) {
                    $errors[] = "routes[{$idx}] must be an object";
                    continue;
                }
                foreach (array_keys($route) as $rk) {
                    if (!in_array($rk, ['method', 'path', 'description', 'readOnly', 'minRole', 'destructive', 'requiresConfirm', 'inputSchema', 'outputSchema'], true)) {
                        $errors[] = "routes[{$idx}] has unexpected property";
                    }
                }
                $rMethod = $route['method'] ?? null;
                if (!is_string($rMethod) || !in_array($rMethod, self::ALLOWED_METHODS, true)) {
                    $errors[] = "routes[{$idx}].method is invalid";
                }
                $rPath = $route['path'] ?? null;
                if (!is_string($rPath) || preg_match(self::ROUTE_PATH_RE, $rPath) !== 1) {
                    $errors[] = "routes[{$idx}].path must start with / without ..";
                }
                if (array_key_exists('description', $route) && $route['description'] !== null) {
                    if (!is_string($route['description']) || strlen($route['description']) > 280) {
                        $errors[] = "routes[{$idx}].description must be a string <= 280 chars";
                    }
                }
                if (array_key_exists('readOnly', $route) && $route['readOnly'] !== null && !is_bool($route['readOnly'])) {
                    $errors[] = "routes[{$idx}].readOnly must be a boolean";
                }
                if (array_key_exists('minRole', $route) && $route['minRole'] !== null) {
                    if (!is_string($route['minRole']) || !in_array($route['minRole'], self::ALLOWED_MIN_ROLES, true)) {
                        $errors[] = "routes[{$idx}].minRole must be readonly, operator, or pg-admin";
                    }
                }
                if (array_key_exists('destructive', $route) && $route['destructive'] !== null && !is_bool($route['destructive'])) {
                    $errors[] = "routes[{$idx}].destructive must be a boolean";
                }
                if (array_key_exists('requiresConfirm', $route) && $route['requiresConfirm'] !== null && !is_bool($route['requiresConfirm'])) {
                    $errors[] = "routes[{$idx}].requiresConfirm must be a boolean";
                }
                if (array_key_exists('inputSchema', $route) && $route['inputSchema'] !== null && (!is_array($route['inputSchema']) || array_is_list($route['inputSchema']))) {
                    $errors[] = "routes[{$idx}].inputSchema must be an object";
                }
                if (array_key_exists('outputSchema', $route) && $route['outputSchema'] !== null && (!is_array($route['outputSchema']) || array_is_list($route['outputSchema']))) {
                    $errors[] = "routes[{$idx}].outputSchema must be an object";
                }
            }
        }

        if (array_key_exists('permissions', $data) && $data['permissions'] !== null) {
            $perms = $data['permissions'];
            if (!is_array($perms) || (!array_is_list($perms) && count($perms) > 0) || count($perms) > 32) {
                $errors[] = 'permissions must be an array (max 32)';
            } else {
                $seen = [];
                foreach ($perms as $perm) {
                    if (!is_string($perm) || preg_match(self::PERMISSION_RE, $perm) !== 1 || isset($seen[$perm])) {
                        $errors[] = 'invalid or duplicate permission';
                    } else {
                        $seen[$perm] = true;
                    }
                }
            }
        }

        if (array_key_exists('limits', $data) && $data['limits'] !== null) {
            $limits = $data['limits'];
            if (!is_array($limits) || (count($limits) > 0 && array_is_list($limits))) {
                $errors[] = 'limits must be an object';
            } else {
                foreach (array_keys($limits) as $lk) {
                    if ($lk !== 'maxMemoryMb' && $lk !== 'timeoutMs') {
                        $errors[] = "Unexpected limits property: {$lk}";
                    }
                }
                if (array_key_exists('maxMemoryMb', $limits)) {
                    $mm = $limits['maxMemoryMb'];
                    if (!is_int($mm) || $mm < 4 || $mm > 256) {
                        $errors[] = 'limits.maxMemoryMb must be integer 4..256';
                    }
                }
                if (array_key_exists('timeoutMs', $limits)) {
                    $tm = $limits['timeoutMs'];
                    if (!is_int($tm) || $tm < 50 || $tm > 30000) {
                        $errors[] = 'limits.timeoutMs must be integer 50..30000';
                    }
                }
            }
        }

        if (array_key_exists('assetPacks', $data) && $data['assetPacks'] !== null) {
            $packs = $data['assetPacks'];
            if (!is_array($packs) || (count($packs) > 0 && !array_is_list($packs)) || count($packs) > 16) {
                $errors[] = 'assetPacks must be an array (max 16)';
            } else {
                $seenPacks = [];
                foreach ($packs as $idx => $pack) {
                    if (!is_array($pack) || array_is_list($pack)) {
                        $errors[] = "assetPacks[{$idx}] must be an object";
                        continue;
                    }
                    foreach (array_keys($pack) as $pk) {
                        if (!in_array($pk, ['id', 'source', 'sha256', 'sizeBytes', 'mountPath', 'required', 'description'], true)) {
                            $errors[] = "assetPacks[{$idx}] has unexpected property: {$pk}";
                        }
                    }
                    $pid = $pack['id'] ?? null;
                    if (!is_string($pid) || preg_match(self::PLUGIN_ID_RE, $pid) !== 1 || isset($seenPacks[$pid])) {
                        $errors[] = "assetPacks[{$idx}].id is invalid or duplicate";
                    } else {
                        $seenPacks[$pid] = true;
                    }
                    $src = $pack['source'] ?? null;
                    if (!is_string($src) || strlen($src) < 10 || strlen($src) > 512 || preg_match(self::ASSET_SOURCE_RE, $src) !== 1) {
                        $errors[] = "assetPacks[{$idx}].source must be an https:// or agent-hub:// URI without credentials";
                    }
                    $psha = $pack['sha256'] ?? null;
                    if (!is_string($psha) || preg_match(self::SHA256_RE, $psha) !== 1) {
                        $errors[] = "assetPacks[{$idx}].sha256 must be a 64-char lowercase hex string";
                    }
                    if (array_key_exists('sizeBytes', $pack) && $pack['sizeBytes'] !== null) {
                        $sz = $pack['sizeBytes'];
                        if (!is_int($sz) || $sz < 1 || $sz > self::MAX_ASSET_PACK_BYTES) {
                            $errors[] = "assetPacks[{$idx}].sizeBytes must be integer 1.." . self::MAX_ASSET_PACK_BYTES;
                        }
                    }
                    if (array_key_exists('mountPath', $pack) && $pack['mountPath'] !== null) {
                        $mp = $pack['mountPath'];
                        if (!is_string($mp) || strlen($mp) < 1 || strlen($mp) > 128 || preg_match(self::ASSET_MOUNT_RE, $mp) !== 1) {
                            $errors[] = "assetPacks[{$idx}].mountPath must be a safe relative POSIX path";
                        }
                    }
                    if (array_key_exists('required', $pack) && $pack['required'] !== null && !is_bool($pack['required'])) {
                        $errors[] = "assetPacks[{$idx}].required must be a boolean";
                    }
                    if (array_key_exists('description', $pack) && $pack['description'] !== null) {
                        if (!is_string($pack['description']) || strlen($pack['description']) > 240) {
                            $errors[] = "assetPacks[{$idx}].description must be a string <= 240 chars";
                        }
                    }
                }
            }
        }

        $checksum = $data['checksumSha256'] ?? null;
        if (!is_string($checksum) || preg_match(self::SHA256_RE, $checksum) !== 1) {
            $errors[] = 'checksumSha256 must be a 64-char lowercase hex string';
        }

        if (count($errors) > 0) {
            return ['ok' => false, 'errors' => $errors];
        }
        return ['ok' => true, 'manifest' => $data];
    }

    /**
     * @param array<string, mixed>|null $uploadedFiles
     */
    public static function extractZipBytesFromRequest(
        ?string $contentTypeHeader,
        string $rawBody,
        ?array $uploadedFiles = null
    ): string {
        $limits = self::resolvePluginLimits();
        $maxZip = $limits['MAX_PLUGIN_ZIP_BYTES'];
        $ct = trim((string) ($contentTypeHeader ?? ''));
        $isMultipart = str_contains(strtolower($ct), 'multipart/form-data');

        if ($isMultipart) {
            if (is_array($uploadedFiles) && isset($uploadedFiles['file']) && is_array($uploadedFiles['file'])) {
                $fileInfo = $uploadedFiles['file'];
                $err = (int) ($fileInfo['error'] ?? UPLOAD_ERR_NO_FILE);
                if ($err === UPLOAD_ERR_INI_SIZE || $err === UPLOAD_ERR_FORM_SIZE) {
                    throw new PluginHttpError(
                        413,
                        'ARCHIVE_TOO_LARGE',
                        "Archive exceeds {$maxZip} byte limit"
                    );
                }
                if ($err !== UPLOAD_ERR_OK) {
                    throw new PluginHttpError(400, 'INVALID_ARCHIVE', 'Multipart upload requires a binary "file" field');
                }
                $size = (int) ($fileInfo['size'] ?? 0);
                if ($size > $maxZip) {
                    throw new PluginHttpError(
                        413,
                        'ARCHIVE_TOO_LARGE',
                        "Archive exceeds {$maxZip} byte limit"
                    );
                }
                $tmpName = (string) ($fileInfo['tmp_name'] ?? '');
                if ($tmpName === '' || !is_file($tmpName)) {
                    throw new PluginHttpError(400, 'INVALID_ARCHIVE', 'Uploaded file missing on disk');
                }
                $payload = file_get_contents($tmpName);
                if (!is_string($payload) || $payload === '') {
                    throw new PluginHttpError(400, 'INVALID_ARCHIVE', 'Empty upload body');
                }
                if (strlen($payload) > $maxZip) {
                    throw new PluginHttpError(
                        413,
                        'ARCHIVE_TOO_LARGE',
                        "Archive exceeds {$maxZip} byte limit"
                    );
                }
                return $payload;
            }

            if ($rawBody === '') {
                throw new PluginHttpError(400, 'INVALID_ARCHIVE', 'Multipart upload requires a binary "file" field');
            }
            if (strlen($rawBody) > $maxZip + 256 * 1024) {
                throw new PluginHttpError(
                    413,
                    'ARCHIVE_TOO_LARGE',
                    "Archive exceeds {$maxZip} byte limit"
                );
            }

            return self::parseMultipartFileField($ct, $rawBody);
        }

        if ($rawBody === '') {
            throw new PluginHttpError(400, 'INVALID_ARCHIVE', 'Empty upload body');
        }
        if (strlen($rawBody) > $maxZip) {
            throw new PluginHttpError(
                413,
                'ARCHIVE_TOO_LARGE',
                "Archive exceeds {$maxZip} byte limit"
            );
        }
        return $rawBody;
    }

    private static function parseMultipartFileField(string $contentType, string $rawBody): string
    {
        if (preg_match('/boundary=(?:"([^"]+)"|([^;\s]+))/i', $contentType, $m) !== 1) {
            throw new PluginHttpError(400, 'INVALID_ARCHIVE', 'Invalid multipart/form-data boundary');
        }
        $boundary = $m[1] !== '' ? $m[1] : $m[2];
        $delimiter = '--' . $boundary;
        $parts = explode($delimiter, $rawBody);
        if (count($parts) < 3) {
            throw new PluginHttpError(400, 'INVALID_ARCHIVE', 'Invalid multipart/form-data payload');
        }

        foreach ($parts as $idx => $part) {
            if ($idx === 0) {
                continue;
            }
            if (str_starts_with($part, '--')) {
                break;
            }
            $part = ltrim($part, "\r\n");
            $sepPos = strpos($part, "\r\n\r\n");
            $sepLen = 4;
            if ($sepPos === false) {
                $sepPos = strpos($part, "\n\n");
                $sepLen = 2;
            }
            if ($sepPos === false) {
                continue;
            }
            $rawHeaders = substr($part, 0, $sepPos);
            $payload = substr($part, $sepPos + $sepLen);
            if (str_ends_with($payload, "\r\n")) {
                $payload = substr($payload, 0, -2);
            } elseif (str_ends_with($payload, "\n")) {
                $payload = substr($payload, 0, -1);
            }

            if (preg_match('/Content-Disposition:\s*form-data;[^\r\n]*\bname="file"/i', $rawHeaders) === 1) {
                if (preg_match('/\bfilename="[^"]*"/i', $rawHeaders) !== 1) {
                    throw new PluginHttpError(400, 'INVALID_ARCHIVE', 'Multipart upload requires a binary "file" field');
                }
                $maxZip = self::resolvePluginLimits()['MAX_PLUGIN_ZIP_BYTES'];
                if (strlen($payload) > $maxZip) {
                    throw new PluginHttpError(
                        413,
                        'ARCHIVE_TOO_LARGE',
                        "Archive exceeds {$maxZip} byte limit"
                    );
                }
                return $payload;
            }
        }

        throw new PluginHttpError(400, 'INVALID_ARCHIVE', 'Multipart upload requires a binary "file" field');
    }

    /**
     * @return array<string, string>
     */
    public static function extractZipSafely(string $zipBytes): array
    {
        $limits = self::resolvePluginLimits();
        $maxZip = $limits['MAX_PLUGIN_ZIP_BYTES'];
        $maxUncompressed = $limits['MAX_PLUGIN_UNCOMPRESSED_BYTES'];
        $maxEntries = $limits['MAX_PLUGIN_ENTRY_COUNT'];
        $maxRatio = $limits['MAX_PLUGIN_COMPRESSION_RATIO'];

        $zipLen = strlen($zipBytes);
        if ($zipLen < 22) {
            throw new PluginHttpError(400, 'INVALID_ARCHIVE', 'Uploaded payload is not a valid ZIP archive');
        }
        if ($zipLen > $maxZip) {
            throw new PluginHttpError(
                413,
                'ARCHIVE_TOO_LARGE',
                "Archive exceeds {$maxZip} byte limit"
            );
        }

        $tmpZip = tempnam(sys_get_temp_dir(), 'servant-zip-');
        if ($tmpZip === false) {
            throw new \RuntimeException('Unable to create temporary ZIP file');
        }

        $zip = new \ZipArchive();
        $opened = false;
        try {
            if (file_put_contents($tmpZip, $zipBytes) === false) {
                throw new \RuntimeException('Unable to write temporary ZIP file');
            }
            $openRes = $zip->open($tmpZip, \ZipArchive::CHECKCONS);
            if ($openRes !== true) {
                throw new PluginHttpError(400, 'INVALID_ARCHIVE', "Uploaded payload is not a valid ZIP archive (code {$openRes})");
            }
            $opened = true;

            $numFiles = $zip->numFiles;
            if ($numFiles > $maxEntries) {
                throw new PluginHttpError(
                    413,
                    'ARCHIVE_TOO_LARGE',
                    "Archive contains {$numFiles} entries, exceeding cap of {$maxEntries}"
                );
            }

            $totalDeclaredUncompressed = 0;
            $totalDeclaredCompressed = 0;
            /** @var list<array{index: int, path: string}> */
            $validatedEntries = [];

            for ($i = 0; $i < $numFiles; $i++) {
                $stat = $zip->statIndex($i);
                if ($stat === false) {
                    throw new PluginHttpError(400, 'INVALID_ARCHIVE', "Unable to stat ZIP entry #{$i}");
                }
                if (($stat['encryption_method'] ?? 0) !== 0) {
                    throw new PluginHttpError(400, 'INVALID_ARCHIVE', 'Encrypted ZIP entries are not supported');
                }

                $rawName = $zip->getNameIndex($i, \ZipArchive::FL_ENC_RAW);
                $entryName = is_string($rawName) ? $rawName : $zip->getNameIndex($i);
                if (!is_string($entryName)) {
                    throw new PluginHttpError(400, 'INVALID_ARCHIVE', "Missing entry name at index {$i}");
                }

                $opsys = 0;
                $attr = 0;
                if (!$zip->getExternalAttributesIndex($i, $opsys, $attr)) {
                    $opsys = 0;
                    $attr = 0;
                }

                $safety = self::validateZipEntrySafety($entryName, $attr, $opsys);
                if (!$safety['ok']) {
                    throw new PluginHttpError(400, (string) $safety['code'], (string) $safety['reason']);
                }

                $declaredSize = max(0, (int) ($stat['size'] ?? 0));
                $declaredCompSize = max(0, (int) ($stat['comp_size'] ?? 0));
                $totalDeclaredUncompressed += $declaredSize;
                $totalDeclaredCompressed += $declaredCompSize;

                if ($totalDeclaredUncompressed > $maxUncompressed) {
                    throw new PluginHttpError(
                        413,
                        'ZIP_BOMB_DETECTED',
                        "Archive exceeds {$maxUncompressed} uncompressed byte limit"
                    );
                }

                if (
                    $declaredSize > 64 * 1024
                    && $declaredCompSize > 0
                    && ($declaredSize / $declaredCompSize) > $maxRatio
                ) {
                    throw new PluginHttpError(
                        413,
                        'ZIP_BOMB_DETECTED',
                        "Entry {$entryName} exceeds maximum compression ratio"
                    );
                }

                if (!str_ends_with($entryName, '/') && !str_ends_with($entryName, '\\')) {
                    $validatedEntries[] = [
                        'index' => $i,
                        'path' => (string) $safety['normalizedPath'],
                    ];
                }
            }

            if (
                $totalDeclaredUncompressed > 64 * 1024
                && $totalDeclaredCompressed > 0
                && ($totalDeclaredUncompressed / $totalDeclaredCompressed) > $maxRatio
            ) {
                throw new PluginHttpError(413, 'ZIP_BOMB_DETECTED', 'Archive exceeds maximum compression ratio');
            }

            $files = [];
            $totalActualUncompressed = 0;

            foreach ($validatedEntries as $entry) {
                $stream = $zip->getStreamIndex($entry['index']);
                if ($stream === false) {
                    throw new PluginHttpError(400, 'INVALID_ARCHIVE', "Failed to open stream for entry {$entry['path']}");
                }

                $chunks = [];
                try {
                    while (!feof($stream)) {
                        $chunk = fread($stream, 65536);
                        if ($chunk === false) {
                            throw new PluginHttpError(400, 'INVALID_ARCHIVE', "ZIP decompression failed for {$entry['path']}");
                        }
                        if ($chunk === '') {
                            continue;
                        }
                        $totalActualUncompressed += strlen($chunk);
                        if ($totalActualUncompressed > $maxUncompressed) {
                            throw new PluginHttpError(
                                413,
                                'ZIP_BOMB_DETECTED',
                                "Archive exceeds {$maxUncompressed} uncompressed byte limit"
                            );
                        }
                        if (
                            $totalActualUncompressed > 64 * 1024
                            && $zipLen > 0
                            && ($totalActualUncompressed / $zipLen) > $maxRatio
                        ) {
                            throw new PluginHttpError(413, 'ZIP_BOMB_DETECTED', 'Archive exceeds maximum decompression ratio');
                        }
                        $chunks[] = $chunk;
                    }
                } finally {
                    fclose($stream);
                }

                $files[$entry['path']] = implode('', $chunks);
            }

            return $files;
        } finally {
            if ($opened) {
                @$zip->close();
            }
            if (is_file($tmpZip)) {
                @unlink($tmpZip);
            }
        }
    }

    public static function normalizeSubpath(?string $rawSubpath): string
    {
        if ($rawSubpath === null || $rawSubpath === '' || $rawSubpath === '/') {
            return '/';
        }
        $cleaned = str_starts_with($rawSubpath, '/') ? $rawSubpath : '/' . $rawSubpath;
        if (strlen($cleaned) > 1 && str_ends_with($cleaned, '/')) {
            return substr($cleaned, 0, -1);
        }
        return $cleaned;
    }

    /**
     * @param list<array<string, mixed>> $routes
     */
    public static function routeMatches(array $routes, string $method, string $reqPath): bool
    {
        $normalizedMethod = strtoupper($method !== '' ? $method : 'GET');
        $targetSegments = $reqPath === '/' ? [] : explode('/', substr($reqPath, 1));

        foreach ($routes as $route) {
            $routeMethod = strtoupper((string) ($route['method'] ?? 'ALL'));
            if ($routeMethod !== 'ALL' && $routeMethod !== $normalizedMethod) {
                continue;
            }
            $patternPath = self::normalizeSubpath((string) ($route['path'] ?? '/'));
            if ($patternPath === '/*' || $patternPath === '*') {
                return true;
            }
            if ($patternPath === $reqPath) {
                return true;
            }

            $patternSegments = $patternPath === '/' ? [] : explode('/', substr($patternPath, 1));
            $matched = true;
            $pi = 0;
            $ti = 0;
            $pCount = count($patternSegments);
            $tCount = count($targetSegments);
            while ($pi < $pCount) {
                $pSeg = $patternSegments[$pi];
                if ($pSeg === '*') {
                    return true;
                }
                if ($ti >= $tCount) {
                    $matched = false;
                    break;
                }
                if (str_starts_with($pSeg, ':') && strlen($pSeg) > 1) {
                    $pi++;
                    $ti++;
                    continue;
                }
                if ($pSeg !== $targetSegments[$ti]) {
                    $matched = false;
                    break;
                }
                $pi++;
                $ti++;
            }
            if ($matched && $pi === $pCount && $ti === $tCount) {
                return true;
            }
        }

        return false;
    }

    /**
     * @param array<string, mixed>|null $headers
     * @return array<string, string>
     */
    public static function sanitizeDispatchHeaders(?array $headers): array
    {
        $clean = [];
        if (!is_array($headers)) {
            return $clean;
        }
        foreach ($headers as $key => $value) {
            $lower = strtolower((string) $key);
            if (in_array($lower, self::STRIPPED_HEADERS, true) || $value === null) {
                continue;
            }
            if (is_array($value)) {
                $clean[$lower] = implode(', ', array_map('strval', $value));
            } else {
                $clean[$lower] = (string) $value;
            }
        }
        return $clean;
    }

    public static function resolveConfinedPath(string $baseDir, string ...$segments): string
    {
        $resolvedBase = self::normalizeAbsPath($baseDir);
        $joined = $resolvedBase;
        foreach ($segments as $seg) {
            $joined .= DIRECTORY_SEPARATOR . str_replace(['/', '\\'], DIRECTORY_SEPARATOR, $seg);
        }
        $resolvedTarget = self::normalizeAbsPath($joined);
        if ($resolvedTarget !== $resolvedBase && !str_starts_with($resolvedTarget, $resolvedBase . DIRECTORY_SEPARATOR)) {
            throw new PluginHttpError(400, 'ZIP_SLIP_DETECTED', 'Path escapes confined directory');
        }
        return $resolvedTarget;
    }

    private static function normalizeAbsPath(string $path): string
    {
        $parts = [];
        $isAbs = str_starts_with($path, DIRECTORY_SEPARATOR);
        foreach (explode(DIRECTORY_SEPARATOR, str_replace(['/', '\\'], DIRECTORY_SEPARATOR, $path)) as $part) {
            if ($part === '' || $part === '.') {
                continue;
            }
            if ($part === '..') {
                array_pop($parts);
            } else {
                $parts[] = $part;
            }
        }
        return ($isAbs ? DIRECTORY_SEPARATOR : '') . implode(DIRECTORY_SEPARATOR, $parts);
    }

    private function ensureDirs(): void
    {
        if (!is_dir($this->pluginsDir)) {
            @mkdir($this->pluginsDir, 0o755, true);
        }
    }

    /**
     * @template T
     * @param callable(): T $fn
     * @return T
     */
    private function withExclusiveLock(callable $fn): mixed
    {
        if (!is_dir($this->dataDir)) {
            @mkdir($this->dataDir, 0o755, true);
        }
        $fp = fopen($this->lockFilePath, 'c+b');
        if ($fp === false) {
            throw new \RuntimeException("Unable to open registry lock file: {$this->lockFilePath}");
        }
        try {
            if (!flock($fp, LOCK_EX)) {
                throw new \RuntimeException('Failed to acquire registry lock');
            }
            return $fn();
        } finally {
            @flock($fp, LOCK_UN);
            @fclose($fp);
        }
    }

    private function invalidateOpcacheFile(string $filePath): void
    {
        if (function_exists('opcache_invalidate') && is_file($filePath)) {
            @opcache_invalidate($filePath, true);
        }
    }

    private function invalidateOpcacheDirectory(string $dirPath): void
    {
        if (!function_exists('opcache_invalidate') || !is_dir($dirPath)) {
            return;
        }
        $it = new \RecursiveIteratorIterator(
            new \RecursiveDirectoryIterator($dirPath, \FilesystemIterator::SKIP_DOTS)
        );
        foreach ($it as $fileInfo) {
            /** @var \SplFileInfo $fileInfo */
            if ($fileInfo->isFile() && strtolower($fileInfo->getExtension()) === 'php') {
                @opcache_invalidate($fileInfo->getPathname(), true);
            }
        }
    }

    private static function removeDirectoryRecursive(string $dirPath): void
    {
        if (!is_dir($dirPath)) {
            return;
        }
        $it = new \RecursiveIteratorIterator(
            new \RecursiveDirectoryIterator($dirPath, \FilesystemIterator::SKIP_DOTS),
            \RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $item) {
            /** @var \SplFileInfo $item */
            if ($item->isDir() && !$item->isLink()) {
                @rmdir($item->getPathname());
            } else {
                @unlink($item->getPathname());
            }
        }
        @rmdir($dirPath);
    }

    /**
     * @return array<string, mixed>|null
     */
    private function readDiskRegistry(?string &$rawOut = null): ?array
    {
        if (!is_file($this->registryPath)) {
            $rawOut = null;
            return null;
        }
        $raw = @file_get_contents($this->registryPath);
        if (!is_string($raw) || $raw === '') {
            $rawOut = null;
            return null;
        }
        $rawOut = $raw;
        try {
            $parsed = json_decode($raw, true, 512, JSON_THROW_ON_ERROR);
        } catch (\Throwable) {
            return null;
        }
        if (
            is_array($parsed)
            && ($parsed['schemaVersion'] ?? null) === 1
            && isset($parsed['plugins'])
            && is_array($parsed['plugins'])
        ) {
            return $parsed;
        }
        return null;
    }

    private function saveRegistryLocked(): void
    {
        if (!is_dir($this->dataDir)) {
            @mkdir($this->dataDir, 0o755, true);
        }
        $this->registry['revision'] = ((int) ($this->registry['revision'] ?? 0)) + 1;
        $this->registry['updatedAt'] = self::utcNowIso();

        $serializable = $this->registry;
        $pluginsMap = [];
        foreach (($this->registry['plugins'] ?? []) as $pid => $rec) {
            if (!is_array($rec)) {
                continue;
            }
            $recCopy = $rec;
            $recCopy['versions'] = (object) ($rec['versions'] ?? []);
            $pluginsMap[$pid] = $recCopy;
        }
        $serializable['plugins'] = (object) $pluginsMap;

        $payload = json_encode($serializable, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR) . "\n";
        $tmpPath = $this->dataDir . DIRECTORY_SEPARATOR . 'registry.json.tmp.' . self::uuidV4();
        $fp = fopen($tmpPath, 'wb');
        if ($fp === false) {
            throw new \RuntimeException("Unable to write staging registry: {$tmpPath}");
        }
        try {
            fwrite($fp, $payload);
            fflush($fp);
            if (function_exists('fsync')) {
                @fsync($fp);
            }
        } finally {
            fclose($fp);
        }
        if (!rename($tmpPath, $this->registryPath)) {
            @unlink($tmpPath);
            throw new \RuntimeException('Failed to atomically replace registry.json');
        }
        $this->lastRawRegistry = $payload;
    }

    private static function uuidV4(): string
    {
        $bytes = random_bytes(16);
        $bytes[6] = chr((ord($bytes[6]) & 0x0f) | 0x40);
        $bytes[8] = chr((ord($bytes[8]) & 0x3f) | 0x80);
        $hex = bin2hex($bytes);
        return sprintf(
            '%s-%s-%s-%s-%s',
            substr($hex, 0, 8),
            substr($hex, 8, 4),
            substr($hex, 12, 4),
            substr($hex, 16, 4),
            substr($hex, 20, 12)
        );
    }

    /**
     * @param array<string, mixed> $versionRecord
     * @return array<string, mixed>
     */
    private function buildContext(string $pluginId, array $versionRecord): array
    {
        $permissions = array_values(array_map('strval', $versionRecord['permissions'] ?? []));
        $allowedEnv = [];
        foreach ($permissions as $perm) {
            if (str_starts_with($perm, 'env:read:')) {
                $varName = substr($perm, strlen('env:read:'));
                $val = getenv($varName);
                if ($val !== false) {
                    $allowedEnv[$varName] = $val;
                } elseif (isset($_ENV[$varName])) {
                    $allowedEnv[$varName] = (string) $_ENV[$varName];
                }
            }
        }

        $storageDir = null;
        if (in_array('storage:plugin-rw', $permissions, true)) {
            $storageDir = self::resolveConfinedPath($this->dataDir, 'plugin-storage', $pluginId);
            if (!is_dir($storageDir)) {
                @mkdir($storageDir, 0o755, true);
            }
        }

        return [
            'pluginId' => $pluginId,
            'version' => (string) $versionRecord['version'],
            'installPath' => (string) $versionRecord['installPath'],
            'storageDir' => $storageDir,
            'permissions' => $permissions,
            'routes' => $versionRecord['routes'] ?? [],
            'env' => $allowedEnv,
        ];
    }

    private function invokeClosure(\Closure $fn, array $candidateArgs): mixed
    {
        $rf = new \ReflectionFunction($fn);
        $numParams = $rf->getNumberOfParameters();
        if ($rf->isVariadic()) {
            return $fn(...$candidateArgs);
        }
        return match ($numParams) {
            0 => $fn(),
            1 => $fn($candidateArgs[0] ?? null),
            default => $fn(...array_slice($candidateArgs, 0, $numParams)),
        };
    }

    /**
     * @param array<string, mixed> $versionRecord
     * @return array<string, mixed>
     */
    private function loadPluginEntry(string $pluginId, array $versionRecord): array
    {
        $installPath = (string) $versionRecord['installPath'];
        $entryPath = self::resolveConfinedPath($installPath, (string) $versionRecord['entry']);
        if (!is_file($entryPath)) {
            throw new PluginHttpError(
                422,
                'PLUGIN_LOAD_FAILED',
                "Entrypoint \"{$versionRecord['entry']}\" not found on disk"
            );
        }

        $this->invalidateOpcacheFile($entryPath);
        $context = $this->buildContext($pluginId, $versionRecord);

        $isolatedRequire = static function (string $__servantEntryFile): mixed {
            return require $__servantEntryFile;
        };

        try {
            $exported = $isolatedRequire($entryPath);
        } catch (\Throwable $e) {
            throw new PluginHttpError(
                422,
                'PLUGIN_LOAD_FAILED',
                'Plugin failed to initialize: ' . $e->getMessage()
            );
        }

        $handleFn = null;
        $registerFn = null;
        $teardownFn = null;

        if ($exported instanceof \Closure) {
            $handleFn = $exported;
        } elseif (is_callable($exported)) {
            $handleFn = \Closure::fromCallable($exported);
        } elseif (is_array($exported) && isset($exported['handle']) && is_callable($exported['handle'])) {
            $handleFn = $exported['handle'] instanceof \Closure
                ? $exported['handle']
                : \Closure::fromCallable($exported['handle']);
            if (isset($exported['register']) && is_callable($exported['register'])) {
                $registerFn = $exported['register'] instanceof \Closure
                    ? $exported['register']
                    : \Closure::fromCallable($exported['register']);
            }
            if (isset($exported['teardown']) && is_callable($exported['teardown'])) {
                $teardownFn = $exported['teardown'] instanceof \Closure
                    ? $exported['teardown']
                    : \Closure::fromCallable($exported['teardown']);
            }
        }

        if ($handleFn === null) {
            throw new PluginHttpError(
                422,
                'PLUGIN_LOAD_FAILED',
                'Plugin entrypoint must return a closure (or [\'handle\' => Closure])'
            );
        }

        if ($registerFn !== null) {
            try {
                $this->invokeClosure($registerFn, [$context]);
            } catch (PluginHttpError $e) {
                throw $e;
            } catch (\Throwable $e) {
                throw new PluginHttpError(
                    422,
                    'PLUGIN_LOAD_FAILED',
                    'Plugin register hook failed: ' . $e->getMessage()
                );
            }
        }

        $timeoutMs = 5000;
        if (isset($versionRecord['limits']['timeoutMs']) && is_int($versionRecord['limits']['timeoutMs'])) {
            $timeoutMs = $versionRecord['limits']['timeoutMs'];
        }

        return [
            'pluginId' => $pluginId,
            'version' => (string) $versionRecord['version'],
            'routes' => $versionRecord['routes'] ?? [],
            'timeoutMs' => $timeoutMs,
            'handle' => $handleFn,
            'teardown' => $teardownFn,
            'context' => $context,
        ];
    }

    /**
     * @param array<string, mixed>|null $handle
     */
    private function unloadHandle(?array $handle): void
    {
        if ($handle === null) {
            return;
        }
        $teardownFn = $handle['teardown'] ?? null;
        if ($teardownFn instanceof \Closure) {
            try {
                $this->invokeClosure($teardownFn, [$handle['context'] ?? []]);
            } catch (\Throwable) {
                // Ignore teardown failures during unload
            }
        }
    }

    private function reconcileLoadedWithRegistry(): void
    {
        $plugins = is_array($this->registry['plugins'] ?? null) ? $this->registry['plugins'] : [];

        foreach (array_keys($this->loadedPlugins) as $pluginId) {
            $rec = $plugins[$pluginId] ?? null;
            $loaded = $this->loadedPlugins[$pluginId];
            if (
                !is_array($rec)
                || ($rec['status'] ?? null) !== 'active'
                || ($rec['activeVersion'] ?? null) !== ($loaded['version'] ?? null)
            ) {
                unset($this->loadedPlugins[$pluginId]);
                $this->unloadHandle($loaded);
            }
        }

        foreach ($plugins as $pluginId => $rec) {
            if (!is_array($rec) || ($rec['status'] ?? null) !== 'active') {
                continue;
            }
            $activeVer = $rec['activeVersion'] ?? null;
            $versionRecord = is_string($activeVer) ? ($rec['versions'][$activeVer] ?? null) : null;
            if (!is_array($versionRecord)) {
                continue;
            }
            $loaded = $this->loadedPlugins[$pluginId] ?? null;
            if ($loaded === null || ($loaded['version'] ?? null) !== $activeVer) {
                if ($loaded !== null) {
                    unset($this->loadedPlugins[$pluginId]);
                    $this->unloadHandle($loaded);
                }
                try {
                    $this->loadedPlugins[$pluginId] = $this->loadPluginEntry((string) $pluginId, $versionRecord);
                } catch (\Throwable) {
                    // Leave inactive in this worker if hydration fails without crashing server boot
                }
            }
        }
    }

    public function syncFromDisk(): bool
    {
        if (!is_file($this->registryPath)) {
            if ($this->lastRawRegistry === null && count($this->loadedPlugins) === 0) {
                return false;
            }
            foreach (array_keys($this->loadedPlugins) as $pid) {
                $handle = $this->loadedPlugins[$pid];
                unset($this->loadedPlugins[$pid]);
                $this->unloadHandle($handle);
            }
            $this->registry = $this->emptyRegistry();
            $this->lastRawRegistry = null;
            return true;
        }

        $raw = @file_get_contents($this->registryPath);
        if (!is_string($raw) || $raw === '') {
            return false;
        }
        if ($raw === $this->lastRawRegistry) {
            return false;
        }

        try {
            $parsed = json_decode($raw, true, 512, JSON_THROW_ON_ERROR);
        } catch (\Throwable) {
            return false;
        }
        if (
            !is_array($parsed)
            || ($parsed['schemaVersion'] ?? null) !== 1
            || !isset($parsed['plugins'])
            || !is_array($parsed['plugins'])
        ) {
            return false;
        }

        $this->registry = $parsed;
        $this->lastRawRegistry = $raw;
        $this->reconcileLoadedWithRegistry();
        return true;
    }

    public function init(): void
    {
        $this->ensureDirs();
        $raw = null;
        $disk = $this->readDiskRegistry($raw);
        if ($disk !== null) {
            $this->registry = $disk;
            $this->lastRawRegistry = $raw;
            $this->reconcileLoadedWithRegistry();
        }
        $this->bootRevision = (int) ($this->registry['revision'] ?? 0);
    }

    public function getBootRevision(): int
    {
        return $this->bootRevision;
    }

    public function getRevision(): int
    {
        return (int) ($this->registry['revision'] ?? 0);
    }

    public function shouldReloadWorker(): bool
    {
        $this->syncFromDisk();
        return $this->getRevision() !== $this->bootRevision;
    }

    public function getLoadedPluginCount(): int
    {
        return count($this->loadedPlugins);
    }

    public function authorize(?string $authHeader): void
    {
        $res = self::validateAdminBearerAuth(($this->getAdminToken)(), $authHeader);
        if (!$res['ok']) {
            throw new PluginHttpError((int) $res['status'], (string) $res['code'], (string) $res['message']);
        }
    }

    /**
     * @param array<string, mixed> $record
     * @return array<string, mixed>
     */
    private static function toPluginSummary(array $record): array
    {
        $versionsMap = is_array($record['versions'] ?? null) ? $record['versions'] : [];
        $versions = array_values(array_map('strval', array_keys($versionsMap)));
        $activeVersion = is_string($record['activeVersion'] ?? null) ? $record['activeVersion'] : null;
        $displayKey = $activeVersion ?? (count($versions) > 0 ? $versions[count($versions) - 1] : null);
        $displayMeta = ($displayKey !== null && isset($versionsMap[$displayKey]) && is_array($versionsMap[$displayKey]))
            ? $versionsMap[$displayKey]
            : null;

        return [
            'id' => (string) $record['id'],
            'name' => (string) ($displayMeta['name'] ?? $record['id']),
            'version' => $activeVersion ?? $displayKey,
            'runtime' => (string) ($displayMeta['runtime'] ?? self::HOST_RUNTIME),
            'status' => (string) $record['status'],
            'routes' => array_values(is_array($displayMeta['routes'] ?? null) ? $displayMeta['routes'] : []),
            'activatedAt' => $record['activatedAt'] ?? null,
            'installedVersions' => $versions,
        ];
    }

    /**
     * @return array<string, mixed>
     */
    public function listPlugins(): array
    {
        $this->syncFromDisk();
        $summaries = [];
        foreach (($this->registry['plugins'] ?? []) as $rec) {
            if (is_array($rec)) {
                $summaries[] = self::toPluginSummary($rec);
            }
        }
        return [
            'revision' => (int) ($this->registry['revision'] ?? 0),
            'plugins' => $summaries,
        ];
    }

    /**
     * @param array<string, mixed>|null $uploadedFiles
     * @return array<string, mixed>
     */
    public function uploadPlugin(?string $contentTypeHeader, string $rawBody, ?array $uploadedFiles = null): array
    {
        $zipBytes = self::extractZipBytesFromRequest($contentTypeHeader, $rawBody, $uploadedFiles);
        $files = self::extractZipSafely($zipBytes);

        if (!isset($files['manifest.json'])) {
            throw new PluginHttpError(400, 'INVALID_MANIFEST', 'Archive is missing root manifest.json');
        }

        try {
            $parsedManifest = json_decode($files['manifest.json'], true, 512, JSON_THROW_ON_ERROR);
        } catch (\Throwable) {
            throw new PluginHttpError(400, 'INVALID_MANIFEST', 'manifest.json contains invalid JSON');
        }

        $validated = self::validateManifest($parsedManifest);
        if (!$validated['ok']) {
            throw new PluginHttpError(
                400,
                'INVALID_MANIFEST',
                'manifest.json failed schema validation',
                ['errors' => $validated['errors']]
            );
        }
        /** @var array<string, mixed> $manifest */
        $manifest = $validated['manifest'];

        if ($manifest['runtime'] !== self::HOST_RUNTIME) {
            throw new PluginHttpError(
                422,
                'RUNTIME_MISMATCH',
                "Manifest runtime \"{$manifest['runtime']}\" does not match host \"" . self::HOST_RUNTIME . '"'
            );
        }

        $entryCheck = self::validateZipEntrySafety((string) $manifest['entry']);
        if (!$entryCheck['ok']) {
            throw new PluginHttpError(400, 'INVALID_MANIFEST', 'Invalid manifest entry path');
        }
        $normalizedEntry = (string) $entryCheck['normalizedPath'];
        if (!str_ends_with($normalizedEntry, '.php')) {
            throw new PluginHttpError(422, 'RUNTIME_MISMATCH', 'PHP runtime requires a .php entrypoint');
        }

        if (!isset($files[$normalizedEntry])) {
            throw new PluginHttpError(422, 'MISSING_ENTRY', "Entrypoint \"{$normalizedEntry}\" not found in archive");
        }
        $entryBytes = $files[$normalizedEntry];

        $actualSha = hash('sha256', $entryBytes);
        if (!self::constantTimeTokenEqual((string) $manifest['checksumSha256'], $actualSha)) {
            throw new PluginHttpError(422, 'CHECKSUM_MISMATCH', 'Entrypoint SHA-256 checksum mismatch');
        }

        return $this->withExclusiveLock(function () use ($manifest, $files, $normalizedEntry): array {
            $this->syncFromDisk();
            $pluginId = (string) $manifest['id'];
            $version = (string) $manifest['version'];

            $existing = $this->registry['plugins'][$pluginId] ?? null;
            if (is_array($existing) && isset($existing['versions'][$version])) {
                throw new PluginHttpError(
                    409,
                    'DUPLICATE_PLUGIN_VERSION',
                    "Plugin {$pluginId}@{$version} is already installed"
                );
            }

            $this->ensureDirs();
            $stagingBase = $this->dataDir . DIRECTORY_SEPARATOR . '.staging';
            $stagingDir = $stagingBase . DIRECTORY_SEPARATOR . self::uuidV4();
            if (!mkdir($stagingDir, 0o755, true) && !is_dir($stagingDir)) {
                throw new \RuntimeException("Unable to create staging directory: {$stagingDir}");
            }

            $installPath = self::resolveConfinedPath($this->pluginsDir, $pluginId, $version);
            try {
                foreach ($files as $relPath => $content) {
                    $targetFile = self::resolveConfinedPath($stagingDir, $relPath);
                    $parentDir = dirname($targetFile);
                    if (!is_dir($parentDir)) {
                        mkdir($parentDir, 0o755, true);
                    }
                    if (file_put_contents($targetFile, $content) === false) {
                        throw new \RuntimeException("Failed to write staged file: {$targetFile}");
                    }
                }
                $pluginRoot = dirname($installPath);
                if (!is_dir($pluginRoot)) {
                    mkdir($pluginRoot, 0o755, true);
                }
                if (is_dir($installPath)) {
                    self::removeDirectoryRecursive($installPath);
                }
                if (!rename($stagingDir, $installPath)) {
                    throw new \RuntimeException("Failed to promote plugin directory to {$installPath}");
                }
            } catch (\Throwable $e) {
                self::removeDirectoryRecursive($stagingDir);
                throw $e;
            }

            $this->invalidateOpcacheDirectory($installPath);
            $this->invalidateOpcacheFile(self::resolveConfinedPath($installPath, $normalizedEntry));

            $versionRecord = [
                'version' => $version,
                'runtime' => $manifest['runtime'],
                'name' => $manifest['name'],
                'entry' => $normalizedEntry,
                'installPath' => $installPath,
                'routes' => $manifest['routes'],
                'permissions' => array_values($manifest['permissions'] ?? []),
                'checksumSha256' => $manifest['checksumSha256'],
                'installedAt' => self::utcNowIso(),
            ];
            if (isset($manifest['limits']) && is_array($manifest['limits'])) {
                $versionRecord['limits'] = $manifest['limits'];
            }

            if (!is_array($existing)) {
                $this->registry['plugins'][$pluginId] = [
                    'id' => $pluginId,
                    'status' => 'inactive',
                    'activeVersion' => null,
                    'activatedAt' => null,
                    'versions' => [$version => $versionRecord],
                ];
            } else {
                $this->registry['plugins'][$pluginId]['versions'][$version] = $versionRecord;
            }

            $this->saveRegistryLocked();

            return [
                'plugin' => self::toPluginSummary($this->registry['plugins'][$pluginId]),
                'revision' => (int) $this->registry['revision'],
            ];
        });
    }

    /**
     * @return array<string, mixed>
     */
    public function activatePlugin(string $pluginId, ?string $requestedVersion = null): array
    {
        $this->assertValidId($pluginId);

        return $this->withExclusiveLock(function () use ($pluginId, $requestedVersion): array {
            $this->syncFromDisk();
            $record = $this->registry['plugins'][$pluginId] ?? null;
            if (!is_array($record)) {
                throw new PluginHttpError(404, 'PLUGIN_NOT_FOUND', "Plugin \"{$pluginId}\" is not installed");
            }

            $versionsMap = is_array($record['versions'] ?? null) ? $record['versions'] : [];
            $versionKeys = array_keys($versionsMap);
            $targetVersion = $requestedVersion
                ?? (is_string($record['activeVersion'] ?? null) ? $record['activeVersion'] : null)
                ?? (count($versionKeys) > 0 ? (string) $versionKeys[count($versionKeys) - 1] : null);

            $versionRecord = $targetVersion !== null ? ($versionsMap[$targetVersion] ?? null) : null;
            if (!is_array($versionRecord)) {
                throw new PluginHttpError(
                    404,
                    'VERSION_NOT_FOUND',
                    'Version "' . (string) $requestedVersion . "\" not found for plugin \"{$pluginId}\""
                );
            }

            $current = $this->loadedPlugins[$pluginId] ?? null;
            if (
                is_array($current)
                && ($current['version'] ?? null) === $targetVersion
                && ($record['status'] ?? null) === 'active'
            ) {
                return [
                    'plugin' => self::toPluginSummary($record),
                    'revision' => (int) $this->registry['revision'],
                ];
            }

            $newHandle = $this->loadPluginEntry($pluginId, $versionRecord);
            if ($current !== null) {
                unset($this->loadedPlugins[$pluginId]);
                $this->unloadHandle($current);
            }

            $this->loadedPlugins[$pluginId] = $newHandle;
            $this->registry['plugins'][$pluginId]['status'] = 'active';
            $this->registry['plugins'][$pluginId]['activeVersion'] = $targetVersion;
            $this->registry['plugins'][$pluginId]['activatedAt'] = self::utcNowIso();
            $this->saveRegistryLocked();

            return [
                'plugin' => self::toPluginSummary($this->registry['plugins'][$pluginId]),
                'revision' => (int) $this->registry['revision'],
            ];
        });
    }

    /**
     * @return array<string, mixed>
     */
    public function deactivatePlugin(string $pluginId): array
    {
        $this->assertValidId($pluginId);

        return $this->withExclusiveLock(function () use ($pluginId): array {
            $this->syncFromDisk();
            $record = $this->registry['plugins'][$pluginId] ?? null;
            if (!is_array($record)) {
                throw new PluginHttpError(404, 'PLUGIN_NOT_FOUND', "Plugin \"{$pluginId}\" is not installed");
            }

            $current = $this->loadedPlugins[$pluginId] ?? null;
            if ($current !== null) {
                unset($this->loadedPlugins[$pluginId]);
                $this->unloadHandle($current);
            }

            if (($record['status'] ?? null) === 'inactive' && ($record['activeVersion'] ?? null) === null) {
                return [
                    'plugin' => self::toPluginSummary($record),
                    'revision' => (int) $this->registry['revision'],
                ];
            }

            $this->registry['plugins'][$pluginId]['status'] = 'inactive';
            $this->registry['plugins'][$pluginId]['activeVersion'] = null;
            $this->registry['plugins'][$pluginId]['activatedAt'] = null;
            $this->saveRegistryLocked();

            return [
                'plugin' => self::toPluginSummary($this->registry['plugins'][$pluginId]),
                'revision' => (int) $this->registry['revision'],
            ];
        });
    }

    /**
     * @return array<string, mixed>
     */
    public function uninstallPlugin(string $pluginId): array
    {
        $this->assertValidId($pluginId);

        return $this->withExclusiveLock(function () use ($pluginId): array {
            $this->syncFromDisk();
            $record = $this->registry['plugins'][$pluginId] ?? null;
            if (!is_array($record)) {
                throw new PluginHttpError(404, 'PLUGIN_NOT_FOUND', "Plugin \"{$pluginId}\" is not installed");
            }

            $current = $this->loadedPlugins[$pluginId] ?? null;
            if ($current !== null) {
                unset($this->loadedPlugins[$pluginId]);
                $this->unloadHandle($current);
            }

            $pluginDir = self::resolveConfinedPath($this->pluginsDir, $pluginId);
            $this->invalidateOpcacheDirectory($pluginDir);
            self::removeDirectoryRecursive($pluginDir);

            $storageDir = self::resolveConfinedPath($this->dataDir, 'plugin-storage', $pluginId);
            self::removeDirectoryRecursive($storageDir);

            unset($this->registry['plugins'][$pluginId]);
            $this->saveRegistryLocked();

            return [
                'deleted' => true,
                'id' => $pluginId,
                'revision' => (int) $this->registry['revision'],
            ];
        });
    }

    /**
     * @param array<string, mixed> $reqInput
     * @return array<string, mixed>
     */
    public function dispatch(string $pluginId, array $reqInput): array
    {
        $this->assertValidId($pluginId);
        $this->syncFromDisk();

        $record = $this->registry['plugins'][$pluginId] ?? null;
        if (!is_array($record)) {
            throw new PluginHttpError(404, 'PLUGIN_NOT_FOUND', "Plugin \"{$pluginId}\" is not installed");
        }
        if (($record['status'] ?? null) !== 'active') {
            throw new PluginHttpError(404, 'PLUGIN_INACTIVE', "Plugin \"{$pluginId}\" is inactive");
        }

        $activeVer = $record['activeVersion'] ?? null;
        $versionRecord = is_string($activeVer) ? ($record['versions'][$activeVer] ?? null) : null;
        if (!is_array($versionRecord)) {
            throw new PluginHttpError(404, 'PLUGIN_INACTIVE', "Plugin \"{$pluginId}\" is inactive");
        }

        $handle = $this->loadedPlugins[$pluginId] ?? null;
        if ($handle === null || ($handle['version'] ?? null) !== $activeVer) {
            if ($handle !== null) {
                unset($this->loadedPlugins[$pluginId]);
                $this->unloadHandle($handle);
            }
            $handle = $this->loadPluginEntry($pluginId, $versionRecord);
            $this->loadedPlugins[$pluginId] = $handle;
        }

        $subpath = self::normalizeSubpath(is_string($reqInput['path'] ?? null) ? $reqInput['path'] : '/');
        $method = strtoupper(is_string($reqInput['method'] ?? null) ? $reqInput['method'] : 'GET');
        $routes = is_array($handle['routes'] ?? null) ? $handle['routes'] : [];
        if (!self::routeMatches($routes, $method, $subpath)) {
            throw new PluginHttpError(
                404,
                'ROUTE_NOT_FOUND',
                "No declared plugin route matches {$method} {$subpath}"
            );
        }

        $sanitizedReq = [
            'method' => $method,
            'path' => $subpath,
            'query' => is_array($reqInput['query'] ?? null) ? $reqInput['query'] : [],
            'headers' => self::sanitizeDispatchHeaders(is_array($reqInput['headers'] ?? null) ? $reqInput['headers'] : []),
            'body' => $reqInput['body'] ?? null,
        ];

        /** @var \Closure $handleFn */
        $handleFn = $handle['handle'];
        try {
            $rawRes = $this->invokeClosure($handleFn, [$sanitizedReq, $handle['context'] ?? []]);
        } catch (PluginHttpError $e) {
            throw $e;
        } catch (\Throwable $e) {
            throw new PluginHttpError(500, 'PLUGIN_LOAD_FAILED', 'Plugin execution failed: ' . $e->getMessage());
        }

        return self::normalizePluginResponse($rawRes);
    }

    /**
     * @return array<string, mixed>
     */
    private static function normalizePluginResponse(mixed $rawRes): array
    {
        if ($rawRes === null) {
            return ['status' => 200, 'headers' => [], 'body' => null];
        }
        if (is_array($rawRes) && (array_key_exists('status', $rawRes) || array_key_exists('body', $rawRes) || array_key_exists('headers', $rawRes))) {
            $rawStatus = $rawRes['status'] ?? 200;
            $status = is_int($rawStatus) ? $rawStatus : 200;
            $headers = [];
            if (isset($rawRes['headers']) && is_array($rawRes['headers'])) {
                foreach ($rawRes['headers'] as $k => $v) {
                    if ($v !== null) {
                        $headers[strtolower((string) $k)] = (string) $v;
                    }
                }
            }
            return [
                'status' => $status,
                'headers' => $headers,
                'body' => $rawRes['body'] ?? null,
            ];
        }
        return ['status' => 200, 'headers' => [], 'body' => $rawRes];
    }

    public function shutdown(): void
    {
        $handles = array_values($this->loadedPlugins);
        $this->loadedPlugins = [];
        foreach ($handles as $handle) {
            $this->unloadHandle($handle);
        }
    }

    private function assertValidId(string $pluginId): void
    {
        if (preg_match(self::PLUGIN_ID_RE, $pluginId) !== 1) {
            throw new PluginHttpError(404, 'PLUGIN_NOT_FOUND', "Plugin not found: {$pluginId}");
        }
    }
}

final class ServantRouter
{
    public const int MAX_UPLOAD_BODY_BYTES = PluginManager::MAX_PLUGIN_ZIP_BYTES_CEILING + 262144;
    public const int MAX_DISPATCH_BODY_BYTES = 1048576;

    /**
     * @param array<string, mixed> $httpReq
     * @return array{status: int, headers: array<string, string>, body: string}
     */
    public static function handle(PluginManager $pluginManager, string $serverRuntime, array $httpReq): array
    {
        try {
            $method = strtoupper((string) ($httpReq['method'] ?? 'GET'));
            $rawUri = (string) ($httpReq['uri'] ?? '/');
            $parsedPath = parse_url($rawUri, PHP_URL_PATH);
            $pathname = is_string($parsedPath) && $parsedPath !== '' ? $parsedPath : '/';
            $rawQuery = parse_url($rawUri, PHP_URL_QUERY);
            $query = is_string($rawQuery) && $rawQuery !== '' ? self::parseQueryString($rawQuery) : [];

            $headers = [];
            if (isset($httpReq['headers']) && is_array($httpReq['headers'])) {
                foreach ($httpReq['headers'] as $k => $v) {
                    if ($v !== null) {
                        $headers[strtolower((string) $k)] = (string) $v;
                    }
                }
            }

            if ($pathname === '/health' && ($method === 'GET' || $method === 'HEAD')) {
                return self::jsonResponse(200, [
                    'status' => 'healthy',
                    'runtime' => $serverRuntime,
                ], [], $method === 'HEAD');
            }

            if ($pathname === '/' && ($method === 'GET' || $method === 'HEAD')) {
                return self::jsonResponse(200, [
                    'service' => 'servant',
                    'runtime' => $serverRuntime,
                    'status' => 'ok',
                    'timestamp' => gmdate('c'),
                ], [], $method === 'HEAD');
            }

            if ($pathname === '/admin/plugins' || str_starts_with($pathname, '/admin/plugins/')) {
                $pluginManager->authorize($headers['authorization'] ?? null);

                if ($pathname === '/admin/plugins' && $method === 'GET') {
                    return self::jsonResponse(200, $pluginManager->listPlugins());
                }

                if ($pathname === '/admin/plugins/upload' && $method === 'POST') {
                    $contentType = $headers['content-type'] ?? null;
                    $contentLength = isset($httpReq['contentLength']) ? (int) $httpReq['contentLength'] : null;
                    $isMultipart = is_string($contentType) && str_contains(strtolower($contentType), 'multipart/form-data');
                    $maxZip = PluginManager::resolvePluginLimits()['MAX_PLUGIN_ZIP_BYTES'];
                    $limit = $isMultipart ? ($maxZip + 262144) : $maxZip;
                    if ($contentLength !== null && $contentLength > $limit) {
                        throw new PluginHttpError(
                            413,
                            'ARCHIVE_TOO_LARGE',
                            "Archive exceeds {$maxZip} byte limit"
                        );
                    }
                    $rawBody = (string) ($httpReq['rawBody'] ?? '');
                    $uploadedFiles = is_array($httpReq['uploadedFiles'] ?? null) ? $httpReq['uploadedFiles'] : null;
                    $result = $pluginManager->uploadPlugin($contentType, $rawBody, $uploadedFiles);
                    return self::jsonResponse(201, $result);
                }

                if (preg_match('#^/admin/plugins/([^/]+)/activate$#', $pathname, $m) === 1 && $method === 'POST') {
                    $pluginId = rawurldecode($m[1]);
                    $rawBody = (string) ($httpReq['rawBody'] ?? '');
                    $requestedVersion = null;
                    if ($rawBody !== '') {
                        try {
                            $parsed = json_decode($rawBody, true, 512, JSON_THROW_ON_ERROR);
                        } catch (\Throwable) {
                            throw new PluginHttpError(400, 'INVALID_MANIFEST', 'Request body contains invalid JSON');
                        }
                        if (is_array($parsed) && isset($parsed['version']) && is_string($parsed['version'])) {
                            $requestedVersion = $parsed['version'];
                        }
                    }
                    return self::jsonResponse(200, $pluginManager->activatePlugin($pluginId, $requestedVersion));
                }

                if (preg_match('#^/admin/plugins/([^/]+)/deactivate$#', $pathname, $m) === 1 && $method === 'POST') {
                    $pluginId = rawurldecode($m[1]);
                    return self::jsonResponse(200, $pluginManager->deactivatePlugin($pluginId));
                }

                if (preg_match('#^/admin/plugins/([^/]+)$#', $pathname, $m) === 1 && $method === 'DELETE') {
                    $pluginId = rawurldecode($m[1]);
                    return self::jsonResponse(200, $pluginManager->uninstallPlugin($pluginId));
                }

                return self::jsonResponse(404, [
                    'error' => true,
                    'code' => 'ROUTE_NOT_FOUND',
                    'message' => "Unknown admin route: {$method} {$pathname}",
                ]);
            }

            if (str_starts_with($pathname, '/p/')) {
                $rest = substr($pathname, 3);
                $slashPos = strpos($rest, '/');
                $rawPluginId = $slashPos === false ? $rest : substr($rest, 0, $slashPos);
                $pluginId = rawurldecode($rawPluginId);
                $subpath = $slashPos === false ? '/' : (substr($rest, $slashPos) ?: '/');

                $parsedBody = null;
                if ($method !== 'GET' && $method !== 'HEAD') {
                    $contentLength = isset($httpReq['contentLength']) ? (int) $httpReq['contentLength'] : null;
                    if ($contentLength !== null && $contentLength > self::MAX_DISPATCH_BODY_BYTES) {
                        throw new PluginHttpError(
                            413,
                            'ARCHIVE_TOO_LARGE',
                            'Payload exceeds ' . self::MAX_DISPATCH_BODY_BYTES . ' byte limit'
                        );
                    }
                    $rawBody = (string) ($httpReq['rawBody'] ?? '');
                    if (strlen($rawBody) > self::MAX_DISPATCH_BODY_BYTES) {
                        throw new PluginHttpError(
                            413,
                            'ARCHIVE_TOO_LARGE',
                            'Payload exceeds ' . self::MAX_DISPATCH_BODY_BYTES . ' byte limit'
                        );
                    }
                    if ($rawBody !== '') {
                        $ct = strtolower($headers['content-type'] ?? '');
                        if (str_contains($ct, 'application/json')) {
                            try {
                                $parsedBody = json_decode($rawBody, true, 512, JSON_THROW_ON_ERROR);
                            } catch (\Throwable) {
                                throw new PluginHttpError(400, 'INVALID_MANIFEST', 'Request body contains invalid JSON');
                            }
                        } else {
                            $parsedBody = $rawBody;
                        }
                    }
                }

                $publicHeaders = $headers;
                unset($publicHeaders['x-servant-mcp-role'], $publicHeaders['x-servant-confirm']);
                $result = $pluginManager->dispatch($pluginId, [
                    'method' => $method,
                    'path' => $subpath,
                    'query' => $query,
                    'headers' => $publicHeaders,
                    'body' => $parsedBody,
                ]);

                $outHeaders = [];
                foreach (($result['headers'] ?? []) as $k => $v) {
                    $lk = strtolower((string) $k);
                    if ($lk === 'content-length' || $lk === 'transfer-encoding' || $lk === 'connection') {
                        continue;
                    }
                    $outHeaders[$lk] = (string) $v;
                }
                $status = (int) ($result['status'] ?? 200);
                $resBody = $result['body'] ?? null;

                if ($resBody === null) {
                    return ['status' => $status, 'headers' => $outHeaders, 'body' => ''];
                }
                if (is_string($resBody)) {
                    if (!isset($outHeaders['content-type'])) {
                        $outHeaders['content-type'] = 'text/plain; charset=utf-8';
                    }
                    return [
                        'status' => $status,
                        'headers' => $outHeaders,
                        'body' => $method === 'HEAD' ? '' : $resBody,
                    ];
                }
                return self::jsonResponse($status, $resBody, $outHeaders, $method === 'HEAD');
            }

            return self::jsonResponse(404, [
                'error' => true,
                'code' => 'ROUTE_NOT_FOUND',
                'message' => 'Not found',
            ]);
        } catch (PluginHttpError $err) {
            return self::jsonResponse($err->status, $err->toEnvelope());
        } catch (\Throwable) {
            return self::jsonResponse(500, [
                'error' => true,
                'code' => 'PLUGIN_LOAD_FAILED',
                'message' => 'Internal server error',
            ]);
        }
    }

    /**
     * @return array<string, mixed>
     */
    public static function collectSapiRequest(): array
    {
        $headers = [];
        if (function_exists('getallheaders')) {
            $all = getallheaders();
            if (is_array($all)) {
                foreach ($all as $k => $v) {
                    $headers[strtolower((string) $k)] = (string) $v;
                }
            }
        }
        foreach ($_SERVER as $key => $val) {
            if (!is_string($key) || !is_scalar($val)) {
                continue;
            }
            if (str_starts_with($key, 'HTTP_')) {
                $name = strtolower(str_replace('_', '-', substr($key, 5)));
                if (!isset($headers[$name])) {
                    $headers[$name] = (string) $val;
                }
            } elseif ($key === 'CONTENT_TYPE' && !isset($headers['content-type'])) {
                $headers['content-type'] = (string) $val;
            } elseif ($key === 'CONTENT_LENGTH' && !isset($headers['content-length'])) {
                $headers['content-length'] = (string) $val;
            } elseif ($key === 'REDIRECT_HTTP_AUTHORIZATION' && !isset($headers['authorization'])) {
                $headers['authorization'] = (string) $val;
            }
        }

        $rawBody = @file_get_contents('php://input');
        $contentLength = isset($headers['content-length']) && ctype_digit($headers['content-length'])
            ? (int) $headers['content-length']
            : null;

        return [
            'method' => strtoupper((string) ($_SERVER['REQUEST_METHOD'] ?? 'GET')),
            'uri' => (string) ($_SERVER['REQUEST_URI'] ?? '/'),
            'headers' => $headers,
            'rawBody' => is_string($rawBody) ? $rawBody : '',
            'uploadedFiles' => $_FILES,
            'contentLength' => $contentLength,
        ];
    }

    /**
     * @param array{status: int, headers: array<string, string>, body: string} $response
     */
    public static function emitSapiResponse(array $response): void
    {
        http_response_code($response['status']);
        foreach ($response['headers'] as $name => $value) {
            $headerName = ucwords(strtolower($name), '-');
            header("{$headerName}: {$value}");
        }
        if ($response['body'] !== '') {
            echo $response['body'];
        }
    }

    /**
     * @return array<string, string>
     */
    private static function parseQueryString(string $rawQuery): array
    {
        $out = [];
        foreach (explode('&', $rawQuery) as $pair) {
            if ($pair === '') {
                continue;
            }
            $eqPos = strpos($pair, '=');
            if ($eqPos === false) {
                $out[urldecode($pair)] = '';
            } else {
                $k = urldecode(substr($pair, 0, $eqPos));
                $v = urldecode(substr($pair, $eqPos + 1));
                $out[$k] = $v;
            }
        }
        return $out;
    }

    /**
     * @param array<string, string> $headers
     * @return array{status: int, headers: array<string, string>, body: string}
     */
    private static function jsonResponse(
        int $status,
        mixed $payload,
        array $headers = [],
        bool $headOnly = false
    ): array {
        $merged = $headers;
        if (!isset($merged['content-type'])) {
            $merged['content-type'] = 'application/json; charset=utf-8';
        }
        $encoded = json_encode($payload, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
        return [
            'status' => $status,
            'headers' => $merged,
            'body' => $headOnly ? '' : $encoded,
        ];
    }
}

