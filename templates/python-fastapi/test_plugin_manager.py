from __future__ import annotations

import asyncio
import hashlib
import io
import json
import multiprocessing
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))

from plugin_manager import HOST_RUNTIME, PLUGIN_SECURITY_LIMITS, PluginHttpError, PluginManager

try:
    from fastapi.testclient import TestClient
    from server import create_fastapi_app

    HAS_FASTAPI = True
except Exception:
    HAS_FASTAPI = False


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


def _uvicorn_worker_two_sim(data_dir: str, queue: multiprocessing.Queue) -> None:
    mgr2 = PluginManager(data_dir=data_dir, get_admin_token=lambda: ADMIN_SECRET)
    mgr2.init()
    try:
        # Sees plugin uploaded & activated by Worker 1 via registry.json mtime/ino sync
        res_v1 = asyncio.run(
            mgr2.dispatch_async(
                "worker-sync-plugin",
                {"method": "GET", "path": "/ver", "query": {}, "headers": {}, "body": None},
            )
        )
        # Worker 2 uploads & activates v2.0.0
        v2_zip = build_custom_plugin_zip(
            plugin_id="worker-sync-plugin",
            version="2.0.0",
            routes=[{"method": "GET", "path": "/ver"}],
            code='async def handle(req):\n    return {"status": 200, "body": {"version": "2.0.0"}}\n',
        )
        mgr2.upload_plugin("application/zip", v2_zip)
        act_v2 = mgr2.activate_plugin("worker-sync-plugin", "2.0.0")
        queue.put(
            {
                "v1_body": res_v1["body"],
                "v2_revision": act_v2["revision"],
            }
        )
    finally:
        mgr2.shutdown()


class FastAPIPluginManagerTests(unittest.TestCase):
    def make_manager(self, data_dir: str | None = None, admin_token: str = ADMIN_SECRET) -> tuple[PluginManager, str]:
        owned = data_dir is None
        resolved = data_dir or tempfile.mkdtemp(prefix="servant-fastapi-test-")
        mgr = PluginManager(data_dir=resolved, get_admin_token=lambda: admin_token)
        mgr.init()

        def _cleanup() -> None:
            mgr.shutdown()
            if owned:
                shutil.rmtree(resolved, ignore_errors=True)

        self.addCleanup(_cleanup)
        return mgr, resolved

    def test_uvicorn_two_worker_mtime_sync_across_os_processes(self) -> None:
        shared_dir = tempfile.mkdtemp(prefix="servant-uvicorn-sync-")
        self.addCleanup(lambda: shutil.rmtree(shared_dir, ignore_errors=True))

        mgr1, _ = self.make_manager(data_dir=shared_dir)
        v1_zip = build_custom_plugin_zip(
            plugin_id="worker-sync-plugin",
            version="1.0.0",
            routes=[{"method": "GET", "path": "/ver"}],
            code='async def handle(req):\n    return {"status": 200, "body": {"version": "1.0.0"}}\n',
        )
        mgr1.upload_plugin("application/zip", v1_zip)
        mgr1.activate_plugin("worker-sync-plugin", "1.0.0")

        # Worker 2 (separate OS process) picks up v1 via registry.json mtime/ino, then upgrades to v2
        ctx = multiprocessing.get_context("spawn")
        queue: multiprocessing.Queue = ctx.Queue()
        proc = ctx.Process(target=_uvicorn_worker_two_sim, args=(shared_dir, queue))
        proc.start()
        proc.join(timeout=10)
        self.assertEqual(proc.exitcode, 0)

        w2 = queue.get(timeout=5)
        self.assertEqual(w2["v1_body"], {"version": "1.0.0"})

        # Worker 1 automatically observes v2.0.0 on next async dispatch via registry.json mtime/ino sync
        res_v2 = asyncio.run(
            mgr1.dispatch_async(
                "worker-sync-plugin",
                {"method": "GET", "path": "/ver", "query": {}, "headers": {}, "body": None},
            )
        )
        self.assertEqual(res_v2["status"], 200)
        self.assertEqual(res_v2["body"], {"version": "2.0.0"})
        self.assertEqual(mgr1.list_plugins()["revision"], w2["v2_revision"])

        # Uninstall in Worker 1 removes directory & registry entry
        mgr1.uninstall_plugin("worker-sync-plugin")
        self.assertEqual(mgr1.get_loaded_plugin_count(), 0)
        with self.assertRaises(PluginHttpError) as ctx_err:
            asyncio.run(
                mgr1.dispatch_async(
                    "worker-sync-plugin",
                    {"method": "GET", "path": "/ver", "query": {}, "headers": {}, "body": None},
                )
            )
        self.assertEqual(ctx_err.exception.code, "PLUGIN_NOT_FOUND")

    def test_async_dispatch_and_fixture_security_validation(self) -> None:
        mgr, _ = self.make_manager()
        valid_zip = (FIXTURES_ZIPS_DIR / "valid-python-audit-webhook-1.0.0.zip").read_bytes()
        mgr.upload_plugin("application/zip", valid_zip)
        mgr.activate_plugin("audit-webhook", "1.0.0")

        res = asyncio.run(
            mgr.dispatch_async(
                "audit-webhook",
                {
                    "method": "POST",
                    "path": "/ingest",
                    "query": {},
                    "headers": {"authorization": "Bearer secret"},
                    "body": {"event": "fastapi.ok"},
                },
            )
        )
        self.assertEqual(res["status"], 200)
        self.assertEqual(res["body"], {"accepted": True, "event": "fastapi.ok"})

        for fixture_name, expected_code in [
            ("malicious-zip-slip-dotdot.zip", "ZIP_SLIP_DETECTED"),
            ("malicious-zip-symlink.zip", "SYMLINK_REJECTED"),
            ("malicious-zip-bomb-uncompressed.zip", "ZIP_BOMB_DETECTED"),
            ("malicious-zip-bomb-entries.zip", "ARCHIVE_TOO_LARGE"),
            ("invalid-runtime-mismatch.zip", "RUNTIME_MISMATCH"),
        ]:
            with self.assertRaises(PluginHttpError) as err_ctx:
                mgr.upload_plugin("application/zip", (FIXTURES_ZIPS_DIR / fixture_name).read_bytes())
            self.assertEqual(err_ctx.exception.code, expected_code)


