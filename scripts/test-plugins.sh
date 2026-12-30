#!/usr/bin/env bash
set -euo pipefail

# SERVANT Cross-Runtime Plugin Lifecycle Smoke Suite
# Verifies all 9 templates end-to-end:
#   /health -> 401 fail-closed auth -> Zip Slip 400 -> valid ZIP upload 201 ->
#   inactive 404 -> activate 200 -> GET /p/audit-webhook/status 200 ->
#   POST /p/audit-webhook/ingest 200 -> deactivate 200 -> inactive 404 ->
#   DELETE uninstall 200 -> removed 404 + empty registry
#
# Usage:
#   ./scripts/test-plugins.sh [variant]
#   VARIANT=all MODE=auto ./scripts/test-plugins.sh
#   MODE=host ./scripts/test-plugins.sh node
#   MODE=remote REMOTE_BASE_DOMAIN=servant.example.com ADMIN_TOKEN=... ./scripts/test-plugins.sh all
#   MODE=remote REMOTE_URLS="node=http://servant-node:3000,..." ADMIN_TOKEN=... ./scripts/test-plugins.sh all
#
# Valid variants:
#   all | stdlib | production | node | node-fastify | python | python-fastapi |
#   go | go-fiber | php | php-frankenphp | php-fpm-nginx

VARIANT="${1:-${VARIANT:-all}}"
MODE="${MODE:-auto}"
BASE_PORT="${BASE_PORT:-3250}"
ADMIN_TOKEN="${ADMIN_TOKEN:-}"
REMOTE_BASE_DOMAIN="${REMOTE_BASE_DOMAIN:-}"
REMOTE_SCHEME="${REMOTE_SCHEME:-https}"
REMOTE_URLS="${REMOTE_URLS:-}"
REMOTE_INSECURE="${REMOTE_INSECURE:-0}"
LOG_DIR="${LOG_DIR:-}"
SUMMARY_FILE="${SUMMARY_FILE:-${GITHUB_STEP_SUMMARY:-}}"

if [ -n "${LOG_DIR}" ]; then
  mkdir -p "${LOG_DIR}"
fi

if [ "${MODE}" != "remote" ] && [ -z "${ADMIN_TOKEN}" ]; then
  ADMIN_TOKEN="servant-smoke-$(date +%s)-$$"
fi

STDLIB_VARIANTS=("node" "python" "go" "php")
PROD_VARIANTS=("node-fastify" "python-fastapi" "go-fiber" "php-frankenphp" "php-fpm-nginx")
ALL_VARIANTS=("node" "node-fastify" "python" "python-fastapi" "go" "go-fiber" "php" "php-frankenphp" "php-fpm-nginx")

case "${VARIANT}" in
  all)
    TARGETS=("${ALL_VARIANTS[@]}")
    ;;
  stdlib)
    TARGETS=("${STDLIB_VARIANTS[@]}")
    ;;
  production)
    TARGETS=("${PROD_VARIANTS[@]}")
    ;;
  node|node-fastify|python|python-fastapi|go|go-fiber|php|php-frankenphp|php-fpm-nginx)
    TARGETS=("${VARIANT}")
    ;;
  *)
    echo "Unknown variant '${VARIANT}'. Expected all, stdlib, production, or one of: ${ALL_VARIANTS[*]}" >&2
    exit 2
    ;;
esac

if [ "${MODE}" = "auto" ]; then
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    MODE="docker"
  else
    MODE="host"
  fi
fi

if [ "${MODE}" != "docker" ] && [ "${MODE}" != "host" ] && [ "${MODE}" != "remote" ]; then
  echo "Invalid MODE '${MODE}'. Expected auto, docker, host, or remote." >&2
  exit 2
fi

if [ "${MODE}" = "remote" ] && [ -z "${ADMIN_TOKEN}" ]; then
  echo "ADMIN_TOKEN must be set when running scripts/test-plugins.sh with MODE=remote." >&2
  exit 2
fi

if ! command -v curl >/dev/null 2>&1; then
  echo "curl is required to run scripts/test-plugins.sh" >&2
  exit 1
fi

