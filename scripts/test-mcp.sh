#!/usr/bin/env bash
set -euo pipefail

# SERVANT Cross-Runtime Stateless Streamable HTTP MCP Smoke Suite
# Verifies all 9 templates end-to-end against protocol revision 2026-07-28:
#   1. Fail-closed 503 when MCP_TOKEN is unset
#   2. GET /health -> 200
#   3. GET /mcp -> 405 (Allow: POST)
#   4. POST /mcp without Bearer token -> 401
#   5. POST /mcp reusing ADMIN_TOKEN -> 401
#   6. POST /mcp with disallowed Origin -> 403
#   7. POST /mcp initialize with allowed Origin -> 200 + MCP-Protocol-Version: 2026-07-28
#   8. POST /mcp notifications/initialized -> 202 empty body
#   9. POST /mcp ping -> 200
#  10. POST /mcp tools/list -> 200 (7 core tools with annotations)
#  11. POST /mcp tools/call servant_server_info, servant_whoami, servant_plugin_validate, servant_tail_logs -> 200
#  12. POST /mcp resources/list -> 200 (3 core resources incl. servant://server/metrics)
#  13. POST /mcp resources/read servant://server/info & servant://server/metrics -> 200
#  14. POST /mcp admin/plugins/upload -> -32601
#  15. Upload + activate runtime fixture plugin via /admin/plugins/*, verify
#      auto-exposed plugin_audit_webhook_status appears, supports dry_run: true,
#      invokes over MCP, then deactivate + uninstall and verify tool is removed.
#  16. POST /mcp >1 MiB payload -> 413 JSON (PAYLOAD_TOO_LARGE)
#
# Usage:
#   ./scripts/test-mcp.sh [variant]
#   VARIANT=all MODE=auto ./scripts/test-mcp.sh
#   MODE=host VARIANT=node ./scripts/test-mcp.sh
#   MODE=remote REMOTE_BASE_DOMAIN=servant.example.com ADMIN_TOKEN=... MCP_TOKEN=... SKIP_UNCONFIGURED=1 ./scripts/test-mcp.sh all
#   MODE=remote REMOTE_BASE_DOMAIN=servant.example.com ONLY_UNCONFIGURED=1 ./scripts/test-mcp.sh all
#
# Valid variants:
#   all | stdlib | production | node | node-fastify | python | python-fastapi |
#   go | go-fiber | php | php-frankenphp | php-fpm-nginx

VARIANT="${1:-${VARIANT:-all}}"
MODE="${MODE:-auto}"
BASE_PORT="${BASE_PORT:-3350}"
ADMIN_TOKEN="${ADMIN_TOKEN:-}"
MCP_TOKEN="${MCP_TOKEN:-}"
ALLOWED_ORIGIN="${ALLOWED_ORIGIN:-https://studio.example}"
DISALLOWED_ORIGIN="https://evil.example"
PROTOCOL_VERSION="2026-07-28"
REMOTE_BASE_DOMAIN="${REMOTE_BASE_DOMAIN:-}"
REMOTE_SCHEME="${REMOTE_SCHEME:-https}"
REMOTE_URLS="${REMOTE_URLS:-}"
REMOTE_INSECURE="${REMOTE_INSECURE:-0}"
SKIP_UNCONFIGURED="${SKIP_UNCONFIGURED:-0}"
ONLY_UNCONFIGURED="${ONLY_UNCONFIGURED:-0}"
LOG_DIR="${LOG_DIR:-}"
SUMMARY_FILE="${SUMMARY_FILE:-${GITHUB_STEP_SUMMARY:-}}"

if [ -n "${LOG_DIR}" ]; then
  mkdir -p "${LOG_DIR}"
fi

if [ "${MODE}" != "remote" ]; then
  ADMIN_TOKEN="${ADMIN_TOKEN:-servant-admin-smoke-$(date +%s)-$$}"
  MCP_TOKEN="${MCP_TOKEN:-servant-mcp-smoke-$(date +%s)-$$}"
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

if [ "${MODE}" = "remote" ] && [ "${ONLY_UNCONFIGURED}" != "1" ]; then
  if [ -z "${ADMIN_TOKEN}" ] || [ -z "${MCP_TOKEN}" ]; then
    echo "ADMIN_TOKEN and MCP_TOKEN must be set for MODE=remote (or set ONLY_UNCONFIGURED=1 for the 503 check)." >&2
    exit 2
  fi
fi

if ! command -v curl >/dev/null 2>&1; then
  echo "curl is required to run scripts/test-mcp.sh" >&2
  exit 1
fi

