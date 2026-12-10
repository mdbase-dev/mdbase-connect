//! Coherent, bounded filesystem resource bootstrap, before ordinary documents.
use std::collections::{BTreeMap, BTreeSet};

use mdbn_core::types::{Catalog, definition_schema_refs};
use mdbn_core::validate::Severity;
use mdbn_wire::client::ReceiptState;
use mdbn_wire::common::Text;
use mdbn_wire::intent::{Op, ResourceDelete, ResourcePut, Source};

use super::{DiskKey, Replica, Shown, rev};
use crate::store::{Observation, Observed, Provenance, ResourcePathPage, Store, StoreError};

const INVENTORY: usize = crate::store::RESOURCE_INGEST_MAX_INVENTORY;
const OPERATIONS: usize = crate::store::RESOURCE_INGEST_MAX_OPS;
const BYTES: usize = 8 * 1024 * 1024;
const DOCUMENT: usize = 1024 * 1024;
/// Generic deferral when a resource set is incomplete, unstable, invalid or previously refused.
pub const RESOURCE_INGEST_DEFERRED: &str = "Resource ingestion deferred: incomplete, unstable, invalid, over-budget or previously refused registry; original observations retained.";
/// Deferral when one atomic resource bootstrap exceeds the per-mutation operation limit.
pub const RESOURCE_INGEST_OPS_LIMIT: &str =
    "Resource ingestion deferred: definition batch exceeds the limit of 1,000 resource operations.";
/// Deferral when the collection's tracked resource inventory exceeds its file-count limit.
pub const RESOURCE_INGEST_INVENTORY_LIMIT: &str = "Resource ingestion deferred: collection exceeds the limit of 1,024 definition and configuration files.";
/// Deferral when the collection's tracked resources exceed the total source-byte budget.
pub const RESOURCE_INGEST_BYTES_LIMIT: &str =
    "Resource ingestion deferred: collection definitions exceed the 8 MiB total size limit.";
/// Deferral when a single resource file exceeds the per-file source-byte budget.
pub const RESOURCE_INGEST_DOCUMENT_LIMIT: &str = "Resource ingestion deferred: a definition or configuration file exceeds the 1 MiB file size limit.";

pub(super) fn is_resource_ingest_deferred(message: &str) -> bool {
    matches!(
        message,
        RESOURCE_INGEST_DEFERRED
            | RESOURCE_INGEST_OPS_LIMIT
            | RESOURCE_INGEST_INVENTORY_LIMIT
            | RESOURCE_INGEST_BYTES_LIMIT
            | RESOURCE_INGEST_DOCUMENT_LIMIT
    )
}

pub(super) enum IngestResources {
    Ready(Vec<Observation>),
    Deferred(&'static str),
}

fn checked_insert(
    map: &mut BTreeMap<String, String>,
    path: &str,
    doc: &str,
) -> Result<(), &'static str> {
    if path.len() > 4096 {
        return Err(RESOURCE_INGEST_DEFERRED);
    }
    if doc.len() > DOCUMENT {
        return Err(RESOURCE_INGEST_DOCUMENT_LIMIT);
    }
    if map.len() >= INVENTORY && !map.contains_key(path) {
        return Err(RESOURCE_INGEST_INVENTORY_LIMIT);
    }
    let bytes = map.values().map(String::len).sum::<usize>();
    if bytes
        .saturating_sub(map.get(path).map_or(0, String::len))
        .saturating_add(doc.len())
        > BYTES
    {
        return Err(RESOURCE_INGEST_BYTES_LIMIT);
    }
    map.insert(path.to_owned(), doc.to_owned());
    Ok(())
}

