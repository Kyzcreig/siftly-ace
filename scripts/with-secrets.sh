#!/usr/bin/env bash
# with-secrets.sh — inject siftly-ace runtime secrets from 1Password, then exec the given command.
#
# WHY: no secret literals live in the repo or in a committed .env. Runtime secrets
# are pulled from 1Password at call time via the fleet
# service-account token, so cron/tests/CLI all get a valid key without a manual export.
#
# Usage:
#   scripts/with-secrets.sh npm run embed -- --limit 50
#   scripts/with-secrets.sh npx tsx scripts/embed.ts --limit 5 --force
#   scripts/with-secrets.sh npm run test:e2e
#   scripts/with-secrets.sh --node <script.js> [args...]    # long-running servers, see below
#
# --node runs node with the secrets handed over a pipe (node --env-file) instead of in its
# environment. An exported secret stays readable for the life of the process: node rewrites its
# title, and macOS `pgrep -fl` then prints the start of the environment after it. That showed
# SIFTLY_TRANSLATE_API_KEY next to `npm run start` (t_4e10d00a).
#
# Requires ~/.hermes/scripts/op-cached-read (the fleet's 1Password reader).
#
# Secrets injected (1Password Engineering vault, referenced by stable item id):
#   SIFTLY_TRANSLATE_API_KEY  <- item `cliproxyapi-caller-siftly` field `password` (cliproxyapi caller key)
#   SIFTLY_EMBED_API_KEY  <- ~/.hermes/secrets/openai-door-caller-siftly.key (embeddings door caller key, not 1Password)
#
# OPENAI_API_KEY is NOT exported. Embeddings use the door above. AI search, categorize and image
# analysis use the subscription proxy. `enrich --caption` makes chat calls, which the door does not
# serve; it takes SIFTLY_CAPTION_API_KEY.
#
# vec0 extension path: defaults to ./.local/vec0.dylib if present and not already set,
# so the real sqlite-vec path is exercised rather than silently demoting to brute-force.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

NODE_MODE=0
if [[ "${1:-}" == "--node" ]]; then
  NODE_MODE=1
  shift
fi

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

# Subscription lane: AI search, categorize, image analysis (app/api) and LLM translation (lib/translate.ts).
# Pin both to the SUBSCRIPTION
# proxy (cliproxyapi :18812) so foreign-post translation never bills the metered
# OpenAI key (2026-08-26 leak: gpt-4.1-mini chat calls on the API key — doctrine
# allows embeddings/TTS/STT only on metered). The caller key comes from 1Password, never
# from a default here: this repo is public. No key = translation off (SIFTLY_TRANSLATE=0),
# because with the key merely unset translate.ts would fall back to the configured provider.
export SIFTLY_TRANSLATE_BASE_URL="${SIFTLY_TRANSLATE_BASE_URL:-http://127.0.0.1:18812/v1}"
TRANSLATE_KEY_REF="op://p5fyqekdzsdp7rmdk3n4kjecse/cliproxyapi-caller-siftly/password"
if [[ -z "${SIFTLY_TRANSLATE_API_KEY:-}" ]]; then
  SIFTLY_TRANSLATE_API_KEY="$(op_read "$TRANSLATE_KEY_REF" 2>/dev/null || true)"
fi
if [[ -n "$SIFTLY_TRANSLATE_API_KEY" ]]; then
  export SIFTLY_TRANSLATE_API_KEY
else
  export SIFTLY_TRANSLATE=0
  echo "with-secrets.sh: translation OFF; AI search, categorize and image analysis without the subscription proxy, no caller key from 1Password ($TRANSLATE_KEY_REF)" >&2
  echo "  - run it by hand to see why: $OP_CACHED_READ --fresh $TRANSLATE_KEY_REF >/dev/null" >&2
fi
export SIFTLY_TRANSLATE_MODEL="${SIFTLY_TRANSLATE_MODEL:-terra}"

# Embeddings lane: send embeddings (src/lib/search/embeddings.ts) through the fleet's
# embeddings door instead of straight to OpenAI on the paid key. tsx scripts do not load
# .env, so the address and caller key must be exported here. No usable key = stop: without
# it embeddings.ts would fall back to an inherited OPENAI_API_KEY.
export SIFTLY_EMBED_BASE_URL="${SIFTLY_EMBED_BASE_URL:-http://127.0.0.1:18829/c/siftly/v1}"
if [[ -z "${SIFTLY_EMBED_API_KEY:-}" ]]; then
  EMBED_KEY_FILE="$HOME/.hermes/secrets/openai-door-caller-siftly.key"
  SIFTLY_EMBED_API_KEY="$(tr -d '[:space:]' 2>/dev/null <"$EMBED_KEY_FILE" || true)"
  if [[ -z "$SIFTLY_EMBED_API_KEY" ]]; then
    echo "with-secrets.sh: embeddings door key missing or empty: $EMBED_KEY_FILE (not falling back to the paid OpenAI key)" >&2
    exit 1
  fi
fi
export SIFTLY_EMBED_API_KEY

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
echo "with-secrets.sh: SIFTLY_EMBED_API_KEY loaded (len=${#SIFTLY_EMBED_API_KEY}); vec0=${SIFTLY_SQLITE_VEC_EXTENSION_PATH:-<unset>}" >&2

if [[ "$NODE_MODE" -eq 1 ]]; then
  env_lines=""
  for name in SIFTLY_TRANSLATE_API_KEY SIFTLY_EMBED_API_KEY X_OAUTH_CLIENT_ID X_OAUTH_CLIENT_SECRET; do
    value="${!name:-}"
    unset "$name"
    [[ -n "$value" ]] || continue
    # Single quotes are literal in a node env file; a value holding one, or a newline, would be cut.
    if [[ "$value" == *"'"* || "$value" == *$'\n'* ]]; then
      echo "with-secrets.sh: $name holds a quote or newline, cannot pass it to node" >&2
      exit 1
    fi
    env_lines+="$name='$value'"$'\n'
  done
  exec 3< <(printf '%s' "$env_lines")
  exec node --env-file=/dev/fd/3 "$@"
fi

exec "$@"
