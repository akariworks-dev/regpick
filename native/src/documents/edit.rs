use super::model::Scalar;
use crate::error::{Error, Result};
use std::ops::Range;

#[derive(Default, Debug)]
pub struct Observation<'a> {
    pub raw: Option<&'a str>,
    pub value: Option<Scalar<'a>>,
    pub missing_parent: bool,
    pub important: bool,
    pub position: Option<(u32, u32)>,
}

pub struct Edit {
    pub span: Range<usize>,
    pub content: String,
}

impl Edit {
    /// Splice the immutable source in order, never shifting subsequent
    /// ranges. Equal insertion points keep registry order.
    pub fn render(source: &str, mut edits: Vec<Self>) -> Result<String> {
        edits.sort_by_key(|e| (e.span.start, e.span.end));
        let mut output = String::with_capacity(source.len());
        let mut offset = 0;
        for edit in edits {
            let Some(prefix) = source.get(offset..edit.span.start) else {
                return Err(Error::validation("Overlapping document edits."));
            };
            output.push_str(prefix);
            output.push_str(&edit.content);
            offset = edit.span.end;
        }
        let suffix = source
            .get(offset..)
            .ok_or_else(|| Error::validation("Invalid document span."))?;
        output.push_str(suffix);
        Ok(output)
    }
}
