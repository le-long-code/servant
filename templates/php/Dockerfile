FROM php:8.6-cli-alpine

WORKDIR /app
COPY index.php ./

ENV PORT=3000
EXPOSE 3000

RUN adduser -D -H servant \
  && mkdir -p /app/data/plugins \
  && chown -R servant:servant /app/data
USER servant

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1

CMD ["sh", "-c", "php -S 0.0.0.0:${PORT:-3000} /app/index.php"]