@unittest.skipUnless(HAS_FASTAPI, "fastapi/httpx not installed in local environment")
class FastAPIServerEndpointTests(unittest.TestCase):
    def test_fastapi_http_contract_lifecycle(self) -> None:
        data_dir = tempfile.mkdtemp(prefix="servant-fastapi-http-")
        self.addCleanup(lambda: shutil.rmtree(data_dir, ignore_errors=True))

        app = create_fastapi_app(data_dir=data_dir, get_admin_token=lambda: ADMIN_SECRET)
        with TestClient(app) as client:
            health = client.get("/health")
            self.assertEqual(health.status_code, 200)
            self.assertEqual(health.json(), {"status": "healthy", "runtime": "python-3.15-fastapi"})

            unauth = client.get("/admin/plugins")
            self.assertEqual(unauth.status_code, 401)
            self.assertEqual(unauth.json()["code"], "UNAUTHORIZED")

            valid_zip = (FIXTURES_ZIPS_DIR / "valid-python-audit-webhook-1.0.0.zip").read_bytes()
            up = client.post(
                "/admin/plugins/upload",
                headers={"Authorization": f"Bearer {ADMIN_SECRET}"},
                files={"file": ("audit-webhook.zip", valid_zip, "application/zip")},
            )
            self.assertEqual(up.status_code, 201)
            self.assertEqual(up.json()["plugin"]["status"], "inactive")

            act = client.post(
                "/admin/plugins/audit-webhook/activate",
                headers={"Authorization": f"Bearer {ADMIN_SECRET}"},
                json={"version": "1.0.0"},
            )
            self.assertEqual(act.status_code, 200)
            self.assertEqual(act.json()["plugin"]["status"], "active")

            status_res = client.get("/p/audit-webhook/status")
            self.assertEqual(status_res.status_code, 200)
            self.assertEqual(status_res.json(), {"plugin": "audit-webhook", "ok": True})

            deact = client.post(
                "/admin/plugins/audit-webhook/deactivate",
                headers={"Authorization": f"Bearer {ADMIN_SECRET}"},
            )
            self.assertEqual(deact.status_code, 200)
            self.assertEqual(client.get("/p/audit-webhook/status").status_code, 404)

            delete_res = client.delete(
                "/admin/plugins/audit-webhook",
                headers={"Authorization": f"Bearer {ADMIN_SECRET}"},
            )
            self.assertEqual(delete_res.status_code, 200)
            self.assertEqual(client.get("/p/audit-webhook/status").json()["code"], "PLUGIN_NOT_FOUND")


if __name__ == "__main__":
    unittest.main()
