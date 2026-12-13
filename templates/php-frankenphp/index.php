<?php

declare(strict_types=1);

require_once __DIR__ . '/plugin_manager.php';

ignore_user_abort(true);

$pluginManager = new PluginManager();
$pluginManager->init();

$handler = static function () use ($pluginManager): void {
    $response = ServantRouter::handle(
        $pluginManager,
        'php-8.6-frankenphp',
        ServantRouter::collectSapiRequest()
    );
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
