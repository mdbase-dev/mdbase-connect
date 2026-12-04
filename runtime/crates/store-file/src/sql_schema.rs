//! Ordered migrations of the per-collection SQLite database. They never
//! destroy authoritative rows; a derived index may be dropped for rebuild.
//! Schema/codec changes belong here; replica-derived metadata has its own version.

use super::{SCHEMA, corrupt, idx_err, st, staging_schema};
use crate::index::{Batch, BatchMode, IndexStorage, SqlValue};
use mdbn_replica::store::{StoreError, StoreResult};

const VERSION: i64 = 4;

pub(super) fn migrate(index: &mut impl IndexStorage) -> StoreResult<()> {
    let result = index
        .run(&Batch {
            mode: BatchMode::Autocommit,
            stmts: vec![st("PRAGMA user_version", vec![])],
        })
        .map_err(idx_err)?;
    let version = match result.as_slice() {
        [row] if row.columns == 1 => match row.values.as_slice() {
            [SqlValue::Integer(v)] if *v >= 0 => *v,
            _ => return Err(corrupt("schema version")),
        },
        _ => return Err(corrupt("schema version result")),
    };
    if version > VERSION {
        // Not corruption: in particular, callers must NOT reset this database.
        return Err(StoreError::Io(format!(
            "SQL store schema version {version} is newer than supported version {VERSION}; upgrade the runtime"
        )));
    }
    // Derived tables a runtime of this schema version may lack; see
    // `sql_fields::BODY_SCHEMA` and `sql_fields::MTIME_SCHEMA`.
    let mut stmts: Vec<_> = crate::sql_fields::BODY_SCHEMA
        .iter()
        .chain(crate::sql_fields::MTIME_SCHEMA)
        .map(|s| st(s, vec![]))
        .collect();
    if version == VERSION {
        return index
            .run(&Batch {
                mode: BatchMode::Transaction,
                stmts,
            })
            .map(|_| ())
            .map_err(idx_err);
    }
    for next in version + 1..=VERSION {
        match next {
            // Version zero includes both fresh databases and the unversioned
            // deployed schema. IF NOT EXISTS adopts every existing row in place.
            1 => stmts.extend(
                SCHEMA
                    .iter()
                    .chain(crate::sql_fields::SCHEMA)
                    .chain(crate::sql_bases::SCHEMA)
                    .chain(super::tail::SCHEMA)
                    .map(|s| st(s, vec![]))
                    .chain(staging_schema().iter().map(|s| st(s, vec![]))),
            ),
            // The field index orders ties by path (it ordered them by ID).
            2 => stmts.extend(
                crate::sql_fields::FIELD_SCHEMA
                    .iter()
                    .map(|s| st(s, vec![])),
            ),
            3 => stmts.push(st(
                "CREATE TABLE IF NOT EXISTS st_editor_write(kind INTEGER NOT NULL, key BLOB NOT NULL, row BLOB NOT NULL, PRIMARY KEY(kind,key)) WITHOUT ROWID",
                vec![],
            )),
            // Editor path rows append the room-file bit. The decoder adopts v3 rows
            // in place; older writers must decline the new codec.
            4 => (),
            _ => unreachable!("missing SQL store migration"),
        }
    }
    stmts.push(st(&format!("PRAGMA user_version={VERSION}"), vec![]));
    // Every pending step and the version commit together, never the version
    // ahead of a failed migration.
    index
        .run(&Batch {
            mode: BatchMode::Transaction,
            stmts,
        })
        .map_err(idx_err)?;
    Ok(())
}
