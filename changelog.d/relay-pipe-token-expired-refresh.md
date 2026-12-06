## Fixed

- Relay pipes now close with `4000 / token_expired` instead of `4403 / grant_inactive` when an active grant's 1-hour access token expires, so web apps refresh the access token and reconnect automatically instead of failing with `forbidden: grant_inactive`.
