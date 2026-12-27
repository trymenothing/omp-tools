use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::path::Path;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, ensure};
use percent_encoding::percent_decode_str;
use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use rusqlite::{Connection, OpenFlags, limits::Limit, types::ValueRef};
use serde_json::to_string as quote;

use crate::{MAX_SOURCE, address, sources};

fn read_only(mut db: Connection) -> Result<Connection> {
    db.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF")?;
    db.set_limit(Limit::SQLITE_LIMIT_LENGTH, i32::try_from(MAX_SOURCE)?)?;
    let start = Instant::now();
    db.progress_handler(10_000, Some(move || start.elapsed() > Duration::from_secs(10)))?;
    db.authorizer(Some(|ctx: AuthContext<'_>| {
        if matches!(
            ctx.action,
            AuthAction::Read { .. }
                | AuthAction::Select
                | AuthAction::Recursive
                | AuthAction::Function { .. }
                | AuthAction::Pragma {
                    pragma_name: "table_info"
                        | "table_xinfo"
                        | "index_list"
                        | "index_info"
                        | "foreign_key_list",
                    ..
                }
        ) {
            Authorization::Allow
        } else {
            Authorization::Deny
        }
    }))?;
    Ok(db)
}

fn render(
    db: &Connection,
    sql: &str,
    key: Option<&str>,
    offset: usize,
    limit: usize,
) -> Result<String> {
    let mut stmt = db.prepare(sql)?;
    ensure!(stmt.readonly() && stmt.column_count() > 0, "Expected a read-only query");
    let columns = stmt.column_names().collect::<Vec<_>>();
    let mut out = quote(&columns)?;
    out.push('\n');
    let n = columns.len();
    let mut rows = stmt.query(rusqlite::params_from_iter(key))?;
    let mut i = 0;
    while let Some(row) = rows.next()? {
        i += 1;
        if i <= offset {
            continue;
        }
        if i - offset > limit {
            writeln!(out, "[More rows; continue with offset={}]", i - 1)?;
            break;
        }
        out.push('[');
        for j in 0..n {
            if j != 0 {
                out.push(',');
            }
            match row.get_ref(j)? {
                ValueRef::Null => out.push_str("null"),
                ValueRef::Integer(v) => write!(out, "{v}")?,
                ValueRef::Real(v) if v.is_finite() => write!(out, "{v:?}")?,
                ValueRef::Real(v) => write!(out, "{{\"real\":\"{v}\"}}")?,
                ValueRef::Text(v) => out.push_str(&quote(std::str::from_utf8(v)?)?),
                ValueRef::Blob(v) => write!(out, "{{\"blobBytes\":{}}}", v.len())?,
            }
            ensure!(out.len() <= MAX_SOURCE, "Result exceeds 16 MiB; reduce limit");
        }
        out.push_str("]\n");
    }
    if i <= offset {
        out.push_str("[No rows]\n");
    }
    Ok(out)
}

fn identifier(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn key_column(db: &Connection, table: &str) -> Result<String> {
    let mut stmt = db.prepare(&format!("PRAGMA table_xinfo({})", identifier(table)))?;
    let mut rows = stmt.query([])?;
    let mut columns = Vec::new();
    let mut key = None;
    while let Some(row) = rows.next()? {
        let name: String = row.get(1)?;
        if row.get::<_, i32>(5)? > 0 {
            ensure!(key.is_none(), "Composite primary key; use ?where=");
            key = Some(identifier(&name));
        }
        columns.push(name.to_ascii_lowercase());
    }
    if let Some(key) = key {
        return Ok(key);
    }
    ["rowid", "_rowid_", "oid"]
        .into_iter()
        .find(|name| !columns.iter().any(|c| c == name))
        .map(str::to_owned)
        .context("No rowid; use ?where=")
}

fn tables(db: &Connection) -> Result<String> {
    let mut list = db.prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'
         ORDER BY name COLLATE NOCASE LIMIT 501",
    )?;
    let mut out = String::new();
    for (i, name) in list.query_map([], |r| r.get::<_, String>(0))?.enumerate() {
        if i == 500 {
            out.push_str("[More tables; query sqlite_schema]\n");
            break;
        }
        let name = name?;
        let sql = format!("SELECT count(*) FROM (SELECT 1 FROM {} LIMIT 10001)", identifier(&name));
        let count: i64 = db.query_row(&sql, [], |r| r.get(0))?;
        let suffix = if count > 10_000 { "+" } else { "" };
        writeln!(out, "{} ({}{suffix} rows)", quote(&name)?, count.min(10_000))?;
    }
    if out.is_empty() {
        out.push_str("No tables");
    }
    Ok(out)
}

