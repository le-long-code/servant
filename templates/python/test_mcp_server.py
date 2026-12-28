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

        # Upload & activate plugin -> auto-exposed tool + stripped headers
        zip_bytes = build_plugin_zip(
            "py-echo",
            "1.0.0",
            [{"method": "POST", "path": "/echo"}],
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
        tool_names = [t["name"] for t in json.loads(raw)["result"]["tools"]]
        self.assertIn("plugin_py_echo_echo", tool_names)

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

        self.pm.deactivate_plugin("py-echo")
        status, _, raw = self._req(
            "POST",
            "/mcp",
            json.dumps({"jsonrpc": "2.0", "id": "list2", "method": "tools/list"}).encode("utf-8"),
            {"Content-Type": "application/json", "Authorization": f"Bearer {self.mcp_token}"},
        )
        tool_names_after = [t["name"] for t in json.loads(raw)["result"]["tools"]]
        self.assertNotIn("plugin_py_echo_echo", tool_names_after)


if __name__ == "__main__":
    unittest.main()
