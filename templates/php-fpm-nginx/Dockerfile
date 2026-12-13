FROM php:8.6-fpm-alpine

WORKDIR /app
RUN docker-php-ext-install opcache
COPY index.php /app/index.php
RUN mkdir -p /app/data/plugins && chown -R www-data:www-data /app/data

EXPOSE 9000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD php-fpm -t >/dev/null || exit 1

CMD ["php-fpm", "-F"]
