use std::collections::HashSet;
use std::fmt::Write as _;
use std::fs::{self, Permissions};
use std::io::{self, Read, Write as _};
use std::ops::Range;
use std::os::unix::fs::{FileExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;

use crate::{MAX_SOURCE, view::Splice};

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct File {
    pub path: PathBuf,
    pub text: String,
    pub mode: u32,
}

#[derive(Serialize, Deserialize)]
pub(super) enum Change {
    Create(File),
    Delete(File),
    Update { before: File, after: File, splices: Vec<Splice> },
}

pub(super) fn body(text: &str) -> &str {
    text.strip_prefix('\u{feff}').unwrap_or(text)
}

/// Keep terminators attached, with the same CR/CRLF/LF boundaries as the diff.
pub(super) fn lines(mut text: &str) -> impl Iterator<Item = &str> {
    std::iter::from_fn(move || {
        if text.is_empty() {
            return None;
        }
        let end = text.find(['\r', '\n']).map_or(text.len(), |i| {
            i + if text.get(i..).is_some_and(|s| s.starts_with("\r\n")) { 2 } else { 1 }
        });
        let (line, rest) = text.split_at(end);
        text = rest;
        Some(line)
    })
}

pub(super) fn absolute(path: &Path) -> Result<PathBuf> {
    let path = std::path::absolute(path)?;
    let name = path.file_name().context("Expected a file name")?;
    let parent = path.parent().context("Expected a parent")?;
    if parent.try_exists()? {
        return Ok(parent.canonicalize()?.join(name));
    }
    ensure!(parent.file_name().is_some(), "Invalid parent: {}", parent.display());
    Ok(absolute(parent)?.join(name))
}

pub(super) fn read_bytes(path: &Path, range: Range<u64>) -> Result<String> {
    let meta = path.metadata()?;
    ensure!(meta.is_file(), "Not a regular file: {}", path.display());
    ensure!(range.start < meta.len(), "Byte offset beyond file ({} bytes)", meta.len());
    let size = range.end.min(meta.len()) - range.start;
    ensure!(size <= MAX_SOURCE as u64, "Byte range exceeds 16 MiB");
    let mut bytes = vec![0; usize::try_from(size)?];
    fs::File::open(path)?.read_exact_at(&mut bytes, range.start)?;
    escaped(&bytes)
}

pub(super) fn escaped(bytes: &[u8]) -> Result<String> {
    let mut text = String::new();
    for chunk in bytes.utf8_chunks() {
        for c in chunk.valid().chars() {
            if c.is_control() && !matches!(c, '\n' | '\t') {
                for b in c.encode_utf8(&mut [0; 4]).as_bytes() {
                    write!(text, "\\x{b:02x}")?;
                }
            } else {
                text.push(c);
            }
        }
        for b in chunk.invalid() {
            write!(text, "\\x{b:02x}")?;
        }
    }
    Ok(text)
}

pub(super) fn read_text(path: &Path) -> Result<String> {
    ensure!(path.metadata()?.is_file(), "Not a regular file: {}", path.display());
    let mut text = String::new();
    fs::File::open(path)?.take(MAX_SOURCE as u64 + 1).read_to_string(&mut text)?;
    ensure!(text.len() <= MAX_SOURCE, "File exceeds 16 MiB");
    ensure!(!text.contains('\0'), "Binary input");
    Ok(text)
}

impl File {
    pub(super) fn lines(&self) -> impl Iterator<Item = &str> {
        lines(body(&self.text))
    }

    pub(super) fn load(path: &Path) -> Result<Self> {
        let info = path.symlink_metadata().with_context(|| path.display().to_string())?;
        ensure!(
            info.is_file() && info.nlink() == 1,
            "Only regular, unlinked files are editable: {}",
            path.display()
        );
        ensure!(info.mode() & 0o7000 == 0, "Special file permissions: {}", path.display());
        let text = read_text(path).with_context(|| path.display().to_string())?;
        Ok(Self { path: path.to_owned(), text, mode: info.mode() & 0o777 })
    }

    fn stage(&self) -> Result<NamedTempFile> {
        ensure!(
            self.text.len() <= MAX_SOURCE && !self.text.contains('\0'),
            "Invalid or oversized output"
        );
        let mut file =
            NamedTempFile::new_in(self.path.parent().context("Missing parent directory")?)?;
        file.write_all(self.text.as_bytes())?;
        file.as_file().set_permissions(Permissions::from_mode(self.mode))?;
        file.as_file().sync_all()?;
        Ok(file)
    }
}

impl Change {
    pub(super) fn before(&self) -> Option<&File> {
        match self {
            Self::Create(_) => None,
            Self::Delete(f) | Self::Update { before: f, .. } => Some(f),
        }
    }

    pub(super) fn after(&self) -> Option<&File> {
        match self {
            Self::Delete(_) => None,
            Self::Create(f) | Self::Update { after: f, .. } => Some(f),
        }
    }

    pub(super) fn paths(&self) -> impl Iterator<Item = &PathBuf> {
        let src = self.before().map(|f| &f.path);
        let dst = self.after().map(|f| &f.path);
        src.into_iter().chain(dst.filter(move |path| Some(*path) != src))
    }
}

struct Write<'a> {
    path: &'a Path,
    before: Option<&'a File>,
    after: Option<&'a File>,
    staged: Option<NamedTempFile>,
}

