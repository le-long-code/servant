FROM dunglas/frankenphp:1-php8.6-alpine

WORKDIR /app
RUN install-php-extensions opcache
COPY Caddyfile /etc/caddy/Caddyfile
COPY index.php /app/index.php

ENV PORT=3000
ENV FRANKENPHP_CONFIG="worker /app/index.php"
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1

CMD ["frankenphp", "run", "--config", "/etc/caddy/Caddyfile"]
