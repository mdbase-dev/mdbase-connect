-- Bytes the server sends and receives per hour, by HTTP route template or
-- WebSocket relay counter, and for Noise pipe clients by application bundle
-- family. Each instance adds its in-memory counts once a minute; the usage
-- report sums them over its window and the usage retention pass deletes hours
-- older than 91 days. No account, collection, grant, device or URL is stored.
CREATE TABLE egress_bytes (
  hour timestamptz NOT NULL,
  kind text NOT NULL CHECK (kind IN ('http', 'ws')),
  name text NOT NULL,
  bundle text NOT NULL DEFAULT '',
  bytes bigint NOT NULL CHECK (bytes >= 0),
  events bigint NOT NULL CHECK (events >= 0),
  PRIMARY KEY (hour, kind, name, bundle)
);