fn apply(map: &mut BTreeMap<String, String>, o: &Observation) -> Result<(), &'static str> {
    if o.provenance != Provenance::Normal || mdbn_core::paths::check_path(&o.path).is_err() {
        return Err(RESOURCE_INGEST_DEFERRED);
    }
    if let Some(from) = &o.moved_from {
        if mdbn_core::paths::check_path(from).is_err() {
            return Err(RESOURCE_INGEST_DEFERRED);
        }
        map.remove(from);
    }
    match &o.now {
        Some(Observed::Text(doc)) => checked_insert(map, &o.path, doc),
        None => {
            map.remove(&o.path);
            Ok(())
        }
        Some(Observed::Attachment { .. }) => Err(RESOURCE_INGEST_DEFERRED),
    }
}

fn is_config_or_lock(path: &str) -> bool {
    [
        mdbn_core::types::CONFIG_PATH,
        mdbn_core::types::LOCK_PATH,
        mdbn_core::types::PROVISION_LOCK_PATH,
    ]
    .contains(&path)
}

fn in_folder(path: &str, folder: &str) -> bool {
    path.strip_prefix(folder)
        .and_then(|rest| rest.strip_prefix('/'))
        .is_some_and(|rest| !rest.is_empty())
}

fn ops_for_observation(o: &Observation) -> Result<Vec<Op>, &'static str> {
    let mut ops = Vec::with_capacity(if o.moved_from.is_some() { 2 } else { 1 });
    if let Some(from) = &o.moved_from {
        ops.push(Op::ResourceDelete(ResourceDelete {
            path: from.clone(),
            base_revision: None,
        }));
    }
    ops.push(match &o.now {
        Some(Observed::Text(doc)) => Op::ResourcePut(ResourcePut {
            path: o.path.clone(),
            doc: Text::Inline(doc.clone()),
            base_revision: None,
            must_not_exist: None,
        }),
        None => Op::ResourceDelete(ResourceDelete {
            path: o.path.clone(),
            base_revision: None,
        }),
        Some(Observed::Attachment { .. }) => return Err(RESOURCE_INGEST_DEFERRED),
    });
    Ok(ops)
}

fn op_path(op: &Op) -> Option<&str> {
    match op {
        Op::ResourcePut(r) => Some(&r.path),
        Op::ResourceDelete(r) => Some(&r.path),
        _ => None,
    }
}

