CREATE INDEX oauth_login_states_expiry_idx ON oauth_login_states (expires_at);
CREATE INDEX oauth_login_states_consumed_idx ON oauth_login_states (consumed_at)
  WHERE consumed_at IS NOT NULL;
