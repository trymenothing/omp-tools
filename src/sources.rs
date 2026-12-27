use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;
use std::fs::File;
use std::io::{Cursor, Read, Seek, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{Context, Result, bail, ensure};
use flate2::read::GzDecoder;
use ignore::{
    WalkBuilder,
    gitignore::{Gitignore, GitignoreBuilder},
};
use serde_json::Value;

use crate::address::{Lines, Selection};
use crate::{MAX_SOURCE, utf8};

#[derive(Default)]
pub(super) struct Tree {
    dirs: BTreeMap<String, Tree>,
    files: BTreeSet<String>,
}

impl Tree {
    fn add(&mut self, path: &Path, directory: bool) -> Result<()> {
        let mut current = self;
        let mut components = path.components().peekable();
        ensure!(components.clone().count() <= 128, "Tree deeper than 128 levels");
        while let Some(c) = components.next() {
            let Component::Normal(part) = c else { continue };
            let name = part.to_str().context("Non-UTF-8 file name")?.to_owned();
            if components.peek().is_none() && !directory {
                current.files.insert(name);
                break;
            }
            current = current.dirs.entry(name).or_default();
        }
        Ok(())
    }

    pub(super) fn local(root: &Path) -> Result<Self> {
        let mut tree = Self::default();
        let walk = WalkBuilder::new(root)
            .hidden(false)
            .require_git(false)
            .follow_links(false)
            .filter_entry(|e| e.file_name() != ".git")
            .build();
        for (i, entry) in walk.enumerate() {
            ensure!(i < 100_000, "More than 100000 entries; select a subtree");
            let entry = entry?;
            tree.add(
                entry.path().strip_prefix(root)?,
                entry.file_type().is_some_and(|t| t.is_dir()),
            )?;
        }
        Ok(tree)
    }

    pub(super) fn flat(&self, prefix: &str, output: &mut Vec<String>) {
        for (name, tree) in &self.dirs {
            tree.flat(&format!("{prefix}{name}/"), output);
        }
        output.extend(self.files.iter().map(|name| format!("{prefix}{name}")));
    }

    pub(super) fn render(&self, selection: &Selection<'_>) -> Result<String> {
        let page = match selection {
            Selection::All => None,
            Selection::Lines(ranges) if ranges.len() == 1 => ranges.first().copied(),
            Selection::Lines(_) | Selection::Search(_) | Selection::Query(_) => {
                bail!("Select one file range in a directory")
            }
        };
        let mut text = String::new();
        self.page(&mut text, "", page)?;
        Ok(text)
    }

    fn page(&self, text: &mut String, indent: &str, selection: Option<Lines>) -> Result<()> {
        if selection.is_none() {
            for (name, tree) in &self.dirs {
                writeln!(text, "{indent}{name}/")?;
                tree.page(text, &format!("{indent}  "), None)?;
            }
        }
        let total = self.files.len();
        let range = selection.map_or(0..total, |r| r.range(total));
        let count = range.len().min(50);
        for name in self.files.iter().skip(range.start).take(count) {
            writeln!(text, "{indent}{name}")?;
        }
        let end = range.start + count;
        if end < total {
            writeln!(text, "{indent}[{}–{total}]", end + 1)?;
        }
        ensure!(text.len() <= MAX_SOURCE * 2, "Tree too large; select a subtree");
        Ok(())
    }
}

pub(super) enum Member {
    Tree(Tree),
    Data(Vec<u8>),
}

struct Archive<'a> {
    member: &'a Path,
    entries: Vec<(String, bool)>,
    ignores: BTreeMap<PathBuf, Gitignore>,
    rule_bytes: usize,
    data: Option<Vec<u8>>,
}

fn ignored(rules: &BTreeMap<PathBuf, Gitignore>, path: &Path, dir: bool) -> bool {
    if path.components().any(|c| c.as_os_str() == ".git") {
        return true;
    }
    for parent in path.ancestors().skip(1) {
        for file in [".ignore", ".gitignore"] {
            if let Some(rule) = rules.get(&parent.join(file)) {
                let result = rule.matched_path_or_any_parents(path, dir);
                if !result.is_none() {
                    return result.is_ignore();
                }
            }
        }
    }
    false
}

impl Archive<'_> {
    fn visit(&mut self, name: &str, dir: bool, reader: impl Read) -> Result<()> {
        let name = name.trim_start_matches("./");
        let path = Path::new(name);
        ensure!(
            path.components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir)),
            "Unsafe archive path: {name}"
        );
        if !dir && path == self.member {
            ensure!(self.data.is_none(), "Duplicate archive member");
            let mut data = Vec::new();
            reader.take(MAX_SOURCE as u64 + 1).read_to_end(&mut data)?;
            ensure!(data.len() <= MAX_SOURCE, "Archive member exceeds 16 MiB");
            self.data = Some(data);
        } else if !dir
            && matches!(path.file_name().and_then(|n| n.to_str()), Some(".gitignore" | ".ignore"))
        {
            let text = bounded(reader)?;
            self.rule_bytes += text.len();
            ensure!(self.rule_bytes <= MAX_SOURCE, "Archive ignore rules exceed 16 MiB");
            let mut rules =
                GitignoreBuilder::new(path.parent().context("Missing rules directory")?);
            for line in text.lines() {
                rules.add_line(None, line)?;
            }
            self.ignores.insert(path.to_owned(), rules.build()?);
        }
        self.entries.push((name.into(), dir));
        Ok(())
    }

    fn finish(self) -> Result<Member> {
        if let Some(data) = self.data {
            return Ok(Member::Data(data));
        }
        let mut tree = Tree::default();
        let mut found = self.member.as_os_str().is_empty();
        for (name, dir) in self.entries {
            let path = Path::new(&name);
            let Ok(relative) = path.strip_prefix(self.member) else { continue };
            found = true;
            if !relative.as_os_str().is_empty() && !ignored(&self.ignores, path, dir) {
                tree.add(relative, dir)?;
            }
        }
        ensure!(found, "Unknown archive member: {}", self.member.display());
        Ok(Member::Tree(tree))
    }
}

