use std::fmt::Write as _;
use std::io::Cursor;
use std::ops::Range;
use std::path::Path;

use anyhow::{Context, Result, bail, ensure};
use base64::prelude::{BASE64_STANDARD, Engine as _};
use serde_json::Value;

use crate::address::{self, Address, Selection};
use crate::files;
use crate::outline::outline;
use crate::sources::{self, Member, Tree};
use crate::view::View;
use crate::{Caller, Output, Session, sqlite, xlsx};

struct Page {
    output: Output,
    shown: Vec<Range<usize>>,
}

impl Page {
    fn complete(
        caller: &Caller,
        body: String,
        shown: Vec<Range<usize>>,
        selection: &Selection<'_>,
        count: usize,
    ) -> Self {
        let mut output = Output::text(body);
        if matches!(caller, Caller::Model) && output.text.is_empty() {
            output.notice = Some(match selection {
                Selection::Search(_) => "No matches".into(),
                Selection::Lines(_) => format!("No lines selected (source line count: {count})"),
                Selection::All | Selection::Query(_) => "Empty source".into(),
            });
        }
        Self { output, shown }
    }
}

fn ranges(
    lines: &[&str],
    selection: &Selection<'_>,
    view: Option<&mut View>,
    caller: &Caller,
) -> Result<Vec<Range<usize>>> {
    let mut ranges = match selection {
        Selection::All => std::iter::once(0..lines.len()).collect(),
        Selection::Search(pattern) => {
            let needle = pattern.to_lowercase();
            lines
                .iter()
                .enumerate()
                .filter(|(_, l)| l.to_lowercase().contains(&needle))
                .map(|(i, _)| i.saturating_sub(2)..(i + 3).min(lines.len()))
                .collect()
        }
        Selection::Lines(ranges) => {
            let coords = view.map(|v| v.coordinates(caller));
            let count = coords.map_or(lines.len(), |c| c.count);
            let mut selected = Vec::new();
            for range in ranges {
                let mut old = range.range(count);
                old.end = old.end.min(count);
                if old.start >= old.end {
                    continue;
                }
                let now =
                    coords.map_or(old.clone(), |c| c.locate(old).unwrap_or_else(|current| current));
                selected.push(now);
            }
            selected
        }
        Selection::Query(_) => bail!("jq requires JSON"),
    };
    ranges.sort_by_key(|r| r.start);
    let mut merged: Vec<Range<usize>> = Vec::new();
    for r in ranges {
        if let Some(last) = merged.last_mut()
            && last.end >= r.start
        {
            last.end = last.end.max(r.end);
        } else if !r.is_empty() {
            merged.push(r);
        }
    }
    Ok(merged)
}

fn render(lines: &[&str], ranges: &[Range<usize>], raw: bool) -> Result<String> {
    let mut text = String::new();
    for r in ranges {
        for (i, line) in
            lines.get(r.clone()).context("Invalid source coordinates")?.iter().enumerate()
        {
            if !raw {
                write!(text, "{}  ", r.start + i + 1)?;
            }
            if !raw && let Some(line) = line.strip_suffix('\r') {
                writeln!(text, "{line}")?;
            } else {
                text.push_str(line);
            }
        }
    }
    Ok(text)
}

fn json_view(text: &str) -> Result<String> {
    if text.len() <= 2048 {
        return Ok(text.into());
    }
    let value: Value = serde_json::from_str(text)?;
    if value.is_object() || value.is_array() {
        return sources::summary(&value);
    }
    Ok(text.into())
}

impl Session {
    pub(super) fn read(self, path: &str) -> Result<Output> {
        if path.starts_with("https://") || path.starts_with("http://") {
            return self.present(sources::url(path, matches!(self.caller, Caller::Python))?);
        }
        if let Some((source, range)) = address::byte_range(path)? {
            let text = files::read_bytes(Path::new(&source), range)?;
            if matches!(self.caller, Caller::Model) && text.len() > self.budget {
                return self.chunk(&self.cache(&text)?, &text, 0);
            }
            return Ok(Output::text(text));
        }
        if let Some(text) = sqlite::read(path)? {
            return self.present(text);
        }
        self.read_address(&Address::parse(path)?)
    }

