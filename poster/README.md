# Posters

Small stdlib-only scripts that push data into a deployed OpenHRV from a machine
with an authenticated `wrangler`. Copy `*.py` anywhere and run them; no checkout
of this repository is needed. Settings are documented in `openhrv_common.py`.

    python3 post_payload.py payload.json
    python3 post_calendar.py

Failures print `{"ok": false, "error": ...}`, exit 1 and append to
`failures.log` in the state directory. Independently, the Worker's scheduler
sends a push notification when no Apple Health data has arrived for 12 hours.

Tests: `python3 -m unittest discover -s poster`