FIXTURES_DIR="docs/plugin-contract/fixtures/zips"
if [ ! -f "${FIXTURES_DIR}/valid-node-audit-webhook-1.0.0.zip" ]; then
  echo "Generating contract ZIP fixtures via scripts/generate-plugin-fixtures.mjs..."
  node scripts/generate-plugin-fixtures.mjs >/dev/null
fi

ZIP_SLIP_FIXTURE="${FIXTURES_DIR}/malicious-zip-slip-dotdot.zip"
if [ ! -f "${ZIP_SLIP_FIXTURE}" ]; then
  echo "Missing adversarial fixture: ${ZIP_SLIP_FIXTURE}" >&2
  exit 1
fi

ACTIVE_CONTAINERS=()
ACTIVE_VOLUMES=()
ACTIVE_COMPOSE_PROJECTS=()
ACTIVE_PIDS=()
TMP_DIRS=()

cleanup() {
  for pid in "${ACTIVE_PIDS[@]:-}"; do
    if [ -n "${pid}" ] && kill -0 "${pid}" >/dev/null 2>&1; then
      kill "${pid}" >/dev/null 2>&1 || true
      wait "${pid}" >/dev/null 2>&1 || true
    fi
  done

  for entry in "${ACTIVE_COMPOSE_PROJECTS[@]:-}"; do
    proj="${entry%%|*}"
    rest="${entry#*|}"
    base_f="${rest%%|*}"
    ov_f="${rest#*|}"
    docker compose -p "${proj}" -f "${base_f}" -f "${ov_f}" down -v >/dev/null 2>&1 || true
  done

  for cid in "${ACTIVE_CONTAINERS[@]:-}"; do
    if [ -n "${cid}" ]; then
      docker rm -f "${cid}" >/dev/null 2>&1 || true
    fi
  done

  for vol in "${ACTIVE_VOLUMES[@]:-}"; do
    if [ -n "${vol}" ]; then
      docker volume rm -f "${vol}" >/dev/null 2>&1 || true
    fi
  done

  for dir in "${TMP_DIRS[@]:-}"; do
    if [ -n "${dir}" ] && [ -d "${dir}" ]; then
      rm -rf "${dir}"
    fi
  done
}
trap cleanup EXIT

dump_container_logs() {
  local variant="$1"
  local cid="$2"
  local log_target=""
  if [ -n "${LOG_DIR}" ]; then
    log_target="${LOG_DIR}/${variant}-plugins.log"
  fi
  echo "  --- Docker logs for ${variant} (${cid}) ---" >&2
  if [ -n "${log_target}" ]; then
    docker logs "${cid}" > "${log_target}" 2>&1 || true
    tail -n 60 "${log_target}" >&2 || true
  else
    docker logs --tail 60 "${cid}" >&2 2>&1 || true
  fi
  echo "  --- End logs for ${variant} ---" >&2
}

dump_compose_logs() {
  local variant="$1"
  local proj="$2"
  local base_f="$3"
  local ov_f="$4"
  local log_target=""
  if [ -n "${LOG_DIR}" ]; then
    log_target="${LOG_DIR}/${variant}-plugins.log"
  fi
  echo "  --- Docker Compose logs for ${variant} (${proj}) ---" >&2
  if [ -n "${log_target}" ]; then
    docker compose -p "${proj}" -f "${base_f}" -f "${ov_f}" logs --no-color > "${log_target}" 2>&1 || true
    tail -n 80 "${log_target}" >&2 || true
  else
    docker compose -p "${proj}" -f "${base_f}" -f "${ov_f}" logs --no-color --tail 80 >&2 2>&1 || true
  fi
  echo "  --- End Compose logs for ${variant} ---" >&2
}

write_summary_header() {
  if [ -n "${SUMMARY_FILE}" ]; then
    {
      echo "### Plugin Lifecycle Smoke Suite (\`mode=${MODE}\`, \`variant=${VARIANT}\`)"
      echo ""
      echo "| Variant | Mode | Status | Details |"
      echo "| --- | --- | --- | --- |"
    } >> "${SUMMARY_FILE}"
  fi
}