    fn read_address(mut self, address: &Address<'_>) -> Result<Output> {
        let source = address.source;
        if let Some(reference) = source.strip_prefix("read://") {
            let (id, offset) = reference.split_once('/').unwrap_or((reference, "0"));
            let text: String = self
                .db
                .query_row("SELECT body FROM cache WHERE id=?", [id.parse::<i64>()?], |r| r.get(0))
                .context("Snapshot unavailable in this chat; not refetched")?;
            if offset != "0" {
                return self.chunk(&format!("read://{id}"), &text, offset.parse()?);
            }
            return Ok(self.lines(address, &text, None)?.output);
        }
        if let Some(id) = source.strip_prefix("edit://") {
            return Ok(self.lines(address, &self.log(id)?, None)?.output);
        }
        if let Some((scheme, _)) = source.split_once("://") {
            if matches!(scheme, "cmd" | "eval" | "web") {
                let text = self.reference(source)?;
                return Ok(self.lines(address, &text, None)?.output);
            }
            ensure!(scheme != "chat", "No such chat reference in this chat");
            return Ok(Output { native: true, ..Output::default() });
        }
        if let Some((file, member)) = address.archive() {
            return self.archive(address, file, member);
        }
        let local = address::local(source)?;
        let path = Path::new(&local);
        if path.is_dir() {
            return self.tree(address, &Tree::local(path)?);
        }
        let path = path.canonicalize().with_context(|| format!("Cannot open {source}"))?;
        if local.to_ascii_lowercase().ends_with(".xlsx") {
            return self.sheet(address, std::fs::File::open(path)?);
        }
        let text = files::read_text(&path)?;
        let mut view = View::load(&self, &path, &text, false)?;
        let mut shifts = view.coordinates(&self.caller).shifts();
        if !shifts.is_empty() {
            self.budget -= shifts.len() + 2;
        }
        let mut page = self.source(address, &path, &text, Some(&mut view))?;
        if !shifts.is_empty() && matches!(self.caller, Caller::Model) {
            if let Some(hint) = page.output.notice {
                write!(shifts, "\n{hint}")?;
            }
            page.output.notice = Some(shifts);
        }
        view.publish_read(&self, page.shown);
        view.save(&self.db, &path)?;
        Ok(page.output)
    }

    fn archive(&self, address: &Address<'_>, file: &str, member: &str) -> Result<Output> {
        let members = Address::members(member)?;
        let path = members.last().context("Missing archive member")?;
        match sources::archive(Path::new(&address::local(file)?), &members)? {
            Member::Tree(tree) => self.tree(address, &tree),
            Member::Data(data) => {
                let ext = path
                    .extension()
                    .and_then(|s| s.to_str())
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                match ext.as_str() {
                    "xlsx" => self.sheet(address, Cursor::new(data)),
                    "pdf" | "pptx" | "docx" => Ok(Output {
                        native: true,
                        document: Some(BASE64_STANDARD.encode(data)),
                        ..Output::default()
                    }),
                    _ => {
                        let text = std::str::from_utf8(&data)?;
                        ensure!(!text.contains('\0'), "Binary archive member");
                        Ok(self.source(address, path, text, None)?.output)
                    }
                }
            }
        }
    }

    fn sheet(
        &self,
        address: &Address<'_>,
        file: impl std::io::Read + std::io::Seek,
    ) -> Result<Output> {
        let text = xlsx::render(file)?;
        if matches!(address.selection, Selection::All) {
            return self.present(text);
        }
        Ok(self.lines(address, &text, None)?.output)
    }

    fn tree(&self, address: &Address<'_>, tree: &Tree) -> Result<Output> {
        if matches!(self.caller, Caller::Python) {
            let mut paths = Vec::new();
            tree.flat("", &mut paths);
            return Ok(Output { paths: Some(paths), ..Output::default() });
        }
        let text = tree.render(&address.selection)?;
        if text.is_empty() {
            let message = if !matches!(address.selection, Selection::All) {
                "No files in selected range"
            } else if address.archive().is_some() {
                "Empty archive or directory"
            } else {
                "Empty directory"
            };
            return Ok(Output::text(message.into()));
        }
        self.present(text)
    }

