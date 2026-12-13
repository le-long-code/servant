from __future__ import annotations

import hashlib
import http.client
import io
import json
import multiprocessing
import os
from pathlib import Path
import shutil
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))

from plugin_manager import HOST_RUNTIME, PLUGIN_SECURITY_LIMITS, PluginManager
from server import create_python_app


FIXTURES_ZIPS_DIR = Path(__file__).resolve().parents[2] / "docs" / "plugin-contract" / "fixtures" / "zips"
ADMIN_SECRET = "test-admin-secret-token"


def build_custom_plugin_zip(
    *,
    plugin_id: str,
    version: str,
    code: str,
    routes: list[dict[str, str]],
    runtime: str = HOST_RUNTIME,
    entry: str = "main.py",
    permissions: list[str] | None = None,
    include_entry: bool = True,
    checksum_override: str | None = None,
) -> bytes:
    entry_bytes = code.encode("utf-8")
    checksum = checksum_override or hashlib.sha256(entry_bytes).hexdigest()
    manifest = {
        "id": plugin_id,
        "name": f"Plugin {plugin_id}",
        "version": version,
        "runtime": runtime,
        "entry": entry,
        "routes": routes,
        "permissions": permissions or [],
        "limits": {"maxMemoryMb": 32, "timeoutMs": 3000},
        "checksumSha256": checksum,
    }
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("manifest.json", json.dumps(manifest))
        if include_entry:
            zf.writestr(entry, entry_bytes)
    return buf.getvalue()


def encode_multipart_zip(zip_bytes: bytes, filename: str = "plugin.zip") -> tuple[str, bytes]:
    boundary = "----ServantTestBoundary7f9c2a"
    body = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
        f"Content-Type: application/zip\r\n\r\n"
    ).encode("utf-8") + zip_bytes + f"\r\n--{boundary}--\r\n".encode("utf-8")
    return f"multipart/form-data; boundary={boundary}", body


