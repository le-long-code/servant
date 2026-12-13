<?php

declare(strict_types=1);

require_once __DIR__ . '/plugin_manager.php';

const TEST_ADMIN_SECRET = 'test-admin-secret-token';

function assertSameValue(mixed $expected, mixed $actual, string $label): void
{
    if ($expected !== $actual) {
        $expJson = json_encode($expected, JSON_UNESCAPED_SLASHES);
        $actJson = json_encode($actual, JSON_UNESCAPED_SLASHES);
        throw new \RuntimeException("Assertion failed [{$label}]: expected {$expJson}, got {$actJson}");
    }
}

function assertTrue(bool $cond, string $label): void
{
    if (!$cond) {
        throw new \RuntimeException("Assertion failed [{$label}]: expected true");
    }
}

function createTempDataDir(string $prefix): string
{
    $dir = sys_get_temp_dir() . DIRECTORY_SEPARATOR . $prefix . '-' . bin2hex(random_bytes(6));
    if (!mkdir($dir, 0o755, true)) {
        throw new \RuntimeException("Failed to create temp dir: {$dir}");
    }
    return $dir;
}

function cleanupTempDir(string $dir): void
{
    if (!is_dir($dir)) {
        return;
    }
    $it = new \RecursiveIteratorIterator(
        new \RecursiveDirectoryIterator($dir, \FilesystemIterator::SKIP_DOTS),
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
    @rmdir($dir);
}

/**
 * @param list<array{method: string, path: string}> $routes
 * @param list<string> $permissions
 */
function buildCustomPhpPluginZip(
    string $pluginId,
    string $version,
    string $code,
    array $routes,
    string $runtime = PluginManager::HOST_RUNTIME,
    string $entry = 'index.php',
    array $permissions = [],
    bool $includeEntry = true,
    ?string $checksumOverride = null
): string {
    $checksum = $checksumOverride ?? hash('sha256', $code);
    $manifest = [
        'id' => $pluginId,
        'name' => "Plugin {$pluginId}",
        'version' => $version,
        'runtime' => $runtime,
        'entry' => $entry,
        'routes' => $routes,
        'permissions' => $permissions,
        'limits' => ['maxMemoryMb' => 32, 'timeoutMs' => 3000],
        'checksumSha256' => $checksum,
    ];

    $tmp = tempnam(sys_get_temp_dir(), 'servant-test-zip-');
    if ($tmp === false) {
        throw new \RuntimeException('Failed to create temp zip path');
    }
    @unlink($tmp);

    $zip = new \ZipArchive();
    if ($zip->open($tmp, \ZipArchive::CREATE | \ZipArchive::OVERWRITE) !== true) {
        throw new \RuntimeException('Failed to create test ZIP');
    }
    $zip->addFromString('manifest.json', json_encode($manifest, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR));
    if ($includeEntry) {
        $zip->addFromString($entry, $code);
    }
    $zip->close();

    $bytes = file_get_contents($tmp);
    @unlink($tmp);
    if (!is_string($bytes)) {
        throw new \RuntimeException('Failed to read generated ZIP');
    }
    return $bytes;
}

/**
 * @return array{0: string, 1: string}
 */
function encodeMultipartZip(string $zipBytes, string $filename = 'plugin.zip'): array
{
    $boundary = '----ServantPhpTestBoundary7f9c2a';
    $body = "--{$boundary}\r\n"
        . "Content-Disposition: form-data; name=\"file\"; filename=\"{$filename}\"\r\n"
        . "Content-Type: application/zip\r\n\r\n"
        . $zipBytes
        . "\r\n--{$boundary}--\r\n";
    return ["multipart/form-data; boundary={$boundary}", $body];
}

function detectServerRuntime(): string
{
    return match (basename(__DIR__)) {
        'php-frankenphp' => 'php-8.6-frankenphp',
        'php-fpm-nginx' => 'php-8.6-fpm-nginx',
        default => 'php-8.6',
    };
}

$fixturesDir = dirname(__DIR__, 2) . '/docs/plugin-contract/fixtures/zips';
$serverRuntime = detectServerRuntime();

// Test 1: Health and root endpoints
{
    $dataDir = createTempDataDir('servant-php-health');
    try {
        $pm = new PluginManager($dataDir, static fn(): string => TEST_ADMIN_SECRET);
        $pm->init();

        $health = ServantRouter::handle($pm, $serverRuntime, ['method' => 'GET', 'uri' => '/health']);
        assertSameValue(200, $health['status'], 'health status');
        assertSameValue(['status' => 'healthy', 'runtime' => $serverRuntime], json_decode($health['body'], true), 'health body');

        $root = ServantRouter::handle($pm, $serverRuntime, ['method' => 'GET', 'uri' => '/']);
        assertSameValue(200, $root['status'], 'root status');
        $rootJson = json_decode($root['body'], true);
        assertSameValue('servant', $rootJson['service'], 'root service');
        assertSameValue($serverRuntime, $rootJson['runtime'], 'root runtime');
    } finally {
        cleanupTempDir($dataDir);
    }
}

// Test 2: Fail-closed Bearer auth
{
    $dataDir = createTempDataDir('servant-php-auth');
    try {
        $unconfiguredPm = new PluginManager($dataDir, static fn(): string => '');
        $unconfiguredPm->init();

        $res503 = ServantRouter::handle($unconfiguredPm, $serverRuntime, [
            'method' => 'GET',
            'uri' => '/admin/plugins',
            'headers' => ['authorization' => 'Bearer anything'],
        ]);
        assertSameValue(503, $res503['status'], '503 unconfigured status');
        assertSameValue('ADMIN_TOKEN_UNCONFIGURED', json_decode($res503['body'], true)['code'], '503 code');

        $pm = new PluginManager($dataDir, static fn(): string => TEST_ADMIN_SECRET);
        $pm->init();

        $res401Missing = ServantRouter::handle($pm, $serverRuntime, ['method' => 'GET', 'uri' => '/admin/plugins']);
        assertSameValue(401, $res401Missing['status'], '401 missing header');
        assertSameValue('UNAUTHORIZED', json_decode($res401Missing['body'], true)['code'], '401 missing code');

        $res401Wrong = ServantRouter::handle($pm, $serverRuntime, [
            'method' => 'POST',
            'uri' => '/admin/plugins/audit-webhook/activate',
            'headers' => ['authorization' => 'Bearer wrong-token'],
        ]);
        assertSameValue(401, $res401Wrong['status'], '401 wrong token');

        $res200 = ServantRouter::handle($pm, $serverRuntime, [
            'method' => 'GET',
            'uri' => '/admin/plugins',
            'headers' => ['authorization' => 'Bearer ' . TEST_ADMIN_SECRET],
        ]);
        assertSameValue(200, $res200['status'], '200 valid bearer');
        assertSameValue(['revision' => 0, 'plugins' => []], json_decode($res200['body'], true), '200 empty list');
    } finally {
        cleanupTempDir($dataDir);
    }
}

// Test 3: Malicious Zip Slip, Symlink, Zip Bomb, and Invalid Manifest fixtures
{
    $dataDir = createTempDataDir('servant-php-security');
    try {
        $pm = new PluginManager($dataDir, static fn(): string => TEST_ADMIN_SECRET);
        $pm->init();

        $cases = [
            ['malicious-zip-slip-dotdot.zip', 400, 'ZIP_SLIP_DETECTED'],
            ['malicious-zip-slip-abs.zip', 400, 'ZIP_SLIP_DETECTED'],
            ['malicious-zip-slip-win-drive.zip', 400, 'ZIP_SLIP_DETECTED'],
            ['malicious-zip-symlink.zip', 400, 'SYMLINK_REJECTED'],
            ['malicious-zip-bomb-uncompressed.zip', 413, 'ZIP_BOMB_DETECTED'],
            ['malicious-zip-bomb-entries.zip', 413, 'ARCHIVE_TOO_LARGE'],
            ['invalid-runtime-mismatch.zip', 422, 'RUNTIME_MISMATCH'],
        ];

        foreach ($cases as [$filename, $expectedStatus, $expectedCode]) {
            $zipBytes = file_get_contents($fixturesDir . '/' . $filename);
            assertTrue(is_string($zipBytes), "read fixture {$filename}");
            $res = ServantRouter::handle($pm, $serverRuntime, [
                'method' => 'POST',
                'uri' => '/admin/plugins/upload',
                'headers' => [
                    'authorization' => 'Bearer ' . TEST_ADMIN_SECRET,
                    'content-type' => 'application/zip',
                ],
                'rawBody' => $zipBytes,
            ]);
            assertSameValue($expectedStatus, $res['status'], "status for {$filename}");
            $body = json_decode($res['body'], true);
            assertSameValue(true, $body['error'], "error=true for {$filename}");
            assertSameValue($expectedCode, $body['code'], "code for {$filename}");
        }

        // PHP-targeted missing entry -> 422 MISSING_ENTRY
        $missingEntryZip = buildCustomPhpPluginZip(
            'audit-webhook',
            '1.0.0',
            '<?php return static fn(array $r): array => ["status" => 200];',
            [['method' => 'GET', 'path' => '/status']],
            PluginManager::HOST_RUNTIME,
            'missing.php',
            [],
            false
        );
        $resMissing = ServantRouter::handle($pm, $serverRuntime, [
            'method' => 'POST',
            'uri' => '/admin/plugins/upload',
            'headers' => ['authorization' => 'Bearer ' . TEST_ADMIN_SECRET, 'content-type' => 'application/zip'],
            'rawBody' => $missingEntryZip,
        ]);
        assertSameValue(422, $resMissing['status'], 'missing entry status');
        assertSameValue('MISSING_ENTRY', json_decode($resMissing['body'], true)['code'], 'missing entry code');

        // PHP-targeted checksum mismatch -> 422 CHECKSUM_MISMATCH
        $badChecksumZip = buildCustomPhpPluginZip(
            'audit-webhook',
            '1.0.0',
            '<?php return static fn(array $r): array => ["status" => 200];',
            [['method' => 'GET', 'path' => '/status']],
            PluginManager::HOST_RUNTIME,
            'index.php',
            [],
            true,
            str_repeat('0', 64)
        );
        $resChecksum = ServantRouter::handle($pm, $serverRuntime, [
            'method' => 'POST',
            'uri' => '/admin/plugins/upload',
            'headers' => ['authorization' => 'Bearer ' . TEST_ADMIN_SECRET, 'content-type' => 'application/zip'],
            'rawBody' => $badChecksumZip,
        ]);
        assertSameValue(422, $resChecksum['status'], 'checksum mismatch status');
        assertSameValue('CHECKSUM_MISMATCH', json_decode($resChecksum['body'], true)['code'], 'checksum mismatch code');

        // Oversized > 5 MiB payload -> 413 ARCHIVE_TOO_LARGE
        $oversized = str_repeat('A', PluginManager::MAX_PLUGIN_ZIP_BYTES + 1024);
        $resLarge = ServantRouter::handle($pm, $serverRuntime, [
            'method' => 'POST',
            'uri' => '/admin/plugins/upload',
            'headers' => ['authorization' => 'Bearer ' . TEST_ADMIN_SECRET, 'content-type' => 'application/zip'],
            'rawBody' => $oversized,
        ]);
        assertSameValue(413, $resLarge['status'], 'oversized status');
        assertSameValue('ARCHIVE_TOO_LARGE', json_decode($resLarge['body'], true)['code'], 'oversized code');

        // Corrupt archive -> 400 INVALID_ARCHIVE
        $resCorrupt = ServantRouter::handle($pm, $serverRuntime, [
            'method' => 'POST',
            'uri' => '/admin/plugins/upload',
            'headers' => ['authorization' => 'Bearer ' . TEST_ADMIN_SECRET, 'content-type' => 'application/zip'],
            'rawBody' => 'not-a-zip-archive',
        ]);
        assertSameValue(400, $resCorrupt['status'], 'corrupt archive status');
        assertSameValue('INVALID_ARCHIVE', json_decode($resCorrupt['body'], true)['code'], 'corrupt archive code');
        assertTrue(!is_dir($dataDir . '/plugins/audit-webhook'), 'no partial directory left on disk');
    } finally {
        cleanupTempDir($dataDir);
    }
}

// Test 4: Full plugin lifecycle with valid-php-audit-webhook-1.0.0.zip
{
    $dataDir = createTempDataDir('servant-php-lifecycle');
    try {
        $pm = new PluginManager($dataDir, static fn(): string => TEST_ADMIN_SECRET);
        $pm->init();

        $validZip = file_get_contents($fixturesDir . '/valid-php-audit-webhook-1.0.0.zip');
        assertTrue(is_string($validZip), 'read valid PHP zip fixture');

        // 1. Upload -> 201 inactive
        $upRes = ServantRouter::handle($pm, $serverRuntime, [
            'method' => 'POST',
            'uri' => '/admin/plugins/upload',
            'headers' => ['authorization' => 'Bearer ' . TEST_ADMIN_SECRET, 'content-type' => 'application/zip'],
            'rawBody' => $validZip,
        ]);
        assertSameValue(201, $upRes['status'], 'upload status');
        $upJson = json_decode($upRes['body'], true);
        assertSameValue('audit-webhook', $upJson['plugin']['id'], 'upload id');
        assertSameValue('inactive', $upJson['plugin']['status'], 'upload inactive');
        assertSameValue(['1.0.0'], $upJson['plugin']['installedVersions'], 'upload versions');

        // 2. Duplicate upload -> 409
        $dupRes = ServantRouter::handle($pm, $serverRuntime, [
            'method' => 'POST',
            'uri' => '/admin/plugins/upload',
            'headers' => ['authorization' => 'Bearer ' . TEST_ADMIN_SECRET, 'content-type' => 'application/zip'],
            'rawBody' => $validZip,
        ]);
        assertSameValue(409, $dupRes['status'], 'duplicate status');
        assertSameValue('DUPLICATE_PLUGIN_VERSION', json_decode($dupRes['body'], true)['code'], 'duplicate code');

        // 3. Dispatch before activation -> 404 PLUGIN_INACTIVE
        $inactRes = ServantRouter::handle($pm, $serverRuntime, ['method' => 'GET', 'uri' => '/p/audit-webhook/status']);
        assertSameValue(404, $inactRes['status'], 'inactive dispatch status');
        assertSameValue('PLUGIN_INACTIVE', json_decode($inactRes['body'], true)['code'], 'inactive dispatch code');

        // 4. Activate -> 200 active
        $actRes = ServantRouter::handle($pm, $serverRuntime, [
            'method' => 'POST',
            'uri' => '/admin/plugins/audit-webhook/activate',
            'headers' => ['authorization' => 'Bearer ' . TEST_ADMIN_SECRET, 'content-type' => 'application/json'],
            'rawBody' => json_encode(['version' => '1.0.0']),
        ]);
        assertSameValue(200, $actRes['status'], 'activate status');
        $actJson = json_decode($actRes['body'], true);
        assertSameValue('active', $actJson['plugin']['status'], 'activate plugin status');
        assertSameValue('1.0.0', $actJson['plugin']['version'], 'activate version');
        assertSameValue(1, $pm->getLoadedPluginCount(), 'loaded count after activate');

        // 5. GET /p/audit-webhook/status
        $statusRes = ServantRouter::handle($pm, $serverRuntime, [
            'method' => 'GET',
            'uri' => '/p/audit-webhook/status',
            'headers' => ['authorization' => 'Bearer ' . TEST_ADMIN_SECRET],
        ]);
        assertSameValue(200, $statusRes['status'], 'dispatch GET status');
        assertSameValue(['plugin' => 'audit-webhook', 'ok' => true], json_decode($statusRes['body'], true), 'dispatch GET body');

        // 6. POST /p/audit-webhook/ingest
        $ingestRes = ServantRouter::handle($pm, $serverRuntime, [
            'method' => 'POST',
            'uri' => '/p/audit-webhook/ingest',
            'headers' => ['content-type' => 'application/json'],
            'rawBody' => json_encode(['event' => 'deploy.succeeded']),
        ]);
        assertSameValue(200, $ingestRes['status'], 'dispatch POST status');
        assertSameValue(['accepted' => true, 'event' => 'deploy.succeeded'], json_decode($ingestRes['body'], true), 'dispatch POST body');

        // 7. Undeclared route -> 404 ROUTE_NOT_FOUND
        $unkRes = ServantRouter::handle($pm, $serverRuntime, ['method' => 'GET', 'uri' => '/p/audit-webhook/unknown']);
        assertSameValue(404, $unkRes['status'], 'undeclared route status');
        assertSameValue('ROUTE_NOT_FOUND', json_decode($unkRes['body'], true)['code'], 'undeclared route code');

        // 8. Deactivate (+ idempotent repeat)
        $deactRes = ServantRouter::handle($pm, $serverRuntime, [
            'method' => 'POST',
            'uri' => '/admin/plugins/audit-webhook/deactivate',
            'headers' => ['authorization' => 'Bearer ' . TEST_ADMIN_SECRET],
        ]);
        assertSameValue(200, $deactRes['status'], 'deactivate status');
        assertSameValue('inactive', json_decode($deactRes['body'], true)['plugin']['status'], 'deactivate plugin status');
        assertSameValue(0, $pm->getLoadedPluginCount(), 'loaded count after deactivate');

        $deactRepeat = ServantRouter::handle($pm, $serverRuntime, [
            'method' => 'POST',
            'uri' => '/admin/plugins/audit-webhook/deactivate',
            'headers' => ['authorization' => 'Bearer ' . TEST_ADMIN_SECRET],
        ]);
        assertSameValue(200, $deactRepeat['status'], 'idempotent deactivate');

        $afterDeact = ServantRouter::handle($pm, $serverRuntime, ['method' => 'GET', 'uri' => '/p/audit-webhook/status']);
        assertSameValue(404, $afterDeact['status'], 'dispatch after deactivate');
        assertSameValue('PLUGIN_INACTIVE', json_decode($afterDeact['body'], true)['code'], 'dispatch after deactivate code');

        // 9. Delete -> 200 + files removed
        $delRes = ServantRouter::handle($pm, $serverRuntime, [
            'method' => 'DELETE',
            'uri' => '/admin/plugins/audit-webhook',
            'headers' => ['authorization' => 'Bearer ' . TEST_ADMIN_SECRET],
        ]);
        assertSameValue(200, $delRes['status'], 'delete status');
        assertSameValue(true, json_decode($delRes['body'], true)['deleted'], 'deleted flag');
        assertTrue(!is_dir($dataDir . '/plugins/audit-webhook'), 'plugin directory removed');

        $afterDel = ServantRouter::handle($pm, $serverRuntime, ['method' => 'GET', 'uri' => '/p/audit-webhook/status']);
        assertSameValue(404, $afterDel['status'], 'dispatch after delete');
        assertSameValue('PLUGIN_NOT_FOUND', json_decode($afterDel['body'], true)['code'], 'dispatch after delete code');
    } finally {
        cleanupTempDir($dataDir);
    }
}

// Test 5: Multipart upload, header/env isolation, upgrade without class redeclaration, boot hydration & FrankenPHP worker reload
{
    $dataDir = createTempDataDir('servant-php-upgrade-reload');
    putenv('WEBHOOK_SECRET=whsec_php_test_123');
    try {
        $v1Code = <<<'PHP'
<?php
$state = ['registered' => false];
return [
    'register' => static function (array $ctx) use (&$state): void {
        $state['registered'] = true;
    },
    'handle' => static function (array $req, array $ctx) use (&$state): array {
        return [
            'status' => 200,
            'body' => [
                'ver' => '1.0.0',
                'registered' => $state['registered'],
                'hasAuthHeader' => isset($req['headers']['authorization']),
                'webhookSecret' => $ctx['env']['WEBHOOK_SECRET'] ?? null,
                'adminTokenInEnv' => $ctx['env']['ADMIN_TOKEN'] ?? null,
                'storageExists' => is_string($ctx['storageDir']) && is_dir($ctx['storageDir']),
            ],
        ];
    },
    'teardown' => static function () use (&$state): void {
        $state['registered'] = false;
    },
];
PHP;

        $v2Code = <<<'PHP'
<?php
return static function (array $req): array {
    return ['status' => 200, 'body' => ['ver' => '2.0.0', 'via' => 'closure']];
};
PHP;

        $v1Zip = buildCustomPhpPluginZip(
            'echo-probe',
            '1.0.0',
            $v1Code,
            [['method' => 'GET', 'path' => '/info']],
            PluginManager::HOST_RUNTIME,
            'index.php',
            ['env:read:WEBHOOK_SECRET', 'storage:plugin-rw']
        );
        $v2Zip = buildCustomPhpPluginZip(
            'echo-probe',
            '2.0.0',
            $v2Code,
            [['method' => 'GET', 'path' => '/info']]
        );

        $pm1 = new PluginManager($dataDir, static fn(): string => TEST_ADMIN_SECRET);
        $pm1->init();
        assertSameValue(0, $pm1->getBootRevision(), 'initial boot revision');
        assertSameValue(false, $pm1->shouldReloadWorker(), 'no reload before mutation');

        [$ct, $multipartBody] = encodeMultipartZip($v1Zip, 'echo-probe-1.0.0.zip');
        $up1 = ServantRouter::handle($pm1, $serverRuntime, [
            'method' => 'POST',
            'uri' => '/admin/plugins/upload',
            'headers' => ['authorization' => 'Bearer ' . TEST_ADMIN_SECRET, 'content-type' => $ct],
            'rawBody' => $multipartBody,
        ]);
        assertSameValue(201, $up1['status'], 'multipart upload v1');
        assertSameValue(true, $pm1->shouldReloadWorker(), 'FrankenPHP worker reload triggered on registry bump');

        $act1 = ServantRouter::handle($pm1, $serverRuntime, [
            'method' => 'POST',
            'uri' => '/admin/plugins/echo-probe/activate',
            'headers' => ['authorization' => 'Bearer ' . TEST_ADMIN_SECRET],
        ]);
        assertSameValue(200, $act1['status'], 'activate v1');

        $info1 = ServantRouter::handle($pm1, $serverRuntime, [
            'method' => 'GET',
            'uri' => '/p/echo-probe/info',
            'headers' => [
                'authorization' => 'Bearer ' . TEST_ADMIN_SECRET,
                'cookie' => 'session=secret',
                'x-admin-token' => TEST_ADMIN_SECRET,
            ],
        ]);
        assertSameValue(200, $info1['status'], 'dispatch v1');
        assertSameValue([
            'ver' => '1.0.0',
            'registered' => true,
            'hasAuthHeader' => false,
            'webhookSecret' => 'whsec_php_test_123',
            'adminTokenInEnv' => null,
            'storageExists' => true,
        ], json_decode($info1['body'], true), 'v1 isolation response');

        // Simulate sibling worker booted at revision 2 (boot hydration)
        $siblingBefore = new PluginManager($dataDir, static fn(): string => TEST_ADMIN_SECRET);
        $siblingBefore->init();
        assertSameValue(2, $siblingBefore->getBootRevision(), 'sibling booted at rev 2');
        assertSameValue(1, $siblingBefore->getLoadedPluginCount(), 'boot hydration loaded 1 plugin');

        // Upgrade to v2.0.0 on pm1 (different worker) -> siblingBefore must see v2 and trigger worker reload
        $up2 = ServantRouter::handle($pm1, $serverRuntime, [
            'method' => 'POST',
            'uri' => '/admin/plugins/upload',
            'headers' => ['authorization' => 'Bearer ' . TEST_ADMIN_SECRET, 'content-type' => 'application/zip'],
            'rawBody' => $v2Zip,
        ]);
        assertSameValue(201, $up2['status'], 'upload v2');

        $act2 = ServantRouter::handle($pm1, $serverRuntime, [
            'method' => 'POST',
            'uri' => '/admin/plugins/echo-probe/activate',
            'headers' => ['authorization' => 'Bearer ' . TEST_ADMIN_SECRET, 'content-type' => 'application/json'],
            'rawBody' => json_encode(['version' => '2.0.0']),
        ]);
        assertSameValue(200, $act2['status'], 'activate v2');

        $info2 = ServantRouter::handle($siblingBefore, $serverRuntime, [
            'method' => 'GET',
            'uri' => '/p/echo-probe/info',
        ]);
        assertSameValue(200, $info2['status'], 'sibling dispatch v2');
        assertSameValue(['ver' => '2.0.0', 'via' => 'closure'], json_decode($info2['body'], true), 'v2 closure response');
        assertSameValue(true, $siblingBefore->shouldReloadWorker(), 'sibling detects revision bump for graceful reload');

        $pm1->shutdown();
        $siblingBefore->shutdown();
    } finally {
        putenv('WEBHOOK_SECRET');
        cleanupTempDir($dataDir);
    }
}

echo "All PHP 8.6 plugin framework tests passed for runtime {$serverRuntime}.\n";
