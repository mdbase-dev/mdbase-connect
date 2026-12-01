## Breaking

- Behaviour change. Apps can use `@mdbase-dev/ui/connection-notice` for the same offline, device-only and delayed-write notices. Offline takes precedence over a device-only save, and rejected or long-pending writes remain visible.
