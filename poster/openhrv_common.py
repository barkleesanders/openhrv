"""Shared plumbing for the OpenHRV posters (stdlib only).

The posters need no repository checkout. `wrangler d1 execute <name> --remote`
resolves the database by name through the Cloudflare API, so the only working
directory required is a scratch state directory that is created on demand.

Settings, highest priority first: environment variable, `config.json` beside
this file (untracked), built-in default.

  OPENHRV_URL        / url         Worker base URL
  OPENHRV_D1_NAME    / d1_name     D1 database name
  OPENHRV_WRANGLER   / wrangler    wrangler executable
  OPENHRV_STATE_DIR  / state_dir   scratch cwd + failure log
  OPENHRV_GOG_ACCOUNT / gog_account  calendar account (calendar poster only)
"""
import json
import os
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULTS = {
    "url": "https://openhrv.barkleesanders.workers.dev",
    "d1_name": "openhrv",
    "state_dir": "~/.local/state/openhrv-sync",
}
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) Version/17.6 Safari/605.1.15"
)


class PosterError(RuntimeError):
    """An unrecoverable failure; the message must be safe to print."""


def setting(name):
    env = os.environ.get("OPENHRV_" + name.upper())
    if env:
        return env
    cfg = HERE / "config.json"
    if cfg.exists():
        try:
            value = json.loads(cfg.read_text()).get(name)
        except (ValueError, AttributeError):
            raise PosterError(f"unreadable config file: {cfg}")
        if value:
            return value
    return DEFAULTS.get(name)


def state_dir():
    path = Path(setting("state_dir")).expanduser()
    path.mkdir(parents=True, exist_ok=True)
    return path


def find_wrangler():
    configured = setting("wrangler")
    candidates = [configured] if configured else [
        shutil.which("wrangler"), "/opt/homebrew/bin/wrangler", "/usr/local/bin/wrangler"]
    for c in candidates:
        if c and os.path.isfile(c) and os.access(c, os.X_OK):
            return c
    raise PosterError("wrangler not found (set OPENHRV_WRANGLER)")


def d1(sql):
    wrangler = find_wrangler()
    env = dict(os.environ)
    # Non-interactive ssh can have a bare PATH; wrangler needs `node` beside it.
    env["PATH"] = os.pathsep.join([os.path.dirname(wrangler), env.get("PATH", os.defpath)])
    r = subprocess.run(
        [wrangler, "d1", "execute", setting("d1_name"), "--remote", "--json", "--command", sql],
        cwd=state_dir(), env=env, capture_output=True, text=True, timeout=120)
    # Never echo stdout: for the token query it holds the token.
    if r.returncode != 0:
        raise PosterError(f"wrangler d1 failed (exit {r.returncode}): {r.stderr.strip()[-300:]}")
    try:
        return json.loads(r.stdout)[0]["results"]
    except (ValueError, LookupError, TypeError):
        raise PosterError("wrangler d1 returned an unexpected response") from None


def import_token():
    rows = d1("SELECT value_json FROM settings WHERE key = 'import_token'")
    if not rows:
        raise PosterError("no import_token in settings")
    token = rows[0]["value_json"]
    return json.loads(token) if token.startswith('"') else token


def post(path, payload, token):
    req = urllib.request.Request(
        setting("url") + path, data=json.dumps(payload).encode(), method="POST",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json",
                 "Accept": "application/json", "User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:
        raise PosterError(f"import endpoint HTTP {e.code}") from None


def run(name, main):
    """Run a poster; any failure is one JSON line, a log entry and exit 1."""
    try:
        print(json.dumps(main()))
    except Exception as e:  # loud, never a silent no-op
        message = str(e) if isinstance(e, PosterError) else f"{type(e).__name__}"
        print(json.dumps({"ok": False, "error": message}))
        print(f"OPENHRV {name} FAILED: {message}", file=sys.stderr)
        try:
            with open(state_dir() / "failures.log", "a") as log:
                log.write(f"{datetime.now(timezone.utc).isoformat()} {name} {message}\n")
        except Exception:
            pass
        sys.exit(1)
