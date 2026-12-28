//! Use CSS Syntax tokens and byte positions, leaving unrelated rules,
//! strings, comments and line endings untouched. Only three selectors
//! are eligible. Resolve each once, across the entire sheet.
use super::edit::{Edit, Observation};
use super::model::Scalar;
use crate::error::{Error, Result};
use cssparser::{ParseError, Parser, SourceLocation, Token};
use std::collections::HashMap;
use std::ops::Range;

struct Node<'a> {
    header: &'a str,
    position: SourceLocation,
    span: Range<usize>,
    block: Option<Block<'a>>,
}

#[derive(Default)]
struct Block<'a> {
    start: usize,
    end: usize,
    first: Option<usize>,
    children: Vec<Node<'a>>,
}

type Parsed<T> = std::result::Result<T, ParseError<()>>;

fn read_block<'a>(parser: &mut Parser<'a>, text: &'a str) -> Parsed<Block<'a>> {
    let mut block = Block {
        start: parser.position().byte_index(),
        ..Default::default()
    };
    let mut header: Option<(usize, SourceLocation)> = None;
    let mut end = block.start;
    loop {
        let start = parser.position().byte_index();
        let loc = parser.current_source_location();
        let Ok(token) = parser.next_including_whitespace_and_comments() else {
            if let Some((from, position)) = header {
                block.children.push(Node {
                    header: text[from..end].trim_end(),
                    position,
                    span: from..end,
                    block: None,
                });
            }
            block.end = start;
            return Ok(block);
        };
        if token.is_parse_error() {
            return Err(ParseError::unexpected_token());
        }
        if matches!(token, Token::WhiteSpace(_)) {
            continue;
        }
        block.first.get_or_insert(start);
        if matches!(token, Token::Comment(_)) && header.is_none() {
            continue;
        }
        let (from, position) = *header.get_or_insert((start, loc));
        match token {
            Token::CurlyBracketBlock => {
                let body = parser.parse_nested_block(|nested| read_block(nested, text))?;
                let limit = parser.position().byte_index();
                // The CSS tokenizer accepts EOF as an implicit closing brace.
                // A source editor must only use real, delimited byte ranges.
                if limit != body.end + 1 || text.as_bytes().get(body.end) != Some(&b'}') {
                    return Err(ParseError::unexpected_token());
                }
                block.children.push(Node {
                    header: text[from..start].trim_end(),
                    position,
                    span: from..limit,
                    block: Some(body),
                });
                header = None;
                end = limit;
            }
            Token::Semicolon => {
                end = parser.position().byte_index();
                if start > from {
                    block.children.push(Node {
                        header: text[from..start].trim_end(),
                        position,
                        span: from..end,
                        block: None,
                    });
                }
                header = None;
            }
            Token::Function(_) | Token::ParenthesisBlock | Token::SquareBracketBlock => {
                // A semicolon or brace in a string/function is data.
                parser.parse_nested_block(skip_value)?;
                end = parser.position().byte_index();
            }
            _ => end = parser.position().byte_index(),
        }
    }
}

fn skip_value(parser: &mut Parser<'_>) -> Parsed<()> {
    while let Ok(token) = parser.next_including_whitespace_and_comments() {
        if token.is_parse_error() {
            return Err(ParseError::unexpected_token());
        }
        if matches!(
            token,
            Token::Function(_)
                | Token::ParenthesisBlock
                | Token::SquareBracketBlock
                | Token::CurlyBracketBlock
        ) {
            parser.parse_nested_block(skip_value)?;
        }
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Context {
    Root,
    Base,
    Nested,
}

fn at_rule(text: &str) -> Option<(&str, &str)> {
    let at = text.strip_prefix('@')?;
    let end = at
        .find(|c: char| c.is_whitespace() || c == '(')
        .unwrap_or(at.len());
    Some((&at[..end], at[end..].trim()))
}

fn declarations(block: &Block<'_>) -> bool {
    block.children.iter().all(|node| {
        node.block.is_none() && !node.header.starts_with('@') && node.header.contains(':')
    })
}

fn keyframes(node: &Node<'_>) -> bool {
    matches!(at_rule(node.header),Some(("keyframes",params)) if !params.is_empty())
        && node.block.as_ref().is_some_and(|body| {
            body.children.iter().all(|frame| {
                !frame.header.starts_with('@') && frame.block.as_ref().is_some_and(declarations)
            })
        })
}

struct Declaration<'a> {
    span: Range<usize>,
    prefix: usize,
    position: SourceLocation,
    value: &'a str,
    important: bool,
}

struct Target<'a> {
    declarations: HashMap<&'a str, Declaration<'a>>,
    indent: String,
    insert: Edit,
}

pub struct Editor<'a> {
    path: &'a str,
    text: &'a str,
    bom: bool,
    root: Block<'a>,
    targets: HashMap<String, Target<'a>>,
    edits: Vec<Edit>,
}

