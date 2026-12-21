#!/bin/bash
# celestrak-halt-check — Byrd-IT, 2026-10-01.
# God's Eye View STOPS all CelesTrak requests after any upstream error and
# writes a halt file (CelesTrak usage policy + Dr. Kelso 2026-09-30: on any
# non-200 response, stop and report to a human). This check exits non-zero
# while that file exists, so job-failure-notify-cron pages Telegram
# (debounced via /usr/local/etc/notify-intervals.conf).
#
# To clear after checking https://celestrak.org is healthy:
#   rm "$GEV_DIR/.gev-cache/celestrak-HALT.json"   (GEV_DIR = the checkout, default ~/gods-eye-view)
# GEV re-enables upstream on the next request; no restart needed.
set -u
GEV_DIR="${GEV_DIR:-$HOME/gods-eye-view}"
HALT="${GEV_CELESTRAK_HALT_FILE:-$GEV_DIR/.gev-cache/celestrak-HALT.json}"
# A wrong folder must be loud: a missing file means "all clear", so a typo here would hide a stop.
[ -d "$(dirname "$HALT")" ] || { echo "celestrak check: cache folder $(dirname "$HALT") not found; set GEV_DIR" >&2; exit 2; }
[ -e "$HALT" ] || exit 0
INFO="$(python3 - "$HALT" 2>/dev/null <<'PY' || echo "halt file unreadable"
import datetime, json, sys
d = json.load(open(sys.argv[1]))
since = datetime.datetime.fromtimestamp(d.get("at", 0) / 1000).strftime("%Y-%m-%d %H:%M")
print("group=%s reason=%s since=%s" % (d.get("group", "?"), d.get("reason", "?"), since))
PY
)"
echo "God's Eye View has STOPPED all CelesTrak requests ($INFO)." >&2
echo "Check https://celestrak.org from S4, then clear: rm $HALT" >&2
exit 1
