#!/usr/bin/env bash
# Daily incremental Siftly ingest wrapper for launchd.
# Secrets stay in scripts/with-secrets.sh; this file only wires the no-agent cron path.
set -euo pipefail
HH="${HERMES_HOME:-$HOME/.hermes}"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
KILL_SWITCH="$HH/state/cron-wrapper-kill-switches/ai.siftly.daily-ingest.DISABLED"
if [[ -f "$KILL_SWITCH" ]]; then exit 0; fi

REPO_ROOT="/Users/alexgierczyk/Projects/siftly-ace"
cd "$REPO_ROOT"

# Route cron notifications to dedicated ops channels unless the launch environment overrides them.
export SIFTLY_DAILY_CRON="${SIFTLY_DAILY_CRON:-1}"
export SIFTLY_ALERT_CHANNEL="${SIFTLY_ALERT_CHANNEL:-1480528231286181948}"
export SIFTLY_LOG_CHANNEL="${SIFTLY_LOG_CHANNEL:-1480525090331561984}"

fail_alert() {
  if ! "$HH/scripts/notify" --severity high --source siftly-daily-ingest \
    --body "$1" >/dev/null 2>&1; then
    printf 'siftly-daily-ingest: ALERT DELIVERY FAILED: %s\n' "$1" >&2
    return 1
  fi
}

# Native-ABI self-heal (fail-CLOSED): daily-ingest CANNOT run if the DB is broken,
# so a failed rebuild aborts the run (exit 1). Delegates to the shared authority
# scripts/ensure-native-abi.sh (the ONE place this logic lives — build-report.sh
# uses the same script fail-OPEN). A Homebrew node upgrade silently invalidates
# better-sqlite3's compiled .node; the guard rebuilds it once before the run.
if ! "$REPO_ROOT/scripts/ensure-native-abi.sh" --strict; then
  fail_alert "native ABI preflight failed" || true
  exit 1
fi

if "$REPO_ROOT/scripts/with-secrets.sh" npx tsx scripts/daily-ingest.ts "$@"; then
  exit 0
else
  rc=$?
  fail_alert "daily ingest failed: exit=$rc" || true
  exit "$rc"
fi
