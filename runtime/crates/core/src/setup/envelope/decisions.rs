//! Reviewed choices are CAS inputs, not a declaration or durable provision identity.
use super::*;
use std::collections::BTreeMap;

/// Validate only advertised replacements at exact live bytes (see
/// [`packs::PlannedResource::replaceable`]). Retired managed, membership-changing in-use seed,
/// missing, changed and undeclared targets always refuse.
pub fn reviewed_resource_adoptions(
    state: &dyn StateView,
    setup: &CollectionSetup,
    requested: &BTreeMap<String, Hash>,
) -> Result<BTreeMap<String, Hash>, Box<Issue>> {
    validate_adoptions(state, requested, || {
        Ok(assess_collection_resources(state, setup, &BTreeMap::new())?.type_packs)
    })?;
    Ok(requested.clone())
}

fn validate_adoptions(
    state: &dyn StateView,
    requested: &BTreeMap<String, Hash>,
    assess: impl FnOnce() -> Result<Vec<Assessment>, Box<Issue>>,
) -> Result<(), Box<Issue>> {
    if requested.is_empty() {
        return Ok(());
    }
    if requested.len() > 256 || requested.keys().any(|p| p.len() > 1024) {
        return Err(limit());
    }
    let eligible: BTreeMap<_, _> = assess()?
        .iter()
        .flat_map(|a| {
            a.resources.iter().filter_map(|r| {
                r.replaceable()
                    .then_some(r.live.map(|live| (r.target.clone(), live)))
                    .flatten()
            })
        })
        .collect();
    for (path, digest) in requested {
        // A previous pack in this envelope may have staged the same target.
        // Consent is only valid for the revision in the original frozen state.
        let live = state.resource(path).as_deref().map(revision).or_else(|| {
            let Some(PathHolder::File(id)) = state.at_path_key(&crate::paths::path_key(path))
            else {
                return None;
            };
            let file = state.file(&id)?;
            (file.kind == FileKind::Ordinary && file.path == *path)
                .then(|| file.content.plain_hash())
        });
        if eligible.get(path) != Some(digest) || live.as_ref() != Some(digest) {
            return Err(stale());
        }
    }
    Ok(())
}
/// Choose sources against the complete prospective state with exact reviewed adoptions.
pub fn reviewed_collection_setup_source_requirements(
    view: &dyn SetupStateView,
    setup: &CollectionSetup,
    clock: &OpClock,
    adopt: &BTreeMap<String, Hash>,
) -> Result<CollectionSetupSourceRequirements, Box<Issue>> {
    validate_adoptions(view.state(), adopt, || {
        Ok(stage_provisions(view.state(), setup, clock, &BTreeMap::new())?.type_packs)
    })?;
    source_requirements(view, setup, clock, adopt)
}
/// Assess complete setup with reviewed overwrites, without altering provision
/// identity. Each adoption is a pack option, so its write is guarded by the
/// reviewed revision and the assessment digest binds it.
pub fn assess_reviewed_collection_setup(
    view: &dyn SetupStateView,
    setup: &CollectionSetup,
    clock: &OpClock,
    adopt: &BTreeMap<String, Hash>,
    records: &[SetupStarterRecord],
) -> Result<CollectionSetupAssessment, Box<Issue>> {
    validate_setup_starter_records(records)?;
    validate_adoptions(view.state(), adopt, || {
        Ok(stage_provisions(view.state(), setup, clock, &BTreeMap::new())?.type_packs)
    })?;
    let mut assessment = assess_setup(view, setup, clock, adopt)?;
    records::append_starters(view, clock, &mut assessment, records)?;
    if view.collection_revision() != assessment.collection_revision {
        return Err(stale());
    }
    Ok(assessment)
}
/// Reassess the SAME choices and return only the full guarded atomic operation set.
pub fn apply_reviewed_collection_setup(
    view: &dyn SetupStateView,
    setup: &CollectionSetup,
    clock: &OpClock,
    adopt: &BTreeMap<String, Hash>,
    records: &[SetupStarterRecord],
    expected_revision: Hash,
    expected_digest: Hash,
) -> Result<(CollectionSetupAssessment, Vec<Op>), Box<Issue>> {
    let assessment = assess_reviewed_collection_setup(view, setup, clock, adopt, records)?;
    if assessment.collection_revision != expected_revision
        || assessment.assessment_digest != expected_digest
    {
        return Err(stale());
    }
    if !assessment.applicable {
        return Err(issue(
            "collection_setup_conflict",
            "setup components conflict",
        ));
    }
    let operations = assessment.operations.clone();
    Ok((assessment, operations))
}