def http_request(
    base_url: str,
    method: str,
    path: str,
    *,
    headers: dict[str, str] | None = None,
    body: bytes | None = None,
) -> tuple[int, dict[str, Any]]:
    req = urllib.request.Request(f"{base_url}{path}", data=body, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = resp.read()
            parsed = json.loads(raw.decode("utf-8")) if raw else {}
            return resp.status, parsed
    except urllib.error.HTTPError as err:
        raw = err.read()
        parsed = json.loads(raw.decode("utf-8")) if raw else {}
        return err.code, parsed


def _worker_process_sync_target(data_dir: str, queue: multiprocessing.Queue) -> None:
    mgr = PluginManager(data_dir=data_dir, get_admin_token=lambda: ADMIN_SECRET)
    mgr.init()
    listed_before = mgr.list_plugins()
    dispatch_res = mgr.dispatch(
        "multi-proc-probe",
        {"method": "GET", "path": "/ping", "query": {}, "headers": {}, "body": None},
    )
    deact_res = mgr.deactivate_plugin("multi-proc-probe")
    queue.put(
        {
            "listed_count": len(listed_before["plugins"]),
            "listed_revision": listed_before["revision"],
            "dispatch_status": dispatch_res["status"],
            "dispatch_body": dispatch_res["body"],
            "deact_status": deact_res["plugin"]["status"],
            "deact_revision": deact_res["revision"],
        }
    )
    mgr.shutdown()


class PythonTemplatePluginTests(unittest.TestCase):
    def start_server(
        self,
        *,
        admin_token: str = ADMIN_SECRET,
        data_dir: str | None = None,
    ) -> tuple[Any, PluginManager, str, str]:
        owned_dir = data_dir is None
        resolved_dir = data_dir or tempfile.mkdtemp(prefix="servant-py-test-")
        server, manager = create_python_app(
            host="127.0.0.1",
            port=0,
            data_dir=resolved_dir,
            get_admin_token=lambda: admin_token,
        )
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        host, port = server.server_address[:2]
        base_url = f"http://{host}:{port}"

        def _cleanup() -> None:
            server.shutdown()
            server.server_close()
            manager.shutdown()
            thread.join(timeout=3)
            if owned_dir:
                shutil.rmtree(resolved_dir, ignore_errors=True)

        self.addCleanup(_cleanup)
        return server, manager, base_url, resolved_dir

    def test_health_and_root_endpoints(self) -> None:
        _, _, base_url, _ = self.start_server()
        status, health = http_request(base_url, "GET", "/health")
        self.assertEqual(status, 200)
        self.assertEqual(health, {"status": "healthy", "runtime": "python-3.15"})

        status, root = http_request(base_url, "GET", "/")
        self.assertEqual(status, 200)
        self.assertEqual(root["service"], "servant")
        self.assertEqual(root["runtime"], "python-3.15")

    def test_fail_closed_bearer_auth(self) -> None:
        _, _, unconfigured_url, _ = self.start_server(admin_token="")
        status, body = http_request(
            unconfigured_url,
            "GET",
            "/admin/plugins",
            headers={"Authorization": "Bearer anything"},
        )
        self.assertEqual(status, 503)
        self.assertEqual(body["error"], True)
        self.assertEqual(body["code"], "ADMIN_TOKEN_UNCONFIGURED")

        _, _, base_url, _ = self.start_server(admin_token=ADMIN_SECRET)
        status, body = http_request(base_url, "GET", "/admin/plugins")
        self.assertEqual(status, 401)
        self.assertEqual(body["code"], "UNAUTHORIZED")

        status, body = http_request(
            base_url,
            "POST",
            "/admin/plugins/audit-webhook/activate",
            headers={"Authorization": "Bearer wrong-token"},
        )
        self.assertEqual(status, 401)
        self.assertEqual(body["code"], "UNAUTHORIZED")

        status, body = http_request(
            base_url,
            "GET",
            "/admin/plugins",
            headers={"Authorization": f"Bearer {ADMIN_SECRET}"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(body, {"revision": 0, "plugins": []})

    def test_rejects_malicious_zip_slip_symlink_size_bomb_and_invalid_manifests(self) -> None:
        _, _, base_url, data_dir = self.start_server()

        fixture_cases = [
            ("malicious-zip-slip-dotdot.zip", 400, "ZIP_SLIP_DETECTED"),
            ("malicious-zip-slip-abs.zip", 400, "ZIP_SLIP_DETECTED"),
            ("malicious-zip-slip-win-drive.zip", 400, "ZIP_SLIP_DETECTED"),
            ("malicious-zip-symlink.zip", 400, "SYMLINK_REJECTED"),
            ("malicious-zip-bomb-uncompressed.zip", 413, "ZIP_BOMB_DETECTED"),
            ("malicious-zip-bomb-entries.zip", 413, "ARCHIVE_TOO_LARGE"),
            ("invalid-runtime-mismatch.zip", 422, "RUNTIME_MISMATCH"),
        ]
        for filename, expected_status, expected_code in fixture_cases:
            zip_bytes = (FIXTURES_ZIPS_DIR / filename).read_bytes()
            status, body = http_request(
                base_url,
                "POST",
                "/admin/plugins/upload",
                headers={
                    "Authorization": f"Bearer {ADMIN_SECRET}",
                    "Content-Type": "application/zip",
                },
                body=zip_bytes,
            )
            self.assertEqual(status, expected_status, f"Unexpected status for {filename}: {body}")
            self.assertEqual(body["error"], True)
            self.assertEqual(body["code"], expected_code, f"Unexpected code for {filename}: {body}")

        # Python-targeted missing entry -> 422 MISSING_ENTRY
        missing_entry_zip = build_custom_plugin_zip(
            plugin_id="audit-webhook",
            version="1.0.0",
            code="def handle(req): return {'status': 200}\n",
            routes=[{"method": "GET", "path": "/status"}],
            entry="missing.py",
            include_entry=False,
        )
        status, body = http_request(
            base_url,
            "POST",
            "/admin/plugins/upload",
            headers={"Authorization": f"Bearer {ADMIN_SECRET}", "Content-Type": "application/zip"},
            body=missing_entry_zip,
        )
        self.assertEqual(status, 422)
        self.assertEqual(body["code"], "MISSING_ENTRY")

        # Python-targeted checksum mismatch -> 422 CHECKSUM_MISMATCH
        bad_checksum_zip = build_custom_plugin_zip(
            plugin_id="audit-webhook",
            version="1.0.0",
            code="def handle(req): return {'status': 200}\n",
            routes=[{"method": "GET", "path": "/status"}],
            checksum_override="0" * 64,
        )
        status, body = http_request(
            base_url,
            "POST",
            "/admin/plugins/upload",
            headers={"Authorization": f"Bearer {ADMIN_SECRET}", "Content-Type": "application/zip"},
            body=bad_checksum_zip,
        )
        self.assertEqual(status, 422)
        self.assertEqual(body["code"], "CHECKSUM_MISMATCH")

        # Oversized (> 5 MiB) payload -> 413 ARCHIVE_TOO_LARGE
        oversized = b"A" * (PLUGIN_SECURITY_LIMITS["MAX_PLUGIN_ZIP_BYTES"] + 1024)
        status, body = http_request(
            base_url,
            "POST",
            "/admin/plugins/upload",
            headers={"Authorization": f"Bearer {ADMIN_SECRET}", "Content-Type": "application/zip"},
            body=oversized,
        )
        self.assertEqual(status, 413)
        self.assertEqual(body["code"], "ARCHIVE_TOO_LARGE")

        # Corrupt archive -> 400 INVALID_ARCHIVE
        status, body = http_request(
            base_url,
            "POST",
            "/admin/plugins/upload",
            headers={"Authorization": f"Bearer {ADMIN_SECRET}", "Content-Type": "application/zip"},
            body=b"not-a-zip-archive",
        )
        self.assertEqual(status, 400)
        self.assertEqual(body["code"], "INVALID_ARCHIVE")
        self.assertFalse(os.path.exists(os.path.join(data_dir, "plugins", "audit-webhook")))

    def test_full_plugin_lifecycle_with_valid_python_fixture(self) -> None:
        _, manager, base_url, data_dir = self.start_server()
        valid_zip = (FIXTURES_ZIPS_DIR / "valid-python-audit-webhook-1.0.0.zip").read_bytes()

        # 1. Upload valid ZIP
        status, body = http_request(
            base_url,
            "POST",
            "/admin/plugins/upload",
            headers={"Authorization": f"Bearer {ADMIN_SECRET}", "Content-Type": "application/zip"},
            body=valid_zip,
        )
        self.assertEqual(status, 201)
        self.assertEqual(body["plugin"]["id"], "audit-webhook")
        self.assertEqual(body["plugin"]["status"], "inactive")
        self.assertEqual(body["plugin"]["installedVersions"], ["1.0.0"])

        # 2. Duplicate upload -> 409
        status, body = http_request(
            base_url,
            "POST",
            "/admin/plugins/upload",
            headers={"Authorization": f"Bearer {ADMIN_SECRET}", "Content-Type": "application/zip"},
            body=valid_zip,
        )
        self.assertEqual(status, 409)
        self.assertEqual(body["code"], "DUPLICATE_PLUGIN_VERSION")

        # 3. Dispatch before activation -> 404 PLUGIN_INACTIVE
        status, body = http_request(base_url, "GET", "/p/audit-webhook/status")
        self.assertEqual(status, 404)
        self.assertEqual(body["code"], "PLUGIN_INACTIVE")

        # 4. Activate plugin
        status, body = http_request(
            base_url,
            "POST",
            "/admin/plugins/audit-webhook/activate",
            headers={"Authorization": f"Bearer {ADMIN_SECRET}", "Content-Type": "application/json"},
            body=json.dumps({"version": "1.0.0"}).encode("utf-8"),
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["plugin"]["status"], "active")
        self.assertEqual(body["plugin"]["version"], "1.0.0")
        self.assertEqual(manager.get_loaded_plugin_count(), 1)

        # 5. GET /p/audit-webhook/status
        status, body = http_request(
            base_url,
            "GET",
            "/p/audit-webhook/status",
            headers={"Authorization": f"Bearer {ADMIN_SECRET}"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(body, {"plugin": "audit-webhook", "ok": True})

        # 6. POST /p/audit-webhook/ingest
        status, body = http_request(
            base_url,
            "POST",
            "/p/audit-webhook/ingest",
            headers={"Content-Type": "application/json"},
            body=json.dumps({"event": "deploy.succeeded"}).encode("utf-8"),
        )
        self.assertEqual(status, 200)
        self.assertEqual(body, {"accepted": True, "event": "deploy.succeeded"})

        # 7. Undeclared route -> 404 ROUTE_NOT_FOUND
        status, body = http_request(base_url, "GET", "/p/audit-webhook/unknown")
        self.assertEqual(status, 404)
        self.assertEqual(body["code"], "ROUTE_NOT_FOUND")

        # 8. Deactivate plugin -> unloads module + unmounts
        status, body = http_request(
            base_url,
            "POST",
            "/admin/plugins/audit-webhook/deactivate",
            headers={"Authorization": f"Bearer {ADMIN_SECRET}"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["plugin"]["status"], "inactive")
        self.assertEqual(manager.get_loaded_plugin_count(), 0)

        # Idempotent deactivate
        status, _ = http_request(
            base_url,
            "POST",
            "/admin/plugins/audit-webhook/deactivate",
            headers={"Authorization": f"Bearer {ADMIN_SECRET}"},
        )
        self.assertEqual(status, 200)

        status, body = http_request(base_url, "GET", "/p/audit-webhook/status")
        self.assertEqual(status, 404)
        self.assertEqual(body["code"], "PLUGIN_INACTIVE")

        # 9. DELETE removes files and registry entry
        status, body = http_request(
            base_url,
            "DELETE",
            "/admin/plugins/audit-webhook",
            headers={"Authorization": f"Bearer {ADMIN_SECRET}"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["deleted"], True)
        self.assertFalse(os.path.exists(os.path.join(data_dir, "plugins", "audit-webhook")))

        status, body = http_request(base_url, "GET", "/p/audit-webhook/status")
        self.assertEqual(status, 404)
        self.assertEqual(body["code"], "PLUGIN_NOT_FOUND")

    def test_multipart_upload_header_env_isolation_upgrade_and_boot_hydration(self) -> None:
        shared_dir = tempfile.mkdtemp(prefix="servant-py-hydrate-")
        self.addCleanup(lambda: shutil.rmtree(shared_dir, ignore_errors=True))

        os.environ["WEBHOOK_SECRET"] = "whsec_py_test_123"
        self.addCleanup(lambda: os.environ.pop("WEBHOOK_SECRET", None))

        v1_zip = build_custom_plugin_zip(
            plugin_id="echo-probe",
            version="1.0.0",
            permissions=["env:read:WEBHOOK_SECRET"],
            routes=[{"method": "GET", "path": "/info"}],
            code="""
STATE = {"registered": False}

def register(ctx):
    STATE["registered"] = True

def handle(req, ctx):
    return {
        "status": 200,
        "body": {
            "ver": "1.0.0",
            "registered": STATE["registered"],
            "hasAuthHeader": "authorization" in req.get("headers", {}),
            "webhookSecret": ctx.env.get("WEBHOOK_SECRET"),
            "adminSecretInCtxEnv": ctx.env.get("ADMIN_TOKEN"),
        },
    }

def teardown():
    STATE["registered"] = False
""",
        )

        v2_zip = build_custom_plugin_zip(
            plugin_id="echo-probe",
            version="2.0.0",
            permissions=[],
            routes=[{"method": "GET", "path": "/info"}],
            code="""
class Plugin:
    def handle(self, req):
        return {"status": 200, "body": {"ver": "2.0.0", "via": "class"}}
""",
        )

        srv1, mgr1, url1, _ = self.start_server(data_dir=shared_dir)
        ct, multipart_body = encode_multipart_zip(v1_zip, "echo-probe-1.0.0.zip")

        status, _ = http_request(
            url1,
            "POST",
            "/admin/plugins/upload",
            headers={"Authorization": f"Bearer {ADMIN_SECRET}", "Content-Type": ct},
            body=multipart_body,
        )
        self.assertEqual(status, 201)

        status, _ = http_request(
            url1,
            "POST",
            "/admin/plugins/echo-probe/activate",
            headers={"Authorization": f"Bearer {ADMIN_SECRET}"},
        )
        self.assertEqual(status, 200)

        status, body = http_request(
            url1,
            "GET",
            "/p/echo-probe/info",
            headers={"Authorization": f"Bearer {ADMIN_SECRET}"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(
            body,
            {
                "ver": "1.0.0",
                "registered": True,
                "hasAuthHeader": False,
                "webhookSecret": "whsec_py_test_123",
                "adminSecretInCtxEnv": None,
            },
        )

        # Upgrade to v2.0.0
        status, _ = http_request(
            url1,
            "POST",
            "/admin/plugins/upload",
            headers={"Authorization": f"Bearer {ADMIN_SECRET}", "Content-Type": "application/zip"},
            body=v2_zip,
        )
        self.assertEqual(status, 201)

        status, _ = http_request(
            url1,
            "POST",
            "/admin/plugins/echo-probe/activate",
            headers={"Authorization": f"Bearer {ADMIN_SECRET}", "Content-Type": "application/json"},
            body=json.dumps({"version": "2.0.0"}).encode("utf-8"),
        )
        self.assertEqual(status, 200)
        self.assertEqual(mgr1.get_loaded_plugin_count(), 1)

        status, body = http_request(url1, "GET", "/p/echo-probe/info")
        self.assertEqual(status, 200)
        self.assertEqual(body, {"ver": "2.0.0", "via": "class"})

        # Shut down server 1 and start server 2 against same shared_dir -> boot hydration
        srv1.shutdown()
        srv1.server_close()
        mgr1.shutdown()

        _, mgr2, url2, _ = self.start_server(data_dir=shared_dir)
        self.assertEqual(mgr2.get_loaded_plugin_count(), 1)
        status, body = http_request(url2, "GET", "/p/echo-probe/info")
        self.assertEqual(status, 200)
        self.assertEqual(body, {"ver": "2.0.0", "via": "class"})

    def test_multi_process_registry_mtime_sync(self) -> None:
        shared_dir = tempfile.mkdtemp(prefix="servant-py-multiproc-")
        self.addCleanup(lambda: shutil.rmtree(shared_dir, ignore_errors=True))

        mgr1 = PluginManager(data_dir=shared_dir, get_admin_token=lambda: ADMIN_SECRET)
        mgr1.init()
        self.addCleanup(mgr1.shutdown)

        plugin_zip = build_custom_plugin_zip(
            plugin_id="multi-proc-probe",
            version="1.0.0",
            routes=[{"method": "GET", "path": "/ping"}],
            code='def handle(req):\n    return {"status": 200, "body": {"pong": True}}\n',
        )
        mgr1.upload_plugin("application/zip", plugin_zip)
        mgr1.activate_plugin("multi-proc-probe", "1.0.0")

        # Separate OS process (simulating Uvicorn Worker 2) reads registry via mtime/ino sync and deactivates
        ctx = multiprocessing.get_context("spawn")
        queue: multiprocessing.Queue = ctx.Queue()
        proc = ctx.Process(target=_worker_process_sync_target, args=(shared_dir, queue))
        proc.start()
        proc.join(timeout=10)
        self.assertEqual(proc.exitcode, 0)

        worker2_result = queue.get(timeout=5)
        self.assertEqual(worker2_result["listed_count"], 1)
        self.assertEqual(worker2_result["dispatch_status"], 200)
        self.assertEqual(worker2_result["dispatch_body"], {"pong": True})
        self.assertEqual(worker2_result["deact_status"], "inactive")

        # Worker 1 detects Worker 2's deactivation via registry.json mtime/ino change
        listed_after = mgr1.list_plugins()
        self.assertEqual(listed_after["revision"], worker2_result["deact_revision"])
        self.assertEqual(listed_after["plugins"][0]["status"], "inactive")
        self.assertEqual(mgr1.get_loaded_plugin_count(), 0)


if __name__ == "__main__":
    unittest.main()