fn selection(db: &Connection, selector: &str, query: &str) -> Result<String> {
    let mut params = BTreeMap::new();
    for pair in query.split('&').filter(|p| !p.is_empty()) {
        let (name, value) = pair.split_once('=').context("Expected SQLite parameter name=value")?;
        let name = percent_decode_str(name).decode_utf8()?;
        let value = percent_decode_str(value).decode_utf8()?;
        ensure!(params.insert(name, value).is_none(), "Repeated SQLite parameter");
    }
    if selector.is_empty() && params.is_empty() {
        return tables(db);
    }
    let paged = params.contains_key("limit") || params.contains_key("offset");
    let limit =
        params.remove("limit").map(|v| v.parse::<usize>()).transpose()?.unwrap_or(20).min(500);
    ensure!(limit > 0, "Expected a positive limit");
    let offset = params.remove("offset").map(|v| v.parse::<usize>()).transpose()?.unwrap_or(0);
    if let Some(sql) = params.remove("q") {
        ensure!(
            selector.is_empty() && params.is_empty(),
            "Use database?q=SELECT... with optional limit and offset"
        );
        return render(db, &sql, None, offset, if paged { limit } else { 1000 });
    }
    let (table, key) = selector.split_once(':').map_or((selector, None), |(t, k)| (t, Some(k)));
    ensure!(!table.is_empty(), "Missing SQLite table");
    let decoded = percent_decode_str(table).decode_utf8()?;
    let table = decoded.as_ref();
    let mut sql = format!("SELECT * FROM {}", identifier(table));
    if let Some(key) = key {
        ensure!(query.is_empty(), "Row lookup cannot take query parameters");
        write!(sql, " WHERE {} = ?", key_column(db, table)?)?;
        let key = percent_decode_str(key).decode_utf8()?;
        return render(db, &sql, Some(&key), 0, 1);
    }
    if query.is_empty() {
        let schema: String = db.query_row(
            "SELECT sql FROM sqlite_schema WHERE name=? COLLATE NOCASE AND type IN ('table','view')",
            [table], |r| r.get(0),
        ).with_context(|| format!("Unknown SQLite table {table}"))?;
        return Ok(format!("{schema}\n{}", render(db, &sql, None, 0, 5)?));
    }
    if let Some(filter) = params.remove("where") {
        write!(sql, " WHERE ({filter}\n)")?;
    }
    if let Some(order) = params.remove("order") {
        let (col, dir) = order.rsplit_once(':').unwrap_or((&order, "asc"));
        ensure!(
            dir.eq_ignore_ascii_case("asc") || dir.eq_ignore_ascii_case("desc"),
            "Expected asc or desc"
        );
        ensure!(db.prepare(&sql)?.column_names().any(|c| c == col), "Unknown column: {col}");
        write!(sql, " ORDER BY {} {dir}", identifier(col))?;
    }
    ensure!(params.is_empty(), "Unknown SQLite parameter");
    render(db, &sql, None, offset, limit)
}

pub(super) fn read(path: &str) -> Result<Option<String>> {
    // A question mark only starts SQL parameters after a database path or table.
    let candidate = path.split_once(':').map_or(path, |(file, _)| file);
    let boundary = candidate.match_indices('?').map(|(i, _)| i).chain([candidate.len()]);
    let Some((file, rest)) = boundary.map(|i| path.split_at(i)).find(|(file, _)| {
        let ext = Path::new(file).extension().and_then(|s| s.to_str()).unwrap_or_default();
        matches!(ext.to_ascii_lowercase().as_str(), "db" | "db3" | "sqlite" | "sqlite3")
    }) else {
        return Ok(None);
    };
    if file.contains("://") {
        return Ok(None);
    }
    let rest = rest.strip_prefix(':').unwrap_or(rest);
    let (selector, query) = rest.split_once('?').unwrap_or((rest, ""));
    let db = if let Some((outer, member)) = file.split_once("!/") {
        let members = address::Address::members(member)?;
        let sources::Member::Data(data) =
            sources::archive(Path::new(&address::local(outer)?), &members)?
        else {
            return Ok(None);
        };
        let mut db = Connection::open_in_memory()?;
        db.deserialize_read_exact(rusqlite::MAIN_DB, data.as_slice(), data.len(), true)?;
        db
    } else {
        let file = address::local(file)?;
        if Path::new(&file).is_dir() {
            return Ok(None);
        }
        Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)?
    };
    Ok(Some(selection(&read_only(db)?, selector, query)?))
}
