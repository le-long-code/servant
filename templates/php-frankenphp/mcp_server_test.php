<?php

declare(strict_types=1);

require_once __DIR__ . '/plugin_manager.php';
require_once __DIR__ . '/mcp_server.php';

function assertSameValue(mixed $expected, mixed $actual, string $label): void
{
    if ($expected !== $actual) {
        fwrite(
            STDERR,
            sprintf(
                "FAIL: %s (expected %s, got %s)\n",
                $label,
                var_export($expected, true),
                var_export($actual, true)
            )
        );
        exit(1);
    }
}

$tmpDir = sys_get_temp_dir() . '/servant-mcp-test-' . uniqid('', true);
mkdir($tmpDir . '/plugins', 0755, true);
putenv('SERVANT_DATA_DIR=' . $tmpDir);

$pluginManager = new PluginManager();
$pluginManager->init();

try {
    $unconfigured = new McpServer(
        $pluginManager,
        'php-8.6-frankenphp',
        'production',
        static fn (): ?string => null,
        static fn (): ?string => 'https://studio.example'
    );
    $res = $unconfigured->handle([
        'method' => 'POST',
        'uri' => '/mcp',
        'headers' => ['content-type' => 'application/json'],
        'rawBody' => json_encode(['jsonrpc' => '2.0', 'id' => 1, 'method' => 'ping']),
    ]);
    assertSameValue(503, $res['status'], 'unset MCP_TOKEN returns 503');
    $body = json_decode($res['body'], true);
    assertSameValue('MCP_TOKEN_UNCONFIGURED', $body['error']['data']['code'] ?? null, '503 error code');

    $token = 'test-mcp-secret';
    $server = new McpServer(
        $pluginManager,
        'php-8.6-frankenphp',
        'production',
        static fn (): ?string => $token,
        static fn (): ?string => 'https://studio.example'
    );

    $res = $server->handle(['method' => 'GET', 'uri' => '/mcp', 'headers' => [], 'rawBody' => '']);
    assertSameValue(405, $res['status'], 'GET /mcp returns 405');
    assertSameValue('POST', $res['headers']['allow'] ?? null, 'Allow: POST header');

    $res = $server->handle([
        'method' => 'POST',
        'uri' => '/mcp',
        'headers' => ['authorization' => 'Bearer wrong-token'],
        'rawBody' => json_encode(['jsonrpc' => '2.0', 'id' => 1, 'method' => 'ping']),
    ]);
    assertSameValue(401, $res['status'], 'wrong token returns 401');

    $res = $server->handle([
        'method' => 'POST',
        'uri' => '/mcp',
        'headers' => [
            'authorization' => 'Bearer ' . $token,
            'origin' => 'https://evil.example',
        ],
        'rawBody' => json_encode(['jsonrpc' => '2.0', 'id' => 1, 'method' => 'ping']),
    ]);
    assertSameValue(403, $res['status'], 'disallowed Origin returns 403');

    $res = $server->handle([
        'method' => 'POST',
        'uri' => '/mcp',
        'headers' => [
            'authorization' => 'Bearer ' . $token,
            'origin' => 'https://studio.example',
        ],
        'rawBody' => json_encode([
            'jsonrpc' => '2.0',
            'id' => 1,
            'method' => 'initialize',
            'params' => ['protocolVersion' => McpServer::PROTOCOL_REVISION],
        ]),
    ]);
    assertSameValue(200, $res['status'], 'initialize returns 200');
    assertSameValue(McpServer::PROTOCOL_REVISION, $res['headers']['mcp-protocol-version'] ?? null, 'protocol header');

    $res = $server->handle([
        'method' => 'POST',
        'uri' => '/mcp',
        'headers' => ['authorization' => 'Bearer ' . $token],
        'rawBody' => json_encode(['jsonrpc' => '2.0', 'method' => 'notifications/initialized']),
    ]);
    assertSameValue(202, $res['status'], 'notification returns 202');
    assertSameValue('', $res['body'], 'notification empty body');

    $res = $server->handle([
        'method' => 'POST',
        'uri' => '/mcp',
        'headers' => ['authorization' => 'Bearer ' . $token],
        'rawBody' => json_encode(['jsonrpc' => '2.0', 'id' => 2, 'method' => 'tools/list']),
    ]);
    assertSameValue(200, $res['status'], 'tools/list returns 200');
    $body = json_decode($res['body'], true);
    $names = array_column($body['result']['tools'] ?? [], 'name');
    foreach ([
        'servant_whoami',
        'servant_server_info',
        'servant_health_check',
        'servant_list_plugins',
        'servant_invoke_plugin',
        'servant_plugin_validate',
        'servant_tail_logs',
    ] as $expectedTool) {
        assertSameValue(true, in_array($expectedTool, $names, true), 'contains tool ' . $expectedTool);
    }
    foreach ($body['result']['tools'] ?? [] as $tool) {
        assertSameValue(true, isset($tool['annotations']['readOnlyHint']), 'tool has annotations');
    }

    $res = $server->handle([
        'method' => 'POST',
        'uri' => '/mcp',
        'headers' => ['authorization' => 'Bearer ' . $token],
        'rawBody' => json_encode(['jsonrpc' => '2.0', 'id' => 3, 'method' => 'admin/plugins/upload']),
    ]);
    $body = json_decode($res['body'], true);
    assertSameValue(-32601, $body['error']['code'] ?? null, 'admin mutation denied with -32601');

    echo "PASS: php-frankenphp mcp_server_test.php\n";
} finally {
    $pluginManager->shutdown();
    $it = new RecursiveIteratorIterator(
        new RecursiveDirectoryIterator($tmpDir, FilesystemIterator::SKIP_DOTS),
        RecursiveIteratorIterator::CHILD_FIRST
    );
    foreach ($it as $file) {
        $file->isDir() ? rmdir($file->getPathname()) : unlink($file->getPathname());
    }
    rmdir($tmpDir);
}
