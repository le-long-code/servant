<?php
ignore_user_abort(true);

$handler = static function (): void {
    header('Content-Type: application/json');
    $path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
    echo json_encode(
        $path === '/health'
            ? ['status' => 'healthy', 'runtime' => 'php-8.6-frankenphp']
            : ['service' => 'servant', 'runtime' => 'php-8.6-frankenphp', 'status' => 'ok', 'timestamp' => gmdate('c')]
    );
};

if (function_exists('frankenphp_handle_request')) {
    while (frankenphp_handle_request($handler)) {
        gc_collect_cycles();
    }
} else {
    $handler();
}
