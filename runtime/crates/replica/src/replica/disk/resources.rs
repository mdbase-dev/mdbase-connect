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

impl<S: Store> Replica<S> {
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
                    return Ok(IngestResources::Deferred(RESOURCE_INGEST_DEFERRED));
                }
                if sources.len() >= INVENTORY {
                    self.resource_ingest_paths.insert(0, path.clone());
                    return Ok(IngestResources::Deferred(RESOURCE_INGEST_INVENTORY_LIMIT));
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
                    return Ok(IngestResources::Deferred(reason));
                };
                if doc.size != text.len() as u64 {
                    self.resource_ingest_paths.insert(0, path.clone());
                    return Ok(IngestResources::Deferred(RESOURCE_INGEST_DEFERRED));
                }
                if let Err(reason) = checked_insert(&mut sources, &path, &text) {
                    self.resource_ingest_paths.insert(0, path.clone());
                    return Ok(IngestResources::Deferred(reason));
                }
                after = Some(path);
            }
        }
        let mut touched = 0;
        for (path, value) in self.layer.resource_changes() {
            touched += 1;
            if touched > INVENTORY {
                self.resource_ingest_paths.insert(0, path.to_owned());
                return Ok(IngestResources::Deferred(RESOURCE_INGEST_INVENTORY_LIMIT));
            }
            if let Some(doc) = value {
                if let Err(reason) = checked_insert(&mut sources, path, doc) {
                    self.resource_ingest_paths.insert(0, path.to_owned());
                    return Ok(IngestResources::Deferred(reason));
                }
            } else {
                sources.remove(path);
            }
        }
        // Configuration defines the folders; never guess a publisher path.
        for o in &mut observations {
            if [
                mdbn_core::types::CONFIG_PATH,
                mdbn_core::types::LOCK_PATH,
                mdbn_core::types::PROVISION_LOCK_PATH,
            ]
            .contains(&o.path.as_str())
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
        let mut rest = Vec::new();
        let mut seen = BTreeSet::new();
        let mut ops = Vec::new();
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
                if let Some(from) = &o.moved_from {
                    if !current.is_resource_path(from)
                        || !seen.insert(mdbn_core::paths::path_key(from))
                    {
                        return Ok(IngestResources::Deferred(RESOURCE_INGEST_DEFERRED));
                    }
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
                    Some(Observed::Attachment { .. }) => {
                        return Ok(IngestResources::Deferred(RESOURCE_INGEST_DEFERRED));
                    }
                });
                if ops.len() > OPERATIONS {
                    self.resource_ingest_paths.insert(0, o.path.clone());
                    return Ok(IngestResources::Deferred(RESOURCE_INGEST_OPS_LIMIT));
                }
                selected.push(o);
            } else {
                rest.push(o);
            }
        }
        if selected.is_empty() {
            return Ok(IngestResources::Ready(rest));
        }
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
        let mut previous = BTreeMap::new();
        for o in &selected {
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
        }
        let tokens = selected.iter().map(|o| o.token).collect::<Vec<_>>();
        let mutation = self.capture(ops, Source::Api);
        let receipt = self.queue_resource_observations(mutation, tokens.clone())?;
        if receipt.state != ReceiptState::Pending && receipt.state != ReceiptState::Confirmed {
            self.store
                .resource_observation_refused(&tokens, receipt.mutation)?;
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
