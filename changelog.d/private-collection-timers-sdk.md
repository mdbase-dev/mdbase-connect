## Added

- A Private collection's connection now has `timers` when the app declares
  timer-fired notification criteria: the same opaque `TimersApi` as a cloud
  copy's, authorized by the app's own grant. `MdbaseAppGrants.timers()` builds
  it, and the stored grant keeps its push channel registration across token
  refresh.
