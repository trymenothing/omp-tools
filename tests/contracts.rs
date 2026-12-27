use std::fmt::Write as _;
use std::fs;

use anyhow::{Context, Result};
use omp_tools::{Caller, Checkpoint, Operation, Output, Request, execute};
use tempfile::TempDir;

struct Chat(TempDir);

impl Chat {
    fn call(&self, batch: &str, input: &str) -> Result<Output> {
        let value = input.replace("$dir", &self.0.path().display().to_string());
        let operation = if input.starts_with('@') {
            Operation::Edit(value)
        } else if batch == "research" {
            Operation::Inspect(value)
        } else {
            Operation::Read(value)
        };
        let caller = if batch == "python" { Caller::Python } else { Caller::Model };
        execute(
            &self.0.path().join("chat.db"),
            Request { batch: batch.into(), checkpoint: None, caller, operation },
        )
    }

    fn write(&self, file: &str, text: &str) -> Result<()> {
        Ok(fs::write(self.0.path().join(file), text)?)
    }

    fn disk(&self, file: &str) -> Result<String> {
        Ok(fs::read_to_string(self.0.path().join(file))?)
    }
}

#[test]
fn a_failed_request_does_not_shift_stream_replies_or_leak_the_previous_caller() -> Result<()> {
    use std::io::Write as _;
    use std::process::{Command, Stdio};

    let dir = tempfile::tempdir()?;
    fs::write(dir.path().join("note"), "first\nsecond\n")?;
    let mut child = Command::new(env!("CARGO_BIN_EXE_omp-tools"))
        .current_dir(dir.path())
        .arg("--store-v2")
        .arg("chat.db")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    child.stdin.take().context("missing input")?.write_all(
        br#"{"batch":"a","caller":"python","read":"note"}
{"batch":"a","read":"missing"}
{"batch":"b","read":"note:2"}
"#,
    )?;
    let output = child.wait_with_output()?;
    assert!(output.status.success());
    let mut replies =
        std::str::from_utf8(&output.stdout)?.lines().map(serde_json::from_str::<serde_json::Value>);
    let first = replies.next().context("missing Python read")??;
    let error = replies.next().context("missing error")??;
    let last = replies.next().context("missing model read")??;
    assert_eq!(first.get("text").and_then(|v| v.as_str()), Some("first\nsecond\n"));
    assert!(error.get("error").is_some());
    assert_eq!(last.get("text").and_then(|v| v.as_str()), Some("2  second\n"));
    assert!(replies.next().is_none());
    Ok(())
}
#[test]
fn sparse_workbooks_keep_cell_addresses_inside_archives() -> Result<()> {
    use std::io::{Cursor, Write as _};
    use zip::{ZipWriter, write::SimpleFileOptions};

    let chat = Chat(tempfile::tempdir()?);
    let mut book = ZipWriter::new(Cursor::new(Vec::new()));
    for (name, xml) in [
        (
            "xl/workbook.xml",
            r#"<workbook xmlns:r="r"><sheets><sheet name="Bills" r:id="s"/></sheets></workbook>"#,
        ),
        (
            "xl/_rels/workbook.xml.rels",
            r#"<Relationships><Relationship Id="s" Target="worksheets/sheet2.xml"/></Relationships>"#,
        ),
        (
            "xl/worksheets/sheet2.xml",
            r#"<worksheet><sheetData>
            <row r="2"><c r="A2" t="inlineStr"><is><t>Fox|Kit&#10;🐾_x000D__x005F_x0041_</t></is></c><c r="C2"><v>90</v></c></row>
            <row r="7"><c r="B7"><v>20</v></c><c r="AA7"><v>30</v></c></row>
        </sheetData></worksheet>"#,
        ),
    ] {
        book.start_file(name, SimpleFileOptions::default())?;
        book.write_all(xml.as_bytes())?;
    }
    let mut outer = ZipWriter::new(fs::File::create(chat.0.path().join("bills.zip"))?);
    outer.start_file("book.xlsx", SimpleFileOptions::default())?;
    outer.write_all(&book.finish()?.into_inner())?;
    outer.finish()?;
    let view = chat.call("a", "$dir/bills.zip!/book.xlsx")?;
    assert_eq!(
        view.text,
        "Sheet \"Bills\" [date system: 1900]\n2 A=\"Fox|Kit\\n🐾\\r_x0041_\" C=90\n7 B=20 AA=30\n"
    );
    Ok(())
}

