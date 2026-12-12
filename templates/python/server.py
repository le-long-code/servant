from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from datetime import datetime, timezone
import json, os

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = (
            {"status": "healthy", "runtime": "python-3.15"}
            if self.path == "/health"
            else {"service": "servant", "runtime": "python-3.15", "status": "ok", "timestamp": datetime.now(timezone.utc).isoformat()}
        )
        raw = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, *args):
        pass

ThreadingHTTPServer(("0.0.0.0", int(os.environ.get("PORT", "3000"))), Handler).serve_forever()