impl<'a> Write<'a> {
    fn new(path: &'a Path, change: &'a Change) -> Self {
        Self {
            path,
            before: change.before().filter(|f| f.path == path),
            after: change.after().filter(|f| f.path == path),
            staged: None,
        }
    }

    fn check(&self, expected: Option<&File>) -> Result<()> {
        let name = self.path.display();
        ensure!(absolute(self.path)? == self.path, "Parent changed: {name}");
        if let Some(expected) = expected {
            ensure!(&File::load(self.path)? == expected, "File changed: {name}");
        } else {
            match self.path.symlink_metadata() {
                Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                Err(e) => return Err(e.into()),
                Ok(_) => bail!("Destination occupied: {name}"),
            }
        }
        Ok(())
    }

    fn commit(&mut self) -> Result<()> {
        self.check(self.before)?;
        install(self.path, self.staged.take(), self.before.is_some())
    }

    fn undo(&self) -> Result<()> {
        let staged = self.before.map(File::stage).transpose()?;
        self.check(self.after)?;
        install(self.path, staged, self.after.is_some())
    }
}

fn install(path: &Path, stage: Option<NamedTempFile>, replace: bool) -> Result<()> {
    match stage {
        Some(temp) if replace => drop(temp.persist(path)?),
        Some(temp) => drop(temp.persist_noclobber(path)?),
        None => fs::remove_file(path)?,
    }
    Ok(())
}

fn create_parents(path: &Path, created: &mut Vec<PathBuf>) -> Result<()> {
    let parent = path.parent().context("Missing parent")?;
    if !parent.try_exists()? {
        create_parents(parent, created)?;
        fs::create_dir(parent)?;
        created.push(parent.to_owned());
    }
    Ok(())
}

pub(super) fn commit(changes: &[Change], save: impl FnOnce() -> Result<()>) -> Result<()> {
    let mut paths = HashSet::new();
    let mut writes = Vec::new();
    for change in changes {
        for path in change.paths() {
            ensure!(paths.insert(path), "Duplicate path: {}", path.display());
            let write = Write::new(path, change);
            write.check(write.before)?;
            writes.push(write);
        }
    }
    // Install move destinations before removing sources.
    writes.sort_by_key(|w| w.after.is_none());
    let mut created = Vec::new();
    let mut done = 0;
    let result = (|| -> Result<()> {
        for write in &mut writes {
            if let Some(f) = write.after {
                create_parents(write.path, &mut created)?;
                write.staged = Some(f.stage().with_context(|| write.path.display().to_string())?);
            }
        }
        for write in &writes {
            write.check(write.before)?;
        }
        for write in &mut writes {
            write.commit().with_context(|| write.path.display().to_string())?;
            done += 1;
        }
        save()
    })();
    if let Err(e) = result {
        let mut remaining = Vec::new();
        for write in writes.iter().take(done).rev() {
            if let Err(err) = write.undo() {
                remaining.push(format!("{}: {err:#}", write.path.display()));
            }
        }
        drop(writes);
        for parent in created.iter().rev() {
            if let Err(err) = fs::remove_dir(parent) {
                remaining.push(format!("{}: {err}", parent.display()));
            }
        }
        ensure!(
            remaining.is_empty(),
            "Rollback incomplete: {remaining:?}. Original failure: {e:#}"
        );
        return Err(e);
    }
    Ok(())
}