FIXTURES_DIR="docs/plugin-contract/fixtures/zips"
if [ ! -f "${FIXTURES_DIR}/valid-node-audit-webhook-1.0.0.zip" ]; then
  echo "Generating contract ZIP fixtures via scripts/generate-plugin-fixtures.mjs..."
  node scripts/generate-plugin-fixtures.mjs >/dev/null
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
  local phase="$2"
  local cid="$3"
  local log_target=""
  if [ -n "${LOG_DIR}" ]; then
    log_target="${LOG_DIR}/${variant}-mcp-${phase}.log"
  fi
  echo "  --- Docker logs for ${variant} [mcp:${phase}] (${cid}) ---" >&2
  if [ -n "${log_target}" ]; then
    docker logs "${cid}" > "${log_target}" 2>&1 || true
    tail -n 60 "${log_target}" >&2 || true
  else
    docker logs --tail 60 "${cid}" >&2 2>&1 || true
  fi
  echo "  --- End logs for ${variant} [mcp:${phase}] ---" >&2
}

dump_compose_logs() {
  local variant="$1"
  local phase="$2"
  local proj="$3"
  local base_f="$4"
  local ov_f="$5"
  local log_target=""
  if [ -n "${LOG_DIR}" ]; then
    log_target="${LOG_DIR}/${variant}-mcp-${phase}.log"
  fi
  echo "  --- Docker Compose logs for ${variant} [mcp:${phase}] (${proj}) ---" >&2
  if [ -n "${log_target}" ]; then
    docker compose -p "${proj}" -f "${base_f}" -f "${ov_f}" logs --no-color > "${log_target}" 2>&1 || true
    tail -n 80 "${log_target}" >&2 || true
  else
    docker compose -p "${proj}" -f "${base_f}" -f "${ov_f}" logs --no-color --tail 80 >&2 2>&1 || true
  fi
  echo "  --- End Compose logs for ${variant} [mcp:${phase}] ---" >&2
}