write_summary_row() {
  local variant="$1"
  local status="$2"
  local details="$3"
  if [ -n "${SUMMARY_FILE}" ]; then
    printf "| \`%s\` | \`%s\` | %s | %s |\n" "${variant}" "${MODE}" "${status}" "${details}" >> "${SUMMARY_FILE}"
  fi
}

write_summary_footer() {
  if [ -n "${SUMMARY_FILE}" ]; then
    {
      echo ""
      echo "**Totals:** ${PASSED} passed, ${SKIPPED} skipped, ${FAILED} failed."
      echo ""
    } >> "${SUMMARY_FILE}"
  fi
}

fixture_for_variant() {
  case "$1" in
    node|node-fastify)
      echo "${FIXTURES_DIR}/valid-node-audit-webhook-1.0.0.zip"
      ;;
    python|python-fastapi)
      echo "${FIXTURES_DIR}/valid-python-audit-webhook-1.0.0.zip"
      ;;
    go|go-fiber)
      echo "${FIXTURES_DIR}/valid-go-audit-webhook-1.0.0.zip"
      ;;
    php|php-frankenphp|php-fpm-nginx)
      echo "${FIXTURES_DIR}/valid-php-audit-webhook-1.0.0.zip"
      ;;
    *)
      return 1
      ;;
  esac
}

