from __future__ import annotations

from collections import deque
from datetime import datetime, timezone
import hmac
import json
import math
import os
import re
import threading
import time
from typing import Any, Callable
from urllib.parse import quote

from plugin_manager import PluginHttpError, PluginManager


MCP_PROTOCOL_REVISION = "2026-07-28"
MCP_SERVER_VERSION = "2.5.0"
MAX_MCP_BODY_BYTES = 1024 * 1024  # 1 MiB
MAX_LOG_ENTRIES = 50
MAX_LATENCY_SAMPLES = 200

STRIPPED_HEADERS = frozenset(
    {
        "authorization",
        "cookie",
        "proxy-authorization",
        "x-admin-token",
        "x-forwarded-authorization",
        "x-servant-mcp-role",
        "x-servant-confirm",
    }
)
ALLOWED_INVOKE_METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS")
ALLOWED_INVOKE_METHOD_SET = frozenset(ALLOWED_INVOKE_METHODS)
READONLY_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})
ALLOWED_RUNTIMES = frozenset({"node-26", "python-3.15", "go-1.27", "php-8.6"})
ALLOWED_ROUTE_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "ALL"})
PLUGIN_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,48}$")
SEMVER_RE = re.compile(
    r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$"
)
ENTRY_RE = re.compile(r"^(?![/\\])(?!.*\.\.)(?![A-Za-z]:)[a-zA-Z0-9._/-]+\.(mjs|py|wasm|php)$")
SHA256_RE = re.compile(r"^[a-f0-9]{64}$")
ROUTE_PARAM_RE = re.compile(r":([a-zA-Z0-9_]+)")
NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")
STARTED_AT = time.monotonic()