write_summary_header() {
  if [ -n "${SUMMARY_FILE}" ]; then
    {
      echo "### MCP Smoke Suite (\`mode=${MODE}\`, \`variant=${VARIANT}\`, \`protocol=${PROTOCOL_VERSION}\`)"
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
  local origin_header="${5:-}"
  local data_arg="${6:-}"
  local out_file="$7"
  local hdr_file="$8"

  local -a args=(-sS -D "${hdr_file}" -o "${out_file}" -w "%{http_code}" -X "${method}")
  if [ "${REMOTE_INSECURE}" = "1" ]; then
    args+=(-k)
  fi
  if [ -n "${auth_header}" ]; then
    args+=(-H "Authorization: ${auth_header}")
  fi
  if [ -n "${content_type}" ]; then
    args+=(-H "Content-Type: ${content_type}")
  fi
  if [ -n "${origin_header}" ]; then
    args+=(-H "Origin: ${origin_header}")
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

assert_header_regex() {
  local step="$1"
  local pattern="$2"
  local hdr_file="$3"
  if ! tr -d '\r' < "${hdr_file}" | grep -Eiq "${pattern}"; then
    echo "  [FAIL] ${step}: headers did not match /${pattern}/" >&2
    echo "  Headers: $(tr -d '\r' < "${hdr_file}")" >&2
    return 1
  fi
}

run_unconfigured_check() {
  local variant="$1"
  local base_url="$2"
  local work_dir="$3"
  local resp="${work_dir}/resp-unconfigured.json"
  local hdr="${work_dir}/hdr-unconfigured.txt"
  local code

  code=$(http_call POST "${base_url}/mcp" "Bearer ${MCP_TOKEN}" "application/json" "" '{"jsonrpc":"2.0","id":1,"method":"ping"}' "${resp}" "${hdr}")
  assert_status "${variant} unconfigured MCP_TOKEN POST /mcp" "503" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} unconfigured error code" '"MCP_TOKEN_UNCONFIGURED"' "${resp}" || return 1
}

run_mcp_smoke() {
  local variant="$1"
  local base_url="$2"
  local valid_zip="$3"
  local work_dir="$4"
  local resp="${work_dir}/resp.json"
  local hdr="${work_dir}/hdr.txt"
  local admin_bearer="Bearer ${ADMIN_TOKEN}"
  local mcp_bearer="Bearer ${MCP_TOKEN}"
  local code

  # 2. Health check
  code=$(http_call GET "${base_url}/health" "" "" "" "" "${resp}" "${hdr}")
  assert_status "${variant} GET /health" "200" "${code}" "${resp}" || return 1

  # 3. GET /mcp -> 405 Allow: POST
  code=$(http_call GET "${base_url}/mcp" "${mcp_bearer}" "" "" "" "${resp}" "${hdr}")
  assert_status "${variant} GET /mcp" "405" "${code}" "${resp}" || return 1
  assert_header_regex "${variant} Allow: POST header" "^allow:[[:space:]]*POST$" "${hdr}" || return 1

  # 4. POST /mcp without Bearer token -> 401
  code=$(http_call POST "${base_url}/mcp" "" "application/json" "" '{"jsonrpc":"2.0","id":1,"method":"ping"}' "${resp}" "${hdr}")
  assert_status "${variant} unauthenticated POST /mcp" "401" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} unauthenticated code" '"UNAUTHORIZED"' "${resp}" || return 1

  # 5. POST /mcp reusing ADMIN_TOKEN -> 401
  code=$(http_call POST "${base_url}/mcp" "${admin_bearer}" "application/json" "" '{"jsonrpc":"2.0","id":1,"method":"ping"}' "${resp}" "${hdr}")
  assert_status "${variant} ADMIN_TOKEN rejected on /mcp" "401" "${code}" "${resp}" || return 1

  # 6. POST /mcp with disallowed Origin -> 403
  code=$(http_call POST "${base_url}/mcp" "${mcp_bearer}" "application/json" "${DISALLOWED_ORIGIN}" '{"jsonrpc":"2.0","id":1,"method":"ping"}' "${resp}" "${hdr}")
  assert_status "${variant} disallowed Origin POST /mcp" "403" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} disallowed Origin code" '"ORIGIN_NOT_ALLOWED"' "${resp}" || return 1

  # 7. initialize with allowed Origin -> 200 + MCP-Protocol-Version
  code=$(http_call POST "${base_url}/mcp" "${mcp_bearer}" "application/json" "${ALLOWED_ORIGIN}" "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"${PROTOCOL_VERSION}\",\"capabilities\":{},\"clientInfo\":{\"name\":\"test-mcp\",\"version\":\"1.0.0\"}}}" "${resp}" "${hdr}")
  assert_status "${variant} initialize" "200" "${code}" "${resp}" || return 1
  assert_header_regex "${variant} MCP-Protocol-Version header" "^mcp-protocol-version:[[:space:]]*${PROTOCOL_VERSION}$" "${hdr}" || return 1
  assert_body_regex "${variant} initialize protocolVersion" "\"protocolVersion\"[[:space:]]*:[[:space:]]*\"${PROTOCOL_VERSION}\"" "${resp}" || return 1

  # 8. notifications/initialized -> 202 empty body
  code=$(http_call POST "${base_url}/mcp" "${mcp_bearer}" "application/json" "" '{"jsonrpc":"2.0","method":"notifications/initialized"}' "${resp}" "${hdr}")
  assert_status "${variant} notifications/initialized" "202" "${code}" "${resp}" || return 1
  if [ -s "${resp}" ]; then
    echo "  [FAIL] ${variant} notifications/initialized: expected empty body, got: $(cat "${resp}")" >&2
    return 1
  fi

  # 9. ping -> 200
  code=$(http_call POST "${base_url}/mcp" "${mcp_bearer}" "application/json" "" '{"jsonrpc":"2.0","id":2,"method":"ping"}' "${resp}" "${hdr}")
  assert_status "${variant} ping" "200" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} ping result" '"result"' "${resp}" || return 1

  # 10. tools/list -> 7 core tools with annotations
  code=$(http_call POST "${base_url}/mcp" "${mcp_bearer}" "application/json" "" '{"jsonrpc":"2.0","id":3,"method":"tools/list"}' "${resp}" "${hdr}")
  assert_status "${variant} tools/list" "200" "${code}" "${resp}" || return 1
  for tool_name in servant_whoami servant_server_info servant_health_check servant_list_plugins servant_invoke_plugin servant_plugin_validate servant_tail_logs; do
    assert_body_regex "${variant} tools/list contains ${tool_name}" "\"${tool_name}\"" "${resp}" || return 1
  done
  assert_body_regex "${variant} tools/list includes annotations" '"readOnlyHint"' "${resp}" || return 1

  # 11. tools/call servant_server_info, servant_whoami, servant_plugin_validate, servant_tail_logs -> 200
  code=$(http_call POST "${base_url}/mcp" "${mcp_bearer}" "application/json" "" '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"servant_server_info","arguments":{}}}' "${resp}" "${hdr}")
  assert_status "${variant} tools/call servant_server_info" "200" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} servant_server_info protocol" "\"${PROTOCOL_VERSION}\"" "${resp}" || return 1

  code=$(http_call POST "${base_url}/mcp" "${mcp_bearer}" "application/json" "" '{"jsonrpc":"2.0","id":"w","method":"tools/call","params":{"name":"servant_whoami","arguments":{}}}' "${resp}" "${hdr}")
  assert_status "${variant} tools/call servant_whoami" "200" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} servant_whoami role" '"operator"' "${resp}" || return 1

  code=$(http_call POST "${base_url}/mcp" "${mcp_bearer}" "application/json" "" '{"jsonrpc":"2.0","id":"v","method":"tools/call","params":{"name":"servant_plugin_validate","arguments":{"manifest":{"id":"bad id"}}}}' "${resp}" "${hdr}")
  assert_status "${variant} tools/call servant_plugin_validate" "200" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} servant_plugin_validate valid flag" '"valid"[[:space:]]*:[[:space:]]*false|\\"valid\\"[[:space:]]*:[[:space:]]*false' "${resp}" || return 1

  code=$(http_call POST "${base_url}/mcp" "${mcp_bearer}" "application/json" "" '{"jsonrpc":"2.0","id":"l","method":"tools/call","params":{"name":"servant_tail_logs","arguments":{"limit":5}}}' "${resp}" "${hdr}")
  assert_status "${variant} tools/call servant_tail_logs" "200" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} servant_tail_logs entries" '"entries"' "${resp}" || return 1

  # 12. resources/list -> 3 core resources
  code=$(http_call POST "${base_url}/mcp" "${mcp_bearer}" "application/json" "" '{"jsonrpc":"2.0","id":5,"method":"resources/list"}' "${resp}" "${hdr}")
  assert_status "${variant} resources/list" "200" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} resources/list info" '"servant://server/info"' "${resp}" || return 1
  assert_body_regex "${variant} resources/list registry" '"servant://plugins/registry"' "${resp}" || return 1
  assert_body_regex "${variant} resources/list metrics" '"servant://server/metrics"' "${resp}" || return 1

  # 13. resources/read servant://server/info & servant://server/metrics -> 200
  code=$(http_call POST "${base_url}/mcp" "${mcp_bearer}" "application/json" "" '{"jsonrpc":"2.0","id":6,"method":"resources/read","params":{"uri":"servant://server/info"}}' "${resp}" "${hdr}")
  assert_status "${variant} resources/read info" "200" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} resources/read info contents" '"contents"' "${resp}" || return 1

  code=$(http_call POST "${base_url}/mcp" "${mcp_bearer}" "application/json" "" '{"jsonrpc":"2.0","id":"m","method":"resources/read","params":{"uri":"servant://server/metrics"}}' "${resp}" "${hdr}")
  assert_status "${variant} resources/read metrics" "200" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} resources/read metrics rssBytes" 'rssBytes' "${resp}" || return 1

  # 14. Admin mutations over MCP denied with -32601
  code=$(http_call POST "${base_url}/mcp" "${mcp_bearer}" "application/json" "" '{"jsonrpc":"2.0","id":7,"method":"admin/plugins/upload"}' "${resp}" "${hdr}")
  assert_body_regex "${variant} admin mutation denied" '"code"[[:space:]]*:[[:space:]]*-32601' "${resp}" || return 1

  # 15. Plugin lifecycle auto-exposure verification
  code=$(http_call POST "${base_url}/admin/plugins/upload" "${admin_bearer}" "application/zip" "" "@${valid_zip}" "${resp}" "${hdr}")
  assert_status "${variant} upload plugin fixture" "201" "${code}" "${resp}" || return 1

  code=$(http_call POST "${base_url}/admin/plugins/audit-webhook/activate" "${admin_bearer}" "application/json" "" '{"version":"1.0.0"}' "${resp}" "${hdr}")
  assert_status "${variant} activate plugin fixture" "200" "${code}" "${resp}" || return 1

  code=$(http_call POST "${base_url}/mcp" "${mcp_bearer}" "application/json" "" '{"jsonrpc":"2.0","id":8,"method":"tools/list"}' "${resp}" "${hdr}")
  assert_status "${variant} tools/list with active plugin" "200" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} auto-exposed plugin tool" '"plugin_audit_webhook_status"' "${resp}" || return 1

  code=$(http_call POST "${base_url}/mcp" "${mcp_bearer}" "application/json" "" '{"jsonrpc":"2.0","id":"d","method":"tools/call","params":{"name":"plugin_audit_webhook_status","arguments":{"dry_run":true}}}' "${resp}" "${hdr}")
  assert_status "${variant} dry_run auto-exposed plugin tool" "200" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} plugin tool dryRun" '"dryRun"[[:space:]]*:[[:space:]]*true|\\"dryRun\\"[[:space:]]*:[[:space:]]*true' "${resp}" || return 1

  code=$(http_call POST "${base_url}/mcp" "${mcp_bearer}" "application/json" "" '{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"plugin_audit_webhook_status","arguments":{}}}' "${resp}" "${hdr}")
  assert_status "${variant} invoke auto-exposed plugin tool" "200" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} plugin tool ok" '"ok"[[:space:]]*:[[:space:]]*true|\\"ok\\"[[:space:]]*:[[:space:]]*true' "${resp}" || return 1

  code=$(http_call POST "${base_url}/admin/plugins/audit-webhook/deactivate" "${admin_bearer}" "" "" "" "${resp}" "${hdr}")
  assert_status "${variant} deactivate plugin fixture" "200" "${code}" "${resp}" || return 1

  code=$(http_call DELETE "${base_url}/admin/plugins/audit-webhook" "${admin_bearer}" "" "" "" "${resp}" "${hdr}")
  assert_status "${variant} uninstall plugin fixture" "200" "${code}" "${resp}" || return 1

  code=$(http_call POST "${base_url}/mcp" "${mcp_bearer}" "application/json" "" '{"jsonrpc":"2.0","id":10,"method":"tools/list"}' "${resp}" "${hdr}")
  assert_status "${variant} tools/list after uninstall" "200" "${code}" "${resp}" || return 1
  if grep -q '"plugin_audit_webhook_status"' "${resp}"; then
    echo "  [FAIL] ${variant}: plugin_audit_webhook_status still listed after uninstall" >&2
    return 1
  fi

  # 16. Oversized >1 MiB payload returns HTTP 413 JSON (not proxy HTML error page)
  local big_file="${work_dir}/oversized.json"
  {
    printf '{"jsonrpc":"2.0","id":11,"method":"ping","params":{"pad":"'
    head -c 1048577 /dev/zero | tr '\0' 'a'
    printf '"}}'
  } > "${big_file}"
  code=$(http_call POST "${base_url}/mcp" "${mcp_bearer}" "application/json" "" "@${big_file}" "${resp}" "${hdr}") || return 1
  assert_status "${variant} oversized >1MiB payload" "413" "${code}" "${resp}" || return 1
  assert_body_regex "${variant} oversized error code" '"PAYLOAD_TOO_LARGE"' "${resp}" || return 1
}

