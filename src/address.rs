use std::ops::Range;
use std::path::PathBuf;

use anyhow::{Context, Result, ensure};

pub(super) struct Address<'a> {
    pub source: &'a str,
    pub selection: Selection<'a>,
    pub raw: bool,
}

pub(super) enum Selection<'a> {
    All,
    Lines(Vec<Lines>),
    Search(&'a str),
    Query(&'a str),
}

#[derive(Clone, Copy)]
pub(super) enum Lines {
    From { first: usize, last: Option<usize> },
    Tail(usize),
}

fn positive(s: &str) -> Result<usize> {
    let n: usize = s.parse().with_context(|| format!("Invalid line: {s}"))?;
    ensure!(n > 0, "Line numbers start at one");
    Ok(n)
}

impl Lines {
    pub(super) fn parse(s: &str) -> Result<Self> {
        if let Some(tail) = s.strip_prefix('-') {
            return Ok(Self::Tail(positive(tail)?));
        }
        let (first, last) = s.split_once('-').unwrap_or((s, s));
        let first = positive(first)?;
        let last = (!last.is_empty()).then(|| positive(last)).transpose()?;
        ensure!(last.is_none_or(|end| end >= first), "Reversed range: {s}");
        Ok(Self::From { first, last })
    }

    pub(super) fn range(self, count: usize) -> Range<usize> {
        match self {
            Self::From { first, last } => first - 1..last.unwrap_or(count),
            Self::Tail(n) => count.saturating_sub(n)..count,
        }
    }
}

impl<'a> Address<'a> {
    pub(super) fn continuation(&self, ranges: &[Range<usize>], cut: usize, count: usize) -> String {
        let selectors = ranges
            .iter()
            .filter(|r| r.end > cut)
            .map(|r| {
                let start = cut.max(r.start) + 1;
                if r.end == count {
                    format!("{start}-")
                } else if start == r.end {
                    start.to_string()
                } else {
                    format!("{start}-{}", r.end)
                }
            })
            .collect::<Vec<_>>()
            .join(",");
        let suffix = if self.raw { ":raw" } else { "" };
        format!("Continue: {}:{selectors}{suffix}", self.source)
    }

    pub(super) fn archive(&self) -> Option<(&'a str, &'a str)> {
        self.source
            .split_once("!/")
            .or_else(|| Self::is_archive(self.source).then_some((self.source, "")))
    }

    pub(super) fn is_archive(source: &str) -> bool {
        let name = source.to_ascii_lowercase();
        [".zip", ".tar", ".tar.gz", ".tgz"].iter().any(|ext| name.ends_with(ext))
    }

    pub(super) fn members(member: &str) -> Result<Vec<PathBuf>> {
        let mut members = Vec::new();
        for part in member.split("!/") {
            members.push(if part.is_empty() { PathBuf::new() } else { decode(part)? });
        }
        if Self::is_archive(member) {
            members.push(PathBuf::new());
        }
        ensure!(members.len() <= 4, "At most four archive levels");
        Ok(members)
    }

    pub(super) fn parse(path: &'a str) -> Result<Self> {
        let raw = path.ends_with(":raw");
        let rest = path.strip_suffix(":raw").unwrap_or(path);
        let mut selection = Selection::All;
        let mut source = rest;
        for (i, _) in rest.match_indices(':') {
            let (left, right) = rest.split_at(i);
            let Some(selector) = right.strip_prefix(':') else { continue };
            if let Some(pattern) = selector.strip_prefix('?') {
                ensure!(!pattern.is_empty(), "Empty search");
                selection = Selection::Search(pattern);
            } else if selector.starts_with('.') {
                selection = Selection::Query(selector);
            } else if selector.starts_with(|c: char| c.is_ascii_digit() || c == '-') {
                selection =
                    Selection::Lines(selector.split(',').map(Lines::parse).collect::<Result<_>>()?);
            } else {
                continue;
            }
            source = left;
            break;
        }
        ensure!(!source.is_empty(), "Missing source");
        Ok(Self { source, selection, raw })
    }
}

pub(super) fn byte_range(path: &str) -> Result<Option<(PathBuf, Range<u64>)>> {
    let Some((source, selector)) = path.split_once(":@") else { return Ok(None) };
    if source.contains([':', '?'])
        || source.contains("!/")
        || !selector.starts_with(|c: char| c.is_ascii_digit())
    {
        return Ok(None);
    }
    let (start, end) = selector.split_once('-').context("Expected :@start-end in bytes")?;
    let start = start.parse().context("Invalid byte start")?;
    let end = end.parse().context("Invalid byte end")?;
    ensure!(start < end, "Byte end must exceed start (exclusive)");
    Ok(Some((local(source)?, start..end)))
}

pub(super) fn local(path: &str) -> Result<PathBuf> {
    let decoded = decode(path)?;
    if let Ok(rest) = decoded.strip_prefix("~") {
        return Ok(std::env::home_dir().context("No home directory")?.join(rest));
    }
    Ok(decoded)
}

fn decode(path: &str) -> Result<PathBuf> {
    let parsed = Address::parse(path)?;
    ensure!(
        parsed.source == path
            && !path.starts_with(":/")
            && !path.contains("://")
            && !path.contains("!/"),
        "Expected local path without selectors: {path}"
    );
    Ok(path.replace("%3A", ":").replace("%3F", "?").replace("%21", "!").replace("%25", "%").into())
}
