## Breaking

- Behaviour change. File access requests report why they were cancelled. When the SDK loses the receipt it returns `outcome_unknown` with the original request ID when available.