resolve_remote_url() {
  local variant="$1"
  local upper
  upper=$(printf '%s' "${variant}" | tr '[:lower:]-' '[:upper:]_')
  local env_name="REMOTE_URL_${upper}"
  local explicit="${!env_name:-}"
  if [ -n "${explicit}" ]; then
    printf '%s' "${explicit%/}"
    return 0
  fi

  if [ -n "${REMOTE_URLS}" ]; then
    local old_ifs="${IFS}"
    IFS=','
    for entry in ${REMOTE_URLS}; do
      entry="${entry#"${entry%%[![:space:]]*}"}"
      entry="${entry%"${entry##*[![:space:]]}"}"
      local key="${entry%%=*}"
      local val="${entry#*=}"
      if [ "${key}" = "${variant}" ] && [ -n "${val}" ] && [ "${val}" != "${entry}" ]; then
        IFS="${old_ifs}"
        printf '%s' "${val%/}"
        return 0
      fi
    done
    IFS="${old_ifs}"
  fi

  if [ -n "${REMOTE_BASE_DOMAIN}" ]; then
    printf '%s://%s.%s' "${REMOTE_SCHEME}" "${variant}" "${REMOTE_BASE_DOMAIN#.}"
    return 0
  fi

  return 1
}

wait_for_health() {
  local base_url="$1"
  local attempts=60
  local -a extra=()
  if [ "${REMOTE_INSECURE}" = "1" ]; then
    extra+=(-k)
  fi
  for ((n=1; n<=attempts; n++)); do
    if curl "${extra[@]}" -sf "${base_url}/health" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.25
  done
  return 1
}

http_call() {
  local method="$1"
  local url="$2"
  local auth_header="${3:-}"
  local content_type="${4:-}"
  local data_arg="${5:-}"
  local out_file="$6"

  local -a args=(-sS -o "${out_file}" -w "%{http_code}" -X "${method}")
  if [ "${REMOTE_INSECURE}" = "1" ]; then
    args+=(-k)
  fi
  if [ -n "${auth_header}" ]; then
    args+=(-H "Authorization: ${auth_header}")
  fi
  if [ -n "${content_type}" ]; then
    args+=(-H "Content-Type: ${content_type}")
  fi
  if [ -n "${data_arg}" ]; then
    if [[ "${data_arg}" == @* ]]; then
      args+=(--data-binary "${data_arg}")
    else
      args+=(-d "${data_arg}")
    fi
  fi
  args+=("${url}")
  curl "${args[@]}"
}

assert_status() {
  local step="$1"
  local expected="$2"
  local actual="$3"
  local body_file="$4"
  if [ "${actual}" != "${expected}" ]; then
    echo "  [FAIL] ${step}: expected HTTP ${expected}, got HTTP ${actual}" >&2
    echo "  Response body: $(cat "${body_file}")" >&2
    return 1
  fi
}

assert_body_regex() {
  local step="$1"
  local pattern="$2"
  local body_file="$3"
  if ! grep -Eq "${pattern}" "${body_file}"; then
    echo "  [FAIL] ${step}: response did not match /${pattern}/" >&2
    echo "  Response body: $(cat "${body_file}")" >&2
    return 1
  fi
}

run_http_smoke() {
  local variant="$1"
  local base_url="$2"
  local valid_zip="$3"
  local work_dir="$4"
  local resp="${work_dir}/resp.json"
  local bearer="Bearer ${ADMIN_TOKEN}"

  # 1. Health check
  local code
  code=$(http_call GET "${base_url}/health" "" "" "" "${resp}") || return 1
  assert_status "${variant} GET /health" "200" "${code}" "${resp}" || return 1

  # 2. Fail-closed admin auth without token
  code=$(http_call GET "${base_url}/admin/plugins" "" "" "" "${resp}") || return 1
  assert_status "${variant} unauthenticated GET /admin/plugins" "401" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} unauthenticated code" '"UNAUTHORIZED"' "${resp}" || return 1

  # 3. Adversarial Zip Slip rejection
  code=$(http_call POST "${base_url}/admin/plugins/upload" "${bearer}" "application/zip" "@${ZIP_SLIP_FIXTURE}" "${resp}") || return 1
  assert_status "${variant} Zip Slip upload" "400" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} Zip Slip code" '"ZIP_SLIP_DETECTED"' "${resp}" || return 1

  # 4. Upload valid runtime plugin ZIP -> 201 inactive
  code=$(http_call POST "${base_url}/admin/plugins/upload" "${bearer}" "application/zip" "@${valid_zip}" "${resp}") || return 1
  assert_status "${variant} valid ZIP upload" "201" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} upload status inactive" '"inactive"' "${resp}" || return 1

  # 5. Invoke while inactive -> 404
  code=$(http_call GET "${base_url}/p/audit-webhook/status" "" "" "" "${resp}") || return 1
  assert_status "${variant} inactive dispatch blocked" "404" "${code}" "${resp}" || return 1

  # 6. Activate -> 200
  code=$(http_call POST "${base_url}/admin/plugins/audit-webhook/activate" "${bearer}" "application/json" '{"version":"1.0.0"}' "${resp}") || return 1
  assert_status "${variant} activate plugin" "200" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} active status" '"active"' "${resp}" || return 1

  # 7. Invoke GET /p/audit-webhook/status -> 200
  code=$(http_call GET "${base_url}/p/audit-webhook/status" "" "" "" "${resp}") || return 1
  assert_status "${variant} GET /p/audit-webhook/status" "200" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} status ok:true" '"ok"[[:space:]]*:[[:space:]]*true' "${resp}" || return 1

  # 8. Invoke POST /p/audit-webhook/ingest -> 200
  code=$(http_call POST "${base_url}/p/audit-webhook/ingest" "" "application/json" '{"event":"smoke.test"}' "${resp}") || return 1
  assert_status "${variant} POST /p/audit-webhook/ingest" "200" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} ingest accepted:true" '"accepted"[[:space:]]*:[[:space:]]*true' "${resp}" || return 1

  # 9. Deactivate -> 200
  code=$(http_call POST "${base_url}/admin/plugins/audit-webhook/deactivate" "${bearer}" "" "" "${resp}") || return 1
  assert_status "${variant} deactivate plugin" "200" "${code}" "${resp}" || return 1

  # 10. Confirm unmounted after deactivate -> 404
  code=$(http_call GET "${base_url}/p/audit-webhook/status" "" "" "" "${resp}") || return 1
  assert_status "${variant} post-deactivate dispatch blocked" "404" "${code}" "${resp}" || return 1

  # 11. Uninstall -> 200
  code=$(http_call DELETE "${base_url}/admin/plugins/audit-webhook" "${bearer}" "" "" "${resp}") || return 1
  assert_status "${variant} uninstall plugin" "200" "${code}" "${resp}" || return 1

  # 12. Confirm removed from route table & registry -> 404 + absent from registry
  code=$(http_call GET "${base_url}/p/audit-webhook/status" "" "" "" "${resp}") || return 1
  assert_status "${variant} post-uninstall dispatch blocked" "404" "${code}" "${resp}" || return 1

  code=$(http_call GET "${base_url}/admin/plugins" "${bearer}" "" "" "${resp}") || return 1
  assert_status "${variant} post-uninstall GET /admin/plugins" "200" "${code}" "${resp}" || return 1
  if grep -q '"audit-webhook"' "${resp}"; then
    echo "  [FAIL] ${variant}: audit-webhook still present in registry after uninstall" >&2
    return 1
  fi
}

