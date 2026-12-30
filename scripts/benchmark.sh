#!/usr/bin/env bash
set -euo pipefail

# SERVANT Container Benchmark Runner
# Measures image size, idle memory RSS, and warm HTTP latency across all 9 variants.
# Usage:
#   VARIANT=all|stdlib|production REQUESTS=200 ./scripts/benchmark.sh
#   BENCH_OUTPUT_JSON=benchmark-results.json ./scripts/benchmark.sh

VARIANT="${VARIANT:-all}"
BASE_PORT="${BASE_PORT:-3100}"
REQUESTS="${REQUESTS:-200}"
BENCH_OUTPUT_JSON="${BENCH_OUTPUT_JSON:-}"
SUMMARY_FILE="${SUMMARY_FILE:-${GITHUB_STEP_SUMMARY:-}}"

STDLIB_RUNTIMES=("node" "python" "go" "php")
PROD_RUNTIMES=("node-fastify" "python-fastapi" "go-fiber" "php-frankenphp")

if [ "${VARIANT}" = "stdlib" ]; then
  TARGETS=("${STDLIB_RUNTIMES[@]}")
elif [ "${VARIANT}" = "production" ]; then
  TARGETS=("${PROD_RUNTIMES[@]}")
else
  TARGETS=("${STDLIB_RUNTIMES[@]}" "${PROD_RUNTIMES[@]}")
fi

ACTIVE_CONTAINERS=()
ACTIVE_COMPOSE=()
TMP_DIRS=()

cleanup() {
  for entry in "${ACTIVE_COMPOSE[@]:-}"; do
    if [ -n "${entry}" ]; then
      proj="${entry%%|*}"
      rest="${entry#*|}"
      base_f="${rest%%|*}"
      ov_f="${rest#*|}"
      docker compose -p "${proj}" -f "${base_f}" -f "${ov_f}" down -v >/dev/null 2>&1 || true
    fi
  done
  for cid in "${ACTIVE_CONTAINERS[@]:-}"; do
    if [ -n "${cid}" ]; then
      docker stop "${cid}" >/dev/null 2>&1 || true
    fi
  done
  for dir in "${TMP_DIRS[@]:-}"; do
    if [ -n "${dir}" ] && [ -d "${dir}" ]; then
      rm -rf "${dir}"
    fi
  done
}
trap cleanup EXIT

tier_for_variant() {
  case "$1" in
    node|python|go|php) echo "stdlib" ;;
    *) echo "production" ;;
  esac
}

wait_for_health() {
  local base_url="$1"
  local attempts=60
  for ((n=1; n<=attempts; n++)); do
    if curl -sf "${base_url}/health" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.25
  done
  return 1
}

mem_to_mb() {
  local raw="$1"
  awk -v s="${raw}" 'BEGIN {
    num = s; sub(/[^0-9.].*/, "", num);
    if (s ~ /GiB/) printf "%.2f", num * 1024;
    else if (s ~ /GB/) printf "%.2f", num * 1000;
    else if (s ~ /KiB/) printf "%.2f", num / 1024;
    else if (s ~ /kB|KB/) printf "%.2f", num / 1000;
    else if (s ~ /B$/ && s !~ /iB$|MB$|GB$|KB$/) printf "%.2f", num / 1024 / 1024;
    else printf "%.2f", num + 0;
  }'
}

JSON_ENTRIES=()

record_result() {
  local rt="$1"
  local tier="$2"
  local image_mb="$3"
  local rss_raw="$4"
  local rss_mb="$5"
  local avg_ms="$6"

  printf "%-18s %-12s %-12s %-12s %-14s\n" "${rt}" "${tier}" "${image_mb}MB" "${rss_raw}" "${avg_ms}ms"

  if [ -n "${SUMMARY_FILE}" ]; then
    printf "| \`%s\` | %s | %s MB | %s (%s MB) | %s ms |\n" "${rt}" "${tier}" "${image_mb}" "${rss_raw}" "${rss_mb}" "${avg_ms}" >> "${SUMMARY_FILE}"
  fi

  JSON_ENTRIES+=("{\"variant\":\"${rt}\",\"tier\":\"${tier}\",\"imageMb\":${image_mb},\"rssMb\":${rss_mb},\"avgLatencyMs\":${avg_ms},\"requests\":${REQUESTS}}")
}

echo "SERVANT Container Benchmark (variant=${VARIANT}, requests=${REQUESTS})"
echo "--------------------------------------------------------------------------------"
printf "%-18s %-12s %-12s %-12s %-14s\n" "VARIANT" "TIER" "IMAGE_MB" "RSS_MEM" "AVG_MS"

if [ -n "${SUMMARY_FILE}" ]; then
  {
    echo "### Container Benchmark Results (\`variant=${VARIANT}\`, \`requests=${REQUESTS}\`)"
    echo ""
    echo "| Variant | Tier | Image Size | Idle Memory | Avg Latency |"
    echo "| --- | --- | ---: | ---: | ---: |"
  } >> "${SUMMARY_FILE}"
fi

