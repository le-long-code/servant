from __future__ import annotations

from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import signal
import sys
from typing import Any, Callable
from urllib.parse import parse_qs, unquote, urlparse

from plugin_manager import (
    PLUGIN_SECURITY_LIMITS,
    PluginHttpError,
    PluginManager,
)
from mcp_server import MAX_MCP_BODY_BYTES, MCP_PROTOCOL_REVISION, McpServer


MAX_UPLOAD_BODY_BYTES = PLUGIN_SECURITY_LIMITS["MAX_PLUGIN_ZIP_BYTES"] + 256 * 1024
MAX_DISPATCH_BODY_BYTES = 1024 * 1024

ACTIVATE_RE = re.compile(r"^/admin/plugins/([^/]+)/activate$")
DEACTIVATE_RE = re.compile(r"^/admin/plugins/([^/]+)/deactivate$")
DELETE_PLUGIN_RE = re.compile(r"^/admin/plugins/([^/]+)$")


class ServantHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        handler_cls: type[BaseHTTPRequestHandler],
        plugin_manager: PluginManager,
        mcp_server: McpServer,
    ) -> None:
        self.plugin_manager = plugin_manager
        self.mcp_server = mcp_server
        super().__init__(server_address, handler_cls)


class ServantRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        return

    def _send_bytes(self, status: int, body: bytes, headers: dict[str, str] | None = None) -> None:
        self.send_response(status)
        out_headers = dict(headers or {})
        has_ct = any(k.lower() == "content-type" for k in out_headers)
        if not has_ct and body:
            out_headers["Content-Type"] = "text/plain; charset=utf-8"
        for k, v in out_headers.items():
            if k.lower() in ("content-length", "transfer-encoding", "connection"):
                continue
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD" and body:
            self.wfile.write(body)

    def _send_json(self, status: int, payload: Any, headers: dict[str, str] | None = None) -> None:
        raw = json.dumps(payload).encode("utf-8")
        merged = dict(headers or {})
        merged["Content-Type"] = "application/json; charset=utf-8"
        self._send_bytes(status, raw, merged)

    def _read_chunked_body(self, max_bytes: int) -> bytes:
        chunks: list[bytes] = []
        total = 0
        while True:
            size_line = self.rfile.readline(65536)
            if not size_line:
                raise PluginHttpError(400, "INVALID_ARCHIVE", "Malformed chunked request body")
            size_str = size_line.split(b";", 1)[0].strip()
            try:
                chunk_size = int(size_str, 16)
            except ValueError as exc:
                raise PluginHttpError(400, "INVALID_ARCHIVE", "Invalid chunk size") from exc
            if chunk_size == 0:
                while True:
                    trailer = self.rfile.readline(65536)
                    if not trailer or trailer in (b"\r\n", b"\n"):
                        break
                break
            total += chunk_size
            if total > max_bytes:
                raise PluginHttpError(413, "ARCHIVE_TOO_LARGE", f"Payload exceeds {max_bytes} byte limit")
            data = self.rfile.read(chunk_size)
            if len(data) != chunk_size:
                raise PluginHttpError(400, "INVALID_ARCHIVE", "Truncated chunked request body")
            chunks.append(data)
            crlf = self.rfile.read(2)
            if crlf != b"\r\n":
                raise PluginHttpError(400, "INVALID_ARCHIVE", "Malformed chunk terminator")
        return b"".join(chunks)

    def _read_body_bytes(self, max_bytes: int) -> bytes:
        transfer_encoding = (self.headers.get("Transfer-Encoding") or "").lower()
        if "chunked" in transfer_encoding:
            return self._read_chunked_body(max_bytes)

        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            return b""
        try:
            content_length = int(raw_len)
        except ValueError as exc:
            raise PluginHttpError(400, "INVALID_ARCHIVE", "Invalid Content-Length header") from exc
        if content_length < 0:
            raise PluginHttpError(400, "INVALID_ARCHIVE", "Negative Content-Length header")
        if content_length > max_bytes:
            raise PluginHttpError(413, "ARCHIVE_TOO_LARGE", f"Payload exceeds {max_bytes} byte limit")
        if content_length == 0:
            return b""

        chunks: list[bytes] = []
        remaining = content_length
        while remaining > 0:
            chunk = self.rfile.read(min(65536, remaining))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        return b"".join(chunks)

    def _parse_json_body(self, max_bytes: int = 64 * 1024) -> dict[str, Any]:
        raw = self._read_body_bytes(max_bytes)
        if not raw:
            return {}
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise PluginHttpError(400, "INVALID_MANIFEST", "Request body contains invalid JSON") from exc
        if not isinstance(parsed, dict):
            return {}
        return parsed

    def _handle_request(self, method: str) -> None:
        plugin_manager: PluginManager = self.server.plugin_manager  # type: ignore[attr-defined]
        try:
            parsed_url = urlparse(self.path or "/")
            pathname = parsed_url.path or "/"

            if pathname == "/health" and method in ("GET", "HEAD"):
                return self._send_json(200, {"status": "healthy", "runtime": "python-3.15"})

            if pathname == "/" and method in ("GET", "HEAD"):
                return self._send_json(
                    200,
                    {
                        "service": "servant",
                        "runtime": "python-3.15",
                        "status": "ok",
                        "timestamp": datetime.now(timezone.utc).isoformat(),
                    },
                )

            if pathname == "/mcp":
                mcp_server: McpServer = self.server.mcp_server  # type: ignore[attr-defined]
                raw_body = b""
                if method == "POST":
                    try:
                        raw_body = self._read_body_bytes(MAX_MCP_BODY_BYTES)
                    except PluginHttpError as err:
                        if err.status == 413:
                            return self._send_json(
                                413,
                                {
                                    "jsonrpc": "2.0",
                                    "id": None,
                                    "error": {
                                        "code": -32600,
                                        "message": f"Payload exceeds {MAX_MCP_BODY_BYTES} byte limit",
                                        "data": {"code": "PAYLOAD_TOO_LARGE"},
                                    },
                                },
                                {"MCP-Protocol-Version": MCP_PROTOCOL_REVISION, "Cache-Control": "no-store"},
                            )
                        return self._send_json(
                            400,
                            {
                                "jsonrpc": "2.0",
                                "id": None,
                                "error": {
                                    "code": -32700,
                                    "message": err.message,
                                    "data": {"code": "PARSE_ERROR"},
                                },
                            },
                            {"MCP-Protocol-Version": MCP_PROTOCOL_REVISION, "Cache-Control": "no-store"},
                        )
                req_headers = {k: v for k, v in self.headers.items()}
                status, out_headers, payload = mcp_server.handle_request(
                    method=method,
                    headers=req_headers,
                    raw_body=raw_body,
                )
                if payload is None:
                    return self._send_bytes(status, b"", out_headers)
                return self._send_json(status, payload, out_headers)

            if pathname == "/admin/plugins" or pathname.startswith("/admin/plugins/"):
                plugin_manager.authorize(self.headers.get("Authorization"))

                if pathname == "/admin/plugins" and method == "GET":
                    return self._send_json(200, plugin_manager.list_plugins())

                if pathname == "/admin/plugins/upload" and method == "POST":
                    raw_body = self._read_body_bytes(MAX_UPLOAD_BODY_BYTES)
                    result = plugin_manager.upload_plugin(self.headers.get("Content-Type"), raw_body)
                    return self._send_json(201, result)

                act_match = ACTIVATE_RE.match(pathname)
                if act_match and method == "POST":
                    plugin_id = unquote(act_match.group(1))
                    body = self._parse_json_body()
                    result = plugin_manager.activate_plugin(plugin_id, body.get("version"))
                    return self._send_json(200, result)

                deact_match = DEACTIVATE_RE.match(pathname)
                if deact_match and method == "POST":
                    plugin_id = unquote(deact_match.group(1))
                    result = plugin_manager.deactivate_plugin(plugin_id)
                    return self._send_json(200, result)

                del_match = DELETE_PLUGIN_RE.match(pathname)
                if del_match and method == "DELETE":
                    plugin_id = unquote(del_match.group(1))
                    result = plugin_manager.uninstall_plugin(plugin_id)
                    return self._send_json(200, result)

                return self._send_json(
                    404,
                    {
                        "error": True,
                        "code": "ROUTE_NOT_FOUND",
                        "message": f"Unknown admin route: {method} {pathname}",
                    },
                )

            if pathname.startswith("/p/"):
                rest = pathname[len("/p/") :]
                slash_idx = rest.find("/")
                raw_plugin_id = rest if slash_idx == -1 else rest[:slash_idx]
                plugin_id = unquote(raw_plugin_id)
                subpath = "/" if slash_idx == -1 else (rest[slash_idx:] or "/")

                parsed_body: Any = None
                if method not in ("GET", "HEAD"):
                    raw_body = self._read_body_bytes(MAX_DISPATCH_BODY_BYTES)
                    if raw_body:
                        ct = (self.headers.get("Content-Type") or "").lower()
                        if "application/json" in ct:
                            try:
                                parsed_body = json.loads(raw_body.decode("utf-8"))
                            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                                raise PluginHttpError(
                                    400, "INVALID_MANIFEST", "Request body contains invalid JSON"
                                ) from exc
                        else:
                            parsed_body = raw_body.decode("utf-8", errors="replace")

                raw_qs = parse_qs(parsed_url.query, keep_blank_values=True)
                query = {k: (v[-1] if v else "") for k, v in raw_qs.items()}
                req_headers = {k: v for k, v in self.headers.items()}

                result = plugin_manager.dispatch(
                    plugin_id,
                    {
                        "method": method,
                        "path": subpath,
                        "query": query,
                        "headers": req_headers,
                        "body": parsed_body,
                    },
                )

                out_headers = dict(result.get("headers") or {})
                res_body = result.get("body")
                res_status = int(result.get("status") or 200)
                if res_body is None:
                    return self._send_bytes(res_status, b"", out_headers)
                if isinstance(res_body, (bytes, bytearray)):
                    return self._send_bytes(res_status, bytes(res_body), out_headers)
                if isinstance(res_body, str):
                    if not any(k.lower() == "content-type" for k in out_headers):
                        out_headers["Content-Type"] = "text/plain; charset=utf-8"
                    return self._send_bytes(res_status, res_body.encode("utf-8"), out_headers)
                return self._send_json(res_status, res_body, out_headers)

            return self._send_json(
                404,
                {
                    "error": True,
                    "code": "ROUTE_NOT_FOUND",
                    "message": "Not found",
                },
            )
        except PluginHttpError as err:
            return self._send_json(err.status, err.to_envelope())
        except Exception:
            return self._send_json(
                500,
                {
                    "error": True,
                    "code": "PLUGIN_LOAD_FAILED",
                    "message": "Internal server error",
                },
            )

    def do_GET(self) -> None:
        self._handle_request("GET")

    def do_HEAD(self) -> None:
        self._handle_request("HEAD")

    def do_POST(self) -> None:
        self._handle_request("POST")

    def do_PUT(self) -> None:
        self._handle_request("PUT")

    def do_PATCH(self) -> None:
        self._handle_request("PATCH")

    def do_DELETE(self) -> None:
        self._handle_request("DELETE")

    def do_OPTIONS(self) -> None:
        self._handle_request("OPTIONS")


def create_python_app(
    *,
    host: str = "0.0.0.0",
    port: int = 3000,
    data_dir: str | Path | None = None,
    get_admin_token: Callable[[], str | None] | None = None,
    get_mcp_token: Callable[[], str | None] | None = None,
    get_allowed_origins: Callable[[], str | None] | None = None,
) -> tuple[ServantHTTPServer, PluginManager]:
    plugin_manager = PluginManager(data_dir=data_dir, get_admin_token=get_admin_token)
    plugin_manager.init()
    mcp_server = McpServer(
        plugin_manager,
        runtime="python-3.15",
        tier="stdlib",
        get_mcp_token=get_mcp_token,
        get_allowed_origins=get_allowed_origins,
    )
    server = ServantHTTPServer((host, port), ServantRequestHandler, plugin_manager, mcp_server)
    return server, plugin_manager


if __name__ == "__main__":
    listen_port = int(os.environ.get("PORT", "3000"))
    httpd, manager = create_python_app(host="0.0.0.0", port=listen_port)

    def _shutdown(signum: int, frame: Any) -> None:
        manager.shutdown()
        httpd.server_close()
        sys.exit(0)

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)

    try:
        httpd.serve_forever()
    finally:
        manager.shutdown()
        httpd.server_close()