run_docker_variant() {
  local variant="$1"
  local port="$2"
  local valid_zip="$3"
  local work_dir="$4"

  if [ "${variant}" = "php-fpm-nginx" ]; then
    local proj="servant-smoke-fpm-$$-${port}"
    local base_compose="./templates/php-fpm-nginx/docker-compose.yml"
    local override_compose="${work_dir}/override.yml"
    cat > "${override_compose}" <<EOF
services:
  php-fpm:
    environment:
      - ADMIN_TOKEN=${ADMIN_TOKEN}
  servant-php-fpm-nginx:
    ports:
      - "${port}:3000"
EOF
    ACTIVE_COMPOSE_PROJECTS+=("${proj}|${base_compose}|${override_compose}")
    if ! docker compose -p "${proj}" -f "${base_compose}" -f "${override_compose}" up -d --build >/dev/null; then
      dump_compose_logs "${variant}" "${proj}" "${base_compose}" "${override_compose}"
      docker compose -p "${proj}" -f "${base_compose}" -f "${override_compose}" down -v >/dev/null 2>&1 || true
      return 1
    fi
    if ! wait_for_health "http://127.0.0.1:${port}"; then
      echo "  [FAIL] ${variant} failed /health check" >&2
      dump_compose_logs "${variant}" "${proj}" "${base_compose}" "${override_compose}"
      docker compose -p "${proj}" -f "${base_compose}" -f "${override_compose}" down -v >/dev/null 2>&1 || true
      return 1
    fi
    if ! run_http_smoke "${variant}" "http://127.0.0.1:${port}" "${valid_zip}" "${work_dir}"; then
      dump_compose_logs "${variant}" "${proj}" "${base_compose}" "${override_compose}"
      docker compose -p "${proj}" -f "${base_compose}" -f "${override_compose}" down -v >/dev/null 2>&1 || true
      return 1
    fi
    docker compose -p "${proj}" -f "${base_compose}" -f "${override_compose}" down -v >/dev/null 2>&1 || true
    return 0
  fi

  local tag="servant-plugin-smoke-${variant}"
  local cname="servant-plugin-smoke-${variant}-${port}-$$"
  local vol="servant-plugin-vol-${variant}-${port}-$$"

  docker build -q -t "${tag}" "./templates/${variant}" >/dev/null
  docker volume create "${vol}" >/dev/null
  ACTIVE_VOLUMES+=("${vol}")

  local cid
  cid=$(docker run -d --rm \
    --name "${cname}" \
    -p "${port}:3000" \
    -e "PORT=3000" \
    -e "ADMIN_TOKEN=${ADMIN_TOKEN}" \
    -v "${vol}:/app/data" \
    "${tag}")
  ACTIVE_CONTAINERS+=("${cid}")

  if ! wait_for_health "http://127.0.0.1:${port}"; then
    echo "  [FAIL] ${variant} container failed /health check" >&2
    dump_container_logs "${variant}" "${cid}"
    docker rm -f "${cid}" >/dev/null 2>&1 || true
    docker volume rm -f "${vol}" >/dev/null 2>&1 || true
    return 1
  fi

  if ! run_http_smoke "${variant}" "http://127.0.0.1:${port}" "${valid_zip}" "${work_dir}"; then
    dump_container_logs "${variant}" "${cid}"
    docker rm -f "${cid}" >/dev/null 2>&1 || true
    docker volume rm -f "${vol}" >/dev/null 2>&1 || true
    return 1
  fi

  docker rm -f "${cid}" >/dev/null 2>&1 || true
  docker volume rm -f "${vol}" >/dev/null 2>&1 || true
}

