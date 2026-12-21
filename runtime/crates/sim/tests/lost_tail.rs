//! Lost-tail qualification over the real service.

use mdbn_sim::scenario::{Opts, run_checked};

/// Lost tail on the real service, repaired by the runtime and the authenticated
/// prefix observer: every acknowledged write is back on every
/// device, the regression was reported, nothing leaks. Non-vacuous: each run
/// loses acknowledged writes. The probe-cut variant also proves that probes
/// without a reply were actually cut (calls failed as unknown) and re-issued.
#[test]
fn lost_tail_over_the_real_service_is_repaired() {
    for scenario in [
        "slice-real-lost-tail",
        "slice-real-lost-tail-holder",
        "slice-real-lost-tail-probe-cut",
        "slice-real-lost-tail-compacted",
    ] {
        for seed in [1, 2, 3] {
            let r = run_checked(scenario, seed, &Opts::default()).unwrap();
            assert!(
                r.counters["lost_tail.acked_lost"] > 0,
                "{scenario} seed={seed}: vacuous"
            );
            assert!(
                r.counters["lost_tail.regressed_incidents"] > 0,
                "{scenario} seed={seed}: no regression reported: {:?}",
                r.violations
            );
            if scenario.ends_with("probe-cut") {
                let unknown = r.counters.get("real.A.no_response").copied().unwrap_or(0)
                    + r.counters.get("real.B.no_response").copied().unwrap_or(0);
                assert!(unknown > 0, "{scenario} seed={seed}: no call was cut");
                assert!(
                    r.counters.get("hook.probe_cuts").copied().unwrap_or(0) == 2,
                    "{scenario} seed={seed}: both probes should have been cut"
                );
            }
            if scenario.ends_with("compacted") {
                assert!(
                    r.counters
                        .get("lost_tail.compacted_through")
                        .copied()
                        .unwrap_or(0)
                        > 0,
                    "{scenario} seed={seed}: nothing compacted"
                );
            }
            assert!(r.counters["lost_tail.reappended"] > 0);
            assert_eq!(r.counters["lost_tail.fallback_held"], 0);
            assert!(r.clean(), "{scenario} seed={seed}: {:?}", r.violations);
        }
    }
}

/// The service compacts through the shortened head right after the loss: the
/// interval a device must compare is gone, so the prefix is unprovable. The
/// runtime must park (fail closed) with a `lost_entries` incident on every
/// device: nothing is rolled back, nothing is relocated, nothing is appended,
/// and the only consequences are liveness ones (devices do not settle, heads
/// stay above the service's, queued writes never confirm). Non-vacuous: each
/// run loses acknowledged writes and the service really compacted.
#[test]
fn a_compacted_interval_parks_the_repair_with_an_incident() {
    use mdbn_sim::oracle::Kind;
    for seed in [1, 2] {
        let r = run_checked("slice-real-lost-tail-unprovable", seed, &Opts::default()).unwrap();
        let c = |k: &str| r.counters.get(k).copied().unwrap_or(0);
        assert!(c("lost_tail.acked_lost") > 0, "seed={seed}: vacuous");
        assert_eq!(c("lost_tail.regressed_incidents"), 2, "seed={seed}");
        assert_eq!(
            c("lost_tail.lost_entries_incidents"),
            2,
            "seed={seed}: both devices must report lost entries"
        );
        assert_eq!(c("lost_tail.fallback_held"), 2);
        assert_eq!(c("lost_tail.rolled_back"), 0);
        assert_eq!(c("slice.relocated"), 0, "seed={seed}: nothing relocated");
        assert_eq!(
            c("log.items"),
            0,
            "seed={seed}: nothing appended after the compaction"
        );
        let liveness_only = r.violations.iter().all(|v| {
            matches!(
                v.kind,
                Kind::NoQuiesce | Kind::Divergence | Kind::LostEdit | Kind::FileMismatch
            )
        });
        let kinds: std::collections::BTreeSet<String> =
            r.violations.iter().map(|v| v.kind.to_string()).collect();
        assert!(liveness_only, "seed={seed}: violation kinds {kinds:?}");
        assert!(!r.clean(), "seed={seed}: a parked repair cannot be clean");
    }
}

#[test]
#[cfg_attr(
    feature = "default",
    ignore = "requires an isolated build with --no-default-features"
)]
fn overwritten_tail_requires_fallback() {
    use mdbn_sim::oracle::Kind;
    for seed in [1, 2, 3] {
        let r = run_checked("slice-real-lost-tail-fallback", seed, &Opts::default()).unwrap();
        let c = |k: &str| r.counters.get(k).copied().unwrap_or(0);
        assert_eq!(
            c("lost_tail.regressed_incidents"),
            2,
            "seed={seed}: {:?}",
            r.violations
        );
        assert_eq!(c("lost_tail.acked_lost"), 4);
        assert_eq!(c("lost_tail.fallback_held"), 2);
        assert_eq!(c("lost_tail.rolled_back"), 0);
        assert_eq!(c("slice.relocated"), 0);
        let kinds: std::collections::BTreeSet<_> = r.violations.iter().map(|v| v.kind).collect();
        assert_eq!(
            kinds,
            [Kind::Divergence].into(),
            "seed={seed}: {:?}",
            r.violations
        );
    }
}
