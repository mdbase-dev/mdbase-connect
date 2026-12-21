#!/usr/bin/env bash
# Fetch runtime/'s locked dependencies before a release build. The daemon pins
# one git dependency (wtransport), and anonymous GitHub git fetches from shared
# runners can answer 403. Fetch it through the git CLI with the job token, sent
# as an extra header for github.com in this process only, and retry a failed
# fetch twice. Run from runtime/ with GH_TOKEN set to the job token.
set -euo pipefail

token=${GH_TOKEN:?set GH_TOKEN to the job token}
basic=$(printf 'x-access-token:%s' "$token" | base64 | tr -d '\n')
echo "::add-mask::$basic"
export CARGO_NET_GIT_FETCH_WITH_CLI=true
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0=http.https://github.com/.extraheader
export GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $basic"

for delay in 30 90 ""; do
  if cargo fetch --locked; then exit 0; fi
  if [[ -z $delay ]]; then exit 1; fi
  echo "::warning::cargo fetch failed; retrying in ${delay} s"
  sleep "$delay"
done