run_host_variant() {
  local variant="$1"
  local port="$2"
  local valid_zip="$3"
  local work_dir="$4"
  local data_dir="${work_dir}/data"
  mkdir -p "${data_dir}/plugins"

  local pid=""
  case "${variant}" in
    node)
      PORT="${port}" SERVANT_DATA_DIR="${data_dir}" ADMIN_TOKEN="${ADMIN_TOKEN}" \
        node "./templates/node/server.mjs" >/dev/null 2>&1 &
      pid=$!
      ;;
    node-fastify)
      if [ ! -d "./templates/node-fastify/node_modules" ]; then
        return 2
      fi
      PORT="${port}" SERVANT_DATA_DIR="${data_dir}" ADMIN_TOKEN="${ADMIN_TOKEN}" \
        node "./templates/node-fastify/server.mjs" >/dev/null 2>&1 &
      pid=$!
      ;;
    python)
      if ! command -v python3 >/dev/null 2>&1; then
        return 2
      fi
      PORT="${port}" SERVANT_DATA_DIR="${data_dir}" ADMIN_TOKEN="${ADMIN_TOKEN}" \
        python3 "./templates/python/server.py" >/dev/null 2>&1 &
      pid=$!
      ;;
    python-fastapi)
      if ! command -v uvicorn >/dev/null 2>&1; then
        return 2
      fi
      PORT="${port}" SERVANT_DATA_DIR="${data_dir}" ADMIN_TOKEN="${ADMIN_TOKEN}" \
        uvicorn server:app --app-dir "./templates/python-fastapi" --host 127.0.0.1 --port "${port}" >/dev/null 2>&1 &
      pid=$!
      ;;
    go)
      if ! command -v go >/dev/null 2>&1; then
        return 2
      fi
      local bin="${work_dir}/servant-go"
      (cd "./templates/go" && CGO_ENABLED=0 go build -o "${bin}" .) >/dev/null 2>&1 || return 2
      PORT="${port}" SERVANT_DATA_DIR="${data_dir}" ADMIN_TOKEN="${ADMIN_TOKEN}" \
        "${bin}" >/dev/null 2>&1 &
      pid=$!
      ;;
    go-fiber)
      if ! command -v go >/dev/null 2>&1; then
        return 2
      fi
      local bin="${work_dir}/servant-go-fiber"
      (cd "./templates/go-fiber" && CGO_ENABLED=0 go build -o "${bin}" .) >/dev/null 2>&1 || return 2
      PORT="${port}" SERVANT_DATA_DIR="${data_dir}" ADMIN_TOKEN="${ADMIN_TOKEN}" \
        "${bin}" >/dev/null 2>&1 &
      pid=$!
      ;;
    php)
      if ! command -v php >/dev/null 2>&1; then
        return 2
      fi
      PORT="${port}" SERVANT_DATA_DIR="${data_dir}" ADMIN_TOKEN="${ADMIN_TOKEN}" \
        php -S "127.0.0.1:${port}" "./templates/php/index.php" >/dev/null 2>&1 &
      pid=$!
      ;;
    php-frankenphp|php-fpm-nginx)
      return 2
      ;;
  esac

  ACTIVE_PIDS+=("${pid}")
  if ! wait_for_health "http://127.0.0.1:${port}"; then
    echo "  [FAIL] ${variant} host process failed /health check" >&2
    kill "${pid}" >/dev/null 2>&1 || true
    return 1
  fi

  run_http_smoke "${variant}" "http://127.0.0.1:${port}" "${valid_zip}" "${work_dir}"
  kill "${pid}" >/dev/null 2>&1 || true
  wait "${pid}" >/dev/null 2>&1 || true
}

