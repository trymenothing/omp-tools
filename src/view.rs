use std::collections::HashSet;
use std::fmt::Write as _;
use std::ops::Range;
use std::path::Path;
use std::time::Duration;

use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use similar::{DiffTag, TextDiff};

use crate::{Caller, Session, files, utf8};

/// Coordinates always describe the file before this splice.
#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Splice {
    pub old: Range<usize>,
    pub len: usize,
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Transition {
    pub splices: Vec<Splice>,
    // A diff is a possible alignment, not proof of identity.
    uncertain: Vec<Range<usize>>,
    external: bool,
}

impl Transition {
    pub(super) fn known(splices: Vec<Splice>) -> Self {
        Self { splices, uncertain: vec![], external: false }
    }

    pub(super) fn between(before: &str, after: &str) -> Self {
        let old: Vec<_> = files::lines(files::body(before)).collect();
        let new: Vec<_> = files::lines(files::body(after)).collect();
        let diff = TextDiff::configure().timeout(Duration::from_secs(2)).diff_slices(&old, &new);
        let mut splices = Vec::new();
        let mut uncertain = Vec::new();
        let removed: HashSet<_> = diff
            .ops()
            .iter()
            .filter(|op| op.tag() != DiffTag::Equal)
            .flat_map(|op| old.get(op.old_range()).unwrap_or_default())
            .collect();
        let added: HashSet<_> = diff
            .ops()
            .iter()
            .filter(|op| op.tag() != DiffTag::Equal)
            .flat_map(|op| new.get(op.new_range()).unwrap_or_default())
            .collect();
        let reordered = removed.intersection(&added).any(|line| !line.trim().is_empty());
        for op in diff.ops() {
            let a = op.old_range();
            let b = op.new_range();
            if op.tag() == DiffTag::Equal {
                if a.start != b.start && (reordered || a.len() == 1) {
                    uncertain.push(a);
                } else {
                    for (i, line) in a.clone().zip(old.get(a).unwrap_or_default()) {
                        if added.contains(line) || removed.contains(line) {
                            uncertain.push(i..i + 1);
                        }
                    }
                }
                continue;
            }
            splices.push(Splice { old: a, len: b.len() });
        }
        Self { splices, uncertain, external: true }
    }

    fn advance(&self, range: &mut Range<usize>) -> bool {
        let mut safe = !self.uncertain.iter().any(|r| touches(range, r));
        for splice in self.splices.iter().rev() {
            let old = &splice.old;
            if range.start == range.end && range.start >= old.start && range.start <= old.end {
                if self.external
                    || old.is_empty()
                    || (range.start > old.start && range.start < old.end)
                {
                    safe = false;
                }
                let edge =
                    if range.start == old.start { old.start } else { old.start + splice.len };
                *range = edge..edge;
            } else if range.start >= old.end {
                *range = range.start - old.len() + splice.len..range.end - old.len() + splice.len;
            } else if range.end > old.start {
                safe &= !self.external
                    && splice.len > 0
                    && range.start <= old.start
                    && range.end >= old.end;
                range.start = range.start.min(old.start);
                range.end = range.end.max(old.end) - old.len() + splice.len;
            }
        }
        safe
    }

    pub(super) fn project(&self, mut range: Range<usize>) -> Result<Range<usize>, Range<usize>> {
        if self.advance(&mut range) { Ok(range) } else { Err(range) }
    }
}

fn touches(range: &Range<usize>, other: &Range<usize>) -> bool {
    if range.is_empty() {
        return range.start >= other.start && range.start <= other.end;
    }
    range.start < other.end && range.end > other.start
}

#[derive(Serialize, Deserialize)]
pub(super) struct Coordinates {
    pub count: usize,
    #[serde(default)]
    lost: bool,
    changes: Vec<Transition>,
    shown: Vec<Range<usize>>,
}

impl Coordinates {
    fn fresh(text: &str) -> Self {
        Self {
            count: files::lines(files::body(text)).count(),
            lost: false,
            changes: vec![],
            shown: vec![],
        }
    }

    pub(super) fn externally_changed(&self) -> bool {
        self.changes.iter().any(|change| change.external)
    }

    pub(super) fn locate(&self, mut range: Range<usize>) -> Result<Range<usize>, Range<usize>> {
        let mut safe = range.start <= range.end && range.end <= self.count;
        if !safe {
            return Err(self.count..self.count);
        }
        for step in &self.changes {
            safe &= step.advance(&mut range);
        }
        if safe { Ok(range) } else { Err(range) }
    }

    // Trace an unchanged prefix up to the next splice, or the complete
    // replacement if the first line is inside a changed block.
    fn segment(&self, range: &Range<usize>) -> (usize, bool) {
        let mut start = range.start;
        let mut len = range.len();
        for step in &self.changes {
            for splice in step.splices.iter().rev() {
                if start >= splice.old.end {
                    start = start - splice.old.len() + splice.len;
                } else if start >= splice.old.start {
                    return (len.min(splice.old.end - start), true);
                } else {
                    len = len.min(splice.old.start - start);
                }
            }
        }
        (len, false)
    }

