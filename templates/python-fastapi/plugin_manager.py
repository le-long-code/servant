from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FuturesTimeoutError
from contextlib import contextmanager
from datetime import datetime, timezone
from email.parser import BytesParser
from email.policy import default as email_policy_default
import fcntl
import gc
import hashlib
import hmac
import importlib
import importlib.util
import inspect
import io
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import threading
import uuid
import zipfile
import zlib
from typing import Any, Callable, Iterator


HOST_RUNTIME = "python-3.15"

PLUGIN_SECURITY_LIMITS = {
    "MAX_PLUGIN_ZIP_BYTES": 5 * 1024 * 1024,  # 5 MiB default
    "MAX_PLUGIN_UNCOMPRESSED_BYTES": 25 * 1024 * 1024,  # 25 MiB default
    "MAX_PLUGIN_ENTRY_COUNT": 200,
    "MAX_PLUGIN_COMPRESSION_RATIO": 100,
}

PLUGIN_LIMIT_CEILINGS = {
    "MAX_PLUGIN_ZIP_BYTES": 25 * 1024 * 1024,  # 25 MiB hard ceiling (use assetPacks for 100 MiB+)
    "MAX_PLUGIN_UNCOMPRESSED_BYTES": 100 * 1024 * 1024,  # 100 MiB hard ceiling
    "MAX_PLUGIN_ENTRY_COUNT": 500,
}


def _parse_bounded_int_env(raw: Any, fallback: int, minimum: int, maximum: int) -> int:
    try:
        parsed = int(str(raw or "").strip())
    except ValueError:
        return fallback
    if parsed < minimum:
        return fallback
    return min(parsed, maximum)


def resolve_plugin_limits(env: dict[str, str] | None = None) -> dict[str, int]:
    source = os.environ if env is None else env
    return {
        "MAX_PLUGIN_ZIP_BYTES": _parse_bounded_int_env(
            source.get("MAX_PLUGIN_ZIP_BYTES"),
            PLUGIN_SECURITY_LIMITS["MAX_PLUGIN_ZIP_BYTES"],
            64 * 1024,
            PLUGIN_LIMIT_CEILINGS["MAX_PLUGIN_ZIP_BYTES"],
        ),
        "MAX_PLUGIN_UNCOMPRESSED_BYTES": _parse_bounded_int_env(
            source.get("MAX_PLUGIN_UNCOMPRESSED_BYTES"),
            PLUGIN_SECURITY_LIMITS["MAX_PLUGIN_UNCOMPRESSED_BYTES"],
            256 * 1024,
            PLUGIN_LIMIT_CEILINGS["MAX_PLUGIN_UNCOMPRESSED_BYTES"],
        ),
        "MAX_PLUGIN_ENTRY_COUNT": _parse_bounded_int_env(
            source.get("MAX_PLUGIN_ENTRY_COUNT"),
            PLUGIN_SECURITY_LIMITS["MAX_PLUGIN_ENTRY_COUNT"],
            1,
            PLUGIN_LIMIT_CEILINGS["MAX_PLUGIN_ENTRY_COUNT"],
        ),
        "MAX_PLUGIN_COMPRESSION_RATIO": PLUGIN_SECURITY_LIMITS["MAX_PLUGIN_COMPRESSION_RATIO"],
    }


PLUGIN_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,48}$")
SEMVER_RE = re.compile(
    r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
    r"(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)"
    r"(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?"
    r"(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$"
)
ENTRY_RE = re.compile(r"^(?![/\\])(?!.*\.\.)(?![A-Za-z]:)[a-zA-Z0-9._/-]+\.(mjs|py|wasm|php)$")
ROUTE_PATH_RE = re.compile(r"^/(?!.*\.\.)[a-zA-Z0-9/_.:*-]*$")
PERMISSION_RE = re.compile(r"^(http:outbound|storage:plugin-rw|db:postgres|env:read:[A-Z][A-Z0-9_]{0,63})$")
ASSET_SOURCE_RE = re.compile(r"^(https://|agent-hub://)[^\s@#]+$")
ASSET_MOUNT_RE = re.compile(r"^(?!\/)(?!.*\.\.)[a-zA-Z0-9._/-]+$")
MAX_ASSET_PACK_BYTES = 536870912  # 512 MiB
ALLOWED_MIN_ROLES = frozenset({"readonly", "operator", "pg-admin"})
SHA256_RE = re.compile(r"^[a-f0-9]{64}$")

ALLOWED_RUNTIMES = frozenset({"node-26", "python-3.15", "go-1.27", "php-8.6"})
ALLOWED_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "ALL"})
STRIPPED_HEADERS = frozenset(
    {
        "authorization",
        "cookie",
        "proxy-authorization",
        "x-admin-token",
        "x-forwarded-authorization",
    }
)
ALLOWED_MANIFEST_KEYS = frozenset(
    {
        "id",
        "name",
        "version",
        "runtime",
        "entry",
        "description",
        "routes",
        "permissions",
        "limits",
        "assetPacks",
        "checksumSha256",
    }
)


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


