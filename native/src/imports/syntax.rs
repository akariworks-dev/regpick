//! Parse one file per arena and retain only module string literals. All
//! offsets are UTF-8 byte offsets into the original file, including its BOM.
use crate::error::{Error, Result};
use indexmap::IndexMap;
use oxc_allocator::Allocator;
use oxc_ast::{
    AstKind,
    ast::{Argument, Expression},
};
use oxc_ast_visit::Visit;
use oxc_parser::{ParseOptions, Parser};
use oxc_span::SourceType;
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Debug)]
pub struct Specifier {
    pub value: String,
    pub start: usize,
    pub end: usize,
}

#[derive(Default)]
struct Collector {
    imports: Vec<Specifier>,
    invalid: bool,
}

impl<'a> Visit<'a> for Collector {
    fn enter_node(&mut self, node: AstKind<'a>) {
        let literal = match node {
            AstKind::ImportDeclaration(d) => &d.source,
            AstKind::ExportFromDeclaration(d) => &d.source,
            AstKind::ExportAllDeclaration(d) => &d.source,
            AstKind::TSImportType(d) => &d.source,
            AstKind::TSExternalModuleReference(d) => &d.expression,
            AstKind::ImportExpression(d) => {
                let Expression::StringLiteral(literal) = &d.source else {
                    return;
                };
                literal
            }
            AstKind::CallExpression(d)
                if !d.optional
                    && matches!(&d.callee,Expression::Identifier(id) if id.name=="require") =>
            {
                let [Argument::StringLiteral(literal)] = d.arguments.as_slice() else {
                    return;
                };
                literal
            }
            _ => return,
        };
        let Some(value) = literal.value.as_str() else {
            self.invalid = true;
            return;
        };
        self.imports.push(Specifier {
            value: value.into(),
            start: literal.span.start as usize,
            end: literal.span.end as usize,
        });
    }
}

pub fn specifiers(text: &str, file: &str) -> Result<Vec<Specifier>> {
    let arena = Allocator::default();
    let lower = file.to_ascii_lowercase();
    let typescript = [".ts", ".mts", ".cts"].iter().any(|e| lower.ends_with(e));
    let declaration = [".d.ts", ".d.mts", ".d.cts"]
        .iter()
        .any(|e| lower.ends_with(e));
    let source = SourceType::ts()
        .with_jsx(!typescript)
        .with_unambiguous(true)
        .with_typescript_definition(declaration);
    let parsed = Parser::new(&arena, text, source)
        .with_options(ParseOptions {
            allow_return_outside_function: true,
            build_module_record: false,
            ..ParseOptions::default()
        })
        .parse();
    let invalid = || Error::validation(format!("Cannot resolve imports in {file}."));
    if parsed.fatal_error {
        return Err(invalid());
    }
    let mut collector = Collector::default();
    collector.visit_program(&parsed.program);
    if collector.invalid {
        return Err(invalid());
    }
    // Normally the visitor emits source order. Sort only on a real inversion.
    if !collector.imports.is_sorted_by_key(|s| s.start) {
        collector.imports.sort_unstable_by_key(|s| s.start);
    }
    Ok(collector.imports)
}

/// A sparse byte trie. One lookup touches at most the length of the
/// specifier, regardless of how many aliases the workspace configures.
#[derive(Default)]
pub struct Aliases<'a> {
    edges: HashMap<(usize, u8), usize>,
    values: HashMap<usize, &'a str>,
}

impl<'a> Aliases<'a> {
    pub fn new(aliases: &'a IndexMap<String, String>) -> Self {
        let mut trie = Self::default();
        for (prefix, replacement) in aliases {
            if prefix.is_empty() {
                continue;
            }
            let mut node = 0;
            for byte in prefix.bytes() {
                let next = trie.edges.len() + 1;
                node = *trie.edges.entry((node, byte)).or_insert(next);
            }
            trie.values.insert(node, replacement);
        }
        trie
    }

    fn replacement(&self, value: &str) -> Option<String> {
        let mut node = 0;
        let mut found = None;
        for (index, byte) in value.bytes().enumerate() {
            let Some(&next) = self.edges.get(&(node, byte)) else {
                break;
            };
            node = next;
            if let Some(prefix) = self.values.get(&node) {
                found = Some((prefix, index + 1));
            }
        }
        found.map(|(prefix, end)| format!("{prefix}{}", &value[end..]))
    }

    pub fn apply(&self, text: Arc<str>, file: &str) -> Result<Arc<str>> {
        if self.values.is_empty() || !super::is_module(file) {
            return Ok(text);
        }
        let sources = specifiers(&text, file)?;
        Ok(rewrite(text, &sources, |value| self.replacement(value)))
    }
}

pub fn rewrite(
    text: Arc<str>,
    imports: &[Specifier],
    mut replacement: impl FnMut(&str) -> Option<String>,
) -> Arc<str> {
    let mut offset = 0;
    let mut output = String::new();
    for spec in imports {
        let Some(next) = replacement(&spec.value).filter(|s| *s != spec.value) else {
            continue;
        };
        let quoted = serde_json::to_string(&next).expect("string");
        if offset == 0 {
            output.reserve(text.len());
        }
        output.push_str(&text[offset..spec.start]);
        if text.as_bytes()[spec.start] == b'\'' {
            output.push('\'');
            output.push_str(&quoted[1..quoted.len() - 1].replace('\'', "\\'"));
            output.push('\'');
        } else {
            output.push_str(&quoted);
        }
        offset = spec.end;
    }
    if offset == 0 {
        return text;
    }
    output.push_str(&text[offset..]);
    output.into()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_rewrite_real_module_literals() {
        let aliases = IndexMap::from([("@/".into(), "ui/".into()), ("@/a/".into(), "a'b/".into())]);
        let text = "\u{feff}// π import '@/x'\nimport x from '@/a/asset'; export {x} from \"@/e\"; export * from '@/f'; import y = require('@/y'); type T=import('@/t').T; const z=import('@/z'); const b=require('@/b'); const w='@/w'; const jsx=<p>🎉</p>;";
        let changed = Aliases::new(&aliases)
            .apply(text.into(), "test.tsx")
            .unwrap();
        assert_eq!(
            &*changed,
            "\u{feff}// π import '@/x'\nimport x from 'a\\'b/asset'; export {x} from \"ui/e\"; export * from 'ui/f'; import y = require('ui/y'); type T=import('ui/t').T; const z=import('ui/z'); const b=require('ui/b'); const w='@/w'; const jsx=<p>🎉</p>;"
        );
        assert!(specifiers("import { x } from ;", "bad.ts").is_err());
    }
}
