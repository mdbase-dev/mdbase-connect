-- NULL on a legacy email identifies a row written before canonical keys.
-- The empty key means the v1 normalizer rejected the legacy address.
ALTER TABLE users ADD COLUMN legacy_email_key text;
CREATE INDEX users_legacy_email_key_idx ON users (legacy_email_key, id)
  WHERE email IS NOT NULL;
