# pg-manager-php (SERVANT PHP 8.6 Plugin)

Zero-dependency PostgreSQL full-CRUD and benchmark plugin implementing all **31 canonical routes** using native `PDO` (`pdo_pgsql`) with `PDO::ATTR_EMULATE_PREPARES => false` and `SET LOCAL statement_timeout = 2000`.

Designed for **FrankenPHP worker mode** safety: `index.php` returns a factory anonymous closure with zero mutable global state.

## Package & Upload
```bash
# Recompute manifest checksum if index.php changes
sha256sum index.php

# Package into an uploadable SERVANT plugin archive
zip -j pg-manager-php-1.0.0.zip manifest.json index.php pg_core.php
```

## Run Unit Tests (requires PHP 8.6 CLI or Docker)
```bash
php pg_core_test.php
```

All 3 PHP Dockerfiles (`templates/php/Dockerfile`, `templates/php-frankenphp/Dockerfile`, `templates/php-fpm-nginx/Dockerfile`) now install `pdo_pgsql`.
