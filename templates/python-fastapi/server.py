from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timezone
import json
import os
from pathlib import Path
from typing import Any, Callable

from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from plugin_manager import (
    PLUGIN_SECURITY_LIMITS,
    PluginHttpError,
    PluginManager,
)


MAX_UPLOAD_BODY_BYTES = PLUGIN_SECURITY_LIMITS["MAX_PLUGIN_ZIP_BYTES"] + 256 * 1024
MAX_DISPATCH_BODY_BYTES = 1024 * 1024


async def _read_bounded_body(request: Request, max_bytes: int) -> bytes:
    raw_len = request.headers.get("content-length")
    if raw_len is not None:
        try:
            content_length = int(raw_len)
        except ValueError as exc:
            raise PluginHttpError(400, "INVALID_ARCHIVE", "Invalid Content-Length header") from exc
        if content_length < 0:
            raise PluginHttpError(400, "INVALID_ARCHIVE", "Negative Content-Length header")
        if content_length > max_bytes:
            raise PluginHttpError(413, "ARCHIVE_TOO_LARGE", f"Payload exceeds {max_bytes} byte limit")

    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        if not chunk:
            continue
        total += len(chunk)
        if total > max_bytes:
            raise PluginHttpError(413, "ARCHIVE_TOO_LARGE", f"Payload exceeds {max_bytes} byte limit")
        chunks.append(chunk)
    return b"".join(chunks)


def create_fastapi_app(
    *,
    data_dir: str | Path | None = None,
    get_admin_token: Callable[[], str | None] | None = None,
) -> FastAPI:
    plugin_manager = PluginManager(data_dir=data_dir, get_admin_token=get_admin_token)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        await plugin_manager.init_async()
        try:
            yield
        finally:
            await plugin_manager.shutdown_async()

    application = FastAPI(
        title="servant-python-fastapi",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )
    application.state.plugin_manager = plugin_manager

    @application.exception_handler(PluginHttpError)
    async def plugin_error_handler(_request: Request, exc: PluginHttpError) -> JSONResponse:
        return JSONResponse(status_code=exc.status, content=exc.to_envelope())

    @application.exception_handler(StarletteHTTPException)
    async def http_error_handler(request: Request, exc: StarletteHTTPException) -> JSONResponse:
        return JSONResponse(
            status_code=exc.status_code,
            content={
                "error": True,
                "code": "ROUTE_NOT_FOUND",
                "message": f"Route not found: {request.method} {request.url.path}",
            },
        )

    @application.get("/health")
    @application.head("/health")
    async def health() -> dict[str, str]:
        return {"status": "healthy", "runtime": "python-3.15-fastapi"}

    @application.get("/")
    @application.head("/")
    async def root() -> dict[str, str]:
        return {
            "service": "servant",
            "runtime": "python-3.15-fastapi",
            "status": "ok",
            "timestamp": datetime.now(timezone.utc).isoformat(),
        }

    @application.get("/admin/plugins")
    async def admin_list_plugins(request: Request) -> dict[str, Any]:
        plugin_manager.authorize(request.headers.get("authorization"))
        return plugin_manager.list_plugins()

    @application.post("/admin/plugins/upload")
    async def admin_upload_plugin(request: Request) -> JSONResponse:
        plugin_manager.authorize(request.headers.get("authorization"))
        raw_body = await _read_bounded_body(request, MAX_UPLOAD_BODY_BYTES)
        result = plugin_manager.upload_plugin(request.headers.get("content-type"), raw_body)
        return JSONResponse(status_code=201, content=result)

    @application.post("/admin/plugins/{plugin_id}/activate")
    async def admin_activate_plugin(plugin_id: str, request: Request) -> dict[str, Any]:
        plugin_manager.authorize(request.headers.get("authorization"))
        raw_body = await _read_bounded_body(request, 64 * 1024)
        requested_version: str | None = None
        if raw_body:
            try:
                parsed = json.loads(raw_body.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise PluginHttpError(400, "INVALID_MANIFEST", "Request body contains invalid JSON") from exc
            if isinstance(parsed, dict):
                val = parsed.get("version")
                requested_version = val if isinstance(val, str) else None
        return plugin_manager.activate_plugin(plugin_id, requested_version)

    @application.post("/admin/plugins/{plugin_id}/deactivate")
    async def admin_deactivate_plugin(plugin_id: str, request: Request) -> dict[str, Any]:
        plugin_manager.authorize(request.headers.get("authorization"))
        return plugin_manager.deactivate_plugin(plugin_id)

    @application.delete("/admin/plugins/{plugin_id}")
    async def admin_uninstall_plugin(plugin_id: str, request: Request) -> dict[str, Any]:
        plugin_manager.authorize(request.headers.get("authorization"))
        return plugin_manager.uninstall_plugin(plugin_id)

    @application.api_route(
        "/admin/plugins/{rest:path}",
        methods=["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
    )
    async def admin_catchall(request: Request) -> JSONResponse:
        plugin_manager.authorize(request.headers.get("authorization"))
        return JSONResponse(
            status_code=404,
            content={
                "error": True,
                "code": "ROUTE_NOT_FOUND",
                "message": f"Unknown admin route: {request.method} {request.url.path}",
            },
        )

    async def _dispatch(plugin_id: str, subpath: str, request: Request) -> Response:
        method = request.method.upper()
        parsed_body: Any = None
        if method not in ("GET", "HEAD"):
            raw_body = await _read_bounded_body(request, MAX_DISPATCH_BODY_BYTES)
            if raw_body:
                ct = (request.headers.get("content-type") or "").lower()
                if "application/json" in ct:
                    try:
                        parsed_body = json.loads(raw_body.decode("utf-8"))
                    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                        raise PluginHttpError(
                            400, "INVALID_MANIFEST", "Request body contains invalid JSON"
                        ) from exc
                else:
                    parsed_body = raw_body.decode("utf-8", errors="replace")

        result = await plugin_manager.dispatch_async(
            plugin_id,
            {
                "method": method,
                "path": f"/{subpath}" if subpath else "/",
                "query": dict(request.query_params.items()),
                "headers": dict(request.headers.items()),
                "body": parsed_body,
            },
        )

        out_headers = {
            k: v
            for k, v in (result.get("headers") or {}).items()
            if k.lower() not in ("content-length", "transfer-encoding")
        }
        status_code = int(result.get("status") or 200)
        res_body = result.get("body")

        if res_body is None:
            return Response(status_code=status_code, headers=out_headers)
        if isinstance(res_body, (bytes, bytearray)):
            media_type = out_headers.pop("content-type", "application/octet-stream")
            return Response(content=bytes(res_body), status_code=status_code, headers=out_headers, media_type=media_type)
        if isinstance(res_body, str):
            media_type = out_headers.pop("content-type", "text/plain; charset=utf-8")
            return Response(content=res_body, status_code=status_code, headers=out_headers, media_type=media_type)
        out_headers.pop("content-type", None)
        return JSONResponse(content=res_body, status_code=status_code, headers=out_headers)

    @application.api_route(
        "/p/{plugin_id}",
        methods=["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
    )
    async def dispatch_root(plugin_id: str, request: Request) -> Response:
        return await _dispatch(plugin_id, "", request)

    @application.api_route(
        "/p/{plugin_id}/{subpath:path}",
        methods=["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
    )
    async def dispatch_subpath(plugin_id: str, subpath: str, request: Request) -> Response:
        return await _dispatch(plugin_id, subpath, request)

    return application


app = create_fastapi_app()
