CREATE INDEX oauth_login_states_expiry_idx ON oauth_login_states (expires_at);
-- Cleanup needs every consumed row, so the partial index only needs a constant key.
CREATE INDEX oauth_login_states_consumed_idx ON oauth_login_states ((true))
  WHERE consumed_at IS NOT NULL;
