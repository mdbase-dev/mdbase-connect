## Changed

- The LAB hosted Worker's `hosted_invocation` lines now say what the invocation's log pumps did: the rounds, the calls sent, how many failed, and how many of those the log refused or that ran out their 15 s deadline. They also give the slowest call's time and method (`pump_rounds`, `pump_calls`, `pump_failed`, `pump_refused`, `pump_timed_out`, `pump_slowest_ms` and `pump_slowest_method`). The lines carry numbers and protocol method names only (#2583). Production logs are unchanged.
