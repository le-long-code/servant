<?php

declare(strict_types=1);

require_once __DIR__ . '/plugin_manager.php';

$pluginManager = new PluginManager();
$pluginManager->init();

$response = ServantRouter::handle(
    $pluginManager,
    'php-8.6-fpm-nginx',
    ServantRouter::collectSapiRequest()
);
ServantRouter::emitSapiResponse($response);
$pluginManager->shutdown();