    pub(super) fn shifts(&self) -> String {
        if self.changes.is_empty() {
            return String::new();
        }
        let mut out = String::new();
        for mut remaining in self.shown.iter().cloned() {
            while !remaining.is_empty() {
                let (len, changed) = self.segment(&remaining);
                let old = remaining.start..remaining.start + len;
                remaining.start += len;
                let (now, label) = match self.locate(old.clone()) {
                    Ok(now) if !changed && now == old => continue,
                    Ok(now) if !changed => (now, ""),
                    Ok(now) | Err(now) => (now, " changed"),
                };
                let dest = if now.is_empty() { "deleted".to_owned() } else { display(&now) };
                let _result = writeln!(out, "{} → {dest}{label}", display(&old));
                if out.len() > 1024 {
                    out.push_str("Further changes omitted; reread affected ranges.");
                    return out;
                }
            }
        }
        out.trim_end().into()
    }
}

pub(super) fn display(r: &Range<usize>) -> String {
    if r.len() == 1 {
        r.end.to_string()
    } else {
        format!("{}–{}", r.start + 1, r.end)
    }
}

#[derive(Serialize, Deserialize)]
pub(super) struct View {
    pub text: String,
    model: Coordinates,
    pending: Option<(String, Coordinates)>,
    python: Option<Coordinates>,
}

pub(super) fn forget(db: &Connection, path: &Path) -> Result<()> {
    db.execute("INSERT OR REPLACE INTO views(path,state) VALUES (?,NULL)", [utf8(path)?])?;
    Ok(())
}

impl View {
    pub(super) fn load(session: &Session, path: &Path, text: &str, writing: bool) -> Result<Self> {
        let row: Option<Option<String>> = session
            .db
            .query_row("SELECT state FROM views WHERE path=?", [utf8(path)?], |r| r.get(0))
            .optional()?;
        let mut view = if let Some(Some(json)) = row {
            serde_json::from_str::<Self>(&json)?
        } else {
            let mut view = Self::fresh(text);
            view.model.lost = row.is_some() || session.recovering;
            view
        };
        if let Some((batch, c)) = view.pending.take() {
            if batch == session.batch {
                view.pending = Some((batch, c));
            } else {
                view.model = c;
            }
        }
        ensure!(
            !writing || !view.coordinates(&session.caller).lost,
            "Address mapping lost for {}; use read (direct or Python), then edit in the next batch",
            path.display()
        );
        if view.text != text {
            view.apply(Transition::between(&view.text, text), text);
        }
        Ok(view)
    }

    pub(super) fn fresh(text: &str) -> Self {
        Self { text: text.into(), model: Coordinates::fresh(text), pending: None, python: None }
    }

    pub(super) fn save(&self, db: &Connection, path: &Path) -> Result<()> {
        db.execute(
            "INSERT OR REPLACE INTO views(path,state) VALUES (?,?)",
            params![utf8(path)?, serde_json::to_string(self)?],
        )?;
        Ok(())
    }

    pub(super) fn coordinates(&mut self, caller: &Caller) -> &Coordinates {
        match caller {
            Caller::Model => &self.model,
            Caller::Python => self.python.get_or_insert_with(|| Coordinates::fresh(&self.text)),
        }
    }

    pub(super) fn publish_read(&mut self, session: &Session, shown: Vec<Range<usize>>) {
        if matches!(session.caller, Caller::Python) && self.model.lost && self.pending.is_none() {
            // Recover only missing coordinates. A script need not return the text it reads.
            self.pending = Some((session.batch.clone(), Coordinates::fresh(&self.text)));
        }
        self.publish(session, shown);
    }

    pub(super) fn publish(&mut self, session: &Session, mut shown: Vec<Range<usize>>) {
        let mut current = Coordinates::fresh(&self.text);
        match session.caller {
            Caller::Python => self.python = Some(current),
            Caller::Model => {
                let previous = self.pending.as_ref().map_or(&self.model, |(_, c)| c);
                for mut remaining in previous.shown.iter().cloned() {
                    while !remaining.is_empty() {
                        let (len, _) = previous.segment(&remaining);
                        let start = remaining.start;
                        remaining.start += len;
                        if let Ok(range) = previous.locate(start..remaining.start) {
                            shown.push(range);
                        }
                    }
                }
                shown.sort_by_key(|r| r.start);
                for range in shown {
                    if let Some(last) = current.shown.last_mut()
                        && range.start < last.end
                    {
                        last.end = last.end.max(range.end);
                    } else if !range.is_empty() {
                        current.shown.push(range);
                    }
                }
                self.pending = Some((session.batch.clone(), current));
            }
        }
    }

    pub(super) fn apply(&mut self, step: Transition, text: &str) {
        if let Some((_, view)) = &mut self.pending {
            view.changes.push(step.clone());
        }
        if let Some(view) = &mut self.python {
            view.changes.push(step.clone());
        }
        self.model.changes.push(step);
        text.clone_into(&mut self.text);
    }
}
