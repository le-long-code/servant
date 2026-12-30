#!/usr/bin/env bash
set -euo pipefail

# SERVANT Container Benchmark Runner
# Measures image size, cold-start readiness, idle memory RSS, and warm HTTP latency
# (p50, p95, avg, req/s) across all 9 variants.
# Usage:
#   VARIANT=all|stdlib|production REQUESTS=200 ./scripts/benchmark.sh
#   BENCH_OUTPUT_JSON=benchmark-results.json BENCH_LABEL="CI Run" ./scripts/benchmark.sh

export LC_ALL=C

VARIANT="${VARIANT:-all}"
BASE_PORT="${BASE_PORT:-3100}"
REQUESTS="${REQUESTS:-200}"
BENCH_OUTPUT_JSON="${BENCH_OUTPUT_JSON:-}"
BENCH_LABEL="${BENCH_LABEL:-}"
SUMMARY_FILE="${SUMMARY_FILE:-${GITHUB_STEP_SUMMARY:-}}"

if ! [[ "${REQUESTS}" =~ ^[0-9]+$ ]] || [ "${REQUESTS}" -lt 1 ]; then
  echo "REQUESTS must be a positive integer (got: ${REQUESTS})" >&2
  exit 1
fi

if ! [[ "${BASE_PORT}" =~ ^[0-9]+$ ]] || [ "${BASE_PORT}" -lt 1 ] || [ "${BASE_PORT}" -gt 65000 ]; then
  echo "BASE_PORT must be a valid port number (got: ${BASE_PORT})" >&2
  exit 1
fi

case "${VARIANT}" in
  all|stdlib|production) ;;
  *)
    echo "VARIANT must be one of: all, stdlib, production (got: ${VARIANT})" >&2
    exit 1
    ;;
esac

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

