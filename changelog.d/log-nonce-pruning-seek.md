## Changed

- The Cloudflare log service now seeks expired request nonces by timestamp, reducing SQLite work for signed sync requests on busy collections.