class PluginHttpError(Exception):
    def __init__(self, status: int, code: str, message: str, details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.details = details

    def to_envelope(self) -> dict[str, Any]:
        body: dict[str, Any] = {
            "error": True,
            "code": self.code,
            "message": self.message,
        }
        if self.details is not None:
            body["details"] = self.details
        return body


class PluginContext:
    def __init__(
        self,
        *,
        plugin_id: str,
        version: str,
        install_path: str,
        storage_dir: str | None,
        permissions: tuple[str, ...],
        routes: tuple[dict[str, str], ...],
        env: dict[str, str],
    ) -> None:
        self.plugin_id = plugin_id
        self.pluginId = plugin_id
        self.version = version
        self.install_path = install_path
        self.installPath = install_path
        self.storage_dir = storage_dir
        self.storageDir = storage_dir
        self.permissions = permissions
        self.routes = routes
        self.env = env


class LoadedPluginHandle:
    def __init__(
        self,
        *,
        plugin_id: str,
        version: str,
        routes: list[dict[str, str]],
        timeout_ms: int,
        module_name: str,
        owned_module_names: list[str],
        handle_fn: Callable[..., Any],
        teardown_fn: Callable[..., Any] | None,
        context: PluginContext,
    ) -> None:
        self.plugin_id = plugin_id
        self.version = version
        self.routes = routes
        self.timeout_ms = timeout_ms
        self.module_name = module_name
        self.owned_module_names = owned_module_names
        self.handle_fn = handle_fn
        self.teardown_fn = teardown_fn
        self.context = context


def constant_time_token_equal(expected: str | None, provided: str | None) -> bool:
    if not expected or not provided:
        return False
    return hmac.compare_digest(expected.encode("utf-8"), provided.encode("utf-8"))


def validate_admin_bearer_auth(admin_token_env: str | None, auth_header: str | None) -> dict[str, Any]:
    configured = (admin_token_env or "").strip()
    if not configured:
        return {
            "ok": False,
            "status": 503,
            "code": "ADMIN_TOKEN_UNCONFIGURED",
            "message": "ADMIN_TOKEN is not configured",
        }
    if not isinstance(auth_header, str) or not auth_header.startswith("Bearer "):
        return {
            "ok": False,
            "status": 401,
            "code": "UNAUTHORIZED",
            "message": "Missing or invalid Bearer token",
        }
    token = auth_header[len("Bearer ") :].strip()
    if not constant_time_token_equal(configured, token):
        return {
            "ok": False,
            "status": 401,
            "code": "UNAUTHORIZED",
            "message": "Invalid Bearer token",
        }
    return {"ok": True}


def validate_zip_entry_safety(entry_name: str, external_attr: int = 0) -> dict[str, Any]:
    if not entry_name or not isinstance(entry_name, str) or "\x00" in entry_name:
        return {"ok": False, "code": "ZIP_SLIP_DETECTED", "reason": "Empty or null-byte entry path"}

    unix_mode = (external_attr >> 16) & 0o170000
    if unix_mode == stat.S_IFLNK:
        return {"ok": False, "code": "SYMLINK_REJECTED", "reason": f"Symbolic link rejected: {entry_name}"}

    if entry_name.startswith("/") or entry_name.startswith("\\") or re.match(r"^[A-Za-z]:", entry_name):
        return {"ok": False, "code": "ZIP_SLIP_DETECTED", "reason": f"Absolute or drive path rejected: {entry_name}"}

    posix = entry_name.replace("\\", "/")
    segments = posix.split("/")
    if any(seg == ".." for seg in segments):
        return {"ok": False, "code": "ZIP_SLIP_DETECTED", "reason": f"Parent traversal rejected: {entry_name}"}

    normalized = "/".join(seg for seg in segments if seg not in ("", "."))
    if not normalized:
        return {"ok": False, "code": "ZIP_SLIP_DETECTED", "reason": f"Empty normalized path: {entry_name}"}

    return {"ok": True, "normalizedPath": normalized}


def validate_manifest(data: Any) -> dict[str, Any]:
    errors: list[str] = []
    if not isinstance(data, dict):
        return {"ok": False, "errors": ["Manifest must be a JSON object"]}

    for key in data.keys():
        if key not in ALLOWED_MANIFEST_KEYS:
            errors.append(f"Unexpected property: {key}")

    plugin_id = data.get("id")
    if not isinstance(plugin_id, str) or not PLUGIN_ID_RE.match(plugin_id):
        errors.append("id must match ^[a-z0-9][a-z0-9-]{1,48}$")

    name = data.get("name")
    if not isinstance(name, str) or len(name) < 1 or len(name) > 80:
        errors.append("name must be 1..80 characters")

    version = data.get("version")
    if not isinstance(version, str) or not SEMVER_RE.match(version):
        errors.append("version must be valid SemVer")

    runtime = data.get("runtime")
    if not isinstance(runtime, str) or runtime not in ALLOWED_RUNTIMES:
        errors.append("runtime must be node-26, python-3.15, go-1.27, or php-8.6")

    entry = data.get("entry")
    if not isinstance(entry, str) or len(entry) > 128 or not ENTRY_RE.match(entry):
        errors.append("entry must be a safe relative .mjs, .py, .wasm, or .php path")

    description = data.get("description")
    if description is not None and (not isinstance(description, str) or len(description) > 500):
        errors.append("description must be a string <= 500 chars")

    routes = data.get("routes")
    if not isinstance(routes, list) or len(routes) < 1 or len(routes) > 64:
        errors.append("routes must be a non-empty array (max 64)")
    else:
        for idx, route in enumerate(routes):
            if not isinstance(route, dict):
                errors.append(f"routes[{idx}] must be an object")
                continue
            if any(
                k not in ("method", "path", "description", "readOnly", "inputSchema", "outputSchema", "minRole", "destructive", "requiresConfirm")
                for k in route.keys()
            ):
                errors.append(f"routes[{idx}] has unexpected property")
            route_method = route.get("method")
            if not isinstance(route_method, str) or route_method not in ALLOWED_METHODS:
                errors.append(f"routes[{idx}].method is invalid")
            route_path = route.get("path")
            if not isinstance(route_path, str) or not ROUTE_PATH_RE.match(route_path):
                errors.append(f"routes[{idx}].path must start with / without ..")
            route_desc = route.get("description")
            if route_desc is not None and (not isinstance(route_desc, str) or len(route_desc) > 240):
                errors.append(f"routes[{idx}].description must be a string <= 240 chars")
            route_ro = route.get("readOnly")
            if route_ro is not None and not isinstance(route_ro, bool):
                errors.append(f"routes[{idx}].readOnly must be a boolean")
            route_in = route.get("inputSchema")
            if route_in is not None and not isinstance(route_in, dict):
                errors.append(f"routes[{idx}].inputSchema must be an object")
            route_out = route.get("outputSchema")
            if route_out is not None and not isinstance(route_out, dict):
                errors.append(f"routes[{idx}].outputSchema must be an object")
            route_min_role = route.get("minRole")
            if route_min_role is not None and (not isinstance(route_min_role, str) or route_min_role not in ALLOWED_MIN_ROLES):
                errors.append(f"routes[{idx}].minRole must be readonly, operator, or pg-admin")
            route_destructive = route.get("destructive")
            if route_destructive is not None and not isinstance(route_destructive, bool):
                errors.append(f"routes[{idx}].destructive must be a boolean")
            route_confirm = route.get("requiresConfirm")
            if route_confirm is not None and not isinstance(route_confirm, bool):
                errors.append(f"routes[{idx}].requiresConfirm must be a boolean")

    permissions = data.get("permissions")
    if permissions is not None:
        if not isinstance(permissions, list) or len(permissions) > 32:
            errors.append("permissions must be an array (max 32)")
        else:
            seen: set[str] = set()
            for perm in permissions:
                if not isinstance(perm, str) or not PERMISSION_RE.match(perm) or perm in seen:
                    errors.append(f"invalid or duplicate permission: {perm!r}")
                else:
                    seen.add(perm)

    limits = data.get("limits")
    if limits is not None:
        if not isinstance(limits, dict):
            errors.append("limits must be an object")
        else:
            for k in limits.keys():
                if k not in ("maxMemoryMb", "timeoutMs"):
                    errors.append(f"Unexpected limits property: {k}")
            max_mem = limits.get("maxMemoryMb")
            if max_mem is not None and (not _is_int(max_mem) or max_mem < 4 or max_mem > 256):
                errors.append("limits.maxMemoryMb must be integer 4..256")
            timeout_ms = limits.get("timeoutMs")
            if timeout_ms is not None and (not _is_int(timeout_ms) or timeout_ms < 50 or timeout_ms > 30000):
                errors.append("limits.timeoutMs must be integer 50..30000")

    asset_packs = data.get("assetPacks")
    if asset_packs is not None:
        if not isinstance(asset_packs, list) or len(asset_packs) > 16:
            errors.append("assetPacks must be an array (max 16)")
        else:
            seen_pack_ids: set[str] = set()
            for idx, pack in enumerate(asset_packs):
                if not isinstance(pack, dict):
                    errors.append(f"assetPacks[{idx}] must be an object")
                    continue
                for k in pack.keys():
                    if k not in ("id", "source", "sha256", "sizeBytes", "mountPath", "required", "description"):
                        errors.append(f"assetPacks[{idx}] has unexpected property: {k}")
                pack_id = pack.get("id")
                if not isinstance(pack_id, str) or not PLUGIN_ID_RE.match(pack_id) or pack_id in seen_pack_ids:
                    errors.append(f"assetPacks[{idx}].id is invalid or duplicate")
                else:
                    seen_pack_ids.add(pack_id)
                source = pack.get("source")
                if not isinstance(source, str) or len(source) < 10 or len(source) > 512 or not ASSET_SOURCE_RE.match(source):
                    errors.append(f"assetPacks[{idx}].source must be https:// or agent-hub:// without credentials")
                pack_sha = pack.get("sha256")
                if not isinstance(pack_sha, str) or not SHA256_RE.match(pack_sha):
                    errors.append(f"assetPacks[{idx}].sha256 must be a 64-char lowercase hex string")
                size_bytes = pack.get("sizeBytes")
                if size_bytes is not None and (not _is_int(size_bytes) or size_bytes < 1 or size_bytes > MAX_ASSET_PACK_BYTES):
                    errors.append(f"assetPacks[{idx}].sizeBytes must be integer 1..{MAX_ASSET_PACK_BYTES}")
                mount_path = pack.get("mountPath")
                if mount_path is not None and (not isinstance(mount_path, str) or len(mount_path) > 128 or not ASSET_MOUNT_RE.match(mount_path)):
                    errors.append(f"assetPacks[{idx}].mountPath must be a safe relative POSIX path")
                required = pack.get("required")
                if required is not None and not isinstance(required, bool):
                    errors.append(f"assetPacks[{idx}].required must be a boolean")
                pack_desc = pack.get("description")
                if pack_desc is not None and (not isinstance(pack_desc, str) or len(pack_desc) > 240):
                    errors.append(f"assetPacks[{idx}].description must be a string <= 240 chars")

    checksum = data.get("checksumSha256")
    if not isinstance(checksum, str) or not SHA256_RE.match(checksum):
        errors.append("checksumSha256 must be a 64-char lowercase hex string")

    if errors:
        return {"ok": False, "errors": errors}
    return {"ok": True, "manifest": data}


def extract_zip_bytes_from_request(content_type_header: str | None, raw_body: bytes) -> bytes:
    if not raw_body:
        raise PluginHttpError(400, "INVALID_ARCHIVE", "Empty upload body")

    limits = resolve_plugin_limits()
    ct = (content_type_header or "").strip()
    if "multipart/form-data" in ct.lower():
        if len(raw_body) > limits["MAX_PLUGIN_ZIP_BYTES"] + 256 * 1024:
            raise PluginHttpError(
                413,
                "ARCHIVE_TOO_LARGE",
                f"Archive exceeds {limits['MAX_PLUGIN_ZIP_BYTES']} byte limit",
            )
        try:
            header_block = f"Content-Type: {ct}\r\nMIME-Version: 1.0\r\n\r\n".encode("latin-1")
            msg = BytesParser(policy=email_policy_default).parsebytes(header_block + raw_body)
        except Exception as exc:
            raise PluginHttpError(400, "INVALID_ARCHIVE", "Invalid multipart/form-data payload") from exc

        if not msg.is_multipart():
            raise PluginHttpError(400, "INVALID_ARCHIVE", "Invalid multipart/form-data payload")

        for part in msg.iter_parts():
            field_name = part.get_param("name", header="content-disposition")
            if field_name == "file":
                filename = part.get_filename()
                payload = part.get_payload(decode=True)
                if filename is None or payload is None:
                    raise PluginHttpError(
                        400,
                        "INVALID_ARCHIVE",
                        'Multipart upload requires a binary "file" field',
                    )
                if len(payload) > limits["MAX_PLUGIN_ZIP_BYTES"]:
                    raise PluginHttpError(
                        413,
                        "ARCHIVE_TOO_LARGE",
                        f"Archive exceeds {limits['MAX_PLUGIN_ZIP_BYTES']} byte limit",
                    )
                return bytes(payload)

        raise PluginHttpError(400, "INVALID_ARCHIVE", 'Multipart upload requires a binary "file" field')

    if len(raw_body) > limits["MAX_PLUGIN_ZIP_BYTES"]:
        raise PluginHttpError(
            413,
            "ARCHIVE_TOO_LARGE",
            f"Archive exceeds {limits['MAX_PLUGIN_ZIP_BYTES']} byte limit",
        )
    return raw_body


def extract_zip_safely(zip_bytes: bytes) -> dict[str, bytes]:
    if not isinstance(zip_bytes, (bytes, bytearray)) or len(zip_bytes) < 22:
        raise PluginHttpError(400, "INVALID_ARCHIVE", "Uploaded payload is not a valid ZIP archive")

    limits = resolve_plugin_limits()
    if len(zip_bytes) > limits["MAX_PLUGIN_ZIP_BYTES"]:
        raise PluginHttpError(
            413,
            "ARCHIVE_TOO_LARGE",
            f"Archive exceeds {limits['MAX_PLUGIN_ZIP_BYTES']} byte limit",
        )

    try:
        zf = zipfile.ZipFile(io.BytesIO(zip_bytes), "r")
    except (zipfile.BadZipFile, ValueError, OSError) as exc:
        raise PluginHttpError(400, "INVALID_ARCHIVE", f"Uploaded payload is not a valid ZIP archive: {exc}") from exc

    with zf:
        infos = zf.infolist()
        if len(infos) > limits["MAX_PLUGIN_ENTRY_COUNT"]:
            raise PluginHttpError(
                413,
                "ARCHIVE_TOO_LARGE",
                f"Archive contains {len(infos)} entries, exceeding cap of {limits['MAX_PLUGIN_ENTRY_COUNT']}",
            )

        total_declared_uncompressed = 0
        total_declared_compressed = 0
        validated_entries: list[tuple[zipfile.ZipInfo, str]] = []

        for info in infos:
            if info.flag_bits & 0x0001:
                raise PluginHttpError(400, "INVALID_ARCHIVE", "Encrypted ZIP entries are not supported")

            safety = validate_zip_entry_safety(info.filename, info.external_attr)
            if not safety["ok"]:
                raise PluginHttpError(400, safety["code"], safety["reason"])

            total_declared_uncompressed += max(0, info.file_size)
            total_declared_compressed += max(0, info.compress_size)

            if total_declared_uncompressed > limits["MAX_PLUGIN_UNCOMPRESSED_BYTES"]:
                raise PluginHttpError(
                    413,
                    "ZIP_BOMB_DETECTED",
                    f"Archive exceeds {limits['MAX_PLUGIN_UNCOMPRESSED_BYTES']} uncompressed byte limit",
                )

            if (
                info.file_size > 64 * 1024
                and info.compress_size > 0
                and (info.file_size / info.compress_size) > limits["MAX_PLUGIN_COMPRESSION_RATIO"]
            ):
                raise PluginHttpError(
                    413,
                    "ZIP_BOMB_DETECTED",
                    f"Entry {info.filename} exceeds maximum compression ratio",
                )

            if not info.is_dir():
                validated_entries.append((info, safety["normalizedPath"]))

        if (
            total_declared_uncompressed > 64 * 1024
            and total_declared_compressed > 0
            and (total_declared_uncompressed / total_declared_compressed)
            > limits["MAX_PLUGIN_COMPRESSION_RATIO"]
        ):
            raise PluginHttpError(413, "ZIP_BOMB_DETECTED", "Archive exceeds maximum compression ratio")

        files: dict[str, bytes] = {}
        total_actual_uncompressed = 0
        zip_len = len(zip_bytes)

        for info, normalized_path in validated_entries:
            chunks: list[bytes] = []
            try:
                with zf.open(info, "r") as stream:
                    while True:
                        chunk = stream.read(65536)
                        if not chunk:
                            break
                        total_actual_uncompressed += len(chunk)
                        if total_actual_uncompressed > limits["MAX_PLUGIN_UNCOMPRESSED_BYTES"]:
                            raise PluginHttpError(
                                413,
                                "ZIP_BOMB_DETECTED",
                                f"Archive exceeds {limits['MAX_PLUGIN_UNCOMPRESSED_BYTES']} uncompressed byte limit",
                            )
                        if (
                            total_actual_uncompressed > 64 * 1024
                            and zip_len > 0
                            and (total_actual_uncompressed / zip_len)
                            > limits["MAX_PLUGIN_COMPRESSION_RATIO"]
                        ):
                            raise PluginHttpError(
                                413,
                                "ZIP_BOMB_DETECTED",
                                "Archive exceeds maximum decompression ratio",
                            )
                        chunks.append(chunk)
            except PluginHttpError:
                raise
            except (zipfile.BadZipFile, RuntimeError, zlib.error, EOFError, OSError) as exc:
                raise PluginHttpError(400, "INVALID_ARCHIVE", f"ZIP decompression failed: {exc}") from exc

            files[normalized_path] = b"".join(chunks)

        return files


def normalize_subpath(raw_subpath: str | None) -> str:
    if not raw_subpath or raw_subpath == "/":
        return "/"
    cleaned = raw_subpath if raw_subpath.startswith("/") else f"/{raw_subpath}"
    if len(cleaned) > 1 and cleaned.endswith("/"):
        return cleaned[:-1]
    return cleaned


def route_matches(routes: list[dict[str, str]], method: str, req_path: str) -> bool:
    normalized_method = (method or "GET").upper()
    target_segments = [] if req_path == "/" else req_path[1:].split("/")

    for route in routes:
        route_method = str(route.get("method") or "ALL").upper()
        if route_method != "ALL" and route_method != normalized_method:
            continue

        pattern_path = normalize_subpath(route.get("path"))
        if pattern_path in ("/*", "*"):
            return True
        if pattern_path == req_path:
            return True

        pattern_segments = [] if pattern_path == "/" else pattern_path[1:].split("/")
        matched = True
        pi = 0
        ti = 0
        while pi < len(pattern_segments):
            p_seg = pattern_segments[pi]
            if p_seg == "*":
                return True
            if ti >= len(target_segments):
                matched = False
                break
            if p_seg.startswith(":") and len(p_seg) > 1:
                pi += 1
                ti += 1
                continue
            if p_seg != target_segments[ti]:
                matched = False
                break
            pi += 1
            ti += 1
        if matched and pi == len(pattern_segments) and ti == len(target_segments):
            return True
    return False


def sanitize_dispatch_headers(headers: dict[str, Any] | None) -> dict[str, str]:
    clean: dict[str, str] = {}
    if not isinstance(headers, dict):
        return clean
    for key, value in headers.items():
        lower = str(key).lower()
        if lower in STRIPPED_HEADERS or value is None:
            continue
        if isinstance(value, (list, tuple)):
            clean[lower] = ", ".join(str(v) for v in value)
        else:
            clean[lower] = str(value)
    return clean


def resolve_confined_path(base_dir: str | Path, *segments: str) -> str:
    resolved_base = os.path.abspath(str(base_dir))
    resolved_target = os.path.abspath(os.path.join(resolved_base, *segments))
    if resolved_target != resolved_base and not resolved_target.startswith(resolved_base + os.sep):
        raise PluginHttpError(400, "ZIP_SLIP_DETECTED", "Path escapes confined directory")
    return resolved_target


def _to_plugin_summary(record: dict[str, Any]) -> dict[str, Any]:
    versions = list((record.get("versions") or {}).keys())
    display_version_key = record.get("activeVersion") or (versions[-1] if versions else None)
    display_meta = (record.get("versions") or {}).get(display_version_key) if display_version_key else None
    return {
        "id": record["id"],
        "name": (display_meta or {}).get("name", record["id"]),
        "version": record.get("activeVersion") or display_version_key,
        "runtime": (display_meta or {}).get("runtime", HOST_RUNTIME),
        "status": record["status"],
        "routes": (display_meta or {}).get("routes", []),
        "activatedAt": record.get("activatedAt"),
        "installedVersions": versions,
    }


def _accepts_n_positional_args(fn: Callable[..., Any], n: int) -> bool:
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return False
    positional = 0
    for param in sig.parameters.values():
        if param.kind == inspect.Parameter.VAR_POSITIONAL:
            return True
        if param.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD):
            positional += 1
    return positional >= n


