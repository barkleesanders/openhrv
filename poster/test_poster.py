"""Sabotage tests: the posters must work with no checkout and fail loudly."""
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
FAKE_WRANGLER = """#!/bin/sh
case "$*" in
  *import_token*) echo '[{"results":[{"value_json":"sekrit-token"}]}]' ;;
  *) echo '[{"results":[]}]' ;;
esac
"""


class Handler(BaseHTTPRequestHandler):
    status = 200

    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(self.status)
        self.end_headers()
        self.wfile.write(b'{"ok": true, "inserted": 0}')

    def log_message(self, *a):
        pass


class PosterSabotage(unittest.TestCase):
    def setUp(self):
        Handler.status = 200
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.wrangler = self.root / "wrangler"
        self.wrangler.write_text(FAKE_WRANGLER)
        self.wrangler.chmod(0o755)
        self.payload = self.root / "payload.json"
        self.payload.write_text(json.dumps({"data": {"metrics": []}}))
        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def run_poster(self, **env):
        # HOME is empty: no checkout, no state directory, nothing to reuse.
        full = {"HOME": str(self.root / "empty-home"), "PATH": os.defpath,
                "OPENHRV_WRANGLER": str(self.wrangler),
                "OPENHRV_URL": f"http://127.0.0.1:{self.server.server_port}", **env}
        return subprocess.run([sys.executable, str(HERE / "post_payload.py"), str(self.payload)],
                              env=full, capture_output=True, text=True, timeout=60)

    def test_recovers_with_nothing_on_disk(self):
        state = self.root / "empty-home/.local/state/openhrv-sync"
        r = self.run_poster()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertTrue(json.loads(r.stdout)["ok"])
        self.assertTrue(state.is_dir())
        state.rmdir()  # delete it again: the next run recreates it
        self.assertEqual(self.run_poster().returncode, 0)

    def assert_loud(self, r, needle):
        self.assertEqual(r.returncode, 1)
        self.assertIn(needle, json.loads(r.stdout)["error"])
        self.assertIn("FAILED", r.stderr)
        self.assertNotIn("sekrit-token", r.stdout + r.stderr)

    def test_missing_wrangler_is_loud(self):
        self.assert_loud(self.run_poster(OPENHRV_WRANGLER="/nonexistent"), "wrangler not found")

    def test_failing_wrangler_never_echoes_stdout(self):
        self.wrangler.write_text("#!/bin/sh\necho sekrit-token\necho boom >&2\nexit 1\n")
        self.assert_loud(self.run_poster(), "boom")

    def test_rejected_post_is_loud(self):
        Handler.status = 401
        self.assert_loud(self.run_poster(), "HTTP 401")

    def test_sleep_times_match_across_formats(self):
        sys.path.insert(0, str(HERE))
        from post_payload import instant
        self.assertEqual(instant("2026-01-02 23:10:00 -0800"), instant("2026-01-02T23:10:00-08:00"))
        self.assertEqual(instant("2026-01-03T07:10:00Z"), instant("2026-01-02T23:10:00-08:00"))
        self.assertIsNone(instant("not a time"))


if __name__ == "__main__":
    unittest.main()