run_docker_variant() {
  local variant="$1"
  local port="$2"
  local valid_zip="$3"
  local work_dir="$4"

  if [ "${variant}" = "php-fpm-nginx" ]; then
    local base_compose="./templates/php-fpm-nginx/docker-compose.yml"

    # Phase 1: Unconfigured MCP_TOKEN -> 503
    local proj_u="servant-mcp-u-fpm-$$-${port}"
    local ov_u="${work_dir}/override-u.yml"
    cat > "${ov_u}" <<EOF
services:
  php-fpm:
    environment:
      - ADMIN_TOKEN=${ADMIN_TOKEN}
      - MCP_TOKEN=
      - MCP_ALLOWED_ORIGINS=${ALLOWED_ORIGIN}
  servant-php-fpm-nginx:
    ports:
      - "${port}:3000"
EOF
    ACTIVE_COMPOSE_PROJECTS+=("${proj_u}|${base_compose}|${ov_u}")
    if ! docker compose -p "${proj_u}" -f "${base_compose}" -f "${ov_u}" up -d --build >/dev/null; then
      dump_compose_logs "${variant}" "unconfigured" "${proj_u}" "${base_compose}" "${ov_u}"
      docker compose -p "${proj_u}" -f "${base_compose}" -f "${ov_u}" down -v >/dev/null 2>&1 || true
      return 1
    fi
    if ! wait_for_health "http://127.0.0.1:${port}"; then
      echo "  [FAIL] ${variant} failed /health (unconfigured)" >&2
      dump_compose_logs "${variant}" "unconfigured" "${proj_u}" "${base_compose}" "${ov_u}"
      docker compose -p "${proj_u}" -f "${base_compose}" -f "${ov_u}" down -v >/dev/null 2>&1 || true
      return 1
    fi
    if ! run_unconfigured_check "${variant}" "http://127.0.0.1:${port}" "${work_dir}"; then
      dump_compose_logs "${variant}" "unconfigured" "${proj_u}" "${base_compose}" "${ov_u}"
      docker compose -p "${proj_u}" -f "${base_compose}" -f "${ov_u}" down -v >/dev/null 2>&1 || true
      return 1
    fi
    docker compose -p "${proj_u}" -f "${base_compose}" -f "${ov_u}" down -v >/dev/null 2>&1 || true

    # Phase 2: Configured MCP_TOKEN -> full smoke
    local proj="servant-mcp-fpm-$$-${port}"
    local ov="${work_dir}/override.yml"
    cat > "${ov}" <<EOF
services:
  php-fpm:
    environment:
      - ADMIN_TOKEN=${ADMIN_TOKEN}
      - MCP_TOKEN=${MCP_TOKEN}
      - MCP_ALLOWED_ORIGINS=${ALLOWED_ORIGIN}
  servant-php-fpm-nginx:
    ports:
      - "${port}:3000"
EOF
    ACTIVE_COMPOSE_PROJECTS+=("${proj}|${base_compose}|${ov}")
    if ! docker compose -p "${proj}" -f "${base_compose}" -f "${ov}" up -d >/dev/null; then
      dump_compose_logs "${variant}" "configured" "${proj}" "${base_compose}" "${ov}"
      docker compose -p "${proj}" -f "${base_compose}" -f "${ov}" down -v >/dev/null 2>&1 || true
      return 1
    fi
    if ! wait_for_health "http://127.0.0.1:${port}"; then
      echo "  [FAIL] ${variant} failed /health" >&2
      dump_compose_logs "${variant}" "configured" "${proj}" "${base_compose}" "${ov}"
      docker compose -p "${proj}" -f "${base_compose}" -f "${ov}" down -v >/dev/null 2>&1 || true
      return 1
    fi
    if ! run_mcp_smoke "${variant}" "http://127.0.0.1:${port}" "${valid_zip}" "${work_dir}"; then
      dump_compose_logs "${variant}" "configured" "${proj}" "${base_compose}" "${ov}"
      docker compose -p "${proj}" -f "${base_compose}" -f "${ov}" down -v >/dev/null 2>&1 || true
      return 1
    fi
    docker compose -p "${proj}" -f "${base_compose}" -f "${ov}" down -v >/dev/null 2>&1 || true
    return 0
  fi

  local tag="servant-mcp-smoke-${variant}"
  local vol="servant-mcp-vol-${variant}-${port}-$$"

  docker build -q -t "${tag}" "./templates/${variant}" >/dev/null
  docker volume create "${vol}" >/dev/null
  ACTIVE_VOLUMES+=("${vol}")

  # Phase 1: Unconfigured MCP_TOKEN -> 503
  local cid_u
  cid_u=$(docker run -d --rm \
    --name "servant-mcp-u-${variant}-${port}-$$" \
    -p "${port}:3000" \
    -e "PORT=3000" \
    -e "ADMIN_TOKEN=${ADMIN_TOKEN}" \
    -e "MCP_TOKEN=" \
    -e "MCP_ALLOWED_ORIGINS=${ALLOWED_ORIGIN}" \
    -v "${vol}:/app/data" \
    "${tag}")
  ACTIVE_CONTAINERS+=("${cid_u}")
  if ! wait_for_health "http://127.0.0.1:${port}"; then
    echo "  [FAIL] ${variant} failed /health (unconfigured)" >&2
    dump_container_logs "${variant}" "unconfigured" "${cid_u}"
    docker rm -f "${cid_u}" >/dev/null 2>&1 || true
    docker volume rm -f "${vol}" >/dev/null 2>&1 || true
    return 1
  fi
  if ! run_unconfigured_check "${variant}" "http://127.0.0.1:${port}" "${work_dir}"; then
    dump_container_logs "${variant}" "unconfigured" "${cid_u}"
    docker rm -f "${cid_u}" >/dev/null 2>&1 || true
    docker volume rm -f "${vol}" >/dev/null 2>&1 || true
    return 1
  fi
  docker rm -f "${cid_u}" >/dev/null 2>&1 || true

  # Phase 2: Configured MCP_TOKEN -> full smoke
  local cid
  cid=$(docker run -d --rm \
    --name "servant-mcp-${variant}-${port}-$$" \
    -p "${port}:3000" \
    -e "PORT=3000" \
    -e "ADMIN_TOKEN=${ADMIN_TOKEN}" \
    -e "MCP_TOKEN=${MCP_TOKEN}" \
    -e "MCP_ALLOWED_ORIGINS=${ALLOWED_ORIGIN}" \
    -v "${vol}:/app/data" \
    "${tag}")
  ACTIVE_CONTAINERS+=("${cid}")
  if ! wait_for_health "http://127.0.0.1:${port}"; then
    echo "  [FAIL] ${variant} failed /health" >&2
    dump_container_logs "${variant}" "configured" "${cid}"
    docker rm -f "${cid}" >/dev/null 2>&1 || true
    docker volume rm -f "${vol}" >/dev/null 2>&1 || true
    return 1
  fi
  if ! run_mcp_smoke "${variant}" "http://127.0.0.1:${port}" "${valid_zip}" "${work_dir}"; then
    dump_container_logs "${variant}" "configured" "${cid}"
    docker rm -f "${cid}" >/dev/null 2>&1 || true
    docker volume rm -f "${vol}" >/dev/null 2>&1 || true
    return 1
  fi
  docker rm -f "${cid}" >/dev/null 2>&1 || true
  docker volume rm -f "${vol}" >/dev/null 2>&1 || true
}

