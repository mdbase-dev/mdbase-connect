-- Sparse membership and device lookups use containment on the stored ops array.
CREATE INDEX next_policy_outbox_ops_lookup_idx
  ON next_policy_outbox USING gin ((ops->'ops') jsonb_path_ops);
