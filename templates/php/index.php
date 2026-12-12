<?php
header('Content-Type: application/json');
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
echo json_encode(
  $path === '/health'
    ? ['status' => 'healthy', 'runtime' => 'php-8.6']
    : ['service' => 'servant', 'runtime' => 'php-8.6', 'status' => 'ok', 'timestamp' => gmdate('c')]
);
