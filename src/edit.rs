use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, params};
use similar::TextDiff;

use crate::files::{self, Change, File, absolute};
use crate::patch::{Action, Edit, FilePatch, Patch, Target};
use crate::view::{self, Coordinates, Splice, Transition, View};
use crate::{Caller, LIMIT, MAX_SOURCE, Output, Session, utf8};

struct Plan {
    change: Change,
    view: View,
}

fn save_view(change: &Change, mut view: View, db: &Connection) -> Result<()> {
    let next = change.after();
    if let Some(old) = change.before()
        && next.is_none_or(|f| f.path != old.path)
    {
        view::forget(db, &old.path)?;
    }
    if let Change::Update { after, splices, .. } = change {
        view.apply(Transition::known(splices.clone()), &after.text);
    }
    if let Some(file) = next {
        view.save(db, &file.path)?;
    }
    Ok(())
}

struct Replacement {
    range: Range<usize>,
    text: String,
}

fn ending(line: &str) -> Option<&'static str> {
    ["\r\n", "\n", "\r"].into_iter().find(|eol| line.ends_with(eol))
}

impl Edit {
    fn requested(&self, count: usize) -> Range<usize> {
        match self.target {
            Target::Insert(n) => n..n,
            Target::Replace(lines) => lines.range(count),
            Target::Literal(n, _) => n - 1..n,
        }
    }

    fn replace(self, range: Range<usize>, lines: &[&str]) -> Result<Replacement> {
        let old = lines.get(range.clone()).context("Line disappeared")?;
        let eol = old
            .first()
            .and_then(|line| ending(line))
            .or_else(|| lines.first().and_then(|line| ending(line)))
            .unwrap_or("\n");
        let mut text = String::new();
        if let Target::Literal(_, needle) = self.target {
            ensure!(range.len() == 1, "Address is no longer a single line");
            let line = old.first().context("Line disappeared")?;
            let rest = line.trim_end_matches(['\r', '\n']);
            ensure!(
                rest.find(&needle).is_some() && rest.find(&needle) == rest.rfind(&needle),
                "Expected one occurrence of {needle:?}"
            );
            text = line.replacen(&needle, &self.lines.join(eol), 1);
        } else {
            for (i, line) in self.lines.iter().enumerate() {
                text.push_str(line);
                let last = i + 1 == self.lines.len();
                if last
                    && range.end == lines.len()
                    && !line.is_empty()
                    && lines.last().is_some_and(|line| ending(line).is_none())
                {
                    break;
                }
                let replaced = if last { old.last() } else { old.get(i) };
                text.push_str(replaced.and_then(|line| ending(line)).unwrap_or(eol));
            }
        }
        Ok(Replacement { range, text })
    }
}

fn apply(file: &File, mut edits: Vec<Replacement>) -> Result<(String, Vec<Splice>)> {
    edits.sort_by_key(|e| (e.range.start, e.range.end));
    let lines: Vec<_> = file.lines().collect();
    let mut result = String::new();
    let mut cursor = 0;
    let mut splices: Vec<Splice> = Vec::new();
    for edit in edits {
        let old = edit.range;
        ensure!(
            cursor <= old.start && old.end <= lines.len() && old.start <= old.end,
            "Overlapping or invalid selections in {}",
            file.path.display()
        );
        ensure!(
            !old.is_empty() || !splices.last().is_some_and(|s| s.old == old),
            "Multiple insertions at the same boundary"
        );
        result.extend(lines.get(cursor..old.start).context("Invalid range")?.iter().copied());
        if !result.is_empty() && ending(&result).is_none() && !edit.text.is_empty() {
            result.push_str(lines.first().and_then(|line| ending(line)).unwrap_or("\n"));
        }
        result.push_str(&edit.text);
        cursor = old.end;
        splices.push(Splice { old, len: files::lines(&edit.text).count() });
    }
    result.extend(lines.get(cursor..).context("Missing tail")?.iter().copied());
    if file.text.starts_with('\u{feff}') {
        result.insert(0, '\u{feff}');
    }
    // At a splice boundary a bare CR and an empty LF line can fuse into
    // CRLF. Never publish coordinates or an undo record for a lost line.
    let count = splices.iter().fold(lines.len(), |n, s| n - s.old.len() + s.len);
    ensure!(
        files::lines(files::body(&result)).count() == count,
        "Edit would merge line boundaries"
    );
    Ok((result, splices))
}

