#!/usr/bin/env bash
# Emit the latest dataset from the reporting workflow running in this repo on main.
set -euo pipefail
repo="repos/${GITHUB_REPOSITORY}"
name=npm-advisories-v1
candidates=$(gh api --paginate "$repo/actions/artifacts?name=$name&per_page=100" \
  --jq '.artifacts[] | select(.expired == false) | .workflow_run |
    select(.head_branch == "main" and .head_repository_id == .repository_id) | .id')
for id in $candidates; do
  trusted=$(gh api "$repo/actions/runs/$id" --jq \
    '.path == ".github/workflows/dependency-audit.yml" and (.event == "push" or .event == "schedule" or .event == "workflow_dispatch")')
  if [[ $trusted == true ]]; then
    echo "$id"
    exit 0
  fi
done
