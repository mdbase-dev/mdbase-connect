## Fixed

- The npm publisher's post-publish check now also waits out a missing tarball, and a 429 or 5xx from the version, attestation or tarball read, inside the 30-minute propagation window, retrying after 10, 20 and 40 seconds and then every minute. The window is shared by all six packages, so the whole check stays within 30 minutes. A 404 or outage that outlasts it still fails with `publication-not-propagated`; integrity, release-record, provenance, commit and archive mismatches, and other refusals such as 403, still fail on the first read.
