use std::collections::HashMap;
use std::fmt::Write as _;
use std::io::{Read, Seek};

use anyhow::{Context, Result, bail, ensure};
use roxmltree::{Document, Node, ParsingOptions};
use serde_json::to_string as quote;
use zip::ZipArchive;

use crate::{MAX_SOURCE, sources};

fn xml(text: &str) -> Result<Document<'_>> {
    let options = ParsingOptions { nodes_limit: 1_000_000, ..ParsingOptions::default() };
    Ok(Document::parse_with_options(text, options)?)
}

fn decode(mut text: &str) -> Result<String> {
    // Consume escapes once: _x005F_x0041_ represents the literal _x0041_.
    let mut units = Vec::new();
    while let Some((prefix, tail)) = text.split_once("_x") {
        units.extend(prefix.encode_utf16());
        if let Some((hex, rest)) = tail.split_at_checked(4)
            && hex.bytes().all(|b| b.is_ascii_hexdigit())
            && let Some(suffix) = rest.strip_prefix('_')
        {
            units.push(u16::from_str_radix(hex, 16)?);
            text = suffix;
        } else {
            units.extend("_x".encode_utf16());
            text = tail;
        }
    }
    units.extend(text.encode_utf16());
    Ok(String::from_utf16(&units)?)
}

fn rich_text(node: Node<'_, '_>) -> Result<String> {
    node.descendants()
        .filter(|n| n.has_tag_name("t") && !n.ancestors().any(|a| a.has_tag_name("rPh")))
        .filter_map(|n| n.text())
        .map(decode)
        .collect()
}

#[derive(Default)]
struct Formats {
    styles: Vec<u32>,
    codes: HashMap<u32, String>,
}

impl Formats {
    fn parse(text: &str) -> Result<Self> {
        let doc = xml(text)?;
        let mut formats = Self::default();
        for node in doc.root_element().children() {
            if node.has_tag_name("numFmts") {
                for fmt in node.children().filter(|n| n.has_tag_name("numFmt")) {
                    let id = fmt.attribute("numFmtId").context("Missing numFmtId")?.parse()?;
                    let code = fmt.attribute("formatCode").context("Missing formatCode")?;
                    formats.codes.insert(id, quote(&decode(code)?)?);
                }
            }
            if node.has_tag_name("cellXfs") {
                for xf in node.children().filter(|n| n.has_tag_name("xf")) {
                    formats.styles.push(xf.attribute("numFmtId").unwrap_or("0").parse()?);
                }
            }
        }
        Ok(formats)
    }

    fn annotate(&self, cell: Node<'_, '_>, value: &mut String) -> Result<()> {
        let style = cell.attribute("s").unwrap_or("0").parse::<usize>()?;
        if style == 0 && self.styles.is_empty() {
            return Ok(());
        }
        let id = *self.styles.get(style).context("Unknown cell style")?;
        if let Some(code) = self.codes.get(&id) {
            write!(value, "[format={code}]")?;
        } else {
            match id {
                0 => {}
                9 | 10 => value.push_str("[percent]"),
                14..=17 => value.push_str("[date]"),
                18..=21 | 45..=47 => value.push_str("[time]"),
                22 => value.push_str("[datetime]"),
                _ => write!(value, "[numFmtId={id}]")?,
            }
        }
        Ok(())
    }
}

fn cached_value(cell: Node<'_, '_>, strings: &[String]) -> Result<Option<String>> {
    let kind = cell.attribute("t").unwrap_or("n");
    if kind == "inlineStr" {
        return Ok(Some(quote(&rich_text(cell)?)?));
    }
    let cached = cell.children().find(|c| c.has_tag_name("v"));
    let Some(text) = cached.and_then(|n| n.text()) else {
        return Ok((kind == "str" && cached.is_some()).then(|| "\"\"".into()));
    };
    let result = match kind {
        "s" => quote(strings.get(text.parse::<usize>()?).context("Unknown shared string")?)?,
        "str" | "d" => quote(&decode(text)?)?,
        "b" => match text {
            "1" | "true" => "true".into(),
            "0" | "false" => "false".into(),
            _ => bail!("Invalid boolean cell"),
        },
        "e" => format!("error({})", quote(text)?),
        "n" => {
            ensure!(text.parse::<f64>()?.is_finite(), "Invalid numeric cell");
            text.into()
        }
        _ => bail!("Unknown XLSX cell type: {kind}"),
    };
    Ok(Some(result))
}

fn value(cell: Node<'_, '_>, strings: &[String], formats: &Formats) -> Result<Option<String>> {
    let mut result = cached_value(cell, strings)?;
    if let Some(f) = cell.children().find(|c| c.has_tag_name("f")) {
        let formula = if let Some(id) = f.attribute("si") {
            let mut shared = format!("sharedFormula({}", id.parse::<u32>()?);
            if let Some(range) = f.attribute("ref") {
                write!(shared, ",ref={}", quote(range)?)?;
            }
            if let Some(text) = f.text() {
                write!(shared, ",{}", quote(text)?)?;
            }
            shared.push(')');
            shared
        } else if let Some(text) = f.text() {
            format!("formula({})", quote(text)?)
        } else {
            "formula(?)".into()
        };
        result = Some(match result {
            Some(v) => format!("{formula}=>{v}"),
            None => formula,
        });
    }
    if let Some(v) = &mut result {
        formats.annotate(cell, v)?;
    }
    Ok(result)
}

