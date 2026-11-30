//! Ordinary holders have no resource receipt. Capture their exact source for backup,
//! then let the pack create its new resource with the original create-only CAS.
use super::*;

use crate::packs::{Action, Mode, PackStatus};

pub(super) fn stage_schema_files(
    overlay: &mut Overlay<'_>,
    pack: &CollectionSetupTypePack,
    assessment: &mut Assessment,
    adopt: &BTreeMap<String, Hash>,
    backup_files: &mut Vec<StoredFile>,
    operations: &mut Vec<Op>,
) -> Result<(), Box<Issue>> {
    for (resource, row) in pack.pack.resources.iter().zip(&mut assessment.resources) {
        if resource.kind != "schema"
            || resource.mode != Mode::Managed
            || row.action != Action::Create
        {
            continue;
        }
        let Some(history) = packs::history::predecessor(&pack.pack.id, resource) else {
            continue;
        };
        let Some(PathHolder::File(id)) = overlay.at_path_key(&crate::paths::path_key(&row.target))
        else {
            continue;
        };
        let file = overlay.file(&id).ok_or_else(unavailable)?;
        if file.kind != FileKind::Ordinary
            || file.path != row.target
            || identical_ordinary(&file, &resource.document).is_some()
        {
            continue;
        }
        let digest = file.content.plain_hash();
        row.live = Some(digest);
        if !history.matches(digest) && adopt.get(&row.target) != Some(&digest) {
            row.action = Action::Conflict;
            row.document = None;
            row.reason = Some(format!(
                "{}: review the existing schema before upgrading",
                row.target
            ));
            assessment.status = PackStatus::Conflict;
            continue;
        }
        if file.content.size() > RECORD_SOURCE_CAP_BYTES {
            return Err(limit());
        }
        overlay.apply_effect(&Effect::RemoveFile {
            id,
            path: file.path.clone(),
        });
        operations.push(Op::FileDelete(FileDelete {
            id,
            if_revision: Some(digest),
            base: None,
        }));
        backup_files.push(file);
        row.action = Action::Update;
    }
    Ok(())
}
