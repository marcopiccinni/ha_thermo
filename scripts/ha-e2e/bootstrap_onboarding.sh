#!/usr/bin/env bash
# Primo avvio HA docker e2e: onboarding + refresh token in .ha_refresh_token
set -euo pipefail
cd "$(dirname "$0")"
export HA_URL="${HA_URL:-http://127.0.0.1:8123}"
export HA_USER="${HA_USER:-e2e}"
export HA_PASS="${HA_PASS:-e2etest1234}"

for _ in $(seq 1 40); do
  curl -sf "${HA_URL}/api/onboarding" >/dev/null && break
  sleep 3
done

node --input-type=module <<'NODE'
import { bootstrapFreshHa, ensureHaThermoConfigEntry } from "./ha_auth.mjs";
const token = await bootstrapFreshHa();
await ensureHaThermoConfigEntry(token);
console.log("Onboarding bootstrap ok");
NODE
status=$?
if [ "$status" -ne 0 ]; then
  echo "bootstrap failed" >&2
  exit "$status"
fi