## Breaking

- Behaviour change. A silent application Worker call, replica request, reconnect wait or file access prompt now reaches a local deadline and reports `outcome_unknown`. Submitted writes retain their original mutation ID. Applications can still cancel their wait immediately. The upload lane measures inactivity separately.