READONLY_ANNOTATIONS = {
    "readOnlyHint": True,
    "destructiveHint": False,
    "idempotentHint": True,
    "openWorldHint": False,
}
MUTATING_ANNOTATIONS = {
    "readOnlyHint": False,
    "destructiveHint": False,
    "idempotentHint": False,
    "openWorldHint": False,
}


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _get_rss_bytes() -> int:
    try:
        with open("/proc/self/status", "r", encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("VmRSS:"):
                    parts = line.split()
                    if len(parts) >= 2:
                        return int(parts[1]) * 1024
    except OSError:
        pass
    try:
        import resource

        usage = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return int(usage * 1024)
    except Exception:
        return 0


def _constant_time_equal(expected: str | None, provided: str | None) -> bool:
    if not expected or not provided:
        return False
    return hmac.compare_digest(expected.encode("utf-8"), provided.encode("utf-8"))


def _get_header(headers: dict[str, Any] | None, name: str) -> str:
    if not isinstance(headers, dict):
        return ""
    target = name.lower()
    for key, val in headers.items():
        if str(key).lower() == target:
            if val is None:
                return ""
            if isinstance(val, (list, tuple)):
                return ", ".join(str(v) for v in val)
            return str(val)
    return ""


def _sanitize_headers(headers: dict[str, Any] | None) -> dict[str, str]:
    clean: dict[str, str] = {}
    if not isinstance(headers, dict):
        return clean
    for key, val in headers.items():
        lower = str(key).lower()
        if lower in STRIPPED_HEADERS or val is None:
            continue
        if isinstance(val, (list, tuple)):
            clean[lower] = ", ".join(str(v) for v in val)
        else:
            clean[lower] = str(val)
    return clean


def _normalize_origin(raw: str | None) -> str:
    trimmed = (raw or "").strip()
    if not trimmed:
        return ""
    return trimmed[:-1] if trimmed.endswith("/") else trimmed


def _parse_allowed_origins(raw: str | None) -> list[str]:
    items: list[str] = []
    for part in (raw or "").split(","):
        norm = _normalize_origin(part)
        if norm:
            items.append(norm)
    return items


def _base_headers(extra: dict[str, str] | None = None) -> dict[str, str]:
    out = {
        "Content-Type": "application/json; charset=utf-8",
        "MCP-Protocol-Version": MCP_PROTOCOL_REVISION,
        "Cache-Control": "no-store",
    }
    if extra:
        out.update(extra)
    return out


def _jsonrpc_error(req_id: Any, code: int, message: str, error_code: str | None = None) -> dict[str, Any]:
    err: dict[str, Any] = {"code": code, "message": message}
    if error_code:
        err["data"] = {"code": error_code}
    return {"jsonrpc": "2.0", "id": req_id, "error": err}


def _jsonrpc_result(req_id: Any, result: Any) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": req_id, "result": result}


def _slugify_segment(raw: str) -> str:
    cleaned = NON_ALNUM_RE.sub("_", (raw or "").lower()).strip("_")
    return cleaned or "root"


def _build_tool_name(plugin_id: str, route_path: str, method: str, used: set[str]) -> str:
    plugin_slug = (plugin_id or "").lower().replace("-", "_")
    route_slug = _slugify_segment(route_path)
    base = f"plugin_{plugin_slug}_{route_slug}"
    candidate = base[:64]
    if candidate not in used:
        used.add(candidate)
        return candidate

    suffix = f"_{(method or 'all').lower()}"
    candidate = f"{base[: max(1, 64 - len(suffix))]}{suffix}"
    if candidate not in used:
        used.add(candidate)
        return candidate

    idx = 2
    while f"{base[:58]}_{idx}" in used:
        idx += 1
    candidate = f"{base[:58]}_{idx}"
    used.add(candidate)
    return candidate


ROLE_RANK = {"readonly": 0, "operator": 1, "pg-admin": 2}


def _route_annotations(route_method: str, explicit_read_only: Any, explicit_destructive: Any = None) -> dict[str, bool]:
    if isinstance(explicit_read_only, bool):
        destr = explicit_destructive if isinstance(explicit_destructive, bool) else ((not explicit_read_only) and route_method == "DELETE")
        return {
            "readOnlyHint": explicit_read_only,
            "destructiveHint": destr,
            "idempotentHint": explicit_read_only or route_method in ("PUT", "DELETE"),
            "openWorldHint": False,
        }
    if route_method in READONLY_METHODS:
        out = dict(READONLY_ANNOTATIONS)
        out["destructiveHint"] = explicit_destructive is True
        return out
    if route_method == "DELETE":
        return {"readOnlyHint": False, "destructiveHint": True, "idempotentHint": True, "openWorldHint": False}
    if route_method == "PUT":
        return {"readOnlyHint": False, "destructiveHint": explicit_destructive is True, "idempotentHint": True, "openWorldHint": False}
    out = dict(MUTATING_ANNOTATIONS)
    out["destructiveHint"] = explicit_destructive is True
    return out


def _extract_path_params(route_path: str) -> list[str]:
    names: list[str] = []
    for m in ROUTE_PARAM_RE.finditer(route_path or ""):
        name = m.group(1)
        if name not in names:
            names.append(name)
    return names


def _materialize_path(route_path: str, path_params: Any) -> str:
    if not isinstance(path_params, dict):
        return route_path

    def _replace(match: re.Match[str]) -> str:
        name = match.group(1)
        if name in path_params and path_params[name] is not None:
            return quote(str(path_params[name]), safe="")
        return match.group(0)

    return ROUTE_PARAM_RE.sub(_replace, route_path or "/")


def _normalize_query(raw: Any) -> dict[str, str]:
    out: dict[str, str] = {}
    if not isinstance(raw, dict):
        return out
    for k, v in raw.items():
        if v is not None:
            out[str(k)] = str(v)
    return out


def _normalize_host_runtime(raw: str) -> str:
    if raw.startswith("node-"):
        return "node-26"
    if raw.startswith("python-"):
        return "python-3.15"
    if raw.startswith("go-"):
        return "go-1.27"
    if raw.startswith("php-"):
        return "php-8.6"
    return raw


def _validate_candidate_manifest(manifest: Any, host_runtime: str) -> dict[str, Any]:
    norm_host = _normalize_host_runtime(host_runtime)
    if not isinstance(manifest, dict):
        return {
            "valid": False,
            "errors": ["manifest must be a JSON object"],
            "derivedTools": [],
            "hostRuntime": norm_host,
            "matchesHostRuntime": False,
        }

    errors: list[str] = []
    pid = manifest.get("id") if isinstance(manifest.get("id"), str) else ""
    if not PLUGIN_ID_RE.match(pid):
        errors.append("id must match ^[a-z0-9][a-z0-9-]{1,48}$")
    name = manifest.get("name")
    if not isinstance(name, str) or not name.strip() or len(name) > 80:
        errors.append("name must be a non-empty string (max 80 chars)")
    ver = manifest.get("version")
    if not isinstance(ver, str) or not SEMVER_RE.match(ver):
        errors.append("version must be a valid SemVer 2.0.0 string")
    rt = manifest.get("runtime") if isinstance(manifest.get("runtime"), str) else ""
    if rt not in ALLOWED_RUNTIMES:
        errors.append("runtime must be one of: node-26, python-3.15, go-1.27, php-8.6")
    entry = manifest.get("entry")
    if not isinstance(entry, str) or not ENTRY_RE.match(entry):
        errors.append("entry must be a safe relative POSIX path ending in .mjs, .py, .wasm, or .php")
    checksum = manifest.get("checksumSha256")
    if not isinstance(checksum, str) or not SHA256_RE.match(checksum):
        errors.append("checksumSha256 must be a 64-character lowercase hex SHA-256 digest")

    derived_tools: list[dict[str, Any]] = []
    used: set[str] = set()
    routes = manifest.get("routes")
    if not isinstance(routes, list) or len(routes) == 0 or len(routes) > 64:
        errors.append("routes must be a non-empty array (1-64 items)")
    else:
        for idx, route in enumerate(routes):
            if not isinstance(route, dict):
                errors.append(f"routes[{idx}] must be an object")
                continue
            rm = route.get("method").upper() if isinstance(route.get("method"), str) else ""
            rp = route.get("path") if isinstance(route.get("path"), str) else ""
            if rm not in ALLOWED_ROUTE_METHODS:
                errors.append(f"routes[{idx}].method is invalid")
            if not rp.startswith("/") or ".." in rp:
                errors.append(f"routes[{idx}].path must start with / and not contain ..")
            if pid and rp:
                derived_tools.append(
                    {
                        "name": _build_tool_name(pid, rp, rm or "ALL", used),
                        "method": rm or "ALL",
                        "path": rp,
                        "annotations": _route_annotations(rm or "ALL", route.get("readOnly")),
                    }
                )

    return {
        "valid": len(errors) == 0,
        "errors": errors,
        "derivedTools": derived_tools,
        "hostRuntime": norm_host,
        "matchesHostRuntime": rt == norm_host,
    }


def _build_dynamic_plugin_tools(plugins: list[dict[str, Any]]) -> list[dict[str, Any]]:
    used: set[str] = set()
    entries: list[dict[str, Any]] = []
    for plugin in plugins:
        if not isinstance(plugin, dict) or plugin.get("status") != "active":
            continue
        routes = plugin.get("routes")
        if not isinstance(routes, list):
            continue
        plugin_id = str(plugin.get("id") or "")
        for route in routes:
            if not isinstance(route, dict) or not isinstance(route.get("path"), str):
                continue
            route_path = route["path"]
            route_method = str(route.get("method") or "ALL").upper()
            tool_name = _build_tool_name(plugin_id, route_path, route_method, used)
            param_names = _extract_path_params(route_path)
            annotations = _route_annotations(route_method, route.get("readOnly"), route.get("destructive"))
            raw_min_role = route.get("minRole")
            min_role = raw_min_role if isinstance(raw_min_role, str) and raw_min_role in ROLE_RANK else ("readonly" if annotations["readOnlyHint"] else "operator")
            requires_confirm = route.get("requiresConfirm") is True

            input_schema = route.get("inputSchema")
            props: dict[str, Any] = {
                "query": {
                    "type": "object",
                    "additionalProperties": {"type": "string"},
                    "description": "Optional URL query parameters.",
                },
                "body": input_schema
                if isinstance(input_schema, dict)
                else {"description": "Optional JSON or text request body."},
                "dry_run": {
                    "type": "boolean",
                    "description": "Validate request and preview dispatch without executing plugin code.",
                    "default": False,
                },
            }
            if requires_confirm:
                props["confirm"] = {
                    "type": "string",
                    "description": 'Exact target identifier (or "EXECUTE" for raw SQL) required to confirm this destructive action.',
                }
            if route_method == "ALL":
                props["method"] = {
                    "type": "string",
                    "enum": list(ALLOWED_INVOKE_METHODS),
                    "default": "GET",
                }
            if param_names:
                props["pathParams"] = {
                    "type": "object",
                    "properties": {p: {"type": "string"} for p in param_names},
                    "required": param_names,
                    "additionalProperties": False,
                }

            role_suffix = f" [role: {min_role}]" if min_role != "readonly" else ""
            raw_desc = route.get("description")
            desc = (
                f'{raw_desc.strip()}{role_suffix} ({route_method} {route_path} on plugin "{plugin_id}")'
                if isinstance(raw_desc, str) and raw_desc.strip()
                else f'Invoke active plugin "{plugin_id}" route {route_method} {route_path}.{role_suffix}'
            )
            tool_def: dict[str, Any] = {
                "name": tool_name,
                "description": desc,
                "annotations": annotations,
                "inputSchema": {
                    "type": "object",
                    "properties": props,
                    "additionalProperties": False,
                },
            }
            if isinstance(route.get("outputSchema"), dict):
                tool_def["outputSchema"] = route["outputSchema"]

            entries.append(
                {
                    "pluginId": plugin_id,
                    "pluginVersion": plugin.get("version"),
                    "routeMethod": route_method,
                    "routePath": route_path,
                    "readOnly": annotations["readOnlyHint"],
                    "minRole": min_role,
                    "requiresConfirm": requires_confirm,
                    "tool": tool_def,
                }
            )
    return entries


def _sanitize_plugin_list(snapshot: dict[str, Any]) -> dict[str, Any]:
    plugins = snapshot.get("plugins") if isinstance(snapshot.get("plugins"), list) else []
    dynamic = _build_dynamic_plugin_tools(plugins)
    tools_by_plugin: dict[str, list[str]] = {}
    for entry in dynamic:
        tools_by_plugin.setdefault(entry["pluginId"], []).append(entry["tool"]["name"])

    sanitized: list[dict[str, Any]] = []
    for p in plugins:
        if not isinstance(p, dict):
            continue
        pid = str(p.get("id") or "")
        sanitized.append(
            {
                "id": pid,
                "name": p.get("name"),
                "version": p.get("version"),
                "runtime": p.get("runtime"),
                "status": p.get("status"),
                "routes": p.get("routes"),
                "activatedAt": p.get("activatedAt"),
                "installedVersions": p.get("installedVersions"),
                "mcpTools": tools_by_plugin.get(pid, []),
            }
        )
    return {"revision": int(snapshot.get("revision", 0)), "plugins": sanitized}


def _core_tool_specs() -> list[dict[str, Any]]:
    return [
        {
            "name": "servant_whoami",
            "description": "Return active MCP token role, read-only state, rotation slot, and server scope.",
            "annotations": dict(READONLY_ANNOTATIONS),
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        },
        {
            "name": "servant_server_info",
            "description": "Return SERVANT variant metadata, runtime identifier, tier, MCP protocol revision, and capabilities.",
            "annotations": dict(READONLY_ANNOTATIONS),
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        },
        {
            "name": "servant_health_check",
            "description": "Return live server health status, uptime seconds, active plugin count, and registry revision.",
            "annotations": dict(READONLY_ANNOTATIONS),
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        },
        {
            "name": "servant_list_plugins",
            "description": "List installed V2.2 plugins with status, version, routes, and auto-exposed MCP tool names.",
            "annotations": dict(READONLY_ANNOTATIONS),
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        },
        {
            "name": "servant_invoke_plugin",
            "description": "Invoke any active V2.2 plugin route through the credential-stripped dispatcher (supports dry_run).",
            "annotations": dict(MUTATING_ANNOTATIONS),
            "inputSchema": {
                "type": "object",
                "required": ["pluginId", "path"],
                "properties": {
                    "pluginId": {"type": "string", "description": "Target plugin ID."},
                    "method": {
                        "type": "string",
                        "enum": list(ALLOWED_INVOKE_METHODS),
                        "default": "GET",
                    },
                    "path": {"type": "string", "description": "Route subpath starting with /."},
                    "query": {"type": "object", "additionalProperties": {"type": "string"}},
                    "body": {"description": "Optional JSON or text body."},
                    "dry_run": {"type": "boolean", "description": "Validate and preview invocation without executing.", "default": False},
                },
                "additionalProperties": False,
            },
        },
        {
            "name": "servant_plugin_validate",
            "description": "Validate a candidate plugin manifest.json and preview derived 64-char MCP tool names without writing to disk.",
            "annotations": dict(READONLY_ANNOTATIONS),
            "inputSchema": {
                "type": "object",
                "required": ["manifest"],
                "properties": {
                    "manifest": {"type": "object", "description": "Candidate manifest.json object."},
                },
                "additionalProperties": False,
            },
        },
        {
            "name": "servant_tail_logs",
            "description": "Return recent sanitized MCP invocation and error log entries from the in-memory ring buffer.",
            "annotations": dict(READONLY_ANNOTATIONS),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "limit": {"type": "integer", "minimum": 1, "maximum": MAX_LOG_ENTRIES, "default": 20},
                },
                "additionalProperties": False,
            },
        },
    ]


