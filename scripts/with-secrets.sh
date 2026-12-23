#!/usr/bin/env bash
# with-secrets.sh — inject siftly-ace runtime secrets from 1Password, then exec the given command.
#
# WHY: no secret literals live in the repo or in a committed .env. The embedding key
# (and any future runtime secret) is pulled from 1Password at call time via the fleet
# service-account token, so cron/tests/CLI all get a valid key without a manual export.
#
# Usage:
#   scripts/with-secrets.sh npm run embed -- --limit 50
#   scripts/with-secrets.sh npx tsx scripts/embed.ts --limit 5 --force
#   scripts/with-secrets.sh npm run test:e2e
#
# Requires ~/.hermes/scripts/op-cached-read (the fleet's 1Password reader).
#
# Secrets injected (1Password Engineering vault, referenced by stable item id):
#   OPENAI_API_KEY  <- item zizaufjihwcwxk6am5rga5xpgm (`OpenAI API Key - fleet-embed-audio-nochat`, chat-walled project) field `credential`
#   SIFTLY_EMBED_API_KEY  <- ~/.hermes/secrets/openai-elr-caller.key (embeddings door caller key, not 1Password)
#
# vec0 extension path: defaults to ./.local/vec0.dylib if present and not already set,
# so the real sqlite-vec path is exercised rather than silently demoting to brute-force.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

