use std::io::{self, BufRead, Write};
use std::path::Path;

use anyhow::{Context, Result, ensure};
use omp_tools::Store;

fn main() -> Result<()> {
    let mut args = std::env::args_os().skip(1);
    let mode = args.next().context("Usage: omp-tools --store-v2 SESSION.db | --watch")?;
    if mode == "--watch" {
        return omp_tools::workspace::watch(io::stdin().lock(), io::stdout().lock());
    }
    // Reject a stale extension before it can run a command and then fail to save the result.
    ensure!(mode == "--store-v2", "Incompatible omp-tools protocol. Rebuild and restart OMP.");
    let path = args.next().context("Missing session database")?;
    let mut store = Store::open(Path::new(&path))?;
    let mut stdout = io::BufWriter::new(io::stdout().lock());
    for line in io::stdin().lock().lines() {
        let request = serde_json::from_str(&line?).map_err(anyhow::Error::from);
        match request.and_then(|request| store.execute(request)) {
            Ok(output) => serde_json::to_writer(&mut stdout, &output)?,
            Err(error) => serde_json::to_writer(
                &mut stdout,
                &serde_json::json!({"error": format!("{error:#}")}),
            )?,
        }
        writeln!(stdout)?;
        stdout.flush()?;
    }
    Ok(())
}
