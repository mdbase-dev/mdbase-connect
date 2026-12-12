//! Shared installer target resolution. No source IO, authorization or publication.
use super::CollectionSetup;
use crate::{
    packs::{default_target_overrides, history},
    state::StateView,
    validate::Issue,
};

impl CollectionSetup {
    /// Resolve not-yet-installed packs into the collection's configured folders;
    /// installed packs retain the exact targets recorded by their lock. When a
    /// TaskNotes seed target is missing, review an existing task type instead of
    /// staging a second one. Native and hosted setup share this decision.
    /// Caller-supplied overrides are replaced, never merged as extra authority.
    pub fn resolve_installer_targets(&mut self, state: &dyn StateView) -> Result<(), Box<Issue>> {
        for entry in &mut self.type_packs {
            let mut targets = default_target_overrides(state, &entry.pack).map_err(Box::new)?;
            if let Some(seed) = entry
                .pack
                .resources
                .iter()
                .find(|r| history::is_task_seed(&entry.pack.id, r))
            {
                let target = targets.get(&seed.target).unwrap_or(&seed.target);
                if state.resource(target).is_none()
                    && let Some(existing) = history::task_type_paths(state).min()
                {
                    targets.insert(seed.target.clone(), existing);
                }
            }
            entry.options.target_overrides = targets;
        }
        Ok(())
    }
}