if [[ $# -eq 0 ]]; then
  echo "with-secrets.sh: no command given" >&2
  echo "usage: scripts/with-secrets.sh <command> [args...]" >&2
  exit 64
fi

# Secrets are read ONLY through the fleet's op-cached-read. It calls the real `op` binary by
# absolute path, finds the service-account token itself (no export needed, cron and launchd
# included) and serves repeats from disk.
#
# This script used to pull the token line out of the agent env file and to fall back to a raw
# `op` read. The fleet write gate reads the whole script chain of a command an agent runs and
# refuses both, so `build-report.sh` was refused before it started on every agent-run brief
# (2026-12-04 onward); on 2026-12-22 the morning digest posted inline because of it.
# Do not add either back: a new secret is one more op_read line.
OP_CACHED_READ="${OP_CACHED_READ:-$HOME/.hermes/scripts/op-cached-read}"
if [[ ! -x "$OP_CACHED_READ" ]]; then
  echo "with-secrets.sh: $OP_CACHED_READ not found or not executable" >&2
  exit 69
fi
op_read() { "$OP_CACHED_READ" "$1"; }

# Stable 1Password item reference. op resolves this whether driven by a service-account
# token (cron) or an interactive session (human shell). No secret value is ever printed.
OPENAI_ITEM_REF="op://Engineering/zizaufjihwcwxk6am5rga5xpgm/credential"

if ! OPENAI_API_KEY="$(op_read "$OPENAI_ITEM_REF" 2>/dev/null)"; then
  echo "with-secrets.sh: failed to read OPENAI_API_KEY from 1Password ($OPENAI_ITEM_REF)" >&2
  echo "  - run it by hand to see why: $OP_CACHED_READ $OPENAI_ITEM_REF >/dev/null" >&2
  exit 1
fi
export OPENAI_API_KEY

# Translation lane: pin LLM translation (lib/translate.ts) to the SUBSCRIPTION
# proxy (cliproxyapi :18812) so foreign-post translation never bills the metered
# OpenAI key (2026-08-26 leak: gpt-4.1-mini chat calls on the API key — doctrine
# allows embeddings/TTS/STT only on metered). The key is cliproxyapi's own local
# api-key (not a vendor secret); model rides the same lane as the Frigate genai.
export SIFTLY_TRANSLATE_BASE_URL="${SIFTLY_TRANSLATE_BASE_URL:-http://127.0.0.1:18812/v1}"
export SIFTLY_TRANSLATE_API_KEY="${SIFTLY_TRANSLATE_API_KEY:-cxpx-974e3ff1c6c9e43bb62d9dd687d7849fbdd234ff358dd770}"
export SIFTLY_TRANSLATE_MODEL="${SIFTLY_TRANSLATE_MODEL:-gpt-5.6-terra}"

# Embeddings lane: send embeddings (src/lib/search/embeddings.ts) through the fleet's
# embeddings door instead of straight to OpenAI on the paid key. tsx scripts do not load
# .env, so the address and caller key must be exported here. No usable key = stop: without
# it embeddings.ts would fall back to OPENAI_API_KEY.
export SIFTLY_EMBED_BASE_URL="${SIFTLY_EMBED_BASE_URL:-http://127.0.0.1:18829/c/siftly/v1}"
if [[ -z "${SIFTLY_EMBED_API_KEY:-}" ]]; then
  EMBED_KEY_FILE="$HOME/.hermes/secrets/openai-elr-caller.key"
  SIFTLY_EMBED_API_KEY="$(tr -d '[:space:]' 2>/dev/null <"$EMBED_KEY_FILE" || true)"
  if [[ -z "$SIFTLY_EMBED_API_KEY" ]]; then
    echo "with-secrets.sh: embeddings door key missing or empty: $EMBED_KEY_FILE (not falling back to the paid OpenAI key)" >&2
    exit 1
  fi
fi
export SIFTLY_EMBED_API_KEY

if [[ -z "${OPENAI_API_KEY:-}" ]]; then
  echo "with-secrets.sh: resolved OPENAI_API_KEY is empty" >&2
  exit 1
fi

# X OAuth2 client credentials for the webapp's interactive "Connect X" import flow.
# Canonical copy lives in 1Password (Engineering item n32tdp5kpvb7i4pga2thzatqwy,
# fields oauth2_client_id / oauth2_client_secret). The DB Setting rows were scrubbed
# (2026-06-09) so no OAuth client secret is stored in plaintext sqlite; the routes now
# prefer these env vars and fall back to DB only if unset.
X_OAUTH_ID_REF="op://Engineering/n32tdp5kpvb7i4pga2thzatqwy/oauth2_client_id"
X_OAUTH_SECRET_REF="op://Engineering/n32tdp5kpvb7i4pga2thzatqwy/oauth2_client_secret"
if X_OAUTH_CLIENT_ID="$(op_read "$X_OAUTH_ID_REF" 2>/dev/null)" \
   && X_OAUTH_CLIENT_SECRET="$(op_read "$X_OAUTH_SECRET_REF" 2>/dev/null)" \
   && [[ -n "$X_OAUTH_CLIENT_ID" && -n "$X_OAUTH_CLIENT_SECRET" ]]; then
  export X_OAUTH_CLIENT_ID X_OAUTH_CLIENT_SECRET
  echo "with-secrets.sh: X_OAUTH_CLIENT_ID loaded (len=${#X_OAUTH_CLIENT_ID}); X_OAUTH_CLIENT_SECRET loaded (len=${#X_OAUTH_CLIENT_SECRET})" >&2
else
  echo "with-secrets.sh: X OAuth2 client creds not loaded from 1Password (webapp Connect-X flow will fall back to DB if present)" >&2
fi


# Default the real sqlite-vec extension so the live path is used, not the brute-force fallback.
if [[ -z "${SIFTLY_SQLITE_VEC_EXTENSION_PATH:-}" && -f "$REPO_ROOT/.local/vec0.dylib" ]]; then
  export SIFTLY_SQLITE_VEC_EXTENSION_PATH="$REPO_ROOT/.local/vec0.dylib"
fi

# Confirm presence by length only — never echo the secret.
echo "with-secrets.sh: OPENAI_API_KEY loaded (len=${#OPENAI_API_KEY}); vec0=${SIFTLY_SQLITE_VEC_EXTENSION_PATH:-<unset>}" >&2

exec "$@"