pub(super) fn archive(path: &Path, members: &[PathBuf]) -> Result<Member> {
    let file = File::open(path)?;
    ensure!(file.metadata()?.len() <= 256 * 1024 * 1024, "Archive exceeds 256 MiB");
    let (first, rest) = members.split_first().context("Missing archive path")?;
    let mut result = unpack(file, first)?;
    for member in rest {
        let Member::Data(bytes) = result else { bail!("Expected nested archive file") };
        result = unpack(Cursor::new(bytes), member)?;
    }
    Ok(result)
}

fn unpack(mut file: impl Read + Seek, member: &Path) -> Result<Member> {
    let mut source = Archive {
        member,
        entries: Vec::new(),
        data: None,
        ignores: BTreeMap::new(),
        rule_bytes: 0,
    };
    let mut signature = [0; 4];
    file.read_exact(&mut signature).context("Missing archive signature")?;
    file.rewind()?;
    if signature.starts_with(b"PK") {
        let mut zip = zip::ZipArchive::new(file)?;
        ensure!(zip.len() <= 100_000, "Too many archive members");
        for i in 0..zip.len() {
            let mut entry = zip.by_index(i)?;
            ensure!(entry.size() <= 256 * 1024 * 1024, "Archive member too large");
            let name = entry.name()?.into_owned();
            source.visit(&name, entry.is_dir(), &mut entry)?;
        }
    } else {
        let reader: Box<dyn Read> = if signature.starts_with(&[0x1f, 0x8b]) {
            Box::new(GzDecoder::new(file))
        } else {
            Box::new(file)
        };
        let mut tar = tar::Archive::new(reader.take(256 * 1024 * 1024));
        for (i, entry) in tar.entries()?.enumerate() {
            ensure!(i < 100_000, "Too many archive members");
            let entry = entry?;
            let kind = entry.header().entry_type();
            if kind.is_file() || kind.is_dir() {
                let path = entry.path()?.into_owned();
                source.visit(utf8(&path)?, kind.is_dir(), entry)?;
            }
        }
    }
    source.finish()
}

pub(super) fn bounded(reader: impl Read) -> Result<String> {
    let mut text = String::new();
    reader.take(MAX_SOURCE as u64 + 1).read_to_string(&mut text)?;
    ensure!(
        text.len() <= MAX_SOURCE && !text.contains('\0'),
        "Binary input or source exceeds 16 MiB"
    );
    Ok(text)
}

fn run(cmd: &mut Command) -> Result<String> {
    let mut errors = tempfile::tempfile()?;
    let mut child = cmd.stderr(errors.try_clone()?).stdout(Stdio::piped()).spawn()?;
    let result = bounded(child.stdout.take().context("Missing stdout")?);
    if result.is_err() {
        drop(child.kill());
    }
    let status = child.wait()?;
    let text = result?;
    if !status.success() {
        errors.rewind()?;
        bail!("{} {status}: {}", cmd.get_program().to_string_lossy(), bounded(errors.take(2048))?);
    }
    Ok(text)
}

pub(super) fn url(url: &str, html: bool) -> Result<String> {
    let mut curl = Command::new("curl");
    curl.args([
        "-q",
        "-gfsSL",
        "--proto",
        "=http,https",
        "--max-redirs",
        "5",
        "--max-time",
        "20",
        "--max-filesize",
        "16777216",
        "--",
        url,
    ]);
    let text = run(&mut curl)?;
    if html || !text.trim_start().starts_with('<') {
        return Ok(text);
    }
    Ok(htmd::HtmlToMarkdown::builder()
        .skip_tags(vec!["script", "style", "noscript", "head", "nav"])
        .build()
        .convert(&text)?)
}

pub(super) fn query(text: &str, query: &str) -> Result<String> {
    let mut data = tempfile::tempfile()?;
    data.write_all(text.as_bytes())?;
    data.rewind()?;
    let mut cmd = Command::new("timeout");
    cmd.args(["10", "jq", "-c", "--", query]).stdin(data);
    run(&mut cmd)
}

pub(super) fn summary(value: &Value) -> Result<String> {
    let mut text = String::new();
    summarize(value, "", "", &mut text)?;
    Ok(text)
}

fn summarize(value: &Value, indent: &str, key: &str, text: &mut String) -> Result<()> {
    ensure!(text.len() <= MAX_SOURCE * 2, "Summary too large; select a JSON path");
    let nested = format!("{indent}  ");
    let prefix = if key.is_empty() { String::new() } else { format!("{indent}{key} ") };
    match value {
        Value::Array(values) => {
            writeln!(text, "{prefix}[{}]", values.len())?;
            if let Some(first) = values.first() {
                summarize(first, &nested, "[0]", text)?;
            }
        }
        Value::Object(map) => {
            writeln!(text, "{prefix}{{{}}}", map.len())?;
            for (name, value) in map {
                let simple = name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
                    && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
                let label = if simple {
                    format!(".{name}")
                } else {
                    format!(".{}", serde_json::to_string(name)?)
                };
                summarize(value, &nested, &label, text)?;
            }
        }
        Value::Bool(_) => writeln!(text, "{prefix}boolean")?,
        Value::String(_) => writeln!(text, "{prefix}string")?,
        Value::Number(_) => writeln!(text, "{prefix}number")?,
        Value::Null => writeln!(text, "{prefix}null")?,
    }
    Ok(())
}