for i in "${!TARGETS[@]}"; do
  rt="${TARGETS[$i]}"
  tier=$(tier_for_variant "${rt}")
  port=$((BASE_PORT + i))
  name="servant-bench-${rt}"

  docker build -q -t "${name}" "./templates/${rt}" >/dev/null
  image_bytes=$(docker image inspect "${name}" --format='{{.Size}}')
  image_mb=$(awk "BEGIN {printf \"%.1f\", ${image_bytes}/1024/1024}")

  cid=$(docker run -d --rm -p "${port}:3000" --name "${name}" "${name}")
  ACTIVE_CONTAINERS+=("${cid}")

  if ! wait_for_health "http://127.0.0.1:${port}"; then
    echo "  [FAIL] ${rt} failed /health check" >&2
    docker logs --tail 40 "${cid}" >&2 2>&1 || true
    docker stop "${cid}" >/dev/null 2>&1 || true
    exit 1
  fi

  # Warmup requests
  curl -sf "http://127.0.0.1:${port}/" >/dev/null || true
  curl -sf "http://127.0.0.1:${port}/" >/dev/null || true

  start_ns=$(date +%s%N)
  for ((n=1; n<=REQUESTS; n++)); do
    curl -sf "http://127.0.0.1:${port}/" >/dev/null
  done
  end_ns=$(date +%s%N)
  avg_ms=$(awk "BEGIN {printf \"%.2f\", (${end_ns}-${start_ns})/1000000/${REQUESTS}}")

  mem_raw=$(docker stats --no-stream --format "{{.MemUsage}}" "${cid}" | awk '{print $1}')
  mem_mb=$(mem_to_mb "${mem_raw}")
  docker stop "${cid}" >/dev/null 2>&1 || true

  record_result "${rt}" "${tier}" "${image_mb}" "${mem_raw}" "${mem_mb}" "${avg_ms}"
done

if [ "${VARIANT}" = "all" ] || [ "${VARIANT}" = "production" ]; then
  fpm_port=$((BASE_PORT + ${#TARGETS[@]}))
  fpm_work=$(mktemp -d)
  TMP_DIRS+=("${fpm_work}")
  fpm_proj="servant-bench-fpm-$$"
  fpm_base="./templates/php-fpm-nginx/docker-compose.yml"
  fpm_ov="${fpm_work}/override.yml"
  cat > "${fpm_ov}" <<EOF
services:
  servant-php-fpm-nginx:
    ports:
      - "${fpm_port}:3000"
EOF
  ACTIVE_COMPOSE+=("${fpm_proj}|${fpm_base}|${fpm_ov}")

  docker compose -p "${fpm_proj}" -f "${fpm_base}" -f "${fpm_ov}" up -d --build >/dev/null
  if ! wait_for_health "http://127.0.0.1:${fpm_port}"; then
    echo "  [FAIL] php-fpm-nginx failed /health check" >&2
    docker compose -p "${fpm_proj}" -f "${fpm_base}" -f "${fpm_ov}" logs --no-color --tail 40 >&2 2>&1 || true
    docker compose -p "${fpm_proj}" -f "${fpm_base}" -f "${fpm_ov}" down -v >/dev/null 2>&1 || true
    exit 1
  fi

  # Warmup requests
  curl -sf "http://127.0.0.1:${fpm_port}/" >/dev/null || true
  curl -sf "http://127.0.0.1:${fpm_port}/" >/dev/null || true

  start_ns=$(date +%s%N)
  for ((n=1; n<=REQUESTS; n++)); do
    curl -sf "http://127.0.0.1:${fpm_port}/" >/dev/null
  done
  end_ns=$(date +%s%N)
  avg_ms=$(awk "BEGIN {printf \"%.2f\", (${end_ns}-${start_ns})/1000000/${REQUESTS}}")

  total_bytes=0
  total_rss_mb="0.00"
  while IFS= read -r cid; do
    [ -z "${cid}" ] && continue
    img_id=$(docker inspect --format='{{.Image}}' "${cid}")
    sz=$(docker image inspect "${img_id}" --format='{{.Size}}')
    total_bytes=$((total_bytes + sz))
    m_raw=$(docker stats --no-stream --format "{{.MemUsage}}" "${cid}" | awk '{print $1}')
    m_mb=$(mem_to_mb "${m_raw}")
    total_rss_mb=$(awk -v a="${total_rss_mb}" -v b="${m_mb}" 'BEGIN {printf "%.2f", a + b}')
  done < <(docker compose -p "${fpm_proj}" -f "${fpm_base}" -f "${fpm_ov}" ps -q)

  image_mb=$(awk "BEGIN {printf \"%.1f\", ${total_bytes}/1024/1024}")
  docker compose -p "${fpm_proj}" -f "${fpm_base}" -f "${fpm_ov}" down -v >/dev/null 2>&1 || true

  record_result "php-fpm-nginx" "production" "${image_mb}" "${total_rss_mb}MiB" "${total_rss_mb}" "${avg_ms}"
fi

if [ -n "${SUMMARY_FILE}" ]; then
  echo "" >> "${SUMMARY_FILE}"
fi

if [ -n "${BENCH_OUTPUT_JSON}" ]; then
  generated_at=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
  {
    printf '{"generatedAt":"%s","variantScope":"%s","requests":%d,"results":[' "${generated_at}" "${VARIANT}" "${REQUESTS}"
    for idx in "${!JSON_ENTRIES[@]}"; do
      if [ "${idx}" -gt 0 ]; then
        printf ","
      fi
      printf "%s" "${JSON_ENTRIES[$idx]}"
    done
    printf ']}\n'
  } > "${BENCH_OUTPUT_JSON}"
  echo ""
  echo "Wrote benchmark JSON to ${BENCH_OUTPUT_JSON}"
fi