fn coordinate(reference: &str) -> Result<(u32, u32)> {
    let split = reference.find(|c: char| c.is_ascii_digit()).context("Missing row number")?;
    let (letters, digits) = reference.split_at(split);
    ensure!((1..=3).contains(&letters.len()), "Invalid column: {reference}");
    let mut col = 0;
    for b in letters.bytes() {
        ensure!(b.is_ascii_uppercase(), "Invalid cell: {reference}");
        col = col * 26 + u32::from(b - b'A' + 1);
    }
    Ok((col, digits.parse()?))
}

fn column(mut col: u32) -> String {
    let mut label = String::new();
    while col > 0 {
        col -= 1;
        label.insert(0, char::from_u32(65 + col % 26).unwrap_or_default());
        col /= 26;
    }
    label
}

fn rows(
    sheet: &Document<'_>,
    strings: &[String],
    formats: &Formats,
    out: &mut String,
) -> Result<()> {
    let data =
        sheet.descendants().find(|n| n.has_tag_name("sheetData")).context("Missing sheetData")?;
    let mut previous = 0;
    for row in data.children().filter(|n| n.has_tag_name("row")) {
        let mut cells = row.children().filter(|n| n.has_tag_name("c")).peekable();
        let number = match row.attribute("r") {
            Some(r) => r.parse()?,
            None => match cells.peek().and_then(|c| c.attribute("r")) {
                Some(r) => coordinate(r)?.1,
                None => previous + 1,
            },
        };
        ensure!(number > previous && number <= 1_048_576, "Invalid worksheet row {number}");
        previous = number;
        let start = out.len();
        let mut last = 0;
        for cell in cells {
            let (col, r) =
                cell.attribute("r").map(coordinate).transpose()?.unwrap_or((last + 1, number));
            ensure!(
                r == number && col > last && col <= 16384,
                "Invalid cell address in row {number}"
            );
            last = col;
            if let Some(v) = value(cell, strings, formats)? {
                if out.len() == start {
                    write!(out, "{number}")?;
                    if matches!(row.attribute("hidden"), Some("1" | "true")) {
                        out.push_str(" [hidden]");
                    }
                }
                write!(out, " {}={v}", column(col))?;
                ensure!(out.len() <= MAX_SOURCE, "Worksheet output exceeds 16 MiB");
            }
        }
        if out.len() != start {
            out.push('\n');
        }
    }
    Ok(())
}

pub(super) fn render(file: impl Read + Seek) -> Result<String> {
    let mut zip = ZipArchive::new(file)?;
    ensure!(zip.len() <= 100_000, "Too many workbook parts");
    let mut remaining = 64 * 1024 * 1024_u64;
    let mut part = |name: &str| -> Result<String> {
        let file = zip.by_name(name).with_context(|| format!("Missing XLSX part {name}"))?;
        remaining = remaining.checked_sub(file.size()).context("Workbook exceeds 64 MiB")?;
        sources::bounded(file)
    };
    let book = part("xl/workbook.xml")?;
    let rels = part("xl/_rels/workbook.xml.rels")?;
    let relationships = xml(&rels)?;
    let mut targets = HashMap::new();
    let mut strings = Vec::new();
    let mut formats = Formats::default();
    for rel in relationships.descendants().filter(|n| n.has_tag_name("Relationship")) {
        let target = rel.attribute("Target").context("Missing relationship target")?;
        let path = target.strip_prefix('/').map_or_else(|| format!("xl/{target}"), str::to_owned);
        let kind = rel.attribute("Type").unwrap_or_default();
        if kind.ends_with("/styles") {
            formats = Formats::parse(&part(&path)?)?;
        } else if kind.ends_with("/sharedStrings") {
            let content = part(&path)?;
            strings = xml(&content)?
                .descendants()
                .filter(|n| n.has_tag_name("si"))
                .map(rich_text)
                .collect::<Result<_>>()?;
        }
        targets.insert(rel.attribute("Id").context("Missing relationship ID")?, path);
    }
    let workbook = xml(&book)?;
    let epoch = workbook
        .root_element()
        .children()
        .find(|n| n.has_tag_name("workbookPr"))
        .and_then(|n| n.attribute("date1904"));
    let system = match epoch {
        None | Some("0" | "false") => 1900,
        Some("1" | "true") => 1904,
        Some(other) => bail!("Invalid workbook date1904: {other}"),
    };
    let mut out = String::new();
    for sheet in workbook.descendants().filter(|n| n.has_tag_name("sheet")) {
        let name = sheet.attribute("name").context("Missing sheet name")?;
        let id =
            sheet.attributes().find(|a| a.name() == "id").context("Missing sheet relationship")?;
        let path = targets.get(id.value()).context("Unknown sheet relationship")?;
        let visibility = match sheet.attribute("state") {
            Some("hidden") => " [hidden]",
            Some("veryHidden") => " [veryHidden]",
            _ => "",
        };
        writeln!(out, "Sheet {}{visibility} [date system: {system}]", quote(&decode(name)?)?)?;
        let content = part(path)?;
        rows(&xml(&content)?, &strings, &formats, &mut out)
            .with_context(|| format!("Sheet {name}"))?;
    }
    ensure!(!out.is_empty(), "No sheets in workbook");
    Ok(out)
}