impl<S: Store> Replica<S> {
    /// Load the current confirmed + layer resource sources into a bounded map.
    fn load_current_resource_sources(
        &mut self,
    ) -> Result<Result<BTreeMap<String, String>, &'static str>, StoreError> {
        let mut sources = BTreeMap::new();
        let mut after = None::<String>;
        // A short page is not EOF; insist on an empty page and strict progress.
        loop {
            let paths = self.store.resource_paths_page(ResourcePathPage {
                after: after.as_deref(),
                prefix: None,
                limit: 64,
            })?;
            if paths.is_empty() {
                break;
            }
            for path in paths {
                if after.as_ref().is_some_and(|p| path <= *p) || path.len() > 4096 {
                    self.resource_ingest_paths.insert(0, path.clone());
                    return Ok(Err(RESOURCE_INGEST_DEFERRED));
                }
                if sources.len() >= INVENTORY {
                    self.resource_ingest_paths.insert(0, path.clone());
                    return Ok(Err(RESOURCE_INGEST_INVENTORY_LIMIT));
                }
                let Some(doc) = self.store.resource_bounded(&path, DOCUMENT)? else {
                    return Err(StoreError::Corrupt(
                        "resource inventory source missing".into(),
                    ));
                };
                let Some(text) = doc.text else {
                    self.resource_ingest_paths.insert(0, path.clone());
                    let reason = if doc.size > DOCUMENT as u64 {
                        RESOURCE_INGEST_DOCUMENT_LIMIT
                    } else {
                        RESOURCE_INGEST_DEFERRED
                    };
                    return Ok(Err(reason));
                };
                if doc.size != text.len() as u64 {
                    self.resource_ingest_paths.insert(0, path.clone());
                    return Ok(Err(RESOURCE_INGEST_DEFERRED));
                }
                if let Err(reason) = checked_insert(&mut sources, &path, &text) {
                    self.resource_ingest_paths.insert(0, path.clone());
                    return Ok(Err(reason));
                }
                after = Some(path);
            }
        }
        let mut touched = 0;
        for (path, value) in self.layer.resource_changes() {
            touched += 1;
            if touched > INVENTORY {
                self.resource_ingest_paths.insert(0, path.to_owned());
                return Ok(Err(RESOURCE_INGEST_INVENTORY_LIMIT));
            }
            if let Some(doc) = value {
                if let Err(reason) = checked_insert(&mut sources, path, doc) {
                    self.resource_ingest_paths.insert(0, path.to_owned());
                    return Ok(Err(reason));
                }
            } else {
                sources.remove(path);
            }
        }
        Ok(Ok(sources))
    }

    /// Known local paths involved in the last deferred resource ingestion.
    /// Diagnostic only: this does not identify each path as a cause.
    pub fn resource_ingest_paths(&self) -> Vec<String> {
        let mut seen = BTreeSet::new();
        self.resource_ingest_paths
            .iter()
            .filter(|path| seen.insert(path.as_str()))
            .cloned()
            .collect()
    }

    /// `Deferred` means no observation in this round was acknowledged.
    pub(super) async fn ingest_resource_set(
        &mut self,
        mut observations: Vec<Observation>,
    ) -> Result<IngestResources, StoreError> {
        self.check_apply_store_health()?;
        let current = self.layer.catalog().unwrap_or_else(|| self.catalog.clone());
        if !observations.iter().any(|o| {
            current.is_resource_path(&o.path)
                || o.moved_from
                    .as_ref()
                    .is_some_and(|p| current.is_resource_path(p))
        }) {
            return Ok(IngestResources::Ready(observations));
        }
        self.resource_ingest_paths.clear();
        self.resource_ingest_paths
            .extend(observations.iter().flat_map(|o| {
                std::iter::once(&o.path)
                    .chain(o.moved_from.iter())
                    .filter(|path| current.is_resource_path(path))
                    .cloned()
            }));
        self.store
            .defer_disk_observations(&observations.iter().map(|o| o.token).collect::<Vec<_>>())?;
        let current_resource_tokens: Vec<_> = observations
            .iter()
            .filter(|o| {
                current.is_resource_path(&o.path)
                    || o.moved_from
                        .as_ref()
                        .is_some_and(|p| current.is_resource_path(p))
            })
            .map(|o| o.token)
            .collect();
        self.store
            .defer_resource_observations(&current_resource_tokens)?;
        let mut sources = match self.load_current_resource_sources()? {
            Ok(sources) => sources,
            Err(reason) => return Ok(IngestResources::Deferred(reason)),
        };
        // Configuration defines the folders; never guess a publisher path.
        for o in &mut observations {
            if is_config_or_lock(&o.path) {
                self.resource_ingest_paths.push(o.path.clone());
                if o.now.is_some() {
                    let Some(text) = self
                        .store
                        .resource_observation_text_async(o, DOCUMENT)
                        .await?
                    else {
                        self.resource_ingest_paths.insert(0, o.path.clone());
                        return Ok(IngestResources::Deferred(RESOURCE_INGEST_DEFERRED));
                    };
                    self.check_apply_store_health()?;
                    o.now = Some(Observed::Text(text));
                }
                if let Err(reason) = apply(&mut sources, o) {
                    self.resource_ingest_paths.insert(0, o.path.clone());
                    return Ok(IngestResources::Deferred(reason));
                }
            }
        }
        let configured = Catalog::load(sources.iter().map(|(p, d)| (p.as_str(), d.as_str())));
        let configured_resource_tokens: Vec<_> = observations
            .iter()
            .filter(|o| {
                configured.is_resource_path(&o.path)
                    && !current.is_resource_path(&o.path)
                    && !o
                        .moved_from
                        .as_ref()
                        .is_some_and(|p| current.is_resource_path(p))
            })
            .map(|o| o.token)
            .collect();
        if !configured_resource_tokens.is_empty() {
            self.store
                .defer_resource_observations(&configured_resource_tokens)?;
        }
        for o in &mut observations {
            if current.is_resource_path(&o.path)
                || configured.is_resource_path(&o.path)
                || o.moved_from
                    .as_ref()
                    .is_some_and(|p| current.is_resource_path(p))
            {
                self.resource_ingest_paths.push(o.path.clone());
                if o.now.is_some() {
                    let Some(text) = self
                        .store
                        .resource_observation_text_async(o, DOCUMENT)
                        .await?
                    else {
                        self.resource_ingest_paths.insert(0, o.path.clone());
                        return Ok(IngestResources::Deferred(RESOURCE_INGEST_DEFERRED));
                    };
                    self.check_apply_store_health()?;
                    o.now = Some(Observed::Text(text));
                }
                if let Err(reason) = apply(&mut sources, o) {
                    self.resource_ingest_paths.insert(0, o.path.clone());
                    return Ok(IngestResources::Deferred(reason));
                }
            }
        }
        // Raw references are only candidate discovery. The final compiled
        // catalog, not these declarations, decides resource classification.
        let mut targets = BTreeSet::new();
        for (path, doc) in &sources {
            let Ok(refs) = definition_schema_refs(path, doc) else {
                self.resource_ingest_paths.insert(0, path.clone());
                return Ok(IngestResources::Deferred(RESOURCE_INGEST_DEFERRED));
            };
            for target in refs {
                if target.len() > 4096 {
                    self.resource_ingest_paths.insert(0, path.clone());
                    return Ok(IngestResources::Deferred(RESOURCE_INGEST_DEFERRED));
                }
                if targets.len() == INVENTORY {
                    self.resource_ingest_paths.insert(0, path.clone());
                    return Ok(IngestResources::Deferred(RESOURCE_INGEST_INVENTORY_LIMIT));
                }
                targets.insert(target);
            }
        }
        // One pass over the round, whatever its size: a first scan carries
        // every file in the folder beside its definitions.
        let mut found = BTreeMap::new();
        for (index, o) in observations.iter().enumerate() {
            if targets.contains(&o.path) && found.insert(o.path.clone(), index).is_some() {
                self.resource_ingest_paths.insert(0, o.path.clone());
                return Ok(IngestResources::Deferred(RESOURCE_INGEST_DEFERRED));
            }
        }
        for index in found.into_values() {
            let o = &mut observations[index];
            if o.now.is_some() {
                let Some(text) = self
                    .store
                    .resource_observation_text_async(o, DOCUMENT)
                    .await?
                else {
                    self.resource_ingest_paths.insert(0, o.path.clone());
                    return Ok(IngestResources::Deferred(RESOURCE_INGEST_DEFERRED));
                };
                self.check_apply_store_health()?;
                o.now = Some(Observed::Text(text));
            }
            if let Err(reason) = apply(&mut sources, o) {
                self.resource_ingest_paths.insert(0, o.path.clone());
                return Ok(IngestResources::Deferred(reason));
            }
        }
        let staged = Catalog::load(sources.iter().map(|(p, d)| (p.as_str(), d.as_str())));
        if !staged.is_valid()
            || staged
                .issues()
                .iter()
                .any(|i| i.severity == Severity::Error)
        {
            for issue in staged.issues().iter().rev() {
                if let Some(path) = &issue.location {
                    self.resource_ingest_paths.insert(0, path.clone());
                }
            }
            return Ok(IngestResources::Deferred(RESOURCE_INGEST_DEFERRED));
        }
        let mut selected = Vec::new();
        let mut selected_ops: Vec<Vec<Op>> = Vec::new();
        let mut rest = Vec::new();
        let mut seen = BTreeSet::new();
        let mut total_ops = 0usize;
        for o in observations {
            if current.is_resource_path(&o.path)
                || staged.is_resource_path(&o.path)
                || o.moved_from
                    .as_ref()
                    .is_some_and(|p| current.is_resource_path(p))
            {
                if !seen.insert(mdbn_core::paths::path_key(&o.path)) {
                    return Ok(IngestResources::Deferred(RESOURCE_INGEST_DEFERRED));
                }
                if let Some(from) = &o.moved_from
                    && (!current.is_resource_path(from)
                        || !seen.insert(mdbn_core::paths::path_key(from)))
                {
                    return Ok(IngestResources::Deferred(RESOURCE_INGEST_DEFERRED));
                }
                let item_ops = match ops_for_observation(&o) {
                    Ok(ops) => ops,
                    Err(reason) => return Ok(IngestResources::Deferred(reason)),
                };
                total_ops += item_ops.len();
                selected_ops.push(item_ops);
                selected.push(o);
            } else {
                rest.push(o);
            }
        }
        if selected.is_empty() {
            return Ok(IngestResources::Ready(rest));
        }
        if selected.len() > INVENTORY {
            self.resource_ingest_paths
                .insert(0, selected[INVENTORY].path.clone());
            return Ok(IngestResources::Deferred(RESOURCE_INGEST_INVENTORY_LIMIT));
        }
        // Partition into <= MAX_OPS mutations when a valid <= 1,024-resource
        // set exceeds the per-mutation op cap (e.g. fresh 1,001–1,024-type
        // folder). Coupled items (config/locks, contracts, referenced schemas,
        // deletes, moves) stay in the first batch; every intermediate prefix is
        // validated before submitting batch 1 so no partial broken catalog lands.
        let batches: Vec<Vec<usize>> = if total_ops <= OPERATIONS {
            vec![(0..selected.len()).collect()]
        } else {
            let mut coupled = Vec::new();
            let mut splittable = Vec::new();
            for (idx, o) in selected.iter().enumerate() {
                let is_coupled = is_config_or_lock(&o.path)
                    || o.now.is_none()
                    || o.moved_from.is_some()
                    || in_folder(&o.path, &current.settings().contracts_folder)
                    || in_folder(&o.path, &staged.settings().contracts_folder)
                    || targets.contains(&o.path);
                if is_coupled {
                    coupled.push(idx);
                } else {
                    splittable.push(idx);
                }
            }
            let coupled_ops: usize = coupled.iter().map(|&i| selected_ops[i].len()).sum();
            if coupled_ops > OPERATIONS {
                if let Some(&idx) = coupled.last() {
                    self.resource_ingest_paths
                        .insert(0, selected[idx].path.clone());
                }
                return Ok(IngestResources::Deferred(RESOURCE_INGEST_OPS_LIMIT));
            }
            let mut plan = Vec::new();
            let mut batch = coupled;
            let mut batch_ops = coupled_ops;
            for idx in splittable {
                let n = selected_ops[idx].len();
                if batch_ops + n > OPERATIONS {
                    plan.push(std::mem::take(&mut batch));
                    batch_ops = 0;
                }
                batch.push(idx);
                batch_ops += n;
            }
            if !batch.is_empty() {
                plan.push(batch);
            }
            let mut prefix_sources = match self.load_current_resource_sources()? {
                Ok(sources) => sources,
                Err(reason) => return Ok(IngestResources::Deferred(reason)),
            };
            let mut prev_catalog = current.clone();
            for batch_indices in &plan[..plan.len().saturating_sub(1)] {
                for &idx in batch_indices {
                    if let Err(reason) = apply(&mut prefix_sources, &selected[idx]) {
                        self.resource_ingest_paths
                            .insert(0, selected[idx].path.clone());
                        return Ok(IngestResources::Deferred(reason));
                    }
                }
                let next_catalog =
                    Catalog::load(prefix_sources.iter().map(|(p, d)| (p.as_str(), d.as_str())));
                let paths_valid = batch_indices.iter().all(|&idx| {
                    selected_ops[idx].iter().all(|op| {
                        op_path(op).is_none_or(|path| {
                            prev_catalog.is_resource_path(path)
                                || next_catalog.is_resource_path(path)
                        })
                    })
                });
                if !paths_valid
                    || !next_catalog.is_valid()
                    || next_catalog
                        .issues()
                        .iter()
                        .any(|i| i.severity == Severity::Error)
                {
                    if let Some(&idx) = batch_indices.first() {
                        self.resource_ingest_paths
                            .insert(0, selected[idx].path.clone());
                    }
                    return Ok(IngestResources::Deferred(RESOURCE_INGEST_OPS_LIMIT));
                }
                prev_catalog = std::sync::Arc::new(next_catalog);
            }
            plan
        };
        self.check_apply_store_health()?;
        if !self
            .store
            .resource_observation_batch_complete_async(&selected)
            .await?
        {
            return Ok(IngestResources::Deferred(RESOURCE_INGEST_DEFERRED));
        }
        self.check_apply_store_health()?;
        for o in &selected {
            if !self.store.resource_observation_current_async(o).await? {
                return Ok(IngestResources::Deferred(RESOURCE_INGEST_DEFERRED));
            }
            self.check_apply_store_health()?;
        }
        for (batch_pos, batch_indices) in batches.iter().enumerate() {
            let mut previous = BTreeMap::new();
            let mut ops = Vec::new();
            let mut tokens = Vec::with_capacity(batch_indices.len());
            for &idx in batch_indices {
                let o = &selected[idx];
                let key = DiskKey::Resource(o.path.clone());
                previous
                    .entry(key.clone())
                    .or_insert_with(|| self.before.get(&key).cloned());
                if let Some(from) = &o.moved_from {
                    let key = DiskKey::Resource(from.clone());
                    previous
                        .entry(key.clone())
                        .or_insert_with(|| self.before.get(&key).cloned());
                }
                self.before.insert(
                    DiskKey::Resource(o.path.clone()),
                    match &o.now {
                        Some(Observed::Text(doc)) => Some(Shown {
                            path: o.path.clone(),
                            rev: rev(doc),
                        }),
                        _ => None,
                    },
                );
                if let Some(from) = &o.moved_from {
                    self.before.insert(DiskKey::Resource(from.clone()), None);
                }
                ops.extend(std::mem::take(&mut selected_ops[idx]));
                tokens.push(o.token);
            }
            let mutation = self.capture(ops, Source::Api);
            let receipt = self.queue_resource_observations(mutation, tokens)?;
            if receipt.state != ReceiptState::Pending && receipt.state != ReceiptState::Confirmed {
                let remaining_tokens: Vec<_> = batches[batch_pos..]
                    .iter()
                    .flatten()
                    .map(|&idx| selected[idx].token)
                    .collect();
                self.store
                    .resource_observation_refused(&remaining_tokens, receipt.mutation)?;
                for (key, shown) in previous {
                    if let Some(shown) = shown {
                        self.before.insert(key, shown);
                    } else {
                        self.before.remove(&key);
                    }
                }
                return Ok(IngestResources::Deferred(RESOURCE_INGEST_DEFERRED));
            }
            self.pump();
            self.check_apply_store_health()?;
        }
        let own_refusal = self
            .incidents
            .get(&mdbn_wire::client::IncidentKind::Integrity.value())
            .is_some_and(|incident| {
                matches!(&incident.details, Some(mdbn_wire::common::Value::Text(message)) if is_resource_ingest_deferred(message))
            });
        if own_refusal {
            self.clear_incident(mdbn_wire::client::IncidentKind::Integrity);
        }
        self.resource_ingest_paths.clear();
        Ok(IngestResources::Ready(rest))
    }
}