def _resource_specs() -> list[dict[str, Any]]:
    return [
        {
            "uri": "servant://server/info",
            "name": "SERVANT Server Info",
            "description": "Read-only JSON descriptor for the running SERVANT variant and MCP protocol revision.",
            "mimeType": "application/json",
        },
        {
            "uri": "servant://plugins/registry",
            "name": "SERVANT Plugin Registry",
            "description": "Read-only sanitized projection of /app/data/registry.json.",
            "mimeType": "application/json",
        },
        {
            "uri": "servant://server/metrics",
            "name": "SERVANT Server Metrics",
            "description": "Live runtime RSS, MCP request/tool/error counters, and avg/p95 latency.",
            "mimeType": "application/json",
        },
    ]


def _tool_result_payload(data: Any, is_error: bool = False) -> dict[str, Any]:
    return {
        "content": [{"type": "text", "text": json.dumps(data)}],
        "structuredContent": data,
        "isError": is_error,
    }


def _compute_latency_stats(samples: list[float]) -> tuple[float, float]:
    if not samples:
        return 0.0, 0.0
    avg = round(sum(samples) / len(samples), 2)
    ordered = sorted(samples)
    idx = min(len(ordered) - 1, max(0, math.ceil(len(ordered) * 0.95) - 1))
    return avg, round(ordered[idx], 2)