#[test]
fn sqlite_preserves_types_and_column_positions_in_read_only_queries() -> Result<()> {
    let chat = Chat(tempfile::tempdir()?);
    let db = rusqlite::Connection::open(chat.0.path().join("sample.db"))?;
    db.execute_batch("CREATE TABLE t(a,b); INSERT INTO t VALUES (NULL,'NULL')")?;
    let view =
        chat.call("a", "$dir/sample.db?q=SELECT a AS x,b AS x,'P|Q',9007199254740993 AS n FROM t")?;
    assert!(view.text.ends_with("[null,\"NULL\",\"P|Q\",9007199254740993]\n"));
    assert!(chat.call("b", "$dir/sample.db?q=DELETE FROM t RETURNING a").is_err());
    assert!(chat.call("c", "$dir/sample.db:t:1")?.text.ends_with("[null,\"NULL\"]\n"));
    Ok(())
}

#[test]
fn sqlite_decodes_each_selector_once_without_changing_sql_literals() -> Result<()> {
    let chat = Chat(tempfile::tempdir()?);
    let db = rusqlite::Connection::open(chat.0.path().join("sample.db"))?;
    db.execute_batch(
        "CREATE TABLE 'a:b'(k TEXT PRIMARY KEY);
         INSERT INTO 'a:b' VALUES('a?b'),('a%3Fb'),('a b'),('a+b');
         CREATE TABLE 'a%3Ab'(k TEXT PRIMARY KEY);
         INSERT INTO 'a%3Ab' VALUES('literal')",
    )?;
    for (key, expected) in [("a%3Fb", "a?b"), ("a%253Fb", "a%3Fb")] {
        let row = chat.call("d", &format!("$dir/sample.db:a%3Ab:{key}"))?;
        assert!(row.text.ends_with(&format!("[\"{expected}\"]\n")));
    }
    let literal = chat.call("e", "$dir/sample.db:a%253Ab")?;
    assert!(literal.text.ends_with("[\"literal\"]\n"));
    let row = chat.call("f", "$dir/sample.db:a%3Ab?where=k='a+b'")?;
    assert!(row.text.ends_with("[\"a+b\"]\n"));
    Ok(())
}

#[test]
fn a_fork_cannot_reuse_inherited_addresses_or_undo_ids() -> Result<()> {
    let chat = Chat(tempfile::tempdir()?);
    chat.write("a", "initial\n")?;
    let file = chat.0.path().join("a").display().to_string();
    let edit = || Operation::Edit(format!("@ {file}\n:1\nupdated"));
    let call = |previous: &str, id: &str, batch: &str, operation| {
        execute(
            &chat.0.path().join("fork.db"),
            Request {
                batch: batch.into(),
                caller: Caller::Model,
                checkpoint: Some(Checkpoint { previous: Some(previous.into()), call: id.into() }),
                operation,
            },
        )
    };
    call("parent", "read", "a", Operation::Read(file.clone()))?;
    assert!(call("parent", "stale", "a", edit()).is_err());
    assert_eq!(chat.disk("a")?, "initial\n");
    let changed = call("stale", "ok", "b", edit())?;
    assert_ne!(changed.edit, Some(1));
    assert_eq!(chat.disk("a")?, "updated\n");
    assert!(call("parent", "rewind", "c", Operation::Edit("@~".into())).is_err());
    assert_eq!(chat.disk("a")?, "updated\n");
    Ok(())
}

#[test]
fn line_edits_keep_the_signature_and_local_terminators_out_of_the_payload() -> Result<()> {
    let chat = Chat(tempfile::tempdir()?);
    let original = "\u{feff}x=1\r\ny=2\rz=3\n";
    chat.write("a", original)?;
    chat.call("a", "@ $dir/a\n:0+\n# comment\n:1-2\nx=4\ny=5")?;
    assert_eq!(chat.disk("a")?, "\u{feff}# comment\r\nx=4\r\ny=5\rz=3\n");
    assert_eq!(chat.call("python", "$dir/a:3")?.text, "y=5\r");
    chat.call("b", "@~")?;
    assert_eq!(chat.disk("a")?, original);
    assert_eq!(chat.call("python", "$dir/a")?.text, original);
    chat.call("python", "@ $dir/a\n:1-")?;
    assert_eq!(chat.disk("a")?, "\u{feff}");
    chat.call("python", "@ $dir/a\n:0+\npass")?;
    assert_eq!(chat.disk("a")?, "\u{feff}pass\n");
    Ok(())
}

