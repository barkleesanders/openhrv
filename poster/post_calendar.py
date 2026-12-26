#!/usr/bin/env python3
"""OpenHRV calendar poster.

Pulls today + tomorrow's events via gog, reduces each to title, start/end and
calendar name (no location, attendees or description leaves the machine), and
POSTs to /api/import/calendar. Prints counts only.
"""
import json
import shutil
import subprocess

import openhrv_common as common


def main():
    gog = shutil.which("gog") or "/opt/homebrew/bin/gog"
    cmd = [gog, "calendar", "events", "--all", "--from", "today", "--days", "2", "-j",
           "--max", "200", "--sort", "start", "--timezone", "America/Los_Angeles"]
    account = common.setting("gog_account")
    if account:
        cmd += ["-a", account]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
    if r.returncode != 0:
        raise common.PosterError(f"gog failed (exit {r.returncode})")
    events = []
    for e in json.loads(r.stdout).get("events", []):
        if e.get("status") == "cancelled":
            continue
        start = (e.get("start") or {}).get("dateTime") or e.get("startLocal")
        end = (e.get("end") or {}).get("dateTime") or e.get("endLocal")
        if not start or not end or not e.get("summary"):
            continue  # all-day banners carry no schedule load
        cal = ((e.get("organizer") or {}).get("displayName")
               or (e.get("creator") or {}).get("displayName") or "")
        events.append({"id": str(e.get("id")), "title": e["summary"],
                       "start": start, "end": end, "calendar": cal})
    out = common.post("/api/import/calendar", {"events": events}, common.import_token())
    out["pulled"] = len(events)
    return out


if __name__ == "__main__":
    common.run("post_calendar", main)