fn invalid(path: &str, selector: &str, line: Option<u32>, reason: &str) -> Error {
    let suffix = line.map(|n| format!(":{n}")).unwrap_or_default();
    Error::validation(format!(
        "Cannot apply cssVars to {selector} in {path}{suffix}. {reason}"
    ))
}

fn lines<'a>(nodes: impl Iterator<Item = &'a u32>, count: usize) -> String {
    let list = nodes
        .take(3)
        .map(|n| (n + 1).to_string())
        .collect::<Vec<_>>()
        .join(", ");
    if count > 3 {
        format!("{list}, …")
    } else {
        list
    }
}

impl<'a> Editor<'a> {
    pub fn parse(path: &'a str, source: &'a str) -> Result<Self> {
        let text = source.strip_prefix('\u{feff}').unwrap_or(source);
        let root = read_block(&mut Parser::new(text), text).map_err(|_| {
            Error::validation(format!("Cannot parse UTF-8 stylesheet for cssVars: {path}"))
        })?;
        Ok(Self {
            path,
            text,
            bom: text.len() != source.len(),
            root,
            targets: HashMap::new(),
            edits: vec![],
        })
    }

    fn find(&self, selector: &str) -> Result<Target<'a>> {
        let fail = |line, reason: &str| invalid(self.path, selector, line, reason);
        let theme = selector == "@theme";
        let mut matches = Vec::new();
        let mut imports = Vec::new();
        let mut stack = vec![(Context::Root, self.root.children.iter())];
        while let Some((context, iter)) = stack.last_mut() {
            let Some(node) = iter.next() else {
                stack.pop();
                continue;
            };
            let at = at_rule(node.header);
            if let Some((name, _)) = at {
                if *context == Context::Root && name.eq_ignore_ascii_case("import") {
                    imports.push(&node.position.line);
                }
                if theme && name.contains('\\') {
                    return Err(fail(
                        Some(node.position.line + 1),
                        "Escaped at-rule names are unsupported.",
                    ));
                }
                if theme && name.eq_ignore_ascii_case("theme") {
                    matches.push((*context, node));
                }
            } else if !theme && node.block.is_some() {
                if node.header.contains('\\') {
                    return Err(fail(
                        Some(node.position.line + 1),
                        "Escaped selectors are unsupported.",
                    ));
                }
                if node.header.split(',').map(str::trim).any(|s| {
                    s == selector || (selector == ":root" && s.eq_ignore_ascii_case(selector))
                }) {
                    matches.push((*context, node));
                }
            }
            if let Some(block) = &node.block {
                let child = if *context == Context::Root && at == Some(("layer", "base")) {
                    Context::Base
                } else {
                    Context::Nested
                };
                stack.push((child, block.children.iter()));
            }
        }
        let [(context, node)] = matches.as_slice() else {
            if !matches.is_empty() {
                let places = lines(matches.iter().map(|(_, n)| &n.position.line), matches.len());
                return Err(fail(
                    None,
                    &format!(
                        "Found {} matching blocks (lines {places}). Keep one unambiguous target.",
                        matches.len()
                    ),
                ));
            }
            let mut hint = if theme {
                "Add one top-level @theme block, optionally with inline, static or both.".to_owned()
            } else {
                format!(
                    "Add one {selector} block at the top level or directly inside a top-level @layer base."
                )
            };
            let count = imports.len();
            if count != 0 {
                let label = if count == 1 { "line" } else { "lines" };
                let places = lines(imports.into_iter(), count);
                hint = format!(
                    "No local block found. Regpick does not follow @import ({label} {places}). Check the configured stylesheet. {hint}"
                );
            }
            return Err(fail(None, &hint));
        };
        let line = Some(node.position.line + 1);
        if theme {
            let valid = at_rule(node.header).is_some_and(|(name, params)| {
                let modes = params.split_whitespace().collect::<Vec<_>>();
                name == "theme"
                    && matches!(
                        modes.as_slice(),
                        [] | ["inline"] | ["static"] | ["inline", "static"] | ["static", "inline"]
                    )
            });
            if *context != Context::Root || !valid || node.block.is_none() {
                return Err(fail(
                    line,
                    "Use a top-level @theme block with optional inline and static modifiers, each at most once.",
                ));
            }
        } else {
            if node.header.contains(',') {
                return Err(fail(
                    line,
                    &format!(
                        "Grouped selectors share declarations. Use a standalone {selector} block to avoid changing other selectors."
                    ),
                ));
            }
            if node.header != selector || *context == Context::Nested {
                return Err(fail(
                    line,
                    "Use a standalone selector at the top level or directly inside a top-level @layer base.",
                ));
            }
        }
        let block = node.block.as_ref().expect("checked target body");
        let mut declarations = HashMap::<&str, Declaration<'a>>::new();
        for child in &block.children {
            if theme && keyframes(child) {
                continue;
            }
            let Some((prop, value)) = child
                .header
                .split_once(':')
                .filter(|_| child.block.is_none() && !child.header.starts_with('@'))
            else {
                return Err(fail(
                    line,
                    if theme {
                        "Keep only declarations, comments and named @keyframes blocks in @theme."
                    } else {
                        "Keep only declarations and comments in the target block."
                    },
                ));
            };
            let prop = prop.trim_end();
            if prop.contains('\\') {
                return Err(fail(
                    Some(child.position.line + 1),
                    "Escaped property names are unsupported.",
                ));
            }
            if !prop.starts_with("--") {
                continue;
            }
            if let Some(first) = declarations.get(prop) {
                return Err(fail(
                    None,
                    &format!(
                        "Duplicate custom property on lines {} and {}. Keep only one declaration per name.",
                        first.position.line + 1,
                        child.position.line + 1
                    ),
                ));
            }
            let value = value.trim();
            let important = value
                .rsplit_once('!')
                .is_some_and(|(_, suffix)| suffix.trim().eq_ignore_ascii_case("important"));
            let prefix = self.text[..child.span.start].trim_end().len();
            declarations.insert(
                prop,
                Declaration {
                    span: child.span.clone(),
                    position: child.position,
                    prefix,
                    value,
                    important,
                },
            );
        }
        let before = &self.text[block.start..block.first.unwrap_or(block.end)];
        let indent = if block.first.is_some() {
            before.to_owned()
        } else if let Some((_, last)) = before.rsplit_once('\n') {
            format!(
                "{}{last}  ",
                if before.contains("\r\n") {
                    "\r\n"
                } else {
                    "\n"
                }
            )
        } else {
            " ".into()
        };
        Ok(Target {
            declarations,
            indent,
            insert: Edit {
                span: block.start..block.start,
                content: String::new(),
            },
        })
    }

    pub fn lookup(&mut self, selector: &str, name: &str) -> Result<Observation<'_>> {
        if !self.targets.contains_key(selector) {
            self.targets
                .insert(selector.to_owned(), self.find(selector)?);
        }
        let Some(decl) = self.targets[selector].declarations.get(name) else {
            return Ok(Observation::default());
        };
        Ok(Observation {
            value: Some(Scalar::Css(decl.value)),
            raw: Some(&self.text[decl.span.clone()]),
            important: decl.important,
            position: Some((decl.position.line + 1, decl.position.column)),
            missing_parent: false,
        })
    }

    pub fn change(&mut self, selector: &str, name: &str, content: Option<String>) -> Result<()> {
        let target = self.targets.get_mut(selector).expect("looked up target");
        if let Some(decl) = target.declarations.get(name) {
            let start = if content.is_none() {
                decl.prefix
            } else {
                decl.span.start
            };
            self.edits.push(Edit {
                span: start..decl.span.end,
                content: content.unwrap_or_default(),
            });
        } else if let Some(content) = content {
            target.insert.content.push_str(&target.indent);
            target.insert.content.push_str(&content);
        } else {
            return Err(invalid(
                self.path,
                &format!("{selector} {name}"),
                None,
                "Cannot safely edit this declaration.",
            ));
        }
        Ok(())
    }

    pub fn render(mut self) -> Result<String> {
        self.edits.extend(
            self.targets
                .into_values()
                .map(|t| t.insert)
                .filter(|e| !e.content.is_empty()),
        );
        let mut output = Edit::render(self.text, self.edits)?;
        if self.bom {
            output.insert(0, '\u{feff}');
        }
        Ok(output)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_round_trip_with_layers_comments_keyframes_and_crlf() {
        let input = "\u{feff}/* local */\r\n@layer base {\r\n  :root {\r\n    /* keep */\r\n    --a: \"{};\";\r\n  }\r\n}\r\n@theme static inline { @keyframes foo { from { --b: 1; } } }";
        let mut editor = Editor::parse("ui.css", input).unwrap();
        assert_eq!(
            editor.lookup(":root", "--a").unwrap().raw,
            Some("--a: \"{};\";")
        );
        assert!(editor.lookup("@theme", "--b").unwrap().raw.is_none());
        for selector in [":root", "@theme"] {
            editor
                .change(selector, "--b", Some("--b: red;".into()))
                .unwrap();
        }
        let changed = editor.render().unwrap();
        assert!(changed.contains(":root {\r\n    --b: red;\r\n    /* keep */"));
        let mut editor = Editor::parse("ui.css", &changed).unwrap();
        for selector in [":root", "@theme"] {
            assert_eq!(
                editor.lookup(selector, "--b").unwrap().raw,
                Some("--b: red;")
            );
            editor.change(selector, "--b", None).unwrap();
        }
        assert_eq!(editor.render().unwrap(), input);
    }

    #[test]
    fn ambiguous_blocks_are_rejected() {
        for input in [
            ":root, .a {}",
            ":root{} :root {}",
            "@media x { :root {} }",
            ":root {--a:1;--a:2;}",
            ":root { h1 {} }",
        ] {
            assert!(
                Editor::parse("x", input)
                    .unwrap()
                    .lookup(":root", "--a")
                    .is_err(),
                "{input}"
            );
        }
        assert!(Editor::parse("x", ":root {").is_err());
    }
}
