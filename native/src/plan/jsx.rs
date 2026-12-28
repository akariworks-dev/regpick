//! A review hint for one narrow case. Only the opening tag leaves this
//! module, never a replacement file. Offsets in Oxc spans are UTF-8 bytes.
use oxc_allocator::Allocator;
use oxc_ast::{
    AstKind,
    ast::{
        JSXAttributeItem, JSXAttributeName, JSXAttributeValue, JSXElementName, JSXOpeningElement,
    },
};
use oxc_ast_visit::Visit;
use oxc_parser::Parser;
use oxc_span::{GetSpan, SourceType};
use serde::Serialize;
use std::collections::HashSet;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Suggestion {
    kind: &'static str,
    decision: &'static str,
    local_attribute: String,
    upstream_attribute: String,
    opening_tag: String,
    warning: &'static str,
}

#[derive(Default)]
struct Button<'a> {
    tag: Option<&'a JSXOpeningElement<'a>>,
    invalid: bool,
}

impl<'a> Visit<'a> for Button<'a> {
    fn enter_node(&mut self, node: AstKind<'a>) {
        match node {
            AstKind::JSXFragment(_) => self.invalid = true,
            AstKind::JSXElement(el) => {
                let tag = &el.opening_element;
                if self.tag.is_some()
                    || el.closing_element.is_some()
                    || !matches!(&tag.name,JSXElementName::Identifier(id) if id.name=="button")
                {
                    self.invalid = true;
                } else {
                    self.tag = Some(tag);
                }
            }
            _ => {}
        }
    }
}

struct Attribute<'a> {
    key: &'a str,
    start: usize,
    raw: &'a str,
}
struct Opening<'a> {
    tag: &'a str,
    names: HashSet<&'a str>,
    attrs: Vec<Attribute<'a>>,
}

fn opening(source: &str) -> Option<Opening<'_>> {
    if source.encode_utf16().take(30_001).count() > 30_000 {
        return None;
    }
    let arena = Allocator::default();
    let parsed = Parser::new(&arena, source, SourceType::tsx()).parse();
    if parsed.fatal_error || !parsed.diagnostics.is_empty() {
        return None;
    }
    let mut button = Button::default();
    button.visit_program(&parsed.program);
    let tag = button.tag?;
    if button.invalid || tag.attributes.len() < 2 {
        return None;
    }
    let mut names = HashSet::new();
    let mut attrs = Vec::with_capacity(tag.attributes.len());
    for (i, a) in tag.attributes.iter().enumerate() {
        let span = a.span();
        let raw = span.source_text(source);
        let key = if i + 1 == tag.attributes.len() {
            if !matches!(a, JSXAttributeItem::SpreadAttribute(_)) || raw != "{...props}" {
                return None;
            }
            ""
        } else {
            let JSXAttributeItem::Attribute(attr) = a else {
                return None;
            };
            let JSXAttributeName::Identifier(id) = &attr.name else {
                return None;
            };
            let name = id.span.source_text(source);
            if !matches!(&attr.value, Some(JSXAttributeValue::StringLiteral(_)))
                || !names.insert(name)
            {
                return None;
            }
            name
        };
        attrs.push(Attribute {
            key,
            start: span.start as usize,
            raw,
        });
    }
    Some(Opening {
        tag: tag.span.source_text(source),
        names,
        attrs,
    })
}

struct Addition<'a> {
    key: &'a str,
    anchor: usize,
    patch: String,
}

fn addition<'a>(base: &str, original: &Opening<'_>, edited: &'a str) -> Option<Addition<'a>> {
    let next = opening(edited)?;
    if next.attrs.len() != original.attrs.len() + 1 {
        return None;
    }
    let mut additions = next
        .attrs
        .iter()
        .enumerate()
        .filter(|(_, a)| !a.key.is_empty() && !original.names.contains(a.key));
    let (index, attr) = additions.next()?;
    if additions.next().is_some()
        || !matches!(
            attr.key,
            "className" | "data-slot" | "data-testid" | "title"
        )
    {
        return None;
    }
    let anchor = original.attrs.get(index)?.start;
    let patch = format!("{} ", attr.raw);
    let (prefix, suffix) = base.split_at(anchor);
    if edited.strip_prefix(prefix)?.strip_prefix(&patch)? != suffix {
        return None;
    }
    Some(Addition {
        key: attr.key,
        anchor,
        patch,
    })
}

pub fn suggest(base: &str, local: &str, incoming: &str) -> Option<Suggestion> {
    let original = opening(base)?;
    let left = addition(base, &original, local)?;
    let right = addition(base, &original, incoming)?;
    if left.key == right.key || left.anchor == right.anchor {
        return None;
    }
    let mut combined = base.to_owned();
    let edits = if left.anchor > right.anchor {
        [&left, &right]
    } else {
        [&right, &left]
    };
    for edit in edits {
        combined.insert_str(edit.anchor, &edit.patch);
    }
    let checked = opening(&combined)?;
    if checked.attrs.len() != original.attrs.len() + 2 {
        return None;
    }
    Some(Suggestion {
        kind: "jsx_attributes",
        decision: "review_only",
        local_attribute: left.key.into(),
        upstream_attribute: right.key.into(),
        opening_tag: checked.tag.into(),
        warning: "The final {...props} can override either attribute. Review the order and test the button.",
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_distinct_static_edits_to_one_button() {
        let base = r#"const text="🌱"; const view=<button type="button" {...props} />;"#;
        let local = base.replace("{...props}", r#"title="Łódź" {...props}"#);
        let incoming = base.replace("type=", r#"data-slot="button" type="#);
        let tag = suggest(base, &local, &incoming).unwrap();
        assert_eq!(
            tag.opening_tag,
            r#"<button data-slot="button" type="button" title="Łódź" {...props} />"#
        );
        for rejected in [
            incoming.replace("data-slot", "title"),
            incoming.replace("data-slot", "onClick"),
            incoming.replace("\"button\" type", "{value} type"),
            incoming.replace("🌱", "x"),
            local.clone(),
            format!("{incoming}<br/>"),
        ] {
            assert!(suggest(base, &local, &rejected).is_none());
        }
    }
}