start_host_proc() {
  local variant="$1"
  local port="$2"
  local data_dir="$3"
  local mcp_tok="$4"
  local work_dir="$5"

  case "${variant}" in
    node)
      [ -d "./templates/node/node_modules" ] || return 2
      PORT="${port}" SERVANT_DATA_DIR="${data_dir}" ADMIN_TOKEN="${ADMIN_TOKEN}" MCP_TOKEN="${mcp_tok}" MCP_ALLOWED_ORIGINS="${ALLOWED_ORIGIN}" \
        node "./templates/node/server.mjs" >/dev/null 2>&1 &
      ;;
    node-fastify)
      [ -d "./templates/node-fastify/node_modules" ] || return 2
      PORT="${port}" SERVANT_DATA_DIR="${data_dir}" ADMIN_TOKEN="${ADMIN_TOKEN}" MCP_TOKEN="${mcp_tok}" MCP_ALLOWED_ORIGINS="${ALLOWED_ORIGIN}" \
        node "./templates/node-fastify/server.mjs" >/dev/null 2>&1 &
      ;;
    python)
      command -v python3 >/dev/null 2>&1 || return 2
      PORT="${port}" SERVANT_DATA_DIR="${data_dir}" ADMIN_TOKEN="${ADMIN_TOKEN}" MCP_TOKEN="${mcp_tok}" MCP_ALLOWED_ORIGINS="${ALLOWED_ORIGIN}" \
        python3 "./templates/python/server.py" >/dev/null 2>&1 &
      ;;
    python-fastapi)
      command -v uvicorn >/dev/null 2>&1 || return 2
      PORT="${port}" SERVANT_DATA_DIR="${data_dir}" ADMIN_TOKEN="${ADMIN_TOKEN}" MCP_TOKEN="${mcp_tok}" MCP_ALLOWED_ORIGINS="${ALLOWED_ORIGIN}" \
        uvicorn server:app --app-dir "./templates/python-fastapi" --host 127.0.0.1 --port "${port}" >/dev/null 2>&1 &
      ;;
    go)
      command -v go >/dev/null 2>&1 || return 2
      local bin="${work_dir}/servant-go"
      if [ ! -x "${bin}" ]; then
        (cd "./templates/go" && CGO_ENABLED=0 go build -o "${bin}" .) >/dev/null 2>&1 || return 2
      fi
      PORT="${port}" SERVANT_DATA_DIR="${data_dir}" ADMIN_TOKEN="${ADMIN_TOKEN}" MCP_TOKEN="${mcp_tok}" MCP_ALLOWED_ORIGINS="${ALLOWED_ORIGIN}" \
        "${bin}" >/dev/null 2>&1 &
      ;;
    go-fiber)
      command -v go >/dev/null 2>&1 || return 2
      local bin="${work_dir}/servant-go-fiber"
      if [ ! -x "${bin}" ]; then
        (cd "./templates/go-fiber" && CGO_ENABLED=0 go build -o "${bin}" .) >/dev/null 2>&1 || return 2
      fi
      PORT="${port}" SERVANT_DATA_DIR="${data_dir}" ADMIN_TOKEN="${ADMIN_TOKEN}" MCP_TOKEN="${mcp_tok}" MCP_ALLOWED_ORIGINS="${ALLOWED_ORIGIN}" \
        "${bin}" >/dev/null 2>&1 &
      ;;
    php)
      command -v php >/dev/null 2>&1 || return 2
      PORT="${port}" SERVANT_DATA_DIR="${data_dir}" ADMIN_TOKEN="${ADMIN_TOKEN}" MCP_TOKEN="${mcp_tok}" MCP_ALLOWED_ORIGINS="${ALLOWED_ORIGIN}" \
        php -S "127.0.0.1:${port}" "./templates/php/index.php" >/dev/null 2>&1 &
      ;;
    php-frankenphp|php-fpm-nginx)
      return 2
      ;;
  esac
  echo $!
}