fn conflict(
    session: &Session,
    path: &Path,
    view: &mut View,
    address: (&str, &str),
    range: &Range<usize>,
) -> anyhow::Error {
    let (address, why) = address;
    let first = range.start.saturating_sub(2);
    let mut text = format!("{} {address}: {why}\n", path.display());
    if range.is_empty() && range.start == 0 {
        text.push_str("Current boundary: start of file\n");
    } else if range.is_empty() {
        let _result = writeln!(text, "Current boundary after line {}", range.start);
    } else {
        let _result = writeln!(text, "Current region: {}", view::display(range));
    }
    let mut end = first;
    for (i, line) in files::lines(files::body(&view.text))
        .enumerate()
        .take(range.end.saturating_add(2))
        .skip(first)
    {
        let line = line.trim_end_matches(['\r', '\n']);
        if text.len() + line.len() > LIMIT - 100 {
            text.push_str("[excerpt truncated; read the file]\n");
            break;
        }
        let _result = writeln!(text, "{}  {line}", i + 1);
        end = i + 1;
    }
    view.publish(session, std::iter::once(first..end).collect());
    if let Err(e) = view.save(session.db, path) {
        return e;
    }
    anyhow::anyhow!(text)
}

fn resolve(view: &Coordinates, edit: &Edit) -> Result<Range<usize>, Range<usize>> {
    let request = edit.requested(view.count);
    if request.is_empty() && !matches!(edit.target, Target::Insert(_)) {
        return Err(request);
    }
    view.locate(request)
}

