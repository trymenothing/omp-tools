use std::fmt::Write as _;

use anyhow::{Context, Result, ensure};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::{Output, Session, sources};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Start {
    Cmd,
    Fresh,
    Eval,
    Web,
}

#[derive(Deserialize, Serialize)]
pub struct Hit {
    pub url: String,
    pub title: String,
    pub snippet: Option<String>,
}

fn log_address(reference: &str) -> Result<(&str, i64)> {
    let (kind, id) = reference.split_once("://").context("Missing log scheme")?;
    ensure!(matches!(kind, "cmd" | "eval"), "Not a log address");
    Ok((kind, id.parse()?))
}

impl Session {
    pub(super) fn begin(&self, kind: Start) -> Result<Output> {
        let mut output = Output::default();
        let scheme = match kind {
            Start::Cmd => "cmd",
            Start::Fresh => {
                // Shell evaluations share eval:// numbering but never create interpreter state.
                if self
                    .db
                    .execute("INSERT OR IGNORE INTO logs(kind,number) VALUES ('python',0)", [])?
                    == 0
                {
                    output.notice = Some(
                        "Python state reset. Code not run; rebuild needed globals explicitly."
                            .into(),
                    );
                }
                self.db.execute(
                    "UPDATE views SET state=json_set(state,'$.python',NULL)
                    WHERE json_extract(state,'$.python') IS NOT NULL",
                    [],
                )?;
                "eval"
            }
            Start::Eval => "eval",
            Start::Web => return Ok(Output::default()),
        };
        let number: i64 = self.db.query_row(
            "INSERT INTO logs(kind,number) SELECT ?1,coalesce(max(number),0)+1 FROM logs
             WHERE kind=?1 RETURNING number",
            [scheme],
            |r| r.get(0),
        )?;
        output.text = format!("{scheme}://{number}");
        Ok(output)
    }

    pub(super) fn record(&self, reference: &str, text: &str) -> Result<Output> {
        let (kind, number) = log_address(reference)?;
        let open: bool = self.db.query_row(
            "SELECT snapshot IS NULL FROM logs WHERE kind=? AND number=?",
            params![kind, number],
            |r| r.get(0),
        )?;
        ensure!(open, "Log already recorded");
        let id = self.snapshot(text)?;
        self.db.execute(
            "UPDATE logs SET snapshot=? WHERE kind=? AND number=?",
            params![id, kind, number],
        )?;
        Ok(Output::default())
    }

    pub(super) fn reference(&self, reference: &str) -> Result<String> {
        if let Some(key) = reference.strip_prefix("web://") {
            return self.web(key);
        }
        let (kind, number) = log_address(reference)?;
        self.db
            .query_row(
                "SELECT body FROM logs JOIN cache ON snapshot=id WHERE kind=? AND number=?",
                params![kind, number],
                |r| r.get(0),
            )
            .with_context(|| format!("{reference} unavailable in this chat; not rerun"))
    }

    pub(super) fn search(&self, hits: &[Hit]) -> Result<Output> {
        let id: i64 = self.db.query_row(
            "INSERT INTO searches(hits) VALUES (?) RETURNING id",
            [serde_json::to_string(hits)?],
            |r| r.get(0),
        )?;
        Ok(Output::text(format!("web://{id}")))
    }

    fn web(&self, key: &str) -> Result<String> {
        let (search, page) = key.split_once('/').map_or((key, None), |(s, p)| (s, Some(p)));
        let number: i64 = search.parse()?;
        let json: String = self
            .db
            .query_row("SELECT hits FROM searches WHERE id=?", [number], |r| r.get(0))
            .context("Search unavailable in this chat")?;
        let hits: Vec<Hit> = serde_json::from_str(&json)?;
        let Some(page) = page else {
            let mut list = String::new();
            for (i, hit) in hits.iter().enumerate() {
                writeln!(list, "web://{number}/{}  {}  {}", i + 1, hit.url, hit.title)?;
                if let Some(snippet) = &hit.snippet {
                    writeln!(list, "  {snippet}")?;
                }
            }
            return Ok(list);
        };
        let index: usize = page.parse()?;
        let hit = index.checked_sub(1).and_then(|i| hits.get(i)).context("Unknown search hit")?;
        let address = format!("{number}/{index}");
        let saved: Option<i64> = self
            .db
            .query_row("SELECT snapshot FROM pages WHERE address=?", [&address], |r| r.get(0))
            .optional()?;
        if let Some(id) = saved {
            return self
                .db
                .query_row("SELECT body FROM cache WHERE id=?", [id], |r| r.get(0))
                .with_context(|| format!("Snapshot unavailable; not refetched: {}", hit.url));
        }
        ensure!(
            hit.url.starts_with("https://") || hit.url.starts_with("http://"),
            "Invalid hit URL"
        );
        let body = sources::url(&hit.url, false)?;
        let id = self.snapshot(&body)?;
        self.db.execute("INSERT INTO pages VALUES (?,?)", params![address, id])?;
        Ok(body)
    }
}
