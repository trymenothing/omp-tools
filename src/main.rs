use std::io;
use std::path::Path;

use anyhow::{Context, Result, ensure};
use omp_tools::execute;

fn main() -> Result<()> {
    let arg = std::env::args_os().nth(1).context("Usage: omp-tools SESSION.db | --watch")?;
    if arg == "--watch" {
        return omp_tools::workspace::watch(io::stdin().lock(), io::stdout().lock());
    }
    ensure!(!arg.as_encoded_bytes().starts_with(b"--"), "Unknown option; restart OMP");
    let request = serde_json::from_reader(io::stdin().lock());
    let stdout = io::stdout().lock();
    match request.map_err(Into::into).and_then(|request| execute(Path::new(&arg), request)) {
        Ok(output) => serde_json::to_writer(stdout, &output)?,
        Err(error) => {
            serde_json::to_writer(stdout, &serde_json::json!({"error": format!("{error:#}")}))?;
        }
    }
    Ok(())
}
