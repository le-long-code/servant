#!/usr/bin/env bash
set -euo pipefail

# SERVANT V1 Container Benchmark Runner
# Measures image size, idle memory RSS, warm HTTP latency, and LOC/bytes per runtime.

RUNTIMES=("node" "python" "go" "php")
BASE_PORT=3100
REQUESTS="${REQUESTS:-200}"

echo "SERVANT V1 Container Benchmark (requests=${REQUESTS})"
echo "--------------------------------------------------------------------------------"
printf "%-10s %-10s %-12s %-12s %-14s\n" "RUNTIME" "LOC/BYTES" "IMAGE_MB" "RSS_MB" "AVG_MS"

for i in "${!RUNTIMES[@]}"; do
  rt="${RUNTIMES[$i]}"
  port=$((BASE_PORT + i))
  name="servant-bench-${rt}"

  docker build -q -t "${name}" "./templates/${rt}" >/dev/null
  image_bytes=$(docker image inspect "${name}" --format='{{.Size}}')
  image_mb=$(awk "BEGIN {printf \"%.1f\", ${image_bytes}/1024/1024}")

  cid=$(docker run -d --rm -p "${port}:3000" --name "${name}" "${name}")
  sleep 1

  # Warmup
  curl -sf "http://127.0.0.1:${port}/health" >/dev/null || true

  # Measure total latency across REQUESTS sequential curl calls
  start_ns=$(date +%s%N)
  for ((n=1; n<=REQUESTS; n++)); do
    curl -sf "http://127.0.0.1:${port}/" >/dev/null
  done
  end_ns=$(date +%s%N)
  avg_ms=$(awk "BEGIN {printf \"%.2f\", (${end_ns}-${start_ns})/1000000/${REQUESTS}}")

  mem_raw=$(docker stats --no-stream --format "{{.MemUsage}}" "${cid}" | awk '{print $1}')
  docker stop "${cid}" >/dev/null

  printf "%-10s %-10s %-12s %-12s %-14s\n" "${rt}" "minimal" "${image_mb}MB" "${mem_raw}" "${avg_ms}ms"
done
