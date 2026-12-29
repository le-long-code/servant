from __future__ import annotations

import hashlib
import http.client
import io
import json
from pathlib import Path
import shutil
import tempfile
import threading
import unittest
import zipfile

from server import create_python_app
from mcp_server import MCP_PROTOCOL_REVISION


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


class PythonMcpServerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = tempfile.mkdtemp(prefix="servant-py-mcp-")
        self.mcp_token = ""
        self.allowed_origins = "https://studio.example"
        self.admin_token = "admin-py-secret"
        self.httpd, self.pm = create_python_app(
            host="127.0.0.1",
            port=0,
            data_dir=Path(self.tmp_dir),
            get_admin_token=lambda: self.admin_token,
            get_mcp_token=lambda: self.mcp_token,
            get_allowed_origins=lambda: self.allowed_origins,
        )
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.pm.shutdown()
        self.httpd.server_close()
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def _req(self, method: str, path: str, body: bytes | None = None, headers: dict[str, str] | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            raw = resp.read()
            return resp.status, dict(resp.getheaders()), raw
        finally:
            conn.close()

    def test_mcp_auth_origin_core_and_plugin_tools(self) -> None:
        # 503 when MCP_TOKEN unset
        status, _, raw = self._req(
            "POST",
            "/mcp",
            json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"}).encode("utf-8"),
            {"Content-Type": "application/json"},
        )
        self.assertEqual(status, 503)
        self.assertEqual(json.loads(raw)["error"]["data"]["code"], "MCP_TOKEN_UNCONFIGURED")

        # 405 on GET /mcp
        status, hdrs, _ = self._req("GET", "/mcp")
        self.assertEqual(status, 405)
        self.assertEqual(hdrs.get("Allow"), "POST")

        self.mcp_token = "py-mcp-token"

        # 401 when ADMIN_TOKEN reused
        status, _, _ = self._req(
            "POST",
            "/mcp",
            json.dumps({"jsonrpc": "2.0", "id": 2, "method": "ping"}).encode("utf-8"),
            {"Content-Type": "application/json", "Authorization": f"Bearer {self.admin_token}"},
        )
        self.assertEqual(status, 401)

        # 403 on bad Origin
        status, _, _ = self._req(
            "POST",
            "/mcp",
            json.dumps({"jsonrpc": "2.0", "id": 3, "method": "ping"}).encode("utf-8"),
            {
                "Content-Type": "application/json",
                "Authorization": f"Bearer {self.mcp_token}",
                "Origin": "https://evil.example",
            },
        )
        self.assertEqual(status, 403)

        # 200 initialize
        status, hdrs, raw = self._req(
            "POST",
            "/mcp",
            json.dumps({"jsonrpc": "2.0", "id": "init", "method": "initialize"}).encode("utf-8"),
            {
                "Content-Type": "application/json",
                "Authorization": f"Bearer {self.mcp_token}",
                "Origin": "https://studio.example",
                "Mcp-Method": "initialize",
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(hdrs.get("MCP-Protocol-Version"), MCP_PROTOCOL_REVISION)
        self.assertEqual(json.loads(raw)["result"]["protocolVersion"], MCP_PROTOCOL_REVISION)

        # 202 notification
        status, _, _ = self._req(
            "POST",
            "/mcp",
            json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}).encode("utf-8"),
            {"Content-Type": "application/json", "Authorization": f"Bearer {self.mcp_token}"},
        )
        self.assertEqual(status, 202)

        # 400 batch rejected
        status, _, _ = self._req(
            "POST",
            "/mcp",
            json.dumps([{"jsonrpc": "2.0", "id": 1, "method": "ping"}]).encode("utf-8"),
            {"Content-Type": "application/json", "Authorization": f"Bearer {self.mcp_token}"},
        )
        self.assertEqual(status, 400)

        # -32601 admin mutation rejected
        status, _, raw = self._req(
            "POST",
            "/mcp",
            json.dumps({"jsonrpc": "2.0", "id": "adm", "method": "admin/plugins/upload"}).encode("utf-8"),
            {"Content-Type": "application/json", "Authorization": f"Bearer {self.mcp_token}"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw)["error"]["code"], -32601)

        # Upload & activate plugin -> auto-exposed tool + stripped headers + richer metadata
        zip_bytes = build_plugin_zip(
            "py-echo",
            "1.0.0",
            [
                {
                    "method": "POST",
                    "path": "/echo",
                    "description": "Echo payload back to caller",
                    "readOnly": False,
                    "inputSchema": {"type": "object", "properties": {"v": {"type": "integer"}}},
                    "outputSchema": {"type": "object"},
                }
            ],
            "def handle(req):\n"
            "    hdrs = req.get('headers') or {}\n"
            "    return {'status': 200, 'body': {'echo': req.get('body'), 'hasAuth': 'authorization' in hdrs, 'hasCookie': 'cookie' in hdrs}}\n",
        )
        self.pm.upload_plugin("application/zip", zip_bytes)
        self.pm.activate_plugin("py-echo", "1.0.0")

        status, _, raw = self._req(
            "POST",
            "/mcp",
            json.dumps({"jsonrpc": "2.0", "id": "list", "method": "tools/list"}).encode("utf-8"),
            {"Content-Type": "application/json", "Authorization": f"Bearer {self.mcp_token}"},
        )
        tools = json.loads(raw)["result"]["tools"]
        tool_names = [t["name"] for t in tools]
        for core_tool in (
            "servant_whoami",
            "servant_server_info",
            "servant_health_check",
            "servant_list_plugins",
            "servant_invoke_plugin",
            "servant_plugin_validate",
            "servant_tail_logs",
        ):
            self.assertIn(core_tool, tool_names)
        for t in tools:
            self.assertIn("annotations", t)
            self.assertIsInstance(t["annotations"].get("readOnlyHint"), bool)
        echo_tool = next(t for t in tools if t["name"] == "plugin_py_echo_echo")
        self.assertIn("Echo payload back to caller", echo_tool["description"])
        self.assertEqual(echo_tool.get("outputSchema"), {"type": "object"})
        self.assertFalse(echo_tool["annotations"]["readOnlyHint"])

        # dry_run on auto-exposed plugin tool does not crash and returns preview
        status, _, raw = self._req(
            "POST",
            "/mcp",
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": "dry",
                    "method": "tools/call",
                    "params": {"name": "plugin_py_echo_echo", "arguments": {"body": {"v": 99}, "dry_run": True}},
                }
            ).encode("utf-8"),
            {"Content-Type": "application/json", "Authorization": f"Bearer {self.mcp_token}"},
        )
        dry_res = json.loads(raw)["result"]
        self.assertFalse(dry_res["isError"])
        self.assertTrue(dry_res["structuredContent"]["dryRun"])
        self.assertEqual(dry_res["structuredContent"]["wouldInvoke"]["pluginId"], "py-echo")

        # servant_plugin_validate (valid + invalid candidate)
        status, _, raw = self._req(
            "POST",
            "/mcp",
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": "val",
                    "method": "tools/call",
                    "params": {
                        "name": "servant_plugin_validate",
                        "arguments": {
                            "manifest": {
                                "id": "bad id!",
                                "name": "",
                                "version": "nope",
                                "runtime": "node-26",
                                "entry": "../escape.py",
                                "checksumSha256": "abc",
                                "routes": [],
                            }
                        },
                    },
                }
            ).encode("utf-8"),
            {"Content-Type": "application/json", "Authorization": f"Bearer {self.mcp_token}"},
        )
        val_res = json.loads(raw)["result"]
        self.assertFalse(val_res["isError"])
        self.assertFalse(val_res["structuredContent"]["valid"])
        self.assertGreater(len(val_res["structuredContent"]["errors"]), 0)

        # resources/list and servant://server/metrics
        status, _, raw = self._req(
            "POST",
            "/mcp",
            json.dumps({"jsonrpc": "2.0", "id": "rlist", "method": "resources/list"}).encode("utf-8"),
            {"Content-Type": "application/json", "Authorization": f"Bearer {self.mcp_token}"},
        )
        uris = [r["uri"] for r in json.loads(raw)["result"]["resources"]]
        self.assertEqual(
            uris,
            ["servant://server/info", "servant://plugins/registry", "servant://server/metrics"],
        )

        status, _, raw = self._req(
            "POST",
            "/mcp",
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": "mread",
                    "method": "resources/read",
                    "params": {"uri": "servant://server/metrics"},
                }
            ).encode("utf-8"),
            {"Content-Type": "application/json", "Authorization": f"Bearer {self.mcp_token}"},
        )
        metrics = json.loads(json.loads(raw)["result"]["contents"][0]["text"])
        self.assertEqual(metrics["mcpVersion"], "2.5.0")
        self.assertIn("rssBytes", metrics)
        self.assertGreaterEqual(metrics["totalMcpRequests"], 1)

        # Normal invocation strips auth & cookie headers
        status, _, raw = self._req(
            "POST",
            "/mcp",
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": "call",
                    "method": "tools/call",
                    "params": {"name": "plugin_py_echo_echo", "arguments": {"body": {"v": 1}}},
                }
            ).encode("utf-8"),
            {
                "Content-Type": "application/json",
                "Authorization": f"Bearer {self.mcp_token}",
                "Cookie": "sid=secret",
                "Mcp-Name": "plugin_py_echo_echo",
            },
        )
        res = json.loads(raw)["result"]
        self.assertFalse(res["isError"])
        self.assertEqual(res["structuredContent"]["body"], {"echo": {"v": 1}, "hasAuth": False, "hasCookie": False})

        # servant_tail_logs returns sanitized entries without secrets
        status, _, raw = self._req(
            "POST",
            "/mcp",
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": "logs",
                    "method": "tools/call",
                    "params": {"name": "servant_tail_logs", "arguments": {"limit": 10}},
                }
            ).encode("utf-8"),
            {"Content-Type": "application/json", "Authorization": f"Bearer {self.mcp_token}"},
        )
        logs_res = json.loads(raw)["result"]["structuredContent"]
        self.assertGreater(len(logs_res["entries"]), 0)
        self.assertNotIn(self.mcp_token, raw.decode("utf-8"))
        self.assertNotIn("sid=secret", raw.decode("utf-8"))

        self.pm.deactivate_plugin("py-echo")
        status, _, raw = self._req(
            "POST",
            "/mcp",
            json.dumps({"jsonrpc": "2.0", "id": "list2", "method": "tools/list"}).encode("utf-8"),
            {"Content-Type": "application/json", "Authorization": f"Bearer {self.mcp_token}"},
        )
        tool_names_after = [t["name"] for t in json.loads(raw)["result"]["tools"]]
        self.assertNotIn("plugin_py_echo_echo", tool_names_after)

    def test_rotation_and_readonly_tokens(self) -> None:
        from mcp_server import McpServer

        prev = "py-prev-token"
        ro = "py-ro-token"
        srv = McpServer(
            self.pm,
            runtime="python-3.15",
            tier="stdlib",
            get_mcp_token=lambda: "py-cur-token",
            get_mcp_token_previous=lambda: prev,
            get_mcp_readonly_token=lambda: ro,
            get_allowed_origins=lambda: "",
        )

        # Previous rotation token works as operator
        status, _, body = srv.handle_request(
            method="POST",
            headers={"authorization": f"Bearer {prev}"},
            raw_body=json.dumps(
                {"jsonrpc": "2.0", "id": "w1", "method": "tools/call", "params": {"name": "servant_whoami", "arguments": {}}}
            ).encode("utf-8"),
        )
        self.assertEqual(status, 200)
        who = body["result"]["structuredContent"]
        self.assertEqual(who["role"], "operator")
        self.assertEqual(who["rotationSlot"], "previous")
        self.assertFalse(who["readOnly"])

        # Read-only token can call servant_whoami and gets readOnly=True
        status, _, body = srv.handle_request(
            method="POST",
            headers={"authorization": f"Bearer {ro}"},
            raw_body=json.dumps(
                {"jsonrpc": "2.0", "id": "w2", "method": "tools/call", "params": {"name": "servant_whoami", "arguments": {}}}
            ).encode("utf-8"),
        )
        self.assertEqual(status, 200)
        who_ro = body["result"]["structuredContent"]
        self.assertEqual(who_ro["role"], "readonly")
        self.assertEqual(who_ro["rotationSlot"], "readonly")
        self.assertTrue(who_ro["readOnly"])

        # Read-only token blocked on mutating servant_invoke_plugin
        status, _, body = srv.handle_request(
            method="POST",
            headers={"authorization": f"Bearer {ro}"},
            raw_body=json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": "m1",
                    "method": "tools/call",
                    "params": {
                        "name": "servant_invoke_plugin",
                        "arguments": {"pluginId": "py-echo", "method": "POST", "path": "/echo"},
                    },
                }
            ).encode("utf-8"),
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["error"]["code"], -32004)
        self.assertEqual(body["error"]["data"]["code"], "READ_ONLY_TOKEN")

        # Read-only token can dry_run GET via servant_invoke_plugin
        status, _, body = srv.handle_request(
            method="POST",
            headers={"authorization": f"Bearer {ro}"},
            raw_body=json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": "m2",
                    "method": "tools/call",
                    "params": {
                        "name": "servant_invoke_plugin",
                        "arguments": {"pluginId": "py-echo", "method": "GET", "path": "/ping", "dry_run": True},
                    },
                }
            ).encode("utf-8"),
        )
        self.assertEqual(status, 200)
        self.assertTrue(body["result"]["structuredContent"]["dryRun"])


if __name__ == "__main__":
    unittest.main()