def _invoke_callable_sync(fn: Callable[..., Any], *args: Any) -> Any:
    result = fn(*args)
    if inspect.isawaitable(result):
        return asyncio.run(result)
    return result


async def _invoke_callable_async(fn: Callable[..., Any], *args: Any) -> Any:
    result = fn(*args)
    if inspect.isawaitable(result):
        return await result
    return result


def _normalize_plugin_response(raw_res: Any) -> dict[str, Any]:
    if raw_res is None:
        return {"status": 200, "headers": {}, "body": None}
    if isinstance(raw_res, dict):
        if "status" in raw_res or "body" in raw_res or "headers" in raw_res:
            raw_status = raw_res.get("status", 200)
            status = raw_status if _is_int(raw_status) else 200
            raw_headers = raw_res.get("headers")
            headers: dict[str, str] = {}
            if isinstance(raw_headers, dict):
                for k, v in raw_headers.items():
                    if v is not None:
                        headers[str(k).lower()] = str(v)
            return {
                "status": status,
                "headers": headers,
                "body": raw_res.get("body"),
            }
        return {"status": 200, "headers": {}, "body": raw_res}
    return {"status": 200, "headers": {}, "body": raw_res}


class PluginManager:
    def __init__(
        self,
        *,
        data_dir: str | Path | None = None,
        get_admin_token: Callable[[], str | None] | None = None,
    ) -> None:
        resolved_data = data_dir or os.environ.get("SERVANT_DATA_DIR") or os.environ.get("PLUGIN_DATA_DIR") or "/app/data"
        self.data_dir = os.path.abspath(str(resolved_data))
        self.plugins_dir = os.path.join(self.data_dir, "plugins")
        self.registry_path = os.path.join(self.data_dir, "registry.json")
        self._lock_file_path = os.path.join(self.data_dir, ".registry.lock")
        self._get_admin_token = get_admin_token or (lambda: os.environ.get("ADMIN_TOKEN"))

        self._lock = threading.RLock()
        self._executor = ThreadPoolExecutor(max_workers=8, thread_name_prefix="servant-plugin")
        self._registry: dict[str, Any] = {
            "schemaVersion": 1,
            "revision": 0,
            "updatedAt": _utc_now_iso(),
            "plugins": {},
        }
        self._last_stat: tuple[int, int, int] | None = None
        self._loaded_plugins: dict[str, LoadedPluginHandle] = {}

    def _ensure_dirs(self) -> None:
        os.makedirs(self.plugins_dir, exist_ok=True)

    @contextmanager
    def _exclusive_lock(self) -> Iterator[None]:
        with self._lock:
            os.makedirs(self.data_dir, exist_ok=True)
            lock_fd = os.open(self._lock_file_path, os.O_CREAT | os.O_RDWR, 0o660)
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_EX)
                yield
            finally:
                try:
                    fcntl.flock(lock_fd, fcntl.LOCK_UN)
                finally:
                    os.close(lock_fd)

    def _read_disk_registry(self) -> tuple[dict[str, Any] | None, tuple[int, int, int] | None]:
        try:
            st = os.stat(self.registry_path)
        except FileNotFoundError:
            return None, None
        stat_key = (st.st_mtime_ns, st.st_ino, st.st_size)
        try:
            with open(self.registry_path, "r", encoding="utf-8") as fp:
                parsed = json.load(fp)
            if (
                isinstance(parsed, dict)
                and parsed.get("schemaVersion") == 1
                and isinstance(parsed.get("plugins"), dict)
            ):
                return parsed, stat_key
        except (OSError, ValueError):
            pass
        return None, stat_key

    def _save_registry_locked(self) -> None:
        os.makedirs(self.data_dir, exist_ok=True)
        self._registry["revision"] = int(self._registry.get("revision", 0)) + 1
        self._registry["updatedAt"] = _utc_now_iso()
        tmp_path = os.path.join(self.data_dir, f"registry.json.tmp.{uuid.uuid4()}")
        payload = json.dumps(self._registry, indent=2) + "\n"
        with open(tmp_path, "w", encoding="utf-8") as fp:
            fp.write(payload)
            fp.flush()
            os.fsync(fp.fileno())
        os.replace(tmp_path, self.registry_path)
        st = os.stat(self.registry_path)
        self._last_stat = (st.st_mtime_ns, st.st_ino, st.st_size)

    def _build_context(self, plugin_id: str, version_record: dict[str, Any]) -> PluginContext:
        permissions = tuple(str(p) for p in (version_record.get("permissions") or []))
        allowed_env: dict[str, str] = {}
        for perm in permissions:
            if perm.startswith("env:read:"):
                var_name = perm[len("env:read:") :]
                if var_name in os.environ:
                    allowed_env[var_name] = os.environ[var_name]

        storage_dir: str | None = None
        if "storage:plugin-rw" in permissions:
            storage_dir = resolve_confined_path(self.data_dir, "plugin-storage", plugin_id)
            os.makedirs(storage_dir, exist_ok=True)

        return PluginContext(
            plugin_id=plugin_id,
            version=version_record["version"],
            install_path=version_record["installPath"],
            storage_dir=storage_dir,
            permissions=permissions,
            routes=tuple(dict(r) for r in (version_record.get("routes") or [])),
            env=allowed_env,
        )

    def _load_plugin_module(self, plugin_id: str, version_record: dict[str, Any]) -> LoadedPluginHandle:
        install_path = os.path.abspath(version_record["installPath"])
        entry_path = resolve_confined_path(install_path, version_record["entry"])
        if not os.path.isfile(entry_path):
            raise PluginHttpError(422, "PLUGIN_LOAD_FAILED", f'Entrypoint "{version_record["entry"]}" not found on disk')

        context = self._build_context(plugin_id, version_record)
        safe_id = re.sub(r"[^a-zA-Z0-9_]", "_", plugin_id)
        mod_name = f"servant_plugin_{safe_id}_{uuid.uuid4().hex}"

        spec = importlib.util.spec_from_file_location(mod_name, entry_path)
        if spec is None or spec.loader is None:
            raise PluginHttpError(422, "PLUGIN_LOAD_FAILED", f"Unable to create module spec for {entry_path}")

        module = importlib.util.module_from_spec(spec)
        pre_existing_modules = set(sys.modules.keys())
        sys.modules[mod_name] = module

        added_sys_path = False
        if install_path not in sys.path:
            sys.path.insert(0, install_path)
            added_sys_path = True

        try:
            spec.loader.exec_module(module)

            handle_fn = getattr(module, "handle", None)
            register_fn = getattr(module, "register", None)
            teardown_fn = getattr(module, "teardown", None)

            if not callable(handle_fn):
                plugin_cls = getattr(module, "Plugin", None)
                if isinstance(plugin_cls, type):
                    init_fn = getattr(plugin_cls, "__init__", None)
                    if init_fn is object.__init__:
                        instance = plugin_cls()
                    elif _accepts_n_positional_args(plugin_cls, 1):
                        instance = plugin_cls(context)
                    else:
                        instance = plugin_cls()
                    handle_fn = getattr(instance, "handle", None)
                    register_fn = getattr(instance, "register", None)
                    teardown_fn = getattr(instance, "teardown", None)

            if not callable(handle_fn):
                raise PluginHttpError(
                    422,
                    "PLUGIN_LOAD_FAILED",
                    "Plugin entrypoint must define a callable handle(req) or Plugin.handle(req)",
                )

            if callable(register_fn):
                if _accepts_n_positional_args(register_fn, 1):
                    _invoke_callable_sync(register_fn, context)
                else:
                    _invoke_callable_sync(register_fn)
        except Exception as exc:
            self._cleanup_sys_modules(mod_name, pre_existing_modules, install_path)
            if isinstance(exc, PluginHttpError):
                raise
            raise PluginHttpError(422, "PLUGIN_LOAD_FAILED", f"Plugin failed to initialize: {exc}") from exc
        finally:
            if added_sys_path:
                try:
                    sys.path.remove(install_path)
                except ValueError:
                    pass

        owned_modules = self._collect_owned_modules(mod_name, pre_existing_modules, install_path)
        timeout_ms = 5000
        limits = version_record.get("limits")
        if isinstance(limits, dict) and _is_int(limits.get("timeoutMs")):
            timeout_ms = limits["timeoutMs"]

        return LoadedPluginHandle(
            plugin_id=plugin_id,
            version=version_record["version"],
            routes=list(version_record.get("routes") or []),
            timeout_ms=timeout_ms,
            module_name=mod_name,
            owned_module_names=owned_modules,
            handle_fn=handle_fn,
            teardown_fn=teardown_fn if callable(teardown_fn) else None,
            context=context,
        )

    def _collect_owned_modules(
        self,
        root_mod_name: str,
        pre_existing_modules: set[str],
        install_path: str,
    ) -> list[str]:
        owned = [root_mod_name]
        prefix = install_path + os.sep
        for name, mod in list(sys.modules.items()):
            if name == root_mod_name or name in pre_existing_modules or mod is None:
                continue
            mod_file = getattr(mod, "__file__", None)
            if isinstance(mod_file, str):
                abs_file = os.path.abspath(mod_file)
                if abs_file == install_path or abs_file.startswith(prefix):
                    owned.append(name)
        return owned

    def _cleanup_sys_modules(
        self,
        root_mod_name: str,
        pre_existing_modules: set[str],
        install_path: str,
    ) -> None:
        for name in self._collect_owned_modules(root_mod_name, pre_existing_modules, install_path):
            sys.modules.pop(name, None)
        importlib.invalidate_caches()
        gc.collect()

    def _unload_handle(self, handle: LoadedPluginHandle | None) -> None:
        if handle is None:
            return
        if callable(handle.teardown_fn):
            try:
                if _accepts_n_positional_args(handle.teardown_fn, 1):
                    _invoke_callable_sync(handle.teardown_fn, handle.context)
                else:
                    _invoke_callable_sync(handle.teardown_fn)
            except Exception:
                pass
        for name in handle.owned_module_names:
            sys.modules.pop(name, None)
        handle.owned_module_names.clear()
        importlib.invalidate_caches()
        gc.collect()

    def _reconcile_loaded_with_registry_locked(self) -> None:
        plugins = self._registry.get("plugins") or {}

        for plugin_id in list(self._loaded_plugins.keys()):
            rec = plugins.get(plugin_id)
            loaded = self._loaded_plugins[plugin_id]
            if (
                not rec
                or rec.get("status") != "active"
                or rec.get("activeVersion") != loaded.version
            ):
                self._loaded_plugins.pop(plugin_id, None)
                self._unload_handle(loaded)

        for plugin_id, rec in plugins.items():
            if not isinstance(rec, dict) or rec.get("status") != "active":
                continue
            active_ver = rec.get("activeVersion")
            version_record = (rec.get("versions") or {}).get(active_ver) if active_ver else None
            if not version_record:
                continue
            loaded = self._loaded_plugins.get(plugin_id)
            if loaded is None or loaded.version != active_ver:
                if loaded is not None:
                    self._loaded_plugins.pop(plugin_id, None)
                    self._unload_handle(loaded)
                try:
                    self._loaded_plugins[plugin_id] = self._load_plugin_module(plugin_id, version_record)
                except Exception:
                    # Leave inactive in this worker if hydration fails without crashing request handling
                    pass

    def sync_from_disk(self) -> bool:
        try:
            st = os.stat(self.registry_path)
            stat_key: tuple[int, int, int] | None = (st.st_mtime_ns, st.st_ino, st.st_size)
        except FileNotFoundError:
            stat_key = None

        if stat_key is not None and stat_key == self._last_stat:
            return False
        if stat_key is None and self._last_stat is None and not self._loaded_plugins:
            return False

        with self._lock:
            disk_registry, fresh_stat = self._read_disk_registry()
            if disk_registry is None:
                if fresh_stat is None:
                    for plugin_id in list(self._loaded_plugins.keys()):
                        self._unload_handle(self._loaded_plugins.pop(plugin_id, None))
                    self._registry = {
                        "schemaVersion": 1,
                        "revision": 0,
                        "updatedAt": _utc_now_iso(),
                        "plugins": {},
                    }
                    self._last_stat = None
                    return True
                return False

            self._registry = disk_registry
            self._last_stat = fresh_stat
            self._reconcile_loaded_with_registry_locked()
            return True

    def init(self) -> None:
        try:
            self._ensure_dirs()
        except OSError:
            # Allow server startup even if /app/data is not writable in host benchmark mode
            pass

        with self._lock:
            disk_registry, stat_key = self._read_disk_registry()
            if disk_registry is not None:
                self._registry = disk_registry
                self._last_stat = stat_key
                self._reconcile_loaded_with_registry_locked()

    async def init_async(self) -> None:
        self.init()

    def authorize(self, auth_header: str | None) -> None:
        res = validate_admin_bearer_auth(self._get_admin_token(), auth_header)
        if not res["ok"]:
            raise PluginHttpError(res["status"], res["code"], res["message"])

    def list_plugins(self) -> dict[str, Any]:
        self.sync_from_disk()
        with self._lock:
            return {
                "revision": int(self._registry.get("revision", 0)),
                "plugins": [_to_plugin_summary(rec) for rec in (self._registry.get("plugins") or {}).values()],
            }

    def upload_plugin(self, content_type_header: str | None, raw_body: bytes) -> dict[str, Any]:
        zip_bytes = extract_zip_bytes_from_request(content_type_header, raw_body)
        files = extract_zip_safely(zip_bytes)

        manifest_bytes = files.get("manifest.json")
        if manifest_bytes is None:
            raise PluginHttpError(400, "INVALID_MANIFEST", "Archive is missing root manifest.json")

        try:
            parsed_manifest = json.loads(manifest_bytes.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise PluginHttpError(400, "INVALID_MANIFEST", "manifest.json contains invalid JSON") from exc

        validated = validate_manifest(parsed_manifest)
        if not validated["ok"]:
            raise PluginHttpError(
                400,
                "INVALID_MANIFEST",
                "manifest.json failed schema validation",
                {"errors": validated["errors"]},
            )
        manifest = validated["manifest"]

        if manifest["runtime"] != HOST_RUNTIME:
            raise PluginHttpError(
                422,
                "RUNTIME_MISMATCH",
                f'Manifest runtime "{manifest["runtime"]}" does not match host "{HOST_RUNTIME}"',
            )

        entry_check = validate_zip_entry_safety(manifest["entry"], 0)
        if not entry_check["ok"]:
            raise PluginHttpError(400, "INVALID_MANIFEST", "Invalid manifest entry path")

        normalized_entry = entry_check["normalizedPath"]
        if not normalized_entry.endswith(".py"):
            raise PluginHttpError(422, "RUNTIME_MISMATCH", "Python runtime requires a .py entrypoint")

        entry_bytes = files.get(normalized_entry)
        if entry_bytes is None:
            raise PluginHttpError(422, "MISSING_ENTRY", f'Entrypoint "{normalized_entry}" not found in archive')

        actual_sha = hashlib.sha256(entry_bytes).hexdigest()
        if not constant_time_token_equal(manifest["checksumSha256"], actual_sha):
            raise PluginHttpError(422, "CHECKSUM_MISMATCH", "Entrypoint SHA-256 checksum mismatch")

        with self._exclusive_lock():
            self.sync_from_disk()
            plugins = self._registry["plugins"]
            existing_plugin = plugins.get(manifest["id"])
            if existing_plugin and manifest["version"] in (existing_plugin.get("versions") or {}):
                raise PluginHttpError(
                    409,
                    "DUPLICATE_PLUGIN_VERSION",
                    f'Plugin {manifest["id"]}@{manifest["version"]} is already installed',
                )

            self._ensure_dirs()
            staging_base = os.path.join(self.data_dir, ".staging")
            staging_dir = os.path.join(staging_base, str(uuid.uuid4()))
            os.makedirs(staging_dir, exist_ok=True)
            install_path = resolve_confined_path(self.plugins_dir, manifest["id"], manifest["version"])

            try:
                for rel_path, content in files.items():
                    target_file = resolve_confined_path(staging_dir, rel_path)
                    os.makedirs(os.path.dirname(target_file), exist_ok=True)
                    with open(target_file, "wb") as fp:
                        fp.write(content)
                os.makedirs(os.path.dirname(install_path), exist_ok=True)
                if os.path.exists(install_path):
                    shutil.rmtree(install_path)
                os.replace(staging_dir, install_path)
            except Exception:
                shutil.rmtree(staging_dir, ignore_errors=True)
                raise

            version_record: dict[str, Any] = {
                "version": manifest["version"],
                "runtime": manifest["runtime"],
                "name": manifest["name"],
                "entry": normalized_entry,
                "installPath": install_path,
                "routes": manifest["routes"],
                "permissions": manifest.get("permissions") or [],
                "checksumSha256": manifest["checksumSha256"],
                "installedAt": _utc_now_iso(),
            }
            if "limits" in manifest and manifest["limits"] is not None:
                version_record["limits"] = manifest["limits"]

            if existing_plugin is None:
                plugins[manifest["id"]] = {
                    "id": manifest["id"],
                    "status": "inactive",
                    "activeVersion": None,
                    "activatedAt": None,
                    "versions": {manifest["version"]: version_record},
                }
            else:
                existing_plugin["versions"][manifest["version"]] = version_record

            self._save_registry_locked()
            return {
                "plugin": _to_plugin_summary(plugins[manifest["id"]]),
                "revision": self._registry["revision"],
            }

    def activate_plugin(self, plugin_id: str, requested_version: str | None = None) -> dict[str, Any]:
        self._assert_valid_id(plugin_id)

        with self._exclusive_lock():
            self.sync_from_disk()
            record = self._registry["plugins"].get(plugin_id)
            if not record:
                raise PluginHttpError(404, "PLUGIN_NOT_FOUND", f'Plugin "{plugin_id}" is not installed')

            versions = list((record.get("versions") or {}).keys())
            target_version = requested_version or record.get("activeVersion") or (versions[-1] if versions else None)
            version_record = (record.get("versions") or {}).get(target_version) if target_version else None
            if not version_record:
                raise PluginHttpError(
                    404,
                    "VERSION_NOT_FOUND",
                    f'Version "{requested_version}" not found for plugin "{plugin_id}"',
                )

            current = self._loaded_plugins.get(plugin_id)
            if current and current.version == target_version and record.get("status") == "active":
                return {
                    "plugin": _to_plugin_summary(record),
                    "revision": self._registry["revision"],
                }

            new_handle = self._load_plugin_module(plugin_id, version_record)
            if current is not None:
                self._loaded_plugins.pop(plugin_id, None)
                self._unload_handle(current)

            self._loaded_plugins[plugin_id] = new_handle
            record["status"] = "active"
            record["activeVersion"] = target_version
            record["activatedAt"] = _utc_now_iso()
            self._save_registry_locked()

            return {
                "plugin": _to_plugin_summary(record),
                "revision": self._registry["revision"],
            }

    def deactivate_plugin(self, plugin_id: str) -> dict[str, Any]:
        self._assert_valid_id(plugin_id)

        with self._exclusive_lock():
            self.sync_from_disk()
            record = self._registry["plugins"].get(plugin_id)
            if not record:
                raise PluginHttpError(404, "PLUGIN_NOT_FOUND", f'Plugin "{plugin_id}" is not installed')

            current = self._loaded_plugins.pop(plugin_id, None)
            if current is not None:
                self._unload_handle(current)

            if record.get("status") == "inactive" and record.get("activeVersion") is None:
                return {
                    "plugin": _to_plugin_summary(record),
                    "revision": self._registry["revision"],
                }

            record["status"] = "inactive"
            record["activeVersion"] = None
            record["activatedAt"] = None
            self._save_registry_locked()

            return {
                "plugin": _to_plugin_summary(record),
                "revision": self._registry["revision"],
            }

    def uninstall_plugin(self, plugin_id: str) -> dict[str, Any]:
        self._assert_valid_id(plugin_id)

        with self._exclusive_lock():
            self.sync_from_disk()
            record = self._registry["plugins"].get(plugin_id)
            if not record:
                raise PluginHttpError(404, "PLUGIN_NOT_FOUND", f'Plugin "{plugin_id}" is not installed')

            current = self._loaded_plugins.pop(plugin_id, None)
            if current is not None:
                self._unload_handle(current)

            plugin_dir = resolve_confined_path(self.plugins_dir, plugin_id)
            shutil.rmtree(plugin_dir, ignore_errors=True)

            storage_dir = resolve_confined_path(self.data_dir, "plugin-storage", plugin_id)
            shutil.rmtree(storage_dir, ignore_errors=True)

            del self._registry["plugins"][plugin_id]
            self._save_registry_locked()

            return {
                "deleted": True,
                "id": plugin_id,
                "revision": self._registry["revision"],
            }

    def _prepare_dispatch(self, plugin_id: str, req_input: dict[str, Any]) -> tuple[LoadedPluginHandle, dict[str, Any]]:
        self._assert_valid_id(plugin_id)
        self.sync_from_disk()

        with self._lock:
            record = self._registry["plugins"].get(plugin_id)
            if not record:
                raise PluginHttpError(404, "PLUGIN_NOT_FOUND", f'Plugin "{plugin_id}" is not installed')
            if record.get("status") != "active":
                raise PluginHttpError(404, "PLUGIN_INACTIVE", f'Plugin "{plugin_id}" is inactive')

            handle = self._loaded_plugins.get(plugin_id)
            if handle is None:
                active_ver = record.get("activeVersion")
                version_record = (record.get("versions") or {}).get(active_ver) if active_ver else None
                if not version_record:
                    raise PluginHttpError(404, "PLUGIN_INACTIVE", f'Plugin "{plugin_id}" is inactive')
                handle = self._load_plugin_module(plugin_id, version_record)
                self._loaded_plugins[plugin_id] = handle

        subpath = normalize_subpath(req_input.get("path"))
        method = str(req_input.get("method") or "GET").upper()
        if not route_matches(handle.routes, method, subpath):
            raise PluginHttpError(
                404,
                "ROUTE_NOT_FOUND",
                f"No declared plugin route matches {method} {subpath}",
            )

        sanitized_req = {
            "method": method,
            "path": subpath,
            "query": req_input.get("query") or {},
            "headers": sanitize_dispatch_headers(req_input.get("headers")),
            "body": req_input.get("body"),
        }
        return handle, sanitized_req

    def dispatch(self, plugin_id: str, req_input: dict[str, Any]) -> dict[str, Any]:
        handle, sanitized_req = self._prepare_dispatch(plugin_id, req_input)
        timeout_sec = max(0.05, handle.timeout_ms / 1000.0)

        def _run() -> Any:
            if _accepts_n_positional_args(handle.handle_fn, 2):
                return _invoke_callable_sync(handle.handle_fn, sanitized_req, handle.context)
            return _invoke_callable_sync(handle.handle_fn, sanitized_req)

        future = self._executor.submit(_run)
        try:
            raw_res = future.result(timeout=timeout_sec)
        except FuturesTimeoutError as exc:
            raise PluginHttpError(504, "PLUGIN_LOAD_FAILED", f'Plugin "{plugin_id}" request timed out') from exc
        except PluginHttpError:
            raise
        except Exception as exc:
            raise PluginHttpError(500, "PLUGIN_LOAD_FAILED", f"Plugin execution failed: {exc}") from exc

        return _normalize_plugin_response(raw_res)

    async def dispatch_async(self, plugin_id: str, req_input: dict[str, Any]) -> dict[str, Any]:
        handle, sanitized_req = self._prepare_dispatch(plugin_id, req_input)
        timeout_sec = max(0.05, handle.timeout_ms / 1000.0)

        try:
            if _accepts_n_positional_args(handle.handle_fn, 2):
                res = handle.handle_fn(sanitized_req, handle.context)
            else:
                res = handle.handle_fn(sanitized_req)

            if inspect.isawaitable(res):
                raw_res = await asyncio.wait_for(res, timeout=timeout_sec)
            else:
                raw_res = res
        except asyncio.TimeoutError as exc:
            raise PluginHttpError(504, "PLUGIN_LOAD_FAILED", f'Plugin "{plugin_id}" request timed out') from exc
        except PluginHttpError:
            raise
        except Exception as exc:
            raise PluginHttpError(500, "PLUGIN_LOAD_FAILED", f"Plugin execution failed: {exc}") from exc

        return _normalize_plugin_response(raw_res)

    def shutdown(self) -> None:
        with self._lock:
            handles = list(self._loaded_plugins.values())
            self._loaded_plugins.clear()
        for handle in handles:
            self._unload_handle(handle)
        self._executor.shutdown(wait=False)

    async def shutdown_async(self) -> None:
        self.shutdown()

    def get_loaded_plugin_count(self) -> int:
        with self._lock:
            return len(self._loaded_plugins)

    def _assert_valid_id(self, plugin_id: str) -> None:
        if not isinstance(plugin_id, str) or not PLUGIN_ID_RE.match(plugin_id):
            raise PluginHttpError(404, "PLUGIN_NOT_FOUND", f"Plugin not found: {plugin_id}")
