## Changed

- The LAB hosted Worker's `hosted_invocation` lines now say where an alarm or activation spent its time, in milliseconds: waiting for the collection's sync turn (`turn_ms`) and in each awaited sync step, namely the log pump (`pump_ms`, which includes the log-token fetch `token_ms`), the cache check (`cache_ms`), the idle poll (`poll_ms`), the install wake (`wake_ms`) and the alarm write (`schedule_ms`). The lines carry durations only (#2583). Production logs are unchanged.