    fn source(
        &self,
        address: &Address<'_>,
        path: &Path,
        text: &str,
        view: Option<&mut View>,
    ) -> Result<Page> {
        let direct = matches!(self.caller, Caller::Model);
        let formatted = direct && !address.raw;
        let body = files::body(text);
        let rendered = match address.selection {
            Selection::Query(query) => {
                let stream = sources::query(body, query)?;
                if formatted {
                    let mut out = String::new();
                    for line in stream.lines() {
                        writeln!(out, "{}", json_view(line)?.trim_end())?;
                    }
                    Some(out)
                } else {
                    Some(stream)
                }
            }
            Selection::All
                if formatted
                    && !body.is_empty()
                    && path.extension().is_some_and(|ext| ext == "json") =>
            {
                Some(json_view(body)?)
            }
            Selection::All if formatted => outline(path, body),
            Selection::All | Selection::Lines(_) | Selection::Search(_) => None,
        };
        if let Some(text) = rendered {
            return Ok(Page { output: self.present(text)?, shown: vec![] });
        }
        self.lines(address, text, view)
    }

    fn lines(&self, address: &Address<'_>, text: &str, view: Option<&mut View>) -> Result<Page> {
        let raw = address.raw || matches!(self.caller, Caller::Python);
        let text = if raw { text } else { files::body(text) };
        let lines: Vec<_> = files::lines(text).collect();
        let mut shown = ranges(&lines, &address.selection, view, &self.caller)?;
        let body = render(&lines, &shown, raw)?;
        if matches!(self.caller, Caller::Python) || body.len() <= self.budget {
            let selection = &address.selection;
            return Ok(Page::complete(&self.caller, body, shown, selection, lines.len()));
        }
        let cached = address.source.starts_with("read://");
        if matches!(address.selection, Selection::Search(_)) && !cached {
            let id = self.cache(&body)?;
            let snapshot = Address { source: &id, selection: Selection::All, raw };
            let output = self.lines(&snapshot, &body, None)?.output;
            return Ok(Page { output, shown: vec![] });
        }
        let mut size = 0;
        let mut next = Vec::new();
        for range in &mut shown {
            for i in range.clone() {
                let bytes = lines.get(i).context("Missing line")?.len()
                    + if raw { 0 } else { (i + 1).to_string().len() + 2 };
                if !next.is_empty() || size + bytes + address.source.len() + 64 > self.budget {
                    next.push(i..range.end);
                    range.end = i;
                    break;
                }
                size += bytes;
            }
        }
        if size == 0 {
            if cached {
                let start = next.first().context("Missing line")?.start;
                let offset = lines.iter().take(start).map(|s| s.len()).sum();
                let output = self.chunk(address.source, text, offset)?;
                return Ok(Page { output, shown: vec![] });
            }
            let id = self.cache(&body)?;
            return Ok(Page { output: self.chunk(&id, &body, 0)?, shown: vec![] });
        }
        shown.retain(|r| !r.is_empty());
        let mut output = Output::text(render(&lines, &shown, raw)?);
        let suffix = if raw { ":raw" } else { "" };
        let selectors = next
            .iter()
            .map(|r| {
                if r.end == lines.len() {
                    format!("{}-", r.start + 1)
                } else {
                    format!("{}-{}", r.start + 1, r.end)
                }
            })
            .collect::<Vec<_>>()
            .join(",");
        let hint = format!("Continue: {}:{selectors}{suffix}", address.source);
        ensure!(size + hint.len() < self.budget, "Too many disjoint ranges; narrow selection");
        output.notice = Some(hint);
        Ok(Page { output, shown })
    }

    fn chunk(&self, id: &str, text: &str, offset: usize) -> Result<Output> {
        let rest = text.get(offset..).context("Invalid snapshot byte offset")?;
        let end = rest.floor_char_boundary(self.budget - 96);
        let mut output = Output::text(rest.get(..end).context("Invalid chunk")?.into());
        if end < rest.len() {
            output.notice = Some(format!("Continue: {id}/{}", offset + end));
        }
        Ok(output)
    }

    pub(super) fn present(&self, text: String) -> Result<Output> {
        if matches!(self.caller, Caller::Python) || text.len() <= self.budget {
            return Ok(Output::text(text));
        }
        let id = self.cache(&text)?;
        let address = Address::parse(&id)?;
        Ok(self.lines(&address, &text, None)?.output)
    }
}
