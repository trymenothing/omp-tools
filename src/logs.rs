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

impl Session<'_> {
    pub(super) fn begin(&self, kind: Start) -> Result<Output> {
        let mut output = Output::default();
        let log = match kind {
            Start::Cmd => "cmd",
            Start::Fresh => {
                // Shell calls also occupy an evaluation number without starting Python.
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
            [log],
            |r| r.get(0),
        )?;
        output.text = number.to_string();
        Ok(output)
    }

    pub(super) fn record(&self, kind: &str, number: i64, text: &str) -> Result<Output> {
        ensure!(matches!(kind, "cmd" | "eval"), "Unknown log");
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
        Ok(Output::text(format!(":/{id}")))
    }

    // Stored OMP messages and repeat-folding metadata can still contain these links.
    pub(super) fn saved_link(&self, kind: &str, key: &str) -> Result<Option<String>> {
        let link = match kind {
            "read" => format!(":/{key}"),
            "web" | "edit" => format!(":/{kind}/{key}"),
            "cmd" | "eval" => {
                let (number, selector) = key.split_at(key.find(':').unwrap_or(key.len()));
                let id: i64 = self
                    .db
                    .query_row(
                        "SELECT snapshot FROM logs WHERE kind=? AND number=? AND snapshot IS NOT NULL",
                        params![kind, number.parse::<i64>()?],
                        |r| r.get(0),
                    )
                    .context("Log unavailable in this chat; not rerun")?;
                format!(":/{id}{selector}")
            }
            _ => return Ok(None),
        };
        Ok(Some(link))
    }

    pub(super) fn index(&self, name: &str) -> Result<String> {
        let sql = match name {
            "logs" => {
                "SELECT ':/' || id, group_concat(kind || ' ' || number, ', '), substr(body,1,96)
                 FROM logs JOIN cache ON snapshot=id GROUP BY id ORDER BY id DESC LIMIT 25"
            }
            "web" => {
                "SELECT ':/web/' || id, '', coalesce(substr(json_extract(hits,'$[0].title'),1,96),'No hits')
                 FROM searches ORDER BY id DESC LIMIT 25"
            }
            "edit" => "SELECT ':/edit/' || id, '', paths FROM history ORDER BY id DESC LIMIT 50",
            _ => anyhow::bail!("Unknown resource :/{name}. Read :/ for the index"),
        };
        let mut statement = self.db.prepare(sql)?;
        let mut rows = statement.query([])?;
        let mut index = String::new();
        while let Some(row) = rows.next()? {
            let address: String = row.get(0)?;
            let label: String = row.get(1)?;
            let text: String = row.get(2)?;
            let first = text.trim().lines().next().unwrap_or_default();
            write!(index, "{address}  ")?;
            if !label.is_empty() {
                write!(index, "{label}  ")?;
            }
            writeln!(index, "{first}")?;
        }
        Ok(index)
    }

    pub(super) fn search(&self, hits: &[Hit]) -> Result<Output> {
        let id: i64 = self.db.query_row(
            "INSERT INTO searches(hits) VALUES (?) RETURNING id",
            [serde_json::to_string(hits)?],
            |r| r.get(0),
        )?;
        Ok(Output::text(format!(":/web/{id}")))
    }

    pub(super) fn web(&self, key: &str) -> Result<String> {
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
                writeln!(list, ":/web/{number}/{}  {}  {}", i + 1, hit.url, hit.title)?;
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
