FROM php:8.6-fpm-alpine

WORKDIR /app
RUN apk add --no-cache libzip libpq \
  && apk add --no-cache --virtual .build-deps libzip-dev libpq-dev \
  && docker-php-ext-install zip pdo_pgsql \
  && apk del .build-deps \
  && printf "upload_max_filesize=8M\npost_max_size=10M\n" > /usr/local/etc/php/conf.d/servant.ini \
  && printf "[www]\nclear_env = no\n" > /usr/local/etc/php-fpm.d/zz-servant.conf
COPY index.php plugin_manager.php mcp_server.php /app/
RUN mkdir -p /app/data/plugins && chown -R www-data:www-data /app/data

EXPOSE 9000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD php-fpm -t >/dev/null || exit 1

CMD ["php-fpm", "-F"]
