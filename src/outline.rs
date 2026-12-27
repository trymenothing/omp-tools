use std::fmt::Write as _;
use std::path::Path;

use tree_sitter::{Node, Parser};

pub(super) fn outline(path: &Path, text: &str) -> Option<String> {
    if text.len() <= 2048
        || text.len() > 2 * 1024 * 1024
        || crate::files::lines(text).any(|s| s.ends_with('\r'))
    {
        return None;
    }
    let lang = match path.extension()?.to_str()? {
        "rs" => tree_sitter_rust::LANGUAGE,
        "py" | "pyi" => tree_sitter_python::LANGUAGE,
        "ts" | "mts" | "cts" => tree_sitter_typescript::LANGUAGE_TYPESCRIPT,
        "tsx" => tree_sitter_typescript::LANGUAGE_TSX,
        "js" | "jsx" | "mjs" | "cjs" => tree_sitter_javascript::LANGUAGE,
        _ => return None,
    };
    let mut parser = Parser::new();
    parser.set_language(&lang.into()).ok()?;
    let tree = parser.parse(text, None)?;
    let root = tree.root_node();
    if root.has_error() {
        return None;
    }
    let mut output = String::new();
    declarations(root, text, 0, &mut output)?;
    (!output.is_empty()).then_some(output)
}

fn declarations(root: Node<'_>, text: &str, depth: usize, output: &mut String) -> Option<()> {
    if depth > 64 {
        return None;
    }
    let mut cursor = root.walk();
    for wrapper in root.named_children(&mut cursor) {
        let node = match wrapper.kind() {
            "export_statement" => wrapper.child_by_field_name("declaration").unwrap_or(wrapper),
            "decorated_definition" => wrapper.child_by_field_name("definition")?,
            _ => wrapper,
        };
        let container = match node.kind() {
            "impl_item"
            | "trait_item"
            | "mod_item"
            | "class_declaration"
            | "class_definition"
            | "abstract_class_declaration"
            | "interface_declaration"
            | "internal_module" => true,
            "function_item"
            | "struct_item"
            | "enum_item"
            | "union_item"
            | "type_item"
            | "const_item"
            | "static_item"
            | "macro_definition"
            | "function_signature_item"
            | "function_definition"
            | "function_declaration"
            | "method_definition"
            | "method_signature"
            | "function_signature"
            | "lexical_declaration"
            | "variable_declaration"
            | "type_alias_declaration"
            | "enum_declaration"
            | "generator_function_declaration"
            | "public_field_definition"
            | "property_signature" => false,
            _ => continue,
        };
        let start = wrapper.start_position().row + 1;
        let end = wrapper.end_position();
        let last = end.row + usize::from(end.column != 0);
        let body = node.child_by_field_name("body");
        let stop = body.map_or(node.end_byte(), |n| n.start_byte());
        let source = text.get(node.start_byte()..stop)?;
        let label = source.split_whitespace().collect::<Vec<_>>().join(" ");
        let short = label.get(..label.floor_char_boundary(180))?;
        let more = if label.len() > short.len() { "…" } else { "" };
        writeln!(output, "{}{}–{}  {short}{more}", "  ".repeat(depth), start, last).ok()?;
        if container && let Some(body) = body {
            declarations(body, text, depth + 1, output)?;
        }
    }
    Some(())
}