impl Session<'_> {
    fn update(
        &self,
        before: File,
        mut view: View,
        destination: Option<&Path>,
        edits: Vec<Edit>,
    ) -> Result<Plan> {
        let mut changes = Vec::new();
        let lines: Vec<_> = before.lines().collect();
        for edit in edits {
            let address = edit.address.clone();
            let range = resolve(view.coordinates(&self.caller), &edit).map_err(|at| {
                conflict(
                    self,
                    &before.path,
                    &mut view,
                    (&address, "Changed, deleted or ambiguous address"),
                    &at,
                )
            })?;
            changes.push(edit.replace(range.clone(), &lines).map_err(|e| {
                conflict(self, &before.path, &mut view, (&address, &e.to_string()), &range)
            })?);
        }
        let (text, splices) = apply(&before, changes)?;
        let path = destination.map(absolute).transpose()?.unwrap_or_else(|| before.path.clone());
        ensure!(destination.is_none() || path != before.path, "Move needs a new path");
        let after = File { path, text, mode: before.mode };
        Ok(Plan { view, change: Change::Update { before, after, splices } })
    }

    fn plan(&self, file: FilePatch) -> Result<Plan> {
        let path = absolute(&file.path)?;
        if let Action::Create(text) = file.action {
            let view = View::fresh(&text);
            return Ok(Plan { view, change: Change::Create(File { path, text, mode: 0o600 }) });
        }
        let before = File::load(&path)?;
        let mut view = View::load(self, &path, &before.text, true)?;
        if let Action::Update { destination, edits } = file.action {
            return self.update(before, view, destination.as_deref(), edits);
        }
        let coords = view.coordinates(&self.caller);
        if coords.externally_changed() {
            return Err(conflict(
                self,
                &before.path,
                &mut view,
                ("@-", "File changed"),
                &(0..before.lines().count()),
            ));
        }
        Ok(Plan { view, change: Change::Delete(before) })
    }

    fn resume(&self, id: &str, files: &[FilePatch]) -> Result<Vec<Plan>> {
        ensure!(matches!(self.caller, Caller::Model), "Use a direct edit to resume a patch");
        let (paths, changes): (String, String) = self
            .db
            .query_row(
                "DELETE FROM draft WHERE token=? AND cwd=? RETURNING rejected,changes",
                params![id, utf8(&std::env::current_dir()?)?],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .context("Draft unavailable. Resend the full patch")?;
        let rejected: BTreeSet<PathBuf> = serde_json::from_str(&paths)?;
        ensure!(
            files.iter().map(|f| f.path.clone()).collect::<BTreeSet<_>>() == rejected,
            "Expected exactly the rejected paths. Resend the full patch"
        );
        let mut plans = Vec::new();
        for change in serde_json::from_str::<Vec<Change>>(&changes)? {
            // The bytes are frozen and checked by commit, but intervening reads
            // can have published new coordinates for a retained file.
            let view = if let Some(before) = change.before() {
                View::load(self, &before.path, &before.text, true)?
            } else {
                View::fresh(&change.after().context("Missing created file")?.text)
            };
            plans.push(Plan { change, view });
        }
        Ok(plans)
    }

    fn prepare(&self, files: Vec<FilePatch>, mut plans: Vec<Plan>) -> Result<Vec<Plan>> {
        let mut rejected = BTreeSet::new();
        let mut errors = String::new();
        for file in files {
            let path = file.path.clone();
            match self.plan(file) {
                Ok(plan) => plans.push(plan),
                Err(error) => {
                    rejected.insert(path);
                    if errors.len() < LIMIT {
                        writeln!(errors, "{error:#}")?;
                    }
                }
            }
        }
        if rejected.is_empty() {
            return Ok(plans);
        }
        let ready: Vec<_> = plans.into_iter().map(|p| p.change).collect();
        let bytes: usize = ready
            .iter()
            .flat_map(|c| [c.before(), c.after()])
            .flatten()
            .map(|f| f.text.len())
            .sum();
        if matches!(self.caller, Caller::Model) && !ready.is_empty() && bytes <= 2 * MAX_SOURCE {
            let paths = serde_json::to_string(&rejected)?;
            let id: String = self.db.query_row(
                "INSERT INTO draft(singleton,cwd,rejected,changes) VALUES(1,?,?,?) RETURNING token",
                params![utf8(&std::env::current_dir()?)?, paths, serde_json::to_string(&ready)?],
                |r| r.get(0),
            )?;
            write!(
                errors,
                "Nothing written. Keep the other files by starting the next edit with @= {id} on its own line. Resend only corrected sections for {paths}."
            )?;
        }
        anyhow::bail!("{}", errors.trim_end())
    }

    pub(super) fn edit(&self, text: &str) -> Result<Output> {
        let patch = Patch::parse(text)?;
        if !matches!(patch, Patch::Files { retry: Some(_), .. }) {
            self.db.execute("DELETE FROM draft", [])?;
        }
        let plans = match patch {
            Patch::Files { retry, files } => {
                let ready =
                    retry.map(|id| self.resume(id, &files)).transpose()?.unwrap_or_default();
                self.prepare(files, ready)?
            }
            Patch::Undo(id) => self
                .history(id)?
                .into_iter()
                .map(|change| self.inverse(change))
                .collect::<Result<_>>()?,
        };
        let (changes, views): (Vec<_>, Vec<_>) =
            plans.into_iter().map(|p| (p.change, p.view)).unzip();
        let paths: Vec<_> = changes.iter().flat_map(Change::paths).collect();
        let names = serde_json::to_string(&paths)?;
        let diff = diff(&changes)?;
        self.db.execute("INSERT INTO pending(paths) VALUES (?)", [&names])?;
        let tx = self.db.unchecked_transaction()?;
        let id: i64 = tx.query_row(
            "INSERT INTO edits(paths,changes) VALUES (?,?) RETURNING id",
            params![names, serde_json::to_string(&changes)?],
            |r| r.get(0),
        )?;
        for (change, view) in changes.iter().zip(views) {
            save_view(change, view, &tx)?;
        }
        tx.execute("DELETE FROM pending", [])?;
        let result = files::commit(&changes, || Ok(tx.commit()?));
        if let Err(err) = result {
            self.db.execute("DELETE FROM pending", [])?;
            return Err(err);
        }
        Ok(Output { edit: Some(id), diff: Some(diff), ..Output::default() })
    }

    fn history(&self, id: Option<i64>) -> Result<Vec<Change>> {
        let data: String = self
            .db
            .query_row(
                "SELECT changes FROM history WHERE id=coalesce(?,(SELECT max(id) FROM history))",
                [id],
                |r| r.get(0),
            )
            .context("No such edit in this chat")?;
        Ok(serde_json::from_str(&data)?)
    }

    pub(super) fn edit_diff(&self, number: i64) -> Result<String> {
        diff(&self.history(Some(number))?)
    }

    fn inverse(&self, change: Change) -> Result<Plan> {
        if let Change::Delete(file) = change {
            return Ok(Plan { view: View::fresh(&file.text), change: Change::Create(file) });
        }
        let previous = change.after().context("Missing saved file")?;
        let current = File::load(&previous.path)?;
        let mut view = View::load(self, &current.path, &current.text, true)?;
        let Change::Update { before: original, splices, .. } = &change else {
            if &current != previous {
                return Err(conflict(
                    self,
                    &current.path,
                    &mut view,
                    ("@~", "Created file changed"),
                    &(0..current.lines().count()),
                ));
            }
            return Ok(Plan { view, change: Change::Delete(current) });
        };
        let alignment = Transition::between(&previous.text, &current.text);
        let lines: Vec<_> = original.lines().collect();
        let mut edits: Vec<Replacement> = Vec::new();
        let mut start = 0;
        let mut cursor = 0;
        for splice in splices {
            start += splice.old.start - cursor;
            cursor = splice.old.end;
            let range = alignment.project(start..start + splice.len).map_err(|at| {
                conflict(
                    self,
                    &current.path,
                    &mut view,
                    ("@~", "Undo conflicts with later changes"),
                    &at,
                )
            })?;
            let text = lines.get(splice.old.clone()).context("Invalid saved edit")?.concat();
            start += splice.len;
            if let Some(last) = edits.last_mut()
                && range.is_empty()
                && range == last.range
            {
                last.text.push_str(&text);
            } else {
                edits.push(Replacement { range, text });
            }
        }
        // Appending to an unterminated line also wrote its separator. Remove
        // it only when the inserted block is still at the end of the file.
        let joined = ending(&original.text).is_none()
            && splices
                .last()
                .is_some_and(|s| s.old.is_empty() && s.old.end == lines.len() && s.len > 0)
            && edits.last().is_some_and(|e| e.range.end == current.lines().count());
        let (mut text, splices) = apply(&current, edits)?;
        if current.text == previous.text {
            original.text.clone_into(&mut text);
        } else if joined && let Some(eol) = ending(&text) {
            text.truncate(text.len() - eol.len());
        }
        let after = File { path: original.path.clone(), text, mode: current.mode };
        Ok(Plan { view, change: Change::Update { before: current, after, splices } })
    }
}

fn diff(changes: &[Change]) -> Result<String> {
    let mut result = String::new();
    for change in changes {
        let path = |f: &File| f.path.display().to_string();
        let old = change.before().map_or_else(|| "/dev/null".into(), path);
        let new = change.after().map_or_else(|| "/dev/null".into(), path);
        let before = change.before().map_or("", |f| files::body(&f.text));
        let after = change.after().map_or("", |f| files::body(&f.text));
        append_diff(&mut result, &old, &new, before, after)?;
    }
    Ok(result)
}

pub(super) fn append_diff(
    result: &mut String,
    old: &str,
    new: &str,
    before: &str,
    after: &str,
) -> Result<()> {
    if before == after {
        writeln!(result, "--- {old}\n+++ {new}")?;
    } else {
        let diff = TextDiff::configure().timeout(Duration::from_secs(2)).diff_lines(before, after);
        write!(result, "{}", diff.unified_diff().header(old, new))?;
    }
    Ok(())
}
