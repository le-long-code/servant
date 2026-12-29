FROM php:8.6-cli-alpine

WORKDIR /app
RUN apk add --no-cache libzip libpq \
  && apk add --no-cache --virtual .build-deps libzip-dev libpq-dev \
  && docker-php-ext-install zip pdo_pgsql \
  && apk del .build-deps \
  && printf "upload_max_filesize=8M\npost_max_size=10M\n" > /usr/local/etc/php/conf.d/servant.ini
COPY index.php plugin_manager.php mcp_server.php ./

ENV PORT=3000
EXPOSE 3000

RUN adduser -D -H servant \
  && mkdir -p /app/data/plugins \
  && chown -R servant:servant /app/data
USER servant

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1

CMD ["sh", "-c", "php -S 0.0.0.0:${PORT:-3000} /app/index.php"]