#[test]
fn edits_follow_the_callers_last_published_coordinates() -> Result<()> {
    let chat = Chat(tempfile::tempdir()?);
    chat.write("a", "first\nsecond\nthird\nfourth\n")?;
    chat.call("a", "$dir/a:2")?;
    chat.call("b", "@ $dir/a\n:1+\nextra")?;
    assert_eq!(chat.call("python", "$dir/a:3")?.text, "second\n");
    chat.call("python", "@ $dir/a\n:4\nTHIRD")?;
    assert_eq!(chat.call("research", "$dir/a:2")?.text, "2  extra\n");
    let reread = chat.call("c", "$dir/a:2-3")?;
    assert_eq!(reread.text, "3  second\n4  THIRD\n");
    assert!(reread.notice.context("shift")?.contains("2 → 3"));
    chat.call("c", "@ $dir/a\n:2\nnew\nblock")?;
    chat.call("d", "@ $dir/a\n:4\nupdated")?;
    assert_eq!(chat.disk("a")?, "first\nextra\nnew\nblock\nupdated\nfourth\n");
    Ok(())
}

#[test]
fn whole_file_and_tail_reads_include_new_boundary_lines() -> Result<()> {
    let chat = Chat(tempfile::tempdir()?);
    chat.write("a", "middle\n")?;
    chat.call("before", "$dir/a")?;
    chat.call("edit", "@ $dir/a\n:0+\nstart\n:1+\nend")?;
    assert_eq!(chat.call("after", "$dir/a:1-")?.text, "1  start\n2  middle\n3  end\n");
    assert_eq!(chat.call("after", "$dir/a:-1")?.text, "3  end\n");
    Ok(())
}

#[test]
fn python_reads_restore_missing_addresses_only_after_the_batch() -> Result<()> {
    let chat = Chat(tempfile::tempdir()?);
    chat.write("a", "old\n")?;
    chat.call("delete", "@- $dir/a")?;
    chat.write("a", "first\nsecond\n")?;
    let patch = "@ $dir/a\n:2\nupdated";
    assert!(chat.call("before", patch).is_err());
    assert_eq!(chat.call("python", "$dir/a:2")?.text, "second\n");
    let operation = Operation::Edit(patch.replace("$dir", &chat.0.path().display().to_string()));
    let same_batch =
        Request { batch: "python".into(), checkpoint: None, caller: Caller::Model, operation };
    assert!(execute(&chat.0.path().join("chat.db"), same_batch).is_err());
    chat.call("after", patch)?;
    assert_eq!(chat.disk("a")?, "first\nupdated\n");
    Ok(())
}

#[test]
fn deleted_and_merged_addresses_never_target_the_next_line() -> Result<()> {
    let chat = Chat(tempfile::tempdir()?);
    chat.write("a", "one\ntwo\nthree\nfour\nfive\n")?;
    chat.call("a", "@ $dir/a\n:1\n:2-4\nmiddle")?;
    chat.call("b", "@ $dir/a\n:2-4\nreplacement")?;
    assert!(chat.call("c", "@ $dir/a\n:3\nwrong").is_err());
    assert!(chat.call("c", "@ $dir/a\n:1\nwrong").is_err());
    assert_eq!(chat.disk("a")?, "replacement\nfive\n");
    chat.call("d", "@ $dir/a\n:2\nFIVE")?;
    assert_eq!(chat.disk("a")?, "replacement\nFIVE\n");
    Ok(())
}

