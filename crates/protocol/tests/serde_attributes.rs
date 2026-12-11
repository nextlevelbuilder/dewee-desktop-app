//! No type in these crates uses a serde attribute that makes serde buffer the content past
//! the strict reader (`protocol::strict`), where a struct would accept the array form.
//!
//! Every source file is parsed, and every attribute on every item, field and variant, at
//! any depth, is checked, including one under `cfg_attr` and one spread over lines. The
//! tokens of every macro invocation and `macro_rules!` body are scanned too, so a type a
//! macro defines is held to the same rule.

use proc_macro2::{Delimiter, TokenStream, TokenTree};
use quote::ToTokens;
use std::path::{Path, PathBuf};
use syn::visit::Visit;

/// The serde attributes that buffer: internally, adjacently and untagged enums, flattened
/// fields, and a catch-all variant.
const BUFFERING: [&str; 5] = ["tag", "untagged", "flatten", "content", "other"];

/// Every `.rs` file under `dir`, skipping build output.
fn sources(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            if path.file_name().is_some_and(|n| n != "target") {
                sources(&path, out);
            }
        } else if path.extension().is_some_and(|e| e == "rs") {
            out.push(path);
        }
    }
}

/// The buffering options in `serde(...)` lists anywhere in `tokens`.
fn buffering_in(tokens: TokenStream, found: &mut Vec<String>) {
    let mut trees = tokens.into_iter().peekable();
    while let Some(tree) = trees.next() {
        match tree {
            TokenTree::Ident(ident) if ident == "serde" => {
                if let Some(TokenTree::Group(g)) = trees.peek() {
                    if g.delimiter() == Delimiter::Parenthesis {
                        options(g.stream(), found);
                    }
                }
            }
            TokenTree::Group(g) => buffering_in(g.stream(), found),
            _ => {}
        }
    }
}

/// The buffering options of one `serde(...)` list: the first identifier of each
/// comma-separated option, in any position.
fn options(list: TokenStream, found: &mut Vec<String>) {
    let mut first = true;
    for tree in list {
        match &tree {
            TokenTree::Punct(p) if p.as_char() == ',' => first = true,
            TokenTree::Ident(ident) if first => {
                let name = ident.to_string();
                if BUFFERING.contains(&name.as_str()) {
                    found.push(name);
                }
                first = false;
            }
            _ => first = false,
        }
    }
}

/// Every buffering serde option on any attribute in `source`.
fn buffering(source: &str) -> Vec<String> {
    struct Attrs(Vec<String>);
    impl<'ast> Visit<'ast> for Attrs {
        fn visit_attribute(&mut self, attr: &'ast syn::Attribute) {
            buffering_in(attr.to_token_stream(), &mut self.0);
        }
        // Covers `macro_rules!` bodies and every macro call, as items, statements or
        // expressions: their tokens are not parsed into items.
        fn visit_macro(&mut self, mac: &'ast syn::Macro) {
            buffering_in(mac.tokens.clone(), &mut self.0);
            syn::visit::visit_macro(self, mac);
        }
    }
    let file = syn::parse_file(source).expect("parses");
    let mut attrs = Attrs(Vec::new());
    attrs.visit_file(&file);
    attrs.0
}

#[test]
fn no_source_in_these_crates_uses_a_buffering_serde_attribute() {
    let crates = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let mut files = Vec::new();
    for krate in ["protocol", "device-broker", "desktop-control"] {
        sources(&crates.join(krate), &mut files);
    }
    assert!(files.len() > 10, "found {} files", files.len());
    for file in files {
        // This file names the options it refuses, in strings and test sources only.
        if file.ends_with("serde_attributes.rs") {
            continue;
        }
        let source = std::fs::read_to_string(&file).unwrap();
        let found = buffering(&source);
        assert!(
            found.is_empty(),
            "{}: serde({})",
            file.display(),
            found.join(", ")
        );
    }
}

#[test]
fn the_check_finds_every_buffering_option_wherever_it_is() {
    let cases = [
        ("#[derive(Deserialize)] #[serde(tag = \"k\")] enum E { A }", "tag"),
        (
            "#[derive(Deserialize)]\n#[serde(\n    rename_all = \"snake_case\",\n    tag = \"k\",\n)]\nenum E { A }",
            "tag",
        ),
        ("#[serde(untagged)] enum E { A(u8) }", "untagged"),
        ("#[serde(tag = \"t\", content = \"c\")] enum E { A(u8) }", "tag"),
        (
            "struct S {\n    #[serde(default,\n        flatten)]\n    rest: Map,\n}",
            "flatten",
        ),
        ("enum E { A, #[serde(other)] B }", "other"),
        ("mod m { fn f() { #[derive(Deserialize)] #[serde(untagged)] enum E { A } } }", "untagged"),
        ("#[cfg_attr(test, serde(flatten))] struct S;", "flatten"),
        (
            "macro_rules! id { ($n:ident) => { #[derive(Deserialize)]
 #[serde(transparent,
 untagged)] pub struct $n(String); }; }",
            "untagged",
        ),
        ("id_type! { #[serde(tag = \"k\")] Name }", "tag"),
        ("fn f() { let _ = make!(#[serde(flatten)] x); }", "flatten"),
    ];
    for (source, want) in cases {
        assert!(buffering(source).iter().any(|f| f == want), "{source}");
    }
    for fine in [
        "#[serde(rename_all = \"snake_case\", deny_unknown_fields)] struct S { #[serde(default, rename = \"tag\")] t: u8 }",
        "#[serde(deserialize_with = \"content\")] struct S;",
        "struct S { tag: u8, content: u8 }",
    ] {
        assert!(buffering(fine).is_empty(), "{fine}");
    }
}