class McpServer:
    def __init__(
        self,
        plugin_manager: PluginManager,
        *,
        runtime: str = "python-3.15-fastapi",
        tier: str = "production",
        get_mcp_token: Callable[[], str | None] | None = None,
        get_mcp_token_previous: Callable[[], str | None] | None = None,
        get_mcp_readonly_token: Callable[[], str | None] | None = None,
        get_pg_admin_token: Callable[[], str | None] | None = None,
        get_allowed_origins: Callable[[], str | None] | None = None,
    ) -> None:
        self.plugin_manager = plugin_manager
        self.runtime = runtime
        self.tier = tier
        self._get_mcp_token = get_mcp_token or (lambda: os.environ.get("MCP_TOKEN"))
        self._get_mcp_token_previous = get_mcp_token_previous or (lambda: os.environ.get("MCP_TOKEN_PREVIOUS"))
        self._get_mcp_readonly_token = get_mcp_readonly_token or (lambda: os.environ.get("MCP_READONLY_TOKEN"))
        self._get_pg_admin_token = get_pg_admin_token or (lambda: os.environ.get("PG_ADMIN_TOKEN"))
        self._get_allowed_origins = get_allowed_origins or (lambda: os.environ.get("MCP_ALLOWED_ORIGINS"))
        self._lock = threading.Lock()
        self._total_requests = 0
        self._total_tool_calls = 0
        self._total_errors = 0
        self._latency_samples: deque[float] = deque(maxlen=MAX_LATENCY_SAMPLES)
        self._log_buffer: deque[dict[str, Any]] = deque(maxlen=MAX_LOG_ENTRIES)

    def _record(
        self,
        event: str,
        *,
        status: int,
        duration_ms: float,
        tool: str | None = None,
        method: str | None = None,
        role: str | None = None,
        is_error: bool = False,
        inc_tool: bool = False,
    ) -> None:
        rounded = round(max(0.0, duration_ms), 2)
        with self._lock:
            if inc_tool:
                self._total_tool_calls += 1
            if is_error:
                self._total_errors += 1
            self._latency_samples.append(rounded)
            self._log_buffer.append(
                {
                    "timestamp": _utc_now_iso(),
                    "event": event,
                    "tool": tool,
                    "method": method,
                    "status": status,
                    "durationMs": rounded,
                    "role": role,
                }
            )

    def _authenticate(
        self,
        headers: dict[str, Any] | None,
    ) -> tuple[dict[str, Any] | None, tuple[int, dict[str, str], dict[str, Any]] | None]:
        primary = (self._get_mcp_token() or "").strip()
        previous = (self._get_mcp_token_previous() or "").strip()
        readonly = (self._get_mcp_readonly_token() or "").strip()
        pg_admin = (self._get_pg_admin_token() or "").strip()
        if not primary and not readonly and not pg_admin:
            return None, (
                503,
                _base_headers(),
                _jsonrpc_error(None, -32003, "MCP_TOKEN is not configured", "MCP_TOKEN_UNCONFIGURED"),
            )

        auth_header = _get_header(headers, "authorization")
        if not auth_header.startswith("Bearer "):
            return None, (
                401,
                _base_headers(),
                _jsonrpc_error(None, -32001, "Missing or invalid Bearer token", "UNAUTHORIZED"),
            )
        provided = auth_header[len("Bearer ") :].strip()
        if pg_admin and _constant_time_equal(pg_admin, provided):
            return {"role": "pg-admin", "readOnly": False, "rotationSlot": "pg-admin", "rank": ROLE_RANK["pg-admin"]}, None
        if primary and _constant_time_equal(primary, provided):
            return {"role": "operator", "readOnly": False, "rotationSlot": "current", "rank": ROLE_RANK["operator"]}, None
        if previous and _constant_time_equal(previous, provided):
            return {"role": "operator", "readOnly": False, "rotationSlot": "previous", "rank": ROLE_RANK["operator"]}, None
        if readonly and _constant_time_equal(readonly, provided):
            return {"role": "readonly", "readOnly": True, "rotationSlot": "readonly", "rank": ROLE_RANK["readonly"]}, None
        return None, (
            401,
            _base_headers(),
            _jsonrpc_error(None, -32001, "Invalid Bearer token", "UNAUTHORIZED"),
        )

    def _build_whoami(self, auth: dict[str, Any]) -> dict[str, Any]:
        scope = (
            "read-only core and plugin tools"
            if auth["readOnly"]
            else ("all core, operator, and pg-admin plugin tools" if auth["role"] == "pg-admin" else "core and operator plugin tools (excludes pg-admin)")
        )
        return {
            "service": "servant",
            "runtime": self.runtime,
            "tier": self.tier,
            "role": auth["role"],
            "roleRank": auth.get("rank", 0),
            "readOnly": auth["readOnly"],
            "rotationSlot": auth["rotationSlot"],
            "mcpVersion": MCP_SERVER_VERSION,
            "protocolVersion": MCP_PROTOCOL_REVISION,
            "allowedToolsScope": scope,
        }

    def _build_server_info(self) -> dict[str, Any]:
        snapshot = self.plugin_manager.list_plugins()
        plugins = snapshot.get("plugins") or []
        active_count = sum(1 for p in plugins if isinstance(p, dict) and p.get("status") == "active")
        return {
            "service": "servant",
            "runtime": self.runtime,
            "tier": self.tier,
            "protocolVersion": MCP_PROTOCOL_REVISION,
            "mcpVersion": MCP_SERVER_VERSION,
            "capabilities": {
                "tools": {"listChanged": False},
                "resources": {"subscribe": False, "listChanged": False},
            },
            "activePluginCount": active_count,
            "registryRevision": int(snapshot.get("revision", 0)),
            "timestamp": _utc_now_iso(),
        }

    def _build_health_info(self) -> dict[str, Any]:
        snapshot = self.plugin_manager.list_plugins()
        plugins = snapshot.get("plugins") or []
        active_count = sum(1 for p in plugins if isinstance(p, dict) and p.get("status") == "active")
        return {
            "status": "healthy",
            "runtime": self.runtime,
            "protocolVersion": MCP_PROTOCOL_REVISION,
            "uptimeSeconds": int(time.monotonic() - STARTED_AT),
            "activePluginCount": active_count,
            "registryRevision": int(snapshot.get("revision", 0)),
        }

    def _build_metrics_info(self) -> dict[str, Any]:
        snapshot = self.plugin_manager.list_plugins()
        plugins = snapshot.get("plugins") or []
        active_count = sum(1 for p in plugins if isinstance(p, dict) and p.get("status") == "active")
        with self._lock:
            total_req = self._total_requests
            total_tools = self._total_tool_calls
            total_err = self._total_errors
            samples = list(self._latency_samples)
            recent_err = sum(1 for e in self._log_buffer if e["status"] >= 400 or e["event"] == "tool_error")
        avg_ms, p95_ms = _compute_latency_stats(samples)
        return {
            "runtime": self.runtime,
            "tier": self.tier,
            "mcpVersion": MCP_SERVER_VERSION,
            "protocolVersion": MCP_PROTOCOL_REVISION,
            "uptimeSeconds": int(time.monotonic() - STARTED_AT),
            "rssBytes": _get_rss_bytes(),
            "activePluginCount": active_count,
            "registryRevision": int(snapshot.get("revision", 0)),
            "totalMcpRequests": total_req,
            "totalToolCalls": total_tools,
            "totalErrors": total_err,
            "recentErrorCount": recent_err,
            "avgLatencyMs": avg_ms,
            "p95LatencyMs": p95_ms,
        }

    def _precheck(
        self,
        method: str,
        headers: dict[str, Any] | None,
        raw_body: bytes,
        start_t: float,
    ) -> tuple[dict[str, Any] | None, tuple[int, dict[str, str], dict[str, Any] | None] | None]:
        with self._lock:
            self._total_requests += 1

        http_method = (method or "GET").upper()
        if http_method != "POST":
            self._record("http_error", status=405, duration_ms=(time.monotonic() - start_t) * 1000, method=http_method, is_error=True)
            return None, (
                405,
                _base_headers({"Allow": "POST"}),
                _jsonrpc_error(None, -32600, "Only POST is supported on /mcp (stateless Streamable HTTP)", "METHOD_NOT_ALLOWED"),
            )

        auth, auth_err = self._authenticate(headers)
        if auth_err is not None:
            self._record("auth_error", status=auth_err[0], duration_ms=(time.monotonic() - start_t) * 1000, method=http_method, is_error=True)
            return None, auth_err
        assert auth is not None

        origin_header = _normalize_origin(_get_header(headers, "origin"))
        if origin_header:
            allowed = _parse_allowed_origins(self._get_allowed_origins())
            if origin_header not in allowed:
                self._record("origin_denied", status=403, duration_ms=(time.monotonic() - start_t) * 1000, method=http_method, role=auth["role"], is_error=True)
                return None, (
                    403,
                    _base_headers(),
                    _jsonrpc_error(None, -32002, "Origin is not allowed", "ORIGIN_NOT_ALLOWED"),
                )

        if len(raw_body) > MAX_MCP_BODY_BYTES:
            self._record("payload_too_large", status=413, duration_ms=(time.monotonic() - start_t) * 1000, role=auth["role"], is_error=True)
            return None, (
                413,
                _base_headers(),
                _jsonrpc_error(None, -32600, f"Payload exceeds {MAX_MCP_BODY_BYTES} byte limit", "PAYLOAD_TOO_LARGE"),
            )

        if not raw_body:
            self._record("parse_error", status=400, duration_ms=(time.monotonic() - start_t) * 1000, role=auth["role"], is_error=True)
            return None, (
                400,
                _base_headers(),
                _jsonrpc_error(None, -32700, "Empty JSON-RPC payload", "PARSE_ERROR"),
            )

        try:
            message = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._record("parse_error", status=400, duration_ms=(time.monotonic() - start_t) * 1000, role=auth["role"], is_error=True)
            return None, (
                400,
                _base_headers(),
                _jsonrpc_error(None, -32700, "Invalid JSON payload", "PARSE_ERROR"),
            )

        if not isinstance(message, dict):
            self._record("invalid_request", status=400, duration_ms=(time.monotonic() - start_t) * 1000, role=auth["role"], is_error=True)
            return None, (
                400,
                _base_headers(),
                _jsonrpc_error(None, -32600, "Expected a single JSON-RPC 2.0 request object", "INVALID_REQUEST"),
            )

        has_id = "id" in message
        req_id = message.get("id") if has_id else None
        rpc_method = message.get("method")
        if message.get("jsonrpc") != "2.0" or not isinstance(rpc_method, str) or not rpc_method.strip():
            self._record("invalid_request", status=400, duration_ms=(time.monotonic() - start_t) * 1000, role=auth["role"], is_error=True)
            return None, (
                400,
                _base_headers(),
                _jsonrpc_error(req_id, -32600, 'Request must specify jsonrpc "2.0" and string method', "INVALID_REQUEST"),
            )

        rpc_method = rpc_method.strip()
        params = message.get("params") if "params" in message and message.get("params") is not None else {}
        if not isinstance(params, dict):
            self._record("invalid_params", status=200, duration_ms=(time.monotonic() - start_t) * 1000, method=rpc_method, role=auth["role"], is_error=True)
            return None, (
                200,
                _base_headers(),
                _jsonrpc_error(req_id, -32602, "params must be an object", "INVALID_PARAMS"),
            )

        mirrored_method = _get_header(headers, "mcp-method").strip()
        if mirrored_method and mirrored_method != rpc_method:
            self._record("header_mismatch", status=200, duration_ms=(time.monotonic() - start_t) * 1000, method=rpc_method, role=auth["role"], is_error=True)
            return None, (
                200,
                _base_headers(),
                _jsonrpc_error(req_id, -32602, "Mcp-Method header does not match JSON-RPC method", "INVALID_PARAMS"),
            )

        mirrored_name = _get_header(headers, "mcp-name").strip()
        if mirrored_name:
            if rpc_method == "tools/call" and isinstance(params.get("name"), str) and mirrored_name != params["name"]:
                self._record("header_mismatch", status=200, duration_ms=(time.monotonic() - start_t) * 1000, tool=params["name"], method=rpc_method, role=auth["role"], is_error=True)
                return None, (
                    200,
                    _base_headers(),
                    _jsonrpc_error(req_id, -32602, "Mcp-Name header does not match tool name", "INVALID_PARAMS"),
                )
            if rpc_method == "resources/read" and isinstance(params.get("uri"), str) and mirrored_name != params["uri"]:
                self._record("header_mismatch", status=200, duration_ms=(time.monotonic() - start_t) * 1000, method=rpc_method, role=auth["role"], is_error=True)
                return None, (
                    200,
                    _base_headers(),
                    _jsonrpc_error(req_id, -32602, "Mcp-Name header does not match resource URI", "INVALID_PARAMS"),
                )

        return {"has_id": has_id, "id": req_id, "method": rpc_method, "params": params, "auth": auth}, None

    def _resolve_non_dispatch(
        self,
        parsed: dict[str, Any],
        start_t: float,
    ) -> tuple[int, dict[str, str], dict[str, Any] | None] | None:
        req_id = parsed["id"]
        has_id = parsed["has_id"]
        rpc_method = parsed["method"]
        params = parsed["params"]
        auth = parsed["auth"]
        role = auth["role"]

        if rpc_method.startswith("notifications/"):
            status = 200 if has_id else 202
            self._record("notification", status=status, duration_ms=(time.monotonic() - start_t) * 1000, method=rpc_method, role=role)
            if not has_id:
                return 202, _base_headers(), None
            return 200, _base_headers(), _jsonrpc_result(req_id, {})

        if rpc_method == "initialize":
            self._record("initialize", status=200, duration_ms=(time.monotonic() - start_t) * 1000, method=rpc_method, role=role)
            return (
                200,
                _base_headers(),
                _jsonrpc_result(
                    req_id,
                    {
                        "protocolVersion": MCP_PROTOCOL_REVISION,
                        "capabilities": {
                            "tools": {"listChanged": False},
                            "resources": {"subscribe": False, "listChanged": False},
                        },
                        "serverInfo": {"name": f"servant-{self.runtime}", "version": MCP_SERVER_VERSION},
                    },
                ),
            )

        if rpc_method == "ping":
            self._record("ping", status=200, duration_ms=(time.monotonic() - start_t) * 1000, method=rpc_method, role=role)
            return 200, _base_headers(), _jsonrpc_result(req_id, {})

        if rpc_method == "tools/list":
            snapshot = self.plugin_manager.list_plugins()
            dynamic_tools = [e["tool"] for e in _build_dynamic_plugin_tools(snapshot.get("plugins") or [])]
            self._record("tools_list", status=200, duration_ms=(time.monotonic() - start_t) * 1000, method=rpc_method, role=role)
            return 200, _base_headers(), _jsonrpc_result(req_id, {"tools": _core_tool_specs() + dynamic_tools})

        if rpc_method == "resources/list":
            self._record("resources_list", status=200, duration_ms=(time.monotonic() - start_t) * 1000, method=rpc_method, role=role)
            return 200, _base_headers(), _jsonrpc_result(req_id, {"resources": _resource_specs()})

        if rpc_method == "resources/read":
            uri = params.get("uri") if isinstance(params.get("uri"), str) else ""
            if uri == "servant://server/info":
                self._record("resource_read", status=200, duration_ms=(time.monotonic() - start_t) * 1000, method=uri, role=role)
                return 200, _base_headers(), _jsonrpc_result(req_id, {"contents": [{"uri": uri, "mimeType": "application/json", "text": json.dumps(self._build_server_info())}]})
            if uri == "servant://plugins/registry":
                self._record("resource_read", status=200, duration_ms=(time.monotonic() - start_t) * 1000, method=uri, role=role)
                return 200, _base_headers(), _jsonrpc_result(req_id, {"contents": [{"uri": uri, "mimeType": "application/json", "text": json.dumps(_sanitize_plugin_list(self.plugin_manager.list_plugins()))}]})
            if uri == "servant://server/metrics":
                self._record("resource_read", status=200, duration_ms=(time.monotonic() - start_t) * 1000, method=uri, role=role)
                return 200, _base_headers(), _jsonrpc_result(req_id, {"contents": [{"uri": uri, "mimeType": "application/json", "text": json.dumps(self._build_metrics_info())}]})
            self._record("resource_not_found", status=200, duration_ms=(time.monotonic() - start_t) * 1000, method=uri, role=role, is_error=True)
            return 200, _base_headers(), _jsonrpc_error(req_id, -32602, f"Unknown resource URI: {uri}", "RESOURCE_NOT_FOUND")

        if rpc_method != "tools/call":
            self._record("method_not_found", status=200, duration_ms=(time.monotonic() - start_t) * 1000, method=rpc_method, role=role, is_error=True)
            return 200, _base_headers(), _jsonrpc_error(req_id, -32601, f"Method not found: {rpc_method}", "METHOD_NOT_FOUND")

        tool_name = params.get("name") if isinstance(params.get("name"), str) else ""
        args = params.get("arguments") if "arguments" in params and params.get("arguments") is not None else {}
        if not tool_name or not isinstance(args, dict):
            self._record("invalid_params", status=200, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name or None, role=role, is_error=True, inc_tool=True)
            return 200, _base_headers(), _jsonrpc_error(req_id, -32602, "tools/call requires string name and object arguments", "INVALID_PARAMS")

        if tool_name == "servant_whoami":
            self._record("tool_call", status=200, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, role=role, inc_tool=True)
            return 200, _base_headers(), _jsonrpc_result(req_id, _tool_result_payload(self._build_whoami(auth)))
        if tool_name == "servant_server_info":
            self._record("tool_call", status=200, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, role=role, inc_tool=True)
            return 200, _base_headers(), _jsonrpc_result(req_id, _tool_result_payload(self._build_server_info()))
        if tool_name == "servant_health_check":
            self._record("tool_call", status=200, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, role=role, inc_tool=True)
            return 200, _base_headers(), _jsonrpc_result(req_id, _tool_result_payload(self._build_health_info()))
        if tool_name == "servant_list_plugins":
            self._record("tool_call", status=200, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, role=role, inc_tool=True)
            return 200, _base_headers(), _jsonrpc_result(req_id, _tool_result_payload(_sanitize_plugin_list(self.plugin_manager.list_plugins())))
        if tool_name == "servant_plugin_validate":
            res = _validate_candidate_manifest(args.get("manifest"), self.runtime)
            self._record("tool_call", status=200, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, role=role, inc_tool=True)
            return 200, _base_headers(), _jsonrpc_result(req_id, _tool_result_payload(res, False))
        if tool_name == "servant_tail_logs":
            raw_limit = args.get("limit", 20)
            limit = int(raw_limit) if isinstance(raw_limit, (int, float)) and not isinstance(raw_limit, bool) else 20
            limit = max(1, min(MAX_LOG_ENTRIES, limit))
            with self._lock:
                entries = list(self._log_buffer)[-limit:]
                total_buf = len(self._log_buffer)
            self._record("tool_call", status=200, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, role=role, inc_tool=True)
            return 200, _base_headers(), _jsonrpc_result(req_id, _tool_result_payload({"entries": entries, "totalBuffered": total_buf}))
        return None

    def _prepare_dispatch(
        self,
        parsed: dict[str, Any],
        headers: dict[str, Any] | None,
        start_t: float,
    ) -> tuple[tuple[str, dict[str, Any], str] | None, tuple[int, dict[str, str], dict[str, Any] | None] | None]:
        req_id = parsed["id"]
        params = parsed["params"]
        auth = parsed["auth"]
        role = auth["role"]
        tool_name = str(params.get("name") or "")
        args = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}

        if tool_name == "servant_invoke_plugin":
            plugin_id = args.get("pluginId").strip() if isinstance(args.get("pluginId"), str) else ""
            raw_path = args.get("path").strip() if isinstance(args.get("path"), str) else ""
            invoke_method = str(args.get("method") or "GET").upper()
            if (
                not plugin_id
                or not raw_path.startswith("/")
                or ".." in raw_path
                or invoke_method not in ALLOWED_INVOKE_METHOD_SET
            ):
                self._record("invalid_params", status=200, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, method=invoke_method, role=role, is_error=True, inc_tool=True)
                return None, (
                    200,
                    _base_headers(),
                    _jsonrpc_error(req_id, -32602, "Invalid pluginId, method, or path for servant_invoke_plugin", "INVALID_PARAMS"),
                )
            if auth["readOnly"] and invoke_method not in READONLY_METHODS:
                self._record("readonly_denied", status=403, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, method=invoke_method, role=role, is_error=True, inc_tool=True)
                return None, (
                    200,
                    _base_headers(),
                    _jsonrpc_error(req_id, -32004, "Read-only MCP token cannot invoke mutating methods", "READ_ONLY_TOKEN"),
                )
            query = _normalize_query(args.get("query"))
            if args.get("dry_run") is True:
                plugins = self.plugin_manager.list_plugins().get("plugins") or []
                found = any(isinstance(p, dict) and p.get("id") == plugin_id and p.get("status") == "active" for p in plugins)
                self._record("tool_dry_run", status=200 if found else 404, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, method=invoke_method, role=role, inc_tool=True)
                return None, (
                    200,
                    _base_headers(),
                    _jsonrpc_result(
                        req_id,
                        _tool_result_payload(
                            {
                                "dryRun": True,
                                "pluginActive": found,
                                "wouldInvoke": {"pluginId": plugin_id, "method": invoke_method, "path": raw_path, "query": query},
                                "role": role,
                                "readOnly": auth["readOnly"],
                            },
                            not found,
                        ),
                    ),
                )
            return (
                plugin_id,
                {"method": invoke_method, "path": raw_path, "query": query, "headers": _sanitize_headers(headers), "body": args.get("body")},
                tool_name,
            ), None

        dynamic_entries = _build_dynamic_plugin_tools(self.plugin_manager.list_plugins().get("plugins") or [])
        match = next((e for e in dynamic_entries if e["tool"]["name"] == tool_name), None)
        if match is None:
            self._record("tool_not_found", status=200, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, role=role, is_error=True, inc_tool=True)
            return None, (200, _base_headers(), _jsonrpc_error(req_id, -32602, f"Unknown tool: {tool_name}", "TOOL_NOT_FOUND"))

        route_method = match["routeMethod"]
        dispatch_method = str(args.get("method") or "GET").upper() if route_method == "ALL" else route_method
        if dispatch_method not in ALLOWED_INVOKE_METHOD_SET:
            self._record("invalid_params", status=200, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, method=dispatch_method, role=role, is_error=True, inc_tool=True)
            return None, (200, _base_headers(), _jsonrpc_error(req_id, -32602, f"Invalid HTTP method: {dispatch_method}", "INVALID_PARAMS"))
        effective_ro = dispatch_method in READONLY_METHODS if route_method == "ALL" else match["readOnly"]
        if auth["readOnly"] and not effective_ro:
            self._record("readonly_denied", status=403, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, method=dispatch_method, role=role, is_error=True, inc_tool=True)
            return None, (200, _base_headers(), _jsonrpc_error(req_id, -32004, "Read-only MCP token cannot invoke mutating plugin tools", "READ_ONLY_TOKEN"))
        req_rank = ROLE_RANK.get(match.get("minRole", "operator"), ROLE_RANK["operator"])
        if auth.get("rank", 0) < req_rank:
            self._record("role_denied", status=403, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, method=dispatch_method, role=role, is_error=True, inc_tool=True)
            return None, (200, _base_headers(), _jsonrpc_error(req_id, -32004, f'Role "{role}" cannot invoke tool requiring "{match.get("minRole")}"', "INSUFFICIENT_ROLE"))
        if match.get("requiresConfirm") and args.get("dry_run") is not True:
            confirm_val = args.get("confirm")
            if not isinstance(confirm_val, str) or not confirm_val.strip():
                self._record("confirm_required", status=200, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, method=dispatch_method, role=role, is_error=True, inc_tool=True)
                return None, (200, _base_headers(), _jsonrpc_error(req_id, -32602, "Destructive tool requires explicit confirm string (or dry_run: true)", "CONFIRMATION_REQUIRED"))
        target_path = _materialize_path(match["routePath"], args.get("pathParams"))
        if ".." in target_path:
            self._record("invalid_params", status=200, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, method=dispatch_method, role=role, is_error=True, inc_tool=True)
            return None, (200, _base_headers(), _jsonrpc_error(req_id, -32602, "Invalid route path parameters", "INVALID_PARAMS"))
        query = _normalize_query(args.get("query"))
        if args.get("dry_run") is True:
            self._record("tool_dry_run", status=200, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, method=dispatch_method, role=role, inc_tool=True)
            return None, (
                200,
                _base_headers(),
                _jsonrpc_result(
                    req_id,
                    _tool_result_payload(
                        {
                            "dryRun": True,
                            "pluginActive": True,
                            "wouldInvoke": {"pluginId": match["pluginId"], "method": dispatch_method, "path": target_path, "query": query},
                            "role": role,
                            "minRole": match.get("minRole"),
                            "requiresConfirm": match.get("requiresConfirm"),
                            "readOnly": auth["readOnly"],
                        }
                    ),
                ),
            )
        plugin_headers = _sanitize_headers(headers)
        plugin_headers["x-servant-mcp-role"] = role
        if isinstance(args.get("confirm"), str):
            plugin_headers["x-servant-confirm"] = args["confirm"]
        return (
            match["pluginId"],
            {"method": dispatch_method, "path": target_path, "query": query, "headers": plugin_headers, "body": args.get("body")},
            tool_name,
        ), None

    def handle_request(
        self,
        *,
        method: str,
        headers: dict[str, Any] | None,
        raw_body: bytes,
    ) -> tuple[int, dict[str, str], dict[str, Any] | None]:
        start_t = time.monotonic()
        parsed, err_resp = self._precheck(method, headers, raw_body, start_t)
        if err_resp is not None:
            return err_resp
        assert parsed is not None

        non_dispatch = self._resolve_non_dispatch(parsed, start_t)
        if non_dispatch is not None:
            return non_dispatch

        dispatch_args, disp_err = self._prepare_dispatch(parsed, headers, start_t)
        if disp_err is not None:
            return disp_err
        assert dispatch_args is not None

        req_id = parsed["id"]
        role = parsed["auth"]["role"]
        plugin_id, req_input, tool_name = dispatch_args
        try:
            dispatched = self.plugin_manager.dispatch(plugin_id, req_input)
            resp_status = int(dispatched.get("status") or 200)
            is_err = resp_status >= 400
            self._record("tool_error" if is_err else "tool_call", status=resp_status, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, method=req_input["method"], role=role, is_error=is_err, inc_tool=True)
            return 200, _base_headers(), _jsonrpc_result(req_id, _tool_result_payload(dispatched, is_err))
        except PluginHttpError as exc:
            self._record("tool_error", status=500, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, method=req_input["method"], role=role, is_error=True, inc_tool=True)
            return 200, _base_headers(), _jsonrpc_result(req_id, _tool_result_payload(exc.to_envelope(), True))
        except Exception:
            self._record("tool_error", status=500, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, method=req_input["method"], role=role, is_error=True, inc_tool=True)
            return (
                200,
                _base_headers(),
                _jsonrpc_result(
                    req_id,
                    _tool_result_payload({"error": True, "code": "PLUGIN_LOAD_FAILED", "message": "Plugin invocation failed"}, True),
                ),
            )

    async def handle_request_async(
        self,
        *,
        method: str,
        headers: dict[str, Any] | None,
        raw_body: bytes,
    ) -> tuple[int, dict[str, str], dict[str, Any] | None]:
        start_t = time.monotonic()
        parsed, err_resp = self._precheck(method, headers, raw_body, start_t)
        if err_resp is not None:
            return err_resp
        assert parsed is not None

        non_dispatch = self._resolve_non_dispatch(parsed, start_t)
        if non_dispatch is not None:
            return non_dispatch

        dispatch_args, disp_err = self._prepare_dispatch(parsed, headers, start_t)
        if disp_err is not None:
            return disp_err
        assert dispatch_args is not None

        req_id = parsed["id"]
        role = parsed["auth"]["role"]
        plugin_id, req_input, tool_name = dispatch_args
        try:
            dispatched = await self.plugin_manager.dispatch_async(plugin_id, req_input)
            resp_status = int(dispatched.get("status") or 200)
            is_err = resp_status >= 400
            self._record("tool_error" if is_err else "tool_call", status=resp_status, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, method=req_input["method"], role=role, is_error=is_err, inc_tool=True)
            return 200, _base_headers(), _jsonrpc_result(req_id, _tool_result_payload(dispatched, is_err))
        except PluginHttpError as exc:
            self._record("tool_error", status=500, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, method=req_input["method"], role=role, is_error=True, inc_tool=True)
            return 200, _base_headers(), _jsonrpc_result(req_id, _tool_result_payload(exc.to_envelope(), True))
        except Exception:
            self._record("tool_error", status=500, duration_ms=(time.monotonic() - start_t) * 1000, tool=tool_name, method=req_input["method"], role=role, is_error=True, inc_tool=True)
            return (
                200,
                _base_headers(),
                _jsonrpc_result(
                    req_id,
                    _tool_result_payload({"error": True, "code": "PLUGIN_LOAD_FAILED", "message": "Plugin invocation failed"}, True),
                ),
            )
