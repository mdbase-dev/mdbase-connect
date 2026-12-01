#!/usr/bin/env bash
# Store only public policy inputs. Keep withdrawn records out of the gate.
set -euo pipefail
for severity in high critical; do
  gh api --paginate "/advisories?ecosystem=npm&type=reviewed&severity=$severity&per_page=100" \
    --jq '.[] | select(.withdrawn_at == null) as $a | .vulnerabilities[] |
      select(.package.ecosystem == "npm") |
      [$a.ghsa_id, $a.published_at, .package.name, .vulnerable_version_range] | @json'
done
