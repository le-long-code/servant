from __future__ import annotations

from datetime import datetime, timezone
import hmac
import json
import os
import re
import time
from typing import Any, Callable
from urllib.parse import quote

from plugin_manager import PluginHttpError, PluginManager


MCP_PROTOCOL_REVISION = "2026-07-28"
MCP_SERVER_VERSION = "2.4.0"
MAX_MCP_BODY_BYTES = 1024 * 1024  # 1 MiB

STRIPPED_HEADERS = frozenset(
    {
        "authorization",
        "cookie",
        "proxy-authorization",
        "x-admin-token",
        "x-forwarded-authorization",
    }
)
ALLOWED_INVOKE_METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS")
ALLOWED_INVOKE_METHOD_SET = frozenset(ALLOWED_INVOKE_METHODS)
ROUTE_PARAM_RE = re.compile(r":([a-zA-Z0-9_]+)")
NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")
STARTED_AT = time.monotonic()


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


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

            props: dict[str, Any] = {
                "query": {
                    "type": "object",
                    "additionalProperties": {"type": "string"},
                    "description": "Optional URL query parameters.",
                },
                "body": {"description": "Optional JSON or text request body."},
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

            entries.append(
                {
                    "pluginId": plugin_id,
                    "pluginVersion": plugin.get("version"),
                    "routeMethod": route_method,
                    "routePath": route_path,
                    "tool": {
                        "name": tool_name,
                        "description": f'Invoke active plugin "{plugin_id}" route {route_method} {route_path}.',
                        "inputSchema": {
                            "type": "object",
                            "properties": props,
                            "additionalProperties": False,
                        },
                    },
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
            "name": "servant_server_info",
            "description": "Return SERVANT variant metadata, runtime identifier, tier, MCP protocol revision, and capabilities.",
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        },
        {
            "name": "servant_health_check",
            "description": "Return live server health status, uptime seconds, active plugin count, and registry revision.",
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        },
        {
            "name": "servant_list_plugins",
            "description": "List installed V2.2 plugins with status, version, routes, and auto-exposed MCP tool names.",
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        },
        {
            "name": "servant_invoke_plugin",
            "description": "Invoke any active V2.2 plugin route through the credential-stripped dispatcher.",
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
    ]


def _tool_result_payload(data: Any, is_error: bool = False) -> dict[str, Any]:
    return {
        "content": [{"type": "text", "text": json.dumps(data)}],
        "structuredContent": data,
        "isError": is_error,
    }


class McpServer:
    def __init__(
        self,
        plugin_manager: PluginManager,
        *,
        runtime: str = "python-3.15-fastapi",
        tier: str = "production",
        get_mcp_token: Callable[[], str | None] | None = None,
        get_allowed_origins: Callable[[], str | None] | None = None,
    ) -> None:
        self.plugin_manager = plugin_manager
        self.runtime = runtime
        self.tier = tier
        self._get_mcp_token = get_mcp_token or (lambda: os.environ.get("MCP_TOKEN"))
        self._get_allowed_origins = get_allowed_origins or (lambda: os.environ.get("MCP_ALLOWED_ORIGINS"))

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

    def _precheck(
        self,
        method: str,
        headers: dict[str, Any] | None,
        raw_body: bytes,
    ) -> tuple[dict[str, Any] | None, tuple[int, dict[str, str], dict[str, Any] | None] | None]:
        http_method = (method or "GET").upper()
        if http_method != "POST":
            return None, (
                405,
                _base_headers({"Allow": "POST"}),
                _jsonrpc_error(
                    None,
                    -32600,
                    "Only POST is supported on /mcp (stateless Streamable HTTP)",
                    "METHOD_NOT_ALLOWED",
                ),
            )

        configured_token = (self._get_mcp_token() or "").strip()
        if not configured_token:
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
        provided_token = auth_header[len("Bearer ") :].strip()
        if not _constant_time_equal(configured_token, provided_token):
            return None, (
                401,
                _base_headers(),
                _jsonrpc_error(None, -32001, "Invalid Bearer token", "UNAUTHORIZED"),
            )

        origin_header = _normalize_origin(_get_header(headers, "origin"))
        if origin_header:
            allowed = _parse_allowed_origins(self._get_allowed_origins())
            if origin_header not in allowed:
                return None, (
                    403,
                    _base_headers(),
                    _jsonrpc_error(None, -32002, "Origin is not allowed", "ORIGIN_NOT_ALLOWED"),
                )

        if len(raw_body) > MAX_MCP_BODY_BYTES:
            return None, (
                413,
                _base_headers(),
                _jsonrpc_error(None, -32600, f"Payload exceeds {MAX_MCP_BODY_BYTES} byte limit", "PAYLOAD_TOO_LARGE"),
            )

        if not raw_body:
            return None, (
                400,
                _base_headers(),
                _jsonrpc_error(None, -32700, "Empty JSON-RPC payload", "PARSE_ERROR"),
            )

        try:
            message = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return None, (
                400,
                _base_headers(),
                _jsonrpc_error(None, -32700, "Invalid JSON payload", "PARSE_ERROR"),
            )

        if not isinstance(message, dict):
            return None, (
                400,
                _base_headers(),
                _jsonrpc_error(None, -32600, "Expected a single JSON-RPC 2.0 request object", "INVALID_REQUEST"),
            )

        has_id = "id" in message
        req_id = message.get("id") if has_id else None
        rpc_method = message.get("method")
        if message.get("jsonrpc") != "2.0" or not isinstance(rpc_method, str) or not rpc_method.strip():
            return None, (
                400,
                _base_headers(),
                _jsonrpc_error(req_id, -32600, 'Request must specify jsonrpc "2.0" and string method', "INVALID_REQUEST"),
            )

        rpc_method = rpc_method.strip()
        params = message.get("params") if "params" in message and message.get("params") is not None else {}
        if not isinstance(params, dict):
            return None, (
                200,
                _base_headers(),
                _jsonrpc_error(req_id, -32602, "params must be an object", "INVALID_PARAMS"),
            )

        mirrored_method = _get_header(headers, "mcp-method").strip()
        if mirrored_method and mirrored_method != rpc_method:
            return None, (
                200,
                _base_headers(),
                _jsonrpc_error(req_id, -32602, "Mcp-Method header does not match JSON-RPC method", "INVALID_PARAMS"),
            )

        mirrored_name = _get_header(headers, "mcp-name").strip()
        if mirrored_name:
            if rpc_method == "tools/call" and isinstance(params.get("name"), str) and mirrored_name != params["name"]:
                return None, (
                    200,
                    _base_headers(),
                    _jsonrpc_error(req_id, -32602, "Mcp-Name header does not match tool name", "INVALID_PARAMS"),
                )
            if rpc_method == "resources/read" and isinstance(params.get("uri"), str) and mirrored_name != params["uri"]:
                return None, (
                    200,
                    _base_headers(),
                    _jsonrpc_error(req_id, -32602, "Mcp-Name header does not match resource URI", "INVALID_PARAMS"),
                )

        return {"has_id": has_id, "id": req_id, "method": rpc_method, "params": params}, None

    def _resolve_non_dispatch(
        self,
        parsed: dict[str, Any],
    ) -> tuple[int, dict[str, str], dict[str, Any] | None] | None:
        req_id = parsed["id"]
        has_id = parsed["has_id"]
        rpc_method = parsed["method"]
        params = parsed["params"]

        if rpc_method.startswith("notifications/"):
            if not has_id:
                return 202, _base_headers(), None
            return 200, _base_headers(), _jsonrpc_result(req_id, {})

        if rpc_method == "initialize":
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
                        "serverInfo": {
                            "name": f"servant-{self.runtime}",
                            "version": MCP_SERVER_VERSION,
                        },
                    },
                ),
            )

        if rpc_method == "ping":
            return 200, _base_headers(), _jsonrpc_result(req_id, {})

        if rpc_method == "tools/list":
            snapshot = self.plugin_manager.list_plugins()
            dynamic_tools = [e["tool"] for e in _build_dynamic_plugin_tools(snapshot.get("plugins") or [])]
            return 200, _base_headers(), _jsonrpc_result(req_id, {"tools": _core_tool_specs() + dynamic_tools})

        if rpc_method == "resources/list":
            return 200, _base_headers(), _jsonrpc_result(req_id, {"resources": _resource_specs()})

        if rpc_method == "resources/read":
            uri = params.get("uri") if isinstance(params.get("uri"), str) else ""
            if uri == "servant://server/info":
                return (
                    200,
                    _base_headers(),
                    _jsonrpc_result(
                        req_id,
                        {
                            "contents": [
                                {
                                    "uri": uri,
                                    "mimeType": "application/json",
                                    "text": json.dumps(self._build_server_info()),
                                }
                            ]
                        },
                    ),
                )
            if uri == "servant://plugins/registry":
                return (
                    200,
                    _base_headers(),
                    _jsonrpc_result(
                        req_id,
                        {
                            "contents": [
                                {
                                    "uri": uri,
                                    "mimeType": "application/json",
                                    "text": json.dumps(_sanitize_plugin_list(self.plugin_manager.list_plugins())),
                                }
                            ]
                        },
                    ),
                )
            return (
                200,
                _base_headers(),
                _jsonrpc_error(req_id, -32602, f"Unknown resource URI: {uri}", "RESOURCE_NOT_FOUND"),
            )

        if rpc_method != "tools/call":
            return (
                200,
                _base_headers(),
                _jsonrpc_error(req_id, -32601, f"Method not found: {rpc_method}", "METHOD_NOT_FOUND"),
            )

        tool_name = params.get("name") if isinstance(params.get("name"), str) else ""
        args = params.get("arguments") if "arguments" in params and params.get("arguments") is not None else {}
        if not tool_name or not isinstance(args, dict):
            return (
                200,
                _base_headers(),
                _jsonrpc_error(req_id, -32602, "tools/call requires string name and object arguments", "INVALID_PARAMS"),
            )

        if tool_name == "servant_server_info":
            return 200, _base_headers(), _jsonrpc_result(req_id, _tool_result_payload(self._build_server_info()))
        if tool_name == "servant_health_check":
            return 200, _base_headers(), _jsonrpc_result(req_id, _tool_result_payload(self._build_health_info()))
        if tool_name == "servant_list_plugins":
            payload = _sanitize_plugin_list(self.plugin_manager.list_plugins())
            return 200, _base_headers(), _jsonrpc_result(req_id, _tool_result_payload(payload))
        return None

    def _prepare_dispatch(
        self,
        parsed: dict[str, Any],
        headers: dict[str, Any] | None,
    ) -> tuple[tuple[str, dict[str, Any]] | None, tuple[int, dict[str, str], dict[str, Any] | None] | None]:
        req_id = parsed["id"]
        params = parsed["params"]
        tool_name = str(params.get("name") or "")
        args = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}

        if tool_name == "servant_invoke_plugin":
            plugin_id = str(args.get("pluginId") or "").strip() if isinstance(args.get("pluginId"), str) else ""
            raw_path = str(args.get("path") or "").strip() if isinstance(args.get("path"), str) else ""
            invoke_method = str(args.get("method") or "GET").upper()
            if (
                not plugin_id
                or not raw_path.startswith("/")
                or ".." in raw_path
                or invoke_method not in ALLOWED_INVOKE_METHOD_SET
            ):
                return None, (
                    200,
                    _base_headers(),
                    _jsonrpc_error(
                        req_id,
                        -32602,
                        "Invalid pluginId, method, or path for servant_invoke_plugin",
                        "INVALID_PARAMS",
                    ),
                )
            return (
                plugin_id,
                {
                    "method": invoke_method,
                    "path": raw_path,
                    "query": _normalize_query(args.get("query")),
                    "headers": _sanitize_headers(headers),
                    "body": args.get("body"),
                },
            ), None

        dynamic_entries = _build_dynamic_plugin_tools(self.plugin_manager.list_plugins().get("plugins") or [])
        match = next((e for e in dynamic_entries if e["tool"]["name"] == tool_name), None)
        if match is None:
            return None, (
                200,
                _base_headers(),
                _jsonrpc_error(req_id, -32602, f"Unknown tool: {tool_name}", "TOOL_NOT_FOUND"),
            )

        route_method = match["routeMethod"]
        dispatch_method = str(args.get("method") or "GET").upper() if route_method == "ALL" else route_method
        if dispatch_method not in ALLOWED_INVOKE_METHOD_SET:
            return None, (
                200,
                _base_headers(),
                _jsonrpc_error(req_id, -32602, f"Invalid HTTP method: {dispatch_method}", "INVALID_PARAMS"),
            )
        target_path = _materialize_path(match["routePath"], args.get("pathParams"))
        if ".." in target_path:
            return None, (
                200,
                _base_headers(),
                _jsonrpc_error(req_id, -32602, "Invalid route path parameters", "INVALID_PARAMS"),
            )
        return (
            match["pluginId"],
            {
                "method": dispatch_method,
                "path": target_path,
                "query": _normalize_query(args.get("query")),
                "headers": _sanitize_headers(headers),
                "body": args.get("body"),
            },
        ), None

    def handle_request(
        self,
        *,
        method: str,
        headers: dict[str, Any] | None,
        raw_body: bytes,
    ) -> tuple[int, dict[str, str], dict[str, Any] | None]:
        parsed, err_resp = self._precheck(method, headers, raw_body)
        if err_resp is not None:
            return err_resp
        assert parsed is not None

        non_dispatch = self._resolve_non_dispatch(parsed)
        if non_dispatch is not None:
            return non_dispatch

        dispatch_args, disp_err = self._prepare_dispatch(parsed, headers)
        if disp_err is not None:
            return disp_err
        assert dispatch_args is not None

        req_id = parsed["id"]
        plugin_id, req_input = dispatch_args
        try:
            dispatched = self.plugin_manager.dispatch(plugin_id, req_input)
            is_err = int(dispatched.get("status") or 200) >= 400
            return 200, _base_headers(), _jsonrpc_result(req_id, _tool_result_payload(dispatched, is_err))
        except PluginHttpError as exc:
            return 200, _base_headers(), _jsonrpc_result(req_id, _tool_result_payload(exc.to_envelope(), True))
        except Exception:
            return (
                200,
                _base_headers(),
                _jsonrpc_result(
                    req_id,
                    _tool_result_payload(
                        {"error": True, "code": "PLUGIN_LOAD_FAILED", "message": "Plugin invocation failed"},
                        True,
                    ),
                ),
            )

    async def handle_request_async(
        self,
        *,
        method: str,
        headers: dict[str, Any] | None,
        raw_body: bytes,
    ) -> tuple[int, dict[str, str], dict[str, Any] | None]:
        parsed, err_resp = self._precheck(method, headers, raw_body)
        if err_resp is not None:
            return err_resp
        assert parsed is not None

        non_dispatch = self._resolve_non_dispatch(parsed)
        if non_dispatch is not None:
            return non_dispatch

        dispatch_args, disp_err = self._prepare_dispatch(parsed, headers)
        if disp_err is not None:
            return disp_err
        assert dispatch_args is not None

        req_id = parsed["id"]
        plugin_id, req_input = dispatch_args
        try:
            dispatched = await self.plugin_manager.dispatch_async(plugin_id, req_input)
            is_err = int(dispatched.get("status") or 200) >= 400
            return 200, _base_headers(), _jsonrpc_result(req_id, _tool_result_payload(dispatched, is_err))
        except PluginHttpError as exc:
            return 200, _base_headers(), _jsonrpc_result(req_id, _tool_result_payload(exc.to_envelope(), True))
        except Exception:
            return (
                200,
                _base_headers(),
                _jsonrpc_result(
                    req_id,
                    _tool_result_payload(
                        {"error": True, "code": "PLUGIN_LOAD_FAILED", "message": "Plugin invocation failed"},
                        True,
                    ),
                ),
            )
