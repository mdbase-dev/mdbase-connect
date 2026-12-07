## Fixed

- The npm publisher's post-publish check now waits up to 30 minutes for a freshly published version and its provenance attestation to appear on the registry, instead of failing the release after three minutes. If they are still missing it fails with `publication-not-propagated`; integrity, identity, commit and archive mismatches still fail immediately.