#[test]
fn ambiguous_external_changes_block_the_whole_patch() -> Result<()> {
    let chat = Chat(tempfile::tempdir()?);
    chat.write("a", "a\nb\nc\n")?;
    chat.write("b", "first\nsame\nsame\nlast\n")?;
    chat.call("a", "$dir/b")?;
    chat.write("b", "first\nsame\nlast\n")?;
    for i in [2, 3] {
        assert!(chat.call("b", &format!("@ $dir/a\n:1\nx\n@ $dir/b\n:{i}\nx")).is_err());
    }
    assert_eq!(chat.disk("a")?, "a\nb\nc\n");
    assert_eq!(chat.disk("b")?, "first\nsame\nlast\n");
    chat.write("b", "external\nfirst\nsame\nlast\n")?;
    chat.call("c", "@ $dir/b\n:2\nnew")?;
    assert_eq!(chat.disk("b")?, "external\nfirst\nnew\nlast\n");
    chat.write("b", "external\nfirst\nnew\nlast\nend\n")?;
    assert!(chat.call("d", "@- $dir/b").is_err());
    Ok(())
}

#[test]
fn corrected_patches_commit_together_only_if_the_retained_files_still_match() -> Result<()> {
    let chat = Chat(tempfile::tempdir()?);
    chat.write("a", "A\n")?;
    chat.write("b", "B\n")?;
    let correction = |batch| -> Result<String> {
        let error = chat
            .call(batch, "@ $dir/a\n:1\nready\n@ $dir/b\n:1/missing\nfixed")
            .err()
            .context("expected a conflict")?
            .to_string();
        let token = error
            .split_once("@= ")
            .and_then(|(_, s)| s.split_whitespace().next())
            .context("no correction offered")?;
        assert_eq!(chat.disk("a")?, "A\n");
        Ok(format!("@= {token}\n@ $dir/b\n:1\nfixed"))
    };
    let retry = correction("first")?;
    chat.write("a", "external\n")?;
    assert!(chat.call("stale", &retry).is_err());
    assert_eq!(chat.disk("a")?, "external\n");
    assert_eq!(chat.disk("b")?, "B\n");

    chat.write("a", "A\n")?;
    chat.call("retry", &correction("second")?)?;
    assert_eq!(chat.disk("a")?, "ready\n");
    assert_eq!(chat.disk("b")?, "fixed\n");
    chat.call("undo", "@~")?;
    assert_eq!(chat.disk("a")?, "A\n");
    assert_eq!(chat.disk("b")?, "B\n");
    Ok(())
}
#[test]
fn numbered_undo_preserves_later_changes_and_can_itself_be_undone() -> Result<()> {
    let chat = Chat(tempfile::tempdir()?);
    chat.write("old", "left\r\nold content\r\nright\r\n")?;
    let result = chat.call(
        "a",
        "@ $dir/old\n@> $dir/new\n:2/old\nnew\n@+ $dir/nested/out\n\\:1\n\\\\@ text\n",
    )?;
    assert_eq!(result.text, "");
    assert_eq!(chat.disk("nested/out")?, ":1\n\\@ text\n");
    chat.call("b", "@ $dir/new\n:3\nRIGHT")?;
    assert!(chat.call("c", ":/edit/1")?.text.contains("+new content"));
    chat.call("c", "@~ 1")?;
    assert_eq!(chat.disk("old")?, "left\r\nold content\r\nRIGHT\r\n");
    assert!(!chat.0.path().join("nested/out").exists());
    chat.call("d", "@~")?;
    assert_eq!(chat.disk("new")?, "left\r\nnew content\r\nRIGHT\r\n");
    chat.write("new", "left\r\nother\r\nRIGHT\r\n")?;
    assert!(chat.call("e", "@~ 1").is_err());
    assert_eq!(chat.disk("nested/out")?, ":1\n\\@ text\n");
    Ok(())
}

#[test]
fn cached_views_survive_source_changes_without_rebasing_the_file() -> Result<()> {
    let chat = Chat(tempfile::tempdir()?);
    let mut body = String::new();
    for i in 1..=2500 {
        writeln!(body, "target {i}")?;
    }
    chat.write("a", &body)?;
    let page = chat.call("a", "$dir/a:?TARGET")?;
    let hint = page.notice.context("continuation")?;
    assert!(page.text.len() + hint.len() <= 16384);
    let next = hint.strip_prefix("Continue: ").context("cached address")?;
    chat.write("a", "replaced\n")?;
    let cached = chat.call("b", next)?;
    assert!(cached.text.contains("target "));
    assert!(!cached.text.contains("replaced"));
    assert!(chat.call("c", "@ $dir/a\n:1\nwrong").is_err());
    assert_eq!(chat.disk("a")?, "replaced\n");
    Ok(())
}
