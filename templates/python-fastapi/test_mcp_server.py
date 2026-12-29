from __future__ import annotations

import asyncio
import hashlib
import io
import json
from pathlib import Path
import shutil
import tempfile
import unittest
import zipfile

from plugin_manager import PluginManager
from mcp_server import MAX_MCP_BODY_BYTES, MCP_PROTOCOL_REVISION, McpServer


def build_plugin_zip(plugin_id: str, version: str, routes: list[dict[str, str]], code: str) -> bytes:
    code_bytes = code.encode("utf-8")
    manifest = {
        "id": plugin_id,
        "name": f"Plugin {plugin_id}",
        "version": version,
        "runtime": "python-3.15",
        "entry": "plugin.py",
        "routes": routes,
        "permissions": [],
        "checksumSha256": hashlib.sha256(code_bytes).hexdigest(),
    }
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("manifest.json", json.dumps(manifest))
        zf.writestr("plugin.py", code_bytes)
    return buf.getvalue()


class FastApiMcpServerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = tempfile.mkdtemp(prefix="servant-pyfa-mcp-")
        self.mcp_token = ""
        self.pm = PluginManager(data_dir=Path(self.tmp_dir), get_admin_token=lambda: "admin-secret")
        self.pm.init()
        self.mcp = McpServer(
            self.pm,
            runtime="python-3.15-fastapi",
            tier="production",
            get_mcp_token=lambda: self.mcp_token,
            get_allowed_origins=lambda: "https://studio.example",
        )

    def tearDown(self) -> None:
        self.pm.shutdown()
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def test_mcp_async_handler_parity(self) -> None:
        status, _, body = asyncio.run(
            self.mcp.handle_request_async(
                method="POST",
                headers={},
                raw_body=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"}).encode("utf-8"),
            )
        )
        self.assertEqual(status, 503)
        self.assertEqual(body["error"]["data"]["code"], "MCP_TOKEN_UNCONFIGURED")

        self.mcp_token = "fastapi-mcp-token"

        status, _, _ = asyncio.run(
            self.mcp.handle_request_async(
                method="POST",
                headers={"authorization": f"Bearer {self.mcp_token}"},
                raw_body=b"A" * (MAX_MCP_BODY_BYTES + 1),
            )
        )
        self.assertEqual(status, 413)

        status, hdrs, body = asyncio.run(
            self.mcp.handle_request_async(
                method="POST",
                headers={"authorization": f"Bearer {self.mcp_token}", "origin": "https://studio.example"},
                raw_body=json.dumps({"jsonrpc": "2.0", "id": "i1", "method": "initialize"}).encode("utf-8"),
            )
        )
        self.assertEqual(status, 200)
        self.assertEqual(hdrs["MCP-Protocol-Version"], MCP_PROTOCOL_REVISION)
        self.assertEqual(body["result"]["serverInfo"]["name"], "servant-python-3.15-fastapi")

        zip_bytes = build_plugin_zip(
            "fa-echo",
            "1.0.0",
            [{"method": "GET", "path": "/items/:id"}],
            "def handle(req):\n"
            "    hdrs = req.get('headers') or {}\n"
            "    return {'status': 200, 'body': {'path': req.get('path'), 'hasAdmin': 'x-admin-token' in hdrs}}\n",
        )
        self.pm.upload_plugin("application/zip", zip_bytes)
        self.pm.activate_plugin("fa-echo", "1.0.0")

        status, _, body = asyncio.run(
            self.mcp.handle_request_async(
                method="POST",
                headers={"authorization": f"Bearer {self.mcp_token}", "x-admin-token": "secret"},
                raw_body=json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": "c1",
                        "method": "tools/call",
                        "params": {"name": "plugin_fa_echo_items_id", "arguments": {"pathParams": {"id": "7"}}},
                    }
                ).encode("utf-8"),
            )
        )
        self.assertEqual(status, 200)
        self.assertFalse(body["result"]["isError"])
        self.assertEqual(body["result"]["structuredContent"]["body"], {"path": "/items/7", "hasAdmin": False})

        # Verify V2.5 initialize version and 7 core tools + annotations
        status, _, body = asyncio.run(
            self.mcp.handle_request_async(
                method="POST",
                headers={"authorization": f"Bearer {self.mcp_token}"},
                raw_body=json.dumps({"jsonrpc": "2.0", "id": "tl", "method": "tools/list"}).encode("utf-8"),
            )
        )
        self.assertEqual(status, 200)
        tool_names = [t["name"] for t in body["result"]["tools"]]
        for expected in (
            "servant_whoami",
            "servant_server_info",
            "servant_health_check",
            "servant_list_plugins",
            "servant_invoke_plugin",
            "servant_plugin_validate",
            "servant_tail_logs",
            "plugin_fa_echo_items_id",
        ):
            self.assertIn(expected, tool_names)

        # Verify servant://server/metrics resource
        status, _, body = asyncio.run(
            self.mcp.handle_request_async(
                method="POST",
                headers={"authorization": f"Bearer {self.mcp_token}"},
                raw_body=json.dumps(
                    {"jsonrpc": "2.0", "id": "mr", "method": "resources/read", "params": {"uri": "servant://server/metrics"}}
                ).encode("utf-8"),
            )
        )
        self.assertEqual(status, 200)
        metrics = json.loads(body["result"]["contents"][0]["text"])
        self.assertEqual(metrics["mcpVersion"], "2.5.0")
        self.assertEqual(metrics["runtime"], "python-3.15-fastapi")


if __name__ == "__main__":
    unittest.main()
