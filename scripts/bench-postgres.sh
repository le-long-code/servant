#!/usr/bin/env bash
set -euo pipefail

# Cross-language PostgreSQL benchmark harness for SERVANT pg-manager plugins.
# Usage:
#   BASE_URL=http://127.0.0.1:3000 REQUESTS=100 ./scripts/bench-postgres.sh

BASE_URL="${BASE_URL:-http://127.0.0.1:3000}"
REQUESTS="${REQUESTS:-100}"
PLUGIN_BASE="${BASE_URL%/}/p/pg-manager"

echo "SERVANT PostgreSQL Benchmark -> ${PLUGIN_BASE} (${REQUESTS} requests per endpoint)"

run_probe() {
  local label="$1"
  local method="$2"
  local path="$3"
  local body="${4:-}"
  local start_ns end_ns elapsed_ms i

  start_ns=$(date +%s%N)
  for ((i = 1; i <= REQUESTS; i++)); do
    if [[ -n "$body" ]]; then
      curl -sfS -X "$method" -H "Content-Type: application/json" -d "$body" "${PLUGIN_BASE}${path}" >/dev/null
    else
      curl -sfS -X "$method" "${PLUGIN_BASE}${path}" >/dev/null
    fi
  done
  end_ns=$(date +%s%N)
  elapsed_ms=$(( (end_ns - start_ns) / 1000000 ))
  printf "  %-18s %6d reqs  %6d ms total\n" "$label" "$REQUESTS" "$elapsed_ms"
}

run_probe "status" "GET" "/status"
run_probe "point-read" "GET" "/bench/point-read/1"
run_probe "list(50)" "GET" "/bench/list?limit=50"
run_probe "write" "POST" "/bench/write" '{"slugPrefix":"bench-run"}'
run_probe "tx" "POST" "/bench/tx" '{"itemId":1}'