json_escape() {
  local s="$1"
  printf '%s' "${s}" | tr -d '\000-\037' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

wait_for_health() {
  local base_url="$1"
  local attempts=120
  for ((n=1; n<=attempts; n++)); do
    if curl -sf "${base_url}/health" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.1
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

# Measures cold-start warmup + REQUESTS sequential warm probes.
# Outputs: "<p50Ms> <p95Ms> <avgMs> <requestsPerSec>"
measure_warm_requests() {
  local url="$1"
  local work_dir
  work_dir=$(mktemp -d)
  TMP_DIRS+=("${work_dir}")
  local samples_file="${work_dir}/latencies.txt"
  local sorted_file="${work_dir}/sorted.txt"

  # Warmup requests
  curl -sf "${url}" >/dev/null || true
  curl -sf "${url}" >/dev/null || true

  local start_ns end_ns elapsed_sec
  start_ns=$(date +%s%N)
  for ((n=1; n<=REQUESTS; n++)); do
    curl -sf -o /dev/null -w "%{time_total}\n" "${url}" >> "${samples_file}"
  done
  end_ns=$(date +%s%N)

  elapsed_sec=$(awk -v s="${start_ns}" -v e="${end_ns}" 'BEGIN {
    diff = (e - s) / 1000000000;
    if (diff <= 0) diff = 0.0001;
    printf "%.6f", diff;
  }')

  sort -n "${samples_file}" > "${sorted_file}"

  awk -v count="${REQUESTS}" -v total_sec="${elapsed_sec}" '
    {
      vals[NR] = $1 * 1000;
      sum += vals[NR];
    }
    END {
      if (NR == 0) {
        print "0.00 0.00 0.00 0";
        exit;
      }
      p50_idx = int((NR * 50 + 99) / 100);
      p95_idx = int((NR * 95 + 99) / 100);
      if (p50_idx < 1) p50_idx = 1;
      if (p50_idx > NR) p50_idx = NR;
      if (p95_idx < 1) p95_idx = 1;
      if (p95_idx > NR) p95_idx = NR;
      avg = sum / NR;
      rps = (total_sec > 0) ? (count / total_sec) : 0;
      printf "%.2f %.2f %.2f %.0f\n", vals[p50_idx], vals[p95_idx], avg, rps;
    }
  ' "${sorted_file}"
}

JSON_ENTRIES=()

record_result() {
  local rt="$1"
  local tier="$2"
  local image_mb="$3"
  local rss_raw="$4"
  local rss_mb="$5"
  local cold_ms="$6"
  local p50_ms="$7"
  local p95_ms="$8"
  local avg_ms="$9"
  local rps="${10}"

  printf "%-16s %-10s %-9s %-10s %-9s %-8s %-8s %-8s %-7s\n" \
    "${rt}" "${tier}" "${image_mb}MB" "${rss_raw}" "${cold_ms}ms" "${p50_ms}ms" "${p95_ms}ms" "${avg_ms}ms" "${rps}"

  if [ -n "${SUMMARY_FILE}" ]; then
    printf "| \`%s\` | %s | %s MB | %s (%s MB) | %s ms | %s ms | %s ms | %s ms | %s |\n" \
      "${rt}" "${tier}" "${image_mb}" "${rss_raw}" "${rss_mb}" "${cold_ms}" "${p50_ms}" "${p95_ms}" "${avg_ms}" "${rps}" >> "${SUMMARY_FILE}"
  fi

  JSON_ENTRIES+=("{\"variant\":\"${rt}\",\"tier\":\"${tier}\",\"imageMb\":${image_mb},\"rssMb\":${rss_mb},\"coldStartMs\":${cold_ms},\"p50Ms\":${p50_ms},\"p95Ms\":${p95_ms},\"avgLatencyMs\":${avg_ms},\"requestsPerSec\":${rps},\"requests\":${REQUESTS}}")
}

echo "SERVANT Container Benchmark (variant=${VARIANT}, requests=${REQUESTS})"
echo "----------------------------------------------------------------------------------------------------"
printf "%-16s %-10s %-9s %-10s %-9s %-8s %-8s %-8s %-7s\n" \
  "VARIANT" "TIER" "IMAGE_MB" "RSS_MEM" "COLD_MS" "P50_MS" "P95_MS" "AVG_MS" "REQ/S"

if [ -n "${SUMMARY_FILE}" ]; then
  {
    echo "### Container Benchmark Results (\`variant=${VARIANT}\`, \`requests=${REQUESTS}\`)"
    echo ""
    echo "| Variant | Tier | Image Size | Idle Memory | Cold Start | p50 | p95 | Avg | Req/s |"
    echo "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
  } >> "${SUMMARY_FILE}"
fi

for i in "${!TARGETS[@]}"; do
  rt="${TARGETS[$i]}"
  tier=$(tier_for_variant "${rt}")
  port=$((BASE_PORT + i))
  name="servant-bench-${rt}"

  docker build -q -t "${name}" "./templates/${rt}" >/dev/null
  image_bytes=$(docker image inspect "${name}" --format='{{.Size}}')
  image_mb=$(awk -v b="${image_bytes}" 'BEGIN {printf "%.1f", b/1024/1024}')

  cold_start_ns=$(date +%s%N)
  cid=$(docker run -d --rm -p "${port}:3000" --name "${name}" "${name}")
  ACTIVE_CONTAINERS+=("${cid}")

  if ! wait_for_health "http://127.0.0.1:${port}"; then
    echo "  [FAIL] ${rt} failed /health check" >&2
    docker logs --tail 40 "${cid}" >&2 2>&1 || true
    docker stop "${cid}" >/dev/null 2>&1 || true
    exit 1
  fi
  cold_end_ns=$(date +%s%N)
  cold_ms=$(awk -v s="${cold_start_ns}" -v e="${cold_end_ns}" 'BEGIN {printf "%.1f", (e-s)/1000000}')

  read -r p50_ms p95_ms avg_ms rps < <(measure_warm_requests "http://127.0.0.1:${port}/")

  mem_raw=$(docker stats --no-stream --format "{{.MemUsage}}" "${cid}" | awk '{print $1}')
  mem_mb=$(mem_to_mb "${mem_raw}")
  docker stop "${cid}" >/dev/null 2>&1 || true

  record_result "${rt}" "${tier}" "${image_mb}" "${mem_raw}" "${mem_mb}" "${cold_ms}" "${p50_ms}" "${p95_ms}" "${avg_ms}" "${rps}"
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

  docker compose -p "${fpm_proj}" -f "${fpm_base}" -f "${fpm_ov}" build -q >/dev/null 2>&1 || \
    docker compose -p "${fpm_proj}" -f "${fpm_base}" -f "${fpm_ov}" build >/dev/null

  cold_start_ns=$(date +%s%N)
  docker compose -p "${fpm_proj}" -f "${fpm_base}" -f "${fpm_ov}" up -d >/dev/null
  if ! wait_for_health "http://127.0.0.1:${fpm_port}"; then
    echo "  [FAIL] php-fpm-nginx failed /health check" >&2
    docker compose -p "${fpm_proj}" -f "${fpm_base}" -f "${fpm_ov}" logs --no-color --tail 40 >&2 2>&1 || true
    docker compose -p "${fpm_proj}" -f "${fpm_base}" -f "${fpm_ov}" down -v >/dev/null 2>&1 || true
    exit 1
  fi
  cold_end_ns=$(date +%s%N)
  cold_ms=$(awk -v s="${cold_start_ns}" -v e="${cold_end_ns}" 'BEGIN {printf "%.1f", (e-s)/1000000}')

  read -r p50_ms p95_ms avg_ms rps < <(measure_warm_requests "http://127.0.0.1:${fpm_port}/")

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

  image_mb=$(awk -v b="${total_bytes}" 'BEGIN {printf "%.1f", b/1024/1024}')
  docker compose -p "${fpm_proj}" -f "${fpm_base}" -f "${fpm_ov}" down -v >/dev/null 2>&1 || true

  record_result "php-fpm-nginx" "production" "${image_mb}" "${total_rss_mb}MiB" "${total_rss_mb}" "${cold_ms}" "${p50_ms}" "${p95_ms}" "${avg_ms}" "${rps}"
fi

if [ -n "${SUMMARY_FILE}" ]; then
  echo "" >> "${SUMMARY_FILE}"
fi

if [ -n "${BENCH_OUTPUT_JSON}" ]; then
  generated_at=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
  {
    printf '{"generatedAt":"%s","variantScope":"%s","requests":%d' "${generated_at}" "${VARIANT}" "${REQUESTS}"
    if [ -n "${BENCH_LABEL}" ]; then
      escaped_label=$(json_escape "${BENCH_LABEL}")
      printf ',"label":"%s"' "${escaped_label}"
    fi
    printf ',"results":['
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