run_remote_variant() {
  local variant="$1"
  local valid_zip="$2"
  local work_dir="$3"
  local base_url

  if ! base_url=$(resolve_remote_url "${variant}"); then
    return 2
  fi
  if ! wait_for_health "${base_url}"; then
    echo "  [FAIL] ${variant} remote endpoint failed /health (${base_url})" >&2
    return 1
  fi
  run_http_smoke "${variant}" "${base_url}" "${valid_zip}" "${work_dir}" || {
    # Best-effort cleanup of fixture plugin if smoke aborted mid-lifecycle
    local tmp_resp="${work_dir}/cleanup.json"
    http_call POST "${base_url}/admin/plugins/audit-webhook/deactivate" "Bearer ${ADMIN_TOKEN}" "" "" "${tmp_resp}" >/dev/null 2>&1 || true
    http_call DELETE "${base_url}/admin/plugins/audit-webhook" "Bearer ${ADMIN_TOKEN}" "" "" "${tmp_resp}" >/dev/null 2>&1 || true
    return 1
  }
}

echo "SERVANT Cross-Runtime Plugin Smoke Suite (variant=${VARIANT}, mode=${MODE})"
echo "--------------------------------------------------------------------------------"

PASSED=0
SKIPPED=0
FAILED=0
write_summary_header

for idx in "${!TARGETS[@]}"; do
  rt="${TARGETS[$idx]}"
  port=$((BASE_PORT + idx))
  valid_zip=$(fixture_for_variant "${rt}")
  work_dir=$(mktemp -d)
  TMP_DIRS+=("${work_dir}")

  if [ "${MODE}" = "docker" ]; then
    if run_docker_variant "${rt}" "${port}" "${valid_zip}" "${work_dir}"; then
      printf "  [PASS] %-16s (docker, 12/12 assertions passed)\n" "${rt}"
      write_summary_row "${rt}" "PASS" "12/12 assertions passed"
      PASSED=$((PASSED + 1))
    else
      printf "  [FAIL] %-16s (docker smoke failed)\n" "${rt}" >&2
      write_summary_row "${rt}" "FAIL" "Docker smoke failed (see logs)"
      FAILED=$((FAILED + 1))
    fi
  elif [ "${MODE}" = "remote" ]; then
    set +e
    run_remote_variant "${rt}" "${valid_zip}" "${work_dir}"
    rc=$?
    set -e
    if [ "${rc}" -eq 0 ]; then
      printf "  [PASS] %-16s (remote, 12/12 assertions passed)\n" "${rt}"
      write_summary_row "${rt}" "PASS" "12/12 assertions passed"
      PASSED=$((PASSED + 1))
    elif [ "${rc}" -eq 2 ]; then
      printf "  [SKIP] %-16s (no remote URL configured; set REMOTE_BASE_DOMAIN, REMOTE_URLS, or REMOTE_URL_*)\n" "${rt}"
      write_summary_row "${rt}" "SKIP" "No remote URL configured"
      SKIPPED=$((SKIPPED + 1))
    else
      printf "  [FAIL] %-16s (remote smoke failed)\n" "${rt}" >&2
      write_summary_row "${rt}" "FAIL" "Remote smoke failed"
      FAILED=$((FAILED + 1))
    fi
  else
    set +e
    run_host_variant "${rt}" "${port}" "${valid_zip}" "${work_dir}"
    rc=$?
    set -e
    if [ "${rc}" -eq 0 ]; then
      printf "  [PASS] %-16s (host, 12/12 assertions passed)\n" "${rt}"
      write_summary_row "${rt}" "PASS" "12/12 assertions passed"
      PASSED=$((PASSED + 1))
    elif [ "${rc}" -eq 2 ]; then
      printf "  [SKIP] %-16s (requires Docker / local toolchain; run MODE=docker ./scripts/test-plugins.sh %s)\n" "${rt}" "${rt}"
      write_summary_row "${rt}" "SKIP" "Requires Docker / local toolchain"
      SKIPPED=$((SKIPPED + 1))
    else
      printf "  [FAIL] %-16s (host smoke failed)\n" "${rt}" >&2
      write_summary_row "${rt}" "FAIL" "Host smoke failed"
      FAILED=$((FAILED + 1))
    fi
  fi
done

echo "--------------------------------------------------------------------------------"
echo "Summary: ${PASSED} passed, ${SKIPPED} skipped, ${FAILED} failed"
write_summary_footer

if [ "${FAILED}" -gt 0 ]; then
  exit 1
fi
if [ "${PASSED}" -eq 0 ]; then
  echo "No target variants were executed on this host. Run with Docker enabled." >&2
  exit 1
fi
