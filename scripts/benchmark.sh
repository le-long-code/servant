#!/usr/bin/env bash
set -euo pipefail

# SERVANT Container Benchmark Runner
# Measures image size, idle memory RSS, warm HTTP latency, and LOC/bytes per variant.
# Usage: VARIANT=all|stdlib|production REQUESTS=200 ./scripts/benchmark.sh

VARIANT="${VARIANT:-all}"
BASE_PORT=3100
REQUESTS="${REQUESTS:-200}"

STDLIB_RUNTIMES=("node" "python" "go" "php")
PROD_RUNTIMES=("node-fastify" "python-fastapi" "go-fiber" "php-frankenphp")

if [ "${VARIANT}" = "stdlib" ]; then
  TARGETS=("${STDLIB_RUNTIMES[@]}")
elif [ "${VARIANT}" = "production" ]; then
  TARGETS=("${PROD_RUNTIMES[@]}")
else
  TARGETS=("${STDLIB_RUNTIMES[@]}" "${PROD_RUNTIMES[@]}")
fi

echo "SERVANT Container Benchmark (variant=${VARIANT}, requests=${REQUESTS})"
echo "--------------------------------------------------------------------------------"
printf "%-18s %-12s %-12s %-12s %-14s\n" "VARIANT" "TYPE" "IMAGE_MB" "RSS_MB" "AVG_MS"

for i in "${!TARGETS[@]}"; do
  rt="${TARGETS[$i]}"
  port=$((BASE_PORT + i))
  name="servant-bench-${rt}"

  docker build -q -t "${name}" "./templates/${rt}" >/dev/null
  image_bytes=$(docker image inspect "${name}" --format='{{.Size}}')
  image_mb=$(awk "BEGIN {printf \"%.1f\", ${image_bytes}/1024/1024}")

  cid=$(docker run -d --rm -p "${port}:3000" --name "${name}" "${name}")
  sleep 1

  curl -sf "http://127.0.0.1:${port}/health" >/dev/null || true

  start_ns=$(date +%s%N)
  for ((n=1; n<=REQUESTS; n++)); do
    curl -sf "http://127.0.0.1:${port}/" >/dev/null
  done
  end_ns=$(date +%s%N)
  avg_ms=$(awk "BEGIN {printf \"%.2f\", (${end_ns}-${start_ns})/1000000/${REQUESTS}}")

  mem_raw=$(docker stats --no-stream --format "{{.MemUsage}}" "${cid}" | awk '{print $1}')
  docker stop "${cid}" >/dev/null

  printf "%-18s %-12s %-12s %-12s %-14s\n" "${rt}" "${VARIANT}" "${image_mb}MB" "${mem_raw}" "${avg_ms}ms"
done

if [ "${VARIANT}" = "all" ] || [ "${VARIANT}" = "production" ]; then
  echo ""
  echo "Multi-container pattern: templates/php-fpm-nginx (compose stack)"
  docker compose -f ./templates/php-fpm-nginx/docker-compose.yml up -d --build >/dev/null
  sleep 2
  echo "  Running php-fpm-nginx containers:"
  docker compose -f ./templates/php-fpm-nginx/docker-compose.yml ps --format "table {{.Name}}\t{{.Status}}"
  docker compose -f ./templates/php-fpm-nginx/docker-compose.yml down >/dev/null
fi