run_host_variant() {
  local variant="$1"
  local port="$2"
  local valid_zip="$3"
  local work_dir="$4"
  local data_dir="${work_dir}/data"
  mkdir -p "${data_dir}/plugins"

  # Check availability before starting
  case "${variant}" in
    node) [ -d "./templates/node/node_modules" ] || return 2 ;;
    node-fastify) [ -d "./templates/node-fastify/node_modules" ] || return 2 ;;
    python) command -v python3 >/dev/null 2>&1 || return 2 ;;
    python-fastapi) command -v uvicorn >/dev/null 2>&1 || return 2 ;;
    go|go-fiber) command -v go >/dev/null 2>&1 || return 2 ;;
    php) command -v php >/dev/null 2>&1 || return 2 ;;
    php-frankenphp|php-fpm-nginx) return 2 ;;
  esac

  # Phase 1: Unconfigured MCP_TOKEN -> 503
  local pid_u
  pid_u=$(start_host_proc "${variant}" "${port}" "${data_dir}" "" "${work_dir}") || return $?
  ACTIVE_PIDS+=("${pid_u}")
  if ! wait_for_health "http://127.0.0.1:${port}"; then
    echo "  [FAIL] ${variant} host process failed /health (unconfigured)" >&2
    kill "${pid_u}" >/dev/null 2>&1 || true
    return 1
  fi
  run_unconfigured_check "${variant}" "http://127.0.0.1:${port}" "${work_dir}" || { kill "${pid_u}" >/dev/null 2>&1 || true; wait "${pid_u}" >/dev/null 2>&1 || true; return 1; }
  kill "${pid_u}" >/dev/null 2>&1 || true
  wait "${pid_u}" >/dev/null 2>&1 || true

  # Phase 2: Configured MCP_TOKEN -> full smoke
  local pid
  pid=$(start_host_proc "${variant}" "${port}" "${data_dir}" "${MCP_TOKEN}" "${work_dir}") || return $?
  ACTIVE_PIDS+=("${pid}")
  if ! wait_for_health "http://127.0.0.1:${port}"; then
    echo "  [FAIL] ${variant} host process failed /health" >&2
    kill "${pid}" >/dev/null 2>&1 || true
    return 1
  fi
  run_mcp_smoke "${variant}" "http://127.0.0.1:${port}" "${valid_zip}" "${work_dir}" || { kill "${pid}" >/dev/null 2>&1 || true; wait "${pid}" >/dev/null 2>&1 || true; return 1; }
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

  if [ "${ONLY_UNCONFIGURED}" = "1" ]; then
    run_unconfigured_check "${variant}" "${base_url}" "${work_dir}" || return 1
    return 0
  fi

  if [ "${SKIP_UNCONFIGURED}" != "1" ]; then
    run_unconfigured_check "${variant}" "${base_url}" "${work_dir}" || return 1
  fi

  run_mcp_smoke "${variant}" "${base_url}" "${valid_zip}" "${work_dir}" || {
    local tmp_resp="${work_dir}/cleanup.json"
    local tmp_hdr="${work_dir}/cleanup.hdr"
    http_call POST "${base_url}/admin/plugins/audit-webhook/deactivate" "Bearer ${ADMIN_TOKEN}" "" "" "" "${tmp_resp}" "${tmp_hdr}" >/dev/null 2>&1 || true
    http_call DELETE "${base_url}/admin/plugins/audit-webhook" "Bearer ${ADMIN_TOKEN}" "" "" "" "${tmp_resp}" "${tmp_hdr}" >/dev/null 2>&1 || true
    return 1
  }
}

