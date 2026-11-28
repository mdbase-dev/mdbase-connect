-- The Portal computer list reads one account's active connectors in creation order.
CREATE INDEX connectors_active_user_created_idx
  ON connectors (user_id, created_at) WHERE revoked_at IS NULL;
