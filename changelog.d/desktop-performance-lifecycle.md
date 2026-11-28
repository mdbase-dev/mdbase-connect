## Fixed

- Reduced Desktop startup work by loading the update signature verifier only when needed. Large daemon replies now decode without repeatedly copying the same bytes.
- Desktop closes pending daemon subscriptions on quit, keeps connection indicators current, and can install a ready update after a daemon startup failure.
