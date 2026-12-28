<?php

declare(strict_types=1);

require_once __DIR__ . '/plugin_manager.php';
require_once __DIR__ . '/mcp_server.php';

$pluginManager = new PluginManager();
$pluginManager->init();
$mcpServer = new McpServer($pluginManager, 'php-8.6-fpm-nginx', 'production');

$httpReq = ServantRouter::collectSapiRequest();
$pathname = parse_url((string) ($httpReq['uri'] ?? '/'), PHP_URL_PATH);
$response = $pathname === '/mcp'
    ? $mcpServer->handle($httpReq)
    : ServantRouter::handle($pluginManager, 'php-8.6-fpm-nginx', $httpReq);

ServantRouter::emitSapiResponse($response);
$pluginManager->shutdown();
