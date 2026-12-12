## Added

- Once heap use passes 70% of the limit, the Connect server's `heap_usage` metric also reports how much the old, large-object and new heap spaces hold, with privacy-safe counts: relay sessions and pending requests, Noise pipes, the largest socket send backlog, relay broker buffers, database pool clients and WebSocket clients. The relay broker logs disconnects, reconnects, stale connections and slow consumers, so a heap runaway can be matched to what grew.
