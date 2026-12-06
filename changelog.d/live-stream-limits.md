## Changed

- Live presence and room streams apply tighter limits: an ephemeral message opens only uncompressed and within the stream message size, a stream's send budget lasts for the connection rather than for each membership, joins are rate limited per connection, and a connection that falls too far behind on membership events is closed so its client can join again.
- Presence shows a peer only for an active device, as its own account or a grant of that account (a hosted device for the grants it serves), and room checkpoint data reaches a room's sessions only within the checkpoint size limit and matching its recorded state.
