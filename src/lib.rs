//! Stateful source views and file changes shared by tool front ends.

mod address;
mod edit;
mod files;
mod logs;
mod outline;
mod patch;
mod read;
mod sources;
mod sqlite;
mod view;
pub mod workspace;
mod xlsx;

use std::fs::{File, OpenOptions};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

pub use logs::{Hit, Start};

const LIMIT: usize = 16 * 1024;
const MAX_SOURCE: usize = 16 * 1024 * 1024;

#[derive(Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Caller {
    #[default]
    Model,
    // Already-running OMP processes keep the old adapter loaded across engine rebuilds.
    #[serde(alias = "lua")]
    Python,
}

#[derive(Deserialize)]
pub struct Request {
    pub batch: String,
    pub checkpoint: Option<Checkpoint>,
    #[serde(default)]
    pub caller: Caller,
    #[serde(flatten)]
    pub operation: Operation,
}

/// Last completed call on the host's active branch and this call's ID.
#[derive(Deserialize)]
pub struct Checkpoint {
    pub previous: Option<String>,
    pub call: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Operation {
    Read(String),
    Edit(String),
    /// OMP owns the transcript, not the file store.
    Transcript(String),
    Begin(Start),
    Record {
        reference: String,
        text: String,
    },
    Search(Vec<Hit>),
}

#[derive(Serialize, Default)]
pub struct Output {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paths: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edit: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diff: Option<String>,
    pub native: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub document: Option<String>,
}

impl Output {
    fn text(text: String) -> Self {
        Self { text, ..Self::default() }
    }
}

struct Session {
    db: Connection,
    batch: String,
    caller: Caller,
    budget: usize,
    recovering: bool,
}

/// `database` belongs to one chat in a private directory. Use one batch ID
/// per assistant reply, including when a call within that reply fails.
pub fn execute(database: &Path, request: Request) -> Result<Output> {
    ensure!(!request.batch.is_empty(), "Missing tool batch ID");
    let lock = private_file(&database.with_extension("lock"))?;
    lock.lock()?;
    let _database = private_file(database)?;
    let db = Connection::open(database)?;
    db.execute_batch(include_str!("schema.sql"))?;
    let mut session = Session {
        db,
        caller: request.caller,
        batch: request.batch,
        budget: LIMIT,
        recovering: false,
    };
    if let Some(checkpoint) = request.checkpoint {
        session.sync(&checkpoint)?;
    } else {
        session.recovering = session.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM checkpoint WHERE undo_floor IS NOT NULL)",
            [],
            |r| r.get(0),
        )?;
    }
    session.check_interrupted()?;
    match request.operation {
        Operation::Read(path) => session.read(&path),
        Operation::Edit(patch) => session.edit(&patch),
        Operation::Transcript(text) => session.present(text),
        Operation::Begin(kind) => session.begin(kind),
        Operation::Record { reference, text } => session.record(&reference, &text),
        Operation::Search(hits) => session.search(&hits),
    }
}

fn private_file(path: &Path) -> Result<File> {
    Ok(OpenOptions::new().create(true).append(true).mode(0o600).open(path)?)
}

impl Session {
    fn sync(&mut self, checkpoint: &Checkpoint) -> Result<()> {
        let tx = self.db.transaction()?;
        let last: Option<(String, String, Option<i64>)> = tx
            .query_row("SELECT batch,call,undo_floor FROM checkpoint", [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .optional()?;
        let mut floor = last.as_ref().and_then(|row| row.2);
        let continuing = last.as_ref().map_or(checkpoint.previous.is_none(), |(batch, call, _)| {
            batch == &self.batch || Some(call) == checkpoint.previous.as_ref()
        });
        if !continuing {
            tx.execute("DELETE FROM views", [])?;
            floor = Some(tx.query_row("SELECT coalesce(max(id),0) FROM edits", [], |r| r.get(0))?);
            if last.is_none() {
                // Forked or missing store. Do not reuse the short numbers
                // still present in the inherited transcript.
                tx.execute_batch(
                    "INSERT INTO sqlite_sequence(name,seq) VALUES
                    ('cache',1000000000 + (random() & 1099511627775)),
                    ('edits',1000000000 + (random() & 1099511627775)),
                    ('searches',1000000000 + (random() & 1099511627775));
                    INSERT INTO logs(kind,number) VALUES
                    ('cmd',1000000000 + (random() & 1099511627775)),
                    ('eval',1000000000 + (random() & 1099511627775))",
                )?;
            }
        }
        tx.execute(
            "INSERT OR REPLACE INTO checkpoint VALUES (1,?,?,?)",
            params![self.batch, checkpoint.call, floor],
        )?;
        tx.commit()?;
        self.recovering = floor.is_some();
        Ok(())
    }

    fn check_interrupted(&self) -> Result<()> {
        let paths: Option<String> =
            self.db.query_row("SELECT paths FROM pending", [], |r| r.get(0)).optional()?;
        let Some(paths) = paths else { return Ok(()) };
        let tx = self.db.unchecked_transaction()?;
        for path in serde_json::from_str::<Vec<PathBuf>>(&paths)? {
            view::forget(&tx, &path)?;
        }
        tx.execute("DELETE FROM pending", [])?;
        tx.commit()?;
        anyhow::bail!(
            "Previous edit interrupted. Outcome unknown for {paths}. Inspect files before editing; no changes replayed."
        )
    }

    fn cache(&self, text: &str) -> Result<String> {
        Ok(format!("read://{}", self.snapshot(text)?))
    }

    fn snapshot(&self, text: &str) -> Result<i64> {
        ensure!(text.len() <= MAX_SOURCE * 2, "View exceeds 32 MiB; narrow the selection");
        let tx = self.db.unchecked_transaction()?;
        let id = tx.query_row(
            "INSERT INTO cache(body, bytes) VALUES (?, ?) RETURNING id",
            params![text, i64::try_from(text.len())?],
            |r| r.get::<_, i64>(0),
        )?;
        tx.execute(
            "DELETE FROM cache WHERE id IN (SELECT id FROM
            (SELECT id, sum(bytes) OVER (ORDER BY id DESC) AS total FROM cache)
            WHERE total > 67108864)",
            [],
        )?;
        tx.commit()?;
        Ok(id)
    }
}

fn utf8(path: &Path) -> Result<&str> {
    path.to_str().context("Non-UTF-8 path")
}