echo "SERVANT Cross-Runtime MCP Smoke Suite (variant=${VARIANT}, mode=${MODE}, protocol=${PROTOCOL_VERSION})"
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
      printf "  [PASS] %-16s (docker, 16/16 assertions passed)\n" "${rt}"
      write_summary_row "${rt}" "PASS" "16/16 assertions passed"
      PASSED=$((PASSED + 1))
    else
      printf "  [FAIL] %-16s (docker MCP smoke failed)\n" "${rt}" >&2
      write_summary_row "${rt}" "FAIL" "Docker MCP smoke failed (see logs)"
      FAILED=$((FAILED + 1))
    fi
  elif [ "${MODE}" = "remote" ]; then
    set +e
    run_remote_variant "${rt}" "${valid_zip}" "${work_dir}"
    rc=$?
    set -e
    if [ "${rc}" -eq 0 ]; then
      if [ "${ONLY_UNCONFIGURED}" = "1" ]; then
        printf "  [PASS] %-16s (remote, 503 unconfigured check passed)\n" "${rt}"
        write_summary_row "${rt}" "PASS" "503 unconfigured check passed"
      elif [ "${SKIP_UNCONFIGURED}" = "1" ]; then
        printf "  [PASS] %-16s (remote, 15/15 configured assertions passed)\n" "${rt}"
        write_summary_row "${rt}" "PASS" "15/15 configured assertions passed"
      else
        printf "  [PASS] %-16s (remote, 16/16 assertions passed)\n" "${rt}"
        write_summary_row "${rt}" "PASS" "16/16 assertions passed"
      fi
      PASSED=$((PASSED + 1))
    elif [ "${rc}" -eq 2 ]; then
      printf "  [SKIP] %-16s (no remote URL configured; set REMOTE_BASE_DOMAIN, REMOTE_URLS, or REMOTE_URL_*)\n" "${rt}"
      write_summary_row "${rt}" "SKIP" "No remote URL configured"
      SKIPPED=$((SKIPPED + 1))
    else
      printf "  [FAIL] %-16s (remote MCP smoke failed)\n" "${rt}" >&2
      write_summary_row "${rt}" "FAIL" "Remote MCP smoke failed"
      FAILED=$((FAILED + 1))
    fi
  else
    set +e
    run_host_variant "${rt}" "${port}" "${valid_zip}" "${work_dir}"
    rc=$?
    set -e
    if [ "${rc}" -eq 0 ]; then
      printf "  [PASS] %-16s (host, 16/16 assertions passed)\n" "${rt}"
      write_summary_row "${rt}" "PASS" "16/16 assertions passed"
      PASSED=$((PASSED + 1))
    elif [ "${rc}" -eq 2 ]; then
      printf "  [SKIP] %-16s (requires Docker / local toolchain; run MODE=docker ./scripts/test-mcp.sh %s)\n" "${rt}" "${rt}"
      write_summary_row "${rt}" "SKIP" "Requires Docker / local toolchain"
      SKIPPED=$((SKIPPED + 1))
    else
      printf "  [FAIL] %-16s (host MCP smoke failed)\n" "${rt}" >&2
      write_summary_row "${rt}" "FAIL" "Host MCP smoke failed"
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
