-- External sign-in prunes expired sessions across all accounts.
CREATE INDEX sessions_expiry_idx ON sessions (expires_at);
