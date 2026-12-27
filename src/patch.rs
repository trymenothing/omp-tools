use std::path::PathBuf;

use anyhow::{Context, Result, bail, ensure};

use crate::address::{self, Lines};

pub(super) enum Action {
    Create(String),
    Delete,
    Update { destination: Option<PathBuf>, edits: Vec<Edit> },
}

pub(super) struct FilePatch {
    pub path: PathBuf,
    pub action: Action,
}

pub(super) enum Target {
    Insert(usize),
    Replace(Lines),
    Literal(usize, String),
}

pub(super) struct Edit {
    pub address: String,
    pub target: Target,
    pub lines: Vec<String>,
}

fn header(s: &str) -> bool {
    ["@ ", "@+ ", "@- ", "@> "].iter().any(|prefix| s.starts_with(prefix))
        || s.strip_prefix(':').is_some_and(|s| s.starts_with(|c: char| c.is_ascii_digit()))
}

fn body<'a>(lines: &mut std::iter::Peekable<impl Iterator<Item = &'a str>>) -> Vec<String> {
    let mut result = Vec::new();
    while let Some(line) = lines.next_if(|s| !header(s)) {
        let value = if header(line.trim_start_matches('\\')) {
            line.strip_prefix('\\').unwrap_or(line)
        } else {
            line
        };
        result.push(value.to_owned());
    }
    result
}

fn target(address: &str) -> Result<Target> {
    if let Some((number, needle)) = address.split_once('/') {
        let line: usize = number.parse()?;
        ensure!(line > 0 && !needle.is_empty(), "Expected a line and nonempty literal");
        return Ok(Target::Literal(line, needle.into()));
    }
    if let Some(line) = address.strip_suffix('+') {
        return Ok(Target::Insert(line.parse()?));
    }
    let range = Lines::parse(address)?;
    ensure!(matches!(range, Lines::From { .. }), "Tail selectors are read-only");
    Ok(Target::Replace(range))
}

fn path(s: &str) -> Result<PathBuf> {
    ensure!(
        !s.trim().is_empty()
            && !matches!(s.rsplit('/').next(), Some("" | "." | ".."))
            && !s.contains('\0'),
        "Invalid file path"
    );
    address::local(s)
}

fn parse(text: &str) -> Result<Vec<FilePatch>> {
    let mut lines = text.lines().peekable();
    let mut files = Vec::new();
    while let Some(line) = lines.next() {
        let (op, file) = line.split_once(' ').context("Expected @ path, @+ path or @- path")?;
        let path = path(file)?;
        let action = match op {
            "@+" => {
                let mut text = String::new();
                for line in body(&mut lines) {
                    text.push_str(&line);
                    text.push('\n');
                }
                Action::Create(text)
            }
            "@-" => Action::Delete,
            "@" => {
                let destination = lines
                    .next_if(|line| line.starts_with("@> "))
                    .and_then(|line| line.strip_prefix("@> "))
                    .map(self::path)
                    .transpose()?;
                let mut edits = Vec::new();
                while let Some(line) = lines.next_if(|s| s.starts_with(':')) {
                    let address = line.strip_prefix(':').context("Missing selector")?;
                    let target =
                        target(address).with_context(|| format!("Invalid address {line}"))?;
                    edits.push(Edit { address: line.into(), target, lines: body(&mut lines) });
                }
                ensure!(
                    destination.is_some() || !edits.is_empty(),
                    "Missing selections for {file}"
                );
                Action::Update { destination, edits }
            }
            _ => bail!("Unexpected patch header: {line}"),
        };
        files.push(FilePatch { path, action });
    }
    ensure!(!files.is_empty(), "Empty patch");
    Ok(files)
}

pub(super) enum Patch<'a> {
    Files { retry: Option<&'a str>, files: Vec<FilePatch> },
    Undo(Option<i64>),
}

impl<'a> Patch<'a> {
    pub(super) fn parse(text: &'a str) -> Result<Self> {
        let first = text.strip_suffix("\r\n").or_else(|| text.strip_suffix('\n')).unwrap_or(text);
        if first == "@~" {
            return Ok(Self::Undo(None));
        }
        if let Some(id) = first.strip_prefix("@~ ") {
            return Ok(Self::Undo(Some(id.parse().context("Expected @~ NUMBER alone")?)));
        }
        let (retry, body) = if let Some(patch) = text.strip_prefix("@= ") {
            let (id, body) = patch.split_once('\n').context("Missing corrected file sections")?;
            (Some(id.trim()), body)
        } else {
            (None, text)
        };
        Ok(Self::Files { retry, files: parse(body)? })
    }
}
