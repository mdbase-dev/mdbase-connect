## Changed

- The hosted log service gives each connection a budget of 256 KiB of stream membership events per one-second window and closes a connection that needs more, so its client can join again. This matches the self-hosted log server.
