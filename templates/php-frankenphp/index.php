<?php

declare(strict_types=1);

require_once __DIR__ . '/plugin_manager.php';
require_once __DIR__ . '/mcp_server.php';

ignore_user_abort(true);

$pluginManager = new PluginManager();
$pluginManager->init();
$mcpServer = new McpServer($pluginManager, 'php-8.6-frankenphp', 'production');

$handler = static function () use ($pluginManager, $mcpServer): void {
    $httpReq = ServantRouter::collectSapiRequest();
    $pathname = parse_url((string) ($httpReq['uri'] ?? '/'), PHP_URL_PATH);
    $response = $pathname === '/mcp'
        ? $mcpServer->handle($httpReq)
        : ServantRouter::handle($pluginManager, 'php-8.6-frankenphp', $httpReq);
    ServantRouter::emitSapiResponse($response);
};

if (function_exists('frankenphp_handle_request')) {
    while (frankenphp_handle_request($handler)) {
        gc_collect_cycles();
        if ($pluginManager->shouldReloadWorker()) {
            break;
        }
    }
    $pluginManager->shutdown();
} else {
    $handler();
    $pluginManager->shutdown();
}
