#!/usr/bin/env python3
"""OpenHRV health poster. Usage: post_payload.py <payload.json>

Reads the import token from D1 into a process variable (never printed), drops
sleep points already in the sleep table (the Worker's derived sleep INSERT is
not deduped; health_samples dedupes itself), and POSTs to
/api/import/health-auto-export. Prints counts only.
"""
import json
import sys
from datetime import datetime

import openhrv_common as common


def instant(s):
    """Epoch seconds for ISO 8601 or `YYYY-MM-DD HH:MM:SS +/-HHMM`, else None."""
    text = str(s).strip()
    for parse in (lambda: datetime.strptime(text, "%Y-%m-%d %H:%M:%S %z"),
                  lambda: datetime.fromisoformat(text.replace("Z", "+00:00"))):
        try:
            return parse().timestamp()
        except ValueError:
            pass
    return None


def main():
    if len(sys.argv) != 2:
        raise common.PosterError("usage: post_payload.py <payload.json>")
    try:
        with open(sys.argv[1]) as f:
            payload = json.load(f)
    except (OSError, ValueError):
        raise common.PosterError("payload file missing or not JSON") from None
    token = common.import_token()

    existing_sleep = {instant(r["start_at"]) for r in common.d1("SELECT start_at FROM sleep")}
    existing_sleep.discard(None)
    skipped_sleep = 0
    for m in payload.get("data", {}).get("metrics", []):
        if m.get("name") == "sleep_analysis":
            keep = [pt for pt in m.get("data", []) if instant(pt.get("sleepStart")) not in existing_sleep]
            skipped_sleep += len(m.get("data", [])) - len(keep)
            m["data"] = keep

    out = common.post("/api/import/health-auto-export", payload, token)
    out["skipped_sleep_already_present"] = skipped_sleep
    return out


if __name__ == "__main__":
    common.run("post_payload", main)
