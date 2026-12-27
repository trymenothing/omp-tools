//! Observe worktree changes between two tool boundaries, not against HEAD.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, ensure};
use ignore::WalkBuilder;
use nix::errno::Errno;
use nix::sys::inotify::{AddWatchFlags as Mask, InitFlags, Inotify, WatchDescriptor};
use serde::{Deserialize, Serialize};

use crate::edit::append_diff;

const MAX_FILE: u64 = 1024 * 1024;
const MAX_MEMORY: usize = 64 * 1024 * 1024;
const MAX_DIFF: usize = 256 * 1024;

#[derive(Default, Serialize)]
struct Preview {
    diff: String,
    limited: bool,
}

struct Workspace {
    root: PathBuf,
    events: Inotify,
    dirs: HashMap<WatchDescriptor, PathBuf>,
    files: BTreeMap<PathBuf, String>,
    bytes: usize,
}

impl Workspace {
    fn open(root: PathBuf) -> Result<Self> {
        let events = Inotify::init(InitFlags::IN_NONBLOCK | InitFlags::IN_CLOEXEC)?;
        let mut workspace =
            Self { root, events, dirs: HashMap::new(), files: BTreeMap::new(), bytes: 0 };
        // Include empty directories: Git won't list them until the first file appears.
        for entry in WalkBuilder::new(&workspace.root)
            .hidden(false)
            .ignore(false)
            .filter_entry(|e| e.file_name() != ".git" && e.file_type().is_some_and(|t| t.is_dir()))
            .build()
        {
            let entry = entry?;
            workspace.add_directory(entry.path())?;
        }
        let paths = workspace.visible(&BTreeSet::new())?;
        let mut parent = None;
        for path in &paths {
            if path.parent() != parent {
                parent = path.parent();
                // Tracked files can be inside an otherwise ignored directory.
                if let Some(dir) = parent
                    && dir.is_dir()
                {
                    workspace.add_directory(dir)?;
                }
            }
            workspace.update(path, &mut None)?;
        }
        Ok(workspace)
    }

    fn add_directory(&mut self, path: &Path) -> Result<()> {
        let mask = Mask::IN_CREATE
            | Mask::IN_DELETE
            | Mask::IN_MOVE
            | Mask::IN_MODIFY
            | Mask::IN_ONLYDIR
            | Mask::IN_DONT_FOLLOW;
        let id = self.events.add_watch(path, mask)?;
        self.dirs.insert(id, path.to_owned());
        Ok(())
    }

    fn visible(&self, paths: &BTreeSet<PathBuf>) -> Result<BTreeSet<PathBuf>> {
        let list = Command::new("git")
            .current_dir(&self.root)
            .args([
                "--literal-pathspecs",
                "ls-files",
                "-z",
                "--cached",
                "--others",
                "--exclude-standard",
                "--",
            ])
            .args(paths)
            .output()?;
        ensure!(list.status.success(), "git ls-files failed");
        let paths = std::str::from_utf8(&list.stdout)?
            .split_terminator('\0')
            .filter(|s| !s.contains(['\n', '\r']))
            .map(|s| self.root.join(s))
            .collect::<BTreeSet<_>>();
        ensure!(paths.len() <= 100_000, "Too many workspace files");
        Ok(paths)
    }

    fn update(&mut self, path: &Path, preview: &mut Option<Preview>) -> Result<()> {
        let old = self.files.remove(path);
        self.bytes -= old.as_ref().map_or(0, String::len);
        let new = text(path);
        if let Some(out) = preview
            && (new.is_some() || !path.try_exists()?)
        {
            out.compare(path, old.as_deref(), new.as_deref())?;
        }
        if let Some(text) = new {
            self.bytes += text.len();
            ensure!(self.bytes <= MAX_MEMORY, "Workspace text exceeds 64 MiB");
            self.files.insert(path.to_owned(), text);
        }
        Ok(())
    }

    fn changes(&self) -> Result<Option<BTreeSet<PathBuf>>> {
        let mut paths = BTreeSet::new();
        loop {
            let events = match self.events.read_events() {
                Ok(events) => events,
                Err(Errno::EAGAIN) => return Ok(Some(paths)),
                Err(error) => return Err(error.into()),
            };
            for event in events {
                let Some(name) = event.name else { return Ok(None) };
                if name == ".git" {
                    continue;
                }
                if event.mask.contains(Mask::IN_ISDIR) || name == ".gitignore" {
                    return Ok(None);
                }
                let dir = self.dirs.get(&event.wd).context("Unknown workspace watch")?;
                paths.insert(dir.join(name));
                if paths.len() > 256 {
                    return Ok(None);
                }
            }
        }
    }

    fn refresh(&mut self, show: bool) -> Result<Option<Preview>> {
        let mut preview = show.then(Preview::default);
        // A directory move, new ignore rules or a queue overflow invalidates the watch set.
        if let Some(paths) = self.changes()? {
            if paths.is_empty() {
                return Ok(preview);
            }
            let visible = self.visible(&paths)?;
            for path in paths {
                if visible.contains(&path) || !path.try_exists()? {
                    self.update(&path, &mut preview)?;
                } else if let Some(old) = self.files.remove(&path) {
                    self.bytes -= old.len();
                }
            }
            return Ok(preview);
        }
        let next = Self::open(self.root.clone())?;
        if let Some(out) = &mut preview {
            for (path, old) in &self.files {
                if !next.files.contains_key(path) && !path.try_exists()? {
                    out.compare(path, Some(old), None)?;
                }
            }
            for (path, new) in &next.files {
                out.compare(path, self.files.get(path).map(String::as_str), Some(new))?;
            }
        }
        *self = next;
        Ok(preview)
    }
}

fn text(path: &Path) -> Option<String> {
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_FILE || path.canonicalize().ok()? != path {
        return None;
    }
    fs::read_to_string(path).ok().filter(|s| !s.contains('\0'))
}

impl Preview {
    fn compare(&mut self, path: &Path, old: Option<&str>, new: Option<&str>) -> Result<()> {
        if self.limited || old == new {
            return Ok(());
        }
        let label = path.to_str().context("Non-UTF-8 path")?;
        let before = old.map_or("/dev/null", |_| label);
        let after = new.map_or("/dev/null", |_| label);
        let start = self.diff.len();
        append_diff(
            &mut self.diff,
            before,
            after,
            old.unwrap_or_default(),
            new.unwrap_or_default(),
        )?;
        if self.diff.len() > MAX_DIFF {
            self.diff.truncate(start);
            self.limited = true;
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Boundary {
    Before,
    After,
}

/// One line per boundary. Discard changes between calls; report only the observed interval.
pub fn watch(input: impl BufRead, mut output: impl Write) -> Result<()> {
    let git = Command::new("git").args(["rev-parse", "--show-toplevel"]).output()?;
    if !git.status.success() {
        writeln!(output, "{{\"disabled\":true}}")?;
        return Ok(());
    }
    let mut workspace =
        Workspace::open(PathBuf::from(std::str::from_utf8(&git.stdout)?.trim_end_matches('\n')))?;
    for line in input.lines() {
        let boundary: Boundary = serde_json::from_str(&line?)?;
        let preview = workspace.refresh(matches!(boundary, Boundary::After))?;
        serde_json::to_writer(&mut output, &preview)?;
        writeln!(output)?;
        output.flush()?;
    }
    Ok(())
}
