use std::fs;
use std::io::{BufRead as _, BufReader, Write as _};
use std::process::{Command, Stdio};

use anyhow::{Context as _, Result};
use serde_json::Value;

#[test]
fn previews_use_the_current_worktree_without_including_ignored_or_between_call_writes() -> Result<()>
{
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    assert!(Command::new("git").args(["init", "-q"]).current_dir(root).status()?.success());
    fs::write(root.join(".gitignore"), "ignored\n")?;
    fs::write(root.join("file"), "initial\n")?;
    let mut child = Command::new(env!("CARGO_BIN_EXE_omp-tools"))
        .arg("--watch")
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut lines = BufReader::new(child.stdout.take().context("missing output")?).lines();
    let mut input = child.stdin.take().context("missing input")?;
    let mut boundary = |name| -> Result<Value> {
        writeln!(input, "\"{name}\"")?;
        Ok(serde_json::from_str(&lines.next().context("watcher stopped")??)?)
    };
    boundary("before")?;
    fs::write(root.join("ignored"), "private")?;
    fs::write(root.join("new"), "first\n")?;
    let first = boundary("after")?;
    let preview = first.get("diff").and_then(Value::as_str).context("missing diff")?;
    assert!(preview.contains("+first") && !preview.contains("private"));
    fs::write(root.join("file"), "manual\n")?;
    boundary("before")?;
    fs::write(root.join("file"), "next\n")?;
    let second = boundary("after")?;
    let preview = second.get("diff").and_then(Value::as_str).context("missing diff")?;
    assert!(preview.contains("-manual\n+next") && !preview.contains("first"));
    drop(input);
    assert!(child.wait()?.success());
    Ok(())
}
