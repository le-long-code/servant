FROM dunglas/frankenphp:1-php8.6-alpine

WORKDIR /app
RUN install-php-extensions opcache
COPY Caddyfile /etc/caddy/Caddyfile
COPY index.php /app/index.php

ENV PORT=3000
ENV FRANKENPHP_CONFIG="worker /app/index.php"
ENV XDG_DATA_HOME=/tmp/caddy-data
ENV XDG_CONFIG_HOME=/tmp/caddy-config
EXPOSE 3000

RUN adduser -D -H servant \
  && mkdir -p /app/data/plugins /tmp/caddy-data /tmp/caddy-config \
  && chown -R servant:servant /app/data /tmp/caddy-data /tmp/caddy-config
USER servant

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1

CMD ["frankenphp", "run", "--config", "/etc/caddy/Caddyfile"]
