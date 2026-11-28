-- Both the Portal and connector control list pending requests by account and expiry.
CREATE INDEX authorization_requests_pending_user_expiry_idx
  ON authorization_requests (user_id, expires_at)
  WHERE completed_at IS NULL AND denied_at IS NULL;
