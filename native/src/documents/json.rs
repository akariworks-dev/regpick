//! Strict JSON is parsed once for values and decoded duplicate checks.
//! Walk those values in source order to index byte ranges. JSON pointers
//! cost one hash lookup per segment. Deletions share comma boundaries.
use super::edit::{Edit, Observation};
use super::model::Scalar;
use crate::error::{Error, Result};
use crate::json::unique;
use indexmap::IndexMap;
use serde_json::Value;
use std::ops::Range;

struct Field {
    key_start: usize,
    span: Range<usize>,
    value: Value,
    child: Option<usize>,
    removed: bool,
}

#[derive(Default)]
struct Object {
    start: usize,
    end: usize,
    fields: IndexMap<String, Field>,
    additions: Vec<String>,
    deleted: bool,
}

struct Index<'a> {
    source: &'a [u8],
    offset: usize,
    objects: Vec<Object>,
}

impl Index<'_> {
    fn peek(&self) -> Option<u8> {
        self.source.get(self.offset).copied()
    }

    fn trivia(&mut self) {
        while self.peek().is_some_and(|c| c.is_ascii_whitespace()) {
            self.offset += 1;
        }
    }

    fn take(&mut self, c: u8) -> Option<()> {
        if self.peek()? != c {
            return None;
        }
        self.offset += 1;
        Some(())
    }

    fn string(&mut self) -> Option<()> {
        self.take(b'"')?;
        loop {
            let c = self.peek()?;
            self.offset += 1;
            match c {
                b'\\' => self.offset += 1,
                b'"' => return Some(()),
                _ => {}
            }
        }
    }

    // Arrays and their descendants cannot contain a valid managed
    // pointer. Skip their spans without constructing a second tree.
    fn array(&mut self) -> Option<()> {
        self.take(b'[')?;
        let mut depth = 1;
        while depth > 0 {
            match self.peek()? {
                b'"' => {
                    self.string()?;
                    continue;
                }
                b'[' => depth += 1,
                b']' => depth -= 1,
                _ => {}
            }
            self.offset += 1;
        }
        Some(())
    }

    fn object(&mut self, values: serde_json::Map<String, Value>) -> Option<usize> {
        self.take(b'{')?;
        let i = self.objects.len();
        self.objects.push(Object {
            start: self.offset,
            ..Object::default()
        });
        for (index, (key, mut value)) in values.into_iter().enumerate() {
            self.trivia();
            if index > 0 {
                self.take(b',')?;
                self.trivia();
            }
            let key_start = self.offset;
            self.string()?;
            self.trivia();
            self.take(b':')?;
            self.trivia();
            let start = self.offset;
            let mut child = None;
            match &mut value {
                Value::Object(nested) => child = Some(self.object(std::mem::take(nested))?),
                Value::Array(values) => {
                    self.array()?;
                    values.clear();
                }
                Value::String(_) => self.string()?,
                _ => {
                    while self
                        .peek()
                        .is_some_and(|c| !c.is_ascii_whitespace() && c != b',' && c != b'}')
                    {
                        self.offset += 1;
                    }
                }
            }
            self.objects[i].fields.insert(
                key,
                Field {
                    key_start,
                    span: start..self.offset,
                    value,
                    child,
                    removed: false,
                },
            );
        }
        self.trivia();
        self.objects[i].end = self.offset;
        self.take(b'}')?;
        Some(i)
    }
}

pub struct Editor<'a> {
    path: &'a str,
    source: &'a str,
    objects: Vec<Object>,
    edits: Vec<Edit>,
}

impl<'a> Editor<'a> {
    pub fn parse(path: &'a str, source: &'a str) -> Result<Self> {
        let input = source.strip_prefix('\u{feff}').unwrap_or(source);
        let invalid = || Error::validation(format!("Expected a strict JSON object in {path}."));
        let value = unique(input.as_bytes()).map_err(|error| {
            if error.to_string().starts_with("Duplicate JSON") {
                Error::validation(format!("Duplicate JSON property in {path}."))
            } else {
                invalid()
            }
        })?;
        let Value::Object(values) = value else {
            return Err(invalid());
        };
        let mut index = Index {
            source: source.as_bytes(),
            offset: source.len() - input.len(),
            objects: vec![],
        };
        index.trivia();
        index.object(values).ok_or_else(invalid)?;
        Ok(Self {
            path,
            source,
            objects: index.objects,
            edits: vec![],
        })
    }

    fn parent<'p>(&self, pointer: &'p str) -> Option<(usize, &'p str)> {
        let mut segments = pointer.strip_prefix('/')?.split('/');
        let key = segments.next_back()?;
        let mut i = 0;
        for name in segments {
            i = self.objects[i].fields.get(name)?.child?;
        }
        Some((i, key))
    }

    pub fn lookup(&self, pointer: &str) -> Observation<'_> {
        let Some((i, key)) = self.parent(pointer) else {
            return Observation {
                missing_parent: true,
                ..Default::default()
            };
        };
        let Some(field) = self.objects[i].fields.get(key) else {
            return Observation::default();
        };
        Observation {
            raw: Some(&self.source[field.span.clone()]),
            value: Some(Scalar::Json(&field.value)),
            ..Default::default()
        }
    }

    pub fn change(&mut self, pointer: &str, content: Option<String>) -> Result<()> {
        let (i, key) = self.parent(pointer).ok_or_else(|| {
            Error::validation(format!(
                "Missing parent object for {} {pointer}. Create it before installing.",
                self.path
            ))
        })?;
        let parent = &mut self.objects[i];
        match (parent.fields.get_mut(key), content) {
            (Some(field), Some(content)) => self.edits.push(Edit {
                span: field.span.clone(),
                content,
            }),
            (None, Some(content)) => parent.additions.push(format!("\"{key}\": {content}")),
            (Some(field), None) => {
                field.removed = true;
                parent.deleted = true;
            }
            (None, None) => {
                return Err(Error::validation(format!(
                    "Missing JSON property at {} {pointer}.",
                    self.path
                )));
            }
        }
        Ok(())
    }

    /// Insert one path of validated identifier keys, creating any missing
    /// intermediate objects. Existing settings use ordinary span edits.
    pub fn insert_path(&mut self, keys: &[&str], value: &Value) -> Result<()> {
        let mut object = &self.objects[0];
        let invalid = || Error::validation("Expected a missing JSON property.");
        for (depth, &key) in keys.iter().enumerate() {
            if let Some(field) = object.fields.get(key) {
                object = &self.objects[field.child.ok_or_else(invalid)?];
                continue;
            }
            let eol = if self.source.contains("\r\n") {
                "\r\n"
            } else {
                "\n"
            };
            let indent = if self.source.contains("\n\t") {
                "\t"
            } else {
                "  "
            };
            let pad = indent.repeat(depth);
            let mut entry = String::new();
            for (i, key) in keys[depth..].iter().enumerate() {
                if i > 0 {
                    entry.push('{');
                }
                entry.push_str(eol);
                entry.push_str(&indent.repeat(depth + i + 1));
                entry.push_str(&serde_json::to_string(key).expect("JSON key"));
                entry.push_str(": ");
            }
            entry.push_str(&value.to_string());
            for n in ((depth + 1)..keys.len()).rev() {
                entry.push_str(eol);
                entry.push_str(&indent.repeat(n));
                entry.push('}');
            }
            entry.push_str(eol);
            entry.push_str(&pad);
            let offset = if let Some((_, last)) = object.fields.last() {
                entry.insert(0, ',');
                last.span.end
            } else {
                object.start
            };
            self.edits.push(Edit {
                span: offset..object.end,
                content: entry,
            });
            return Ok(());
        }
        Err(invalid())
    }

    pub fn render(mut self) -> Result<String> {
        for parent in self.objects {
            if !parent.deleted && parent.additions.is_empty() {
                continue;
            }
            let mut deleted = None;
            let mut last = None;
            for field in parent.fields.values() {
                if field.removed {
                    deleted.get_or_insert(field.key_start);
                    continue;
                }
                if let Some(start) = deleted.take() {
                    self.edits.push(Edit {
                        span: start..field.key_start,
                        content: String::new(),
                    });
                }
                last = Some(field.span.end);
            }
            let offset = last.unwrap_or(parent.start);
            let limit = if deleted.is_some() {
                parent.fields.last().expect("nonempty deletion").1.span.end
            } else {
                offset
            };
            let leading = &self.source[parent.start
                ..parent
                    .fields
                    .first()
                    .map_or(parent.end, |(_, f)| f.key_start)];
            let gap = if !parent.fields.is_empty() {
                leading.to_owned()
            } else if leading.contains('\n') {
                format!("{leading}  ")
            } else {
                String::new()
            };
            let mut content = String::new();
            for entry in parent.additions {
                if last.is_some() || !content.is_empty() {
                    content.push(',');
                }
                content.push_str(&gap);
                content.push_str(&entry);
            }
            if !content.is_empty() || limit > offset {
                self.edits.push(Edit {
                    span: offset..limit,
                    content,
                });
            }
        }
        let output = Edit::render(self.source, self.edits)?;
        let json = output.strip_prefix('\u{feff}').unwrap_or(&output);
        unique(json.as_bytes())
            .map_err(|_| Error::validation(format!("Invalid result editing {}.", self.path)))?;
        Ok(output)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_spans_and_deletion_runs() {
        let input = "\u{feff}{\r\n \"o\": {\"a\": 1,\"b\": 2,\"c\": \"愛\",\"d\": null},\r\n \"x\": [\"\\\"]\",{\"a\":1}]\r\n}\r\n";
        let mut doc = Editor::parse("t.json", input).unwrap();
        assert_eq!(doc.lookup("/o/c").raw, Some("\"愛\""));
        assert!(doc.lookup("/x/a").missing_parent);
        for key in ["/o/a", "/o/b", "/o/d"] {
            doc.change(key, None).unwrap();
        }
        doc.change("/o/e", Some("true".into())).unwrap();
        doc.change("/o/c", Some("42".into())).unwrap();
        assert_eq!(
            doc.render().unwrap(),
            input.replace(
                "\"a\": 1,\"b\": 2,\"c\": \"愛\",\"d\": null",
                "\"c\": 42,\"e\": true"
            )
        );
    }

    #[test]
    fn decoded_keys_and_missing_parents() {
        assert!(Editor::parse("x", r#"{"t": [{"x":1,"\u0078":2}]}"#).is_err());
        let mut doc = Editor::parse("x", r#"{"a":{"\u0065":null}}"#).unwrap();
        assert_eq!(doc.lookup("/a/e").raw, Some("null"));
        assert!(doc.change("/missing/e", Some("1".into())).is_err());
        doc.change("/a/e", None).unwrap();
        assert_eq!(doc.render().unwrap(), r#"{"a":{}}"#);
    }

    // Every run of adjacent removals, replacements and preserved members
    // must produce valid JSON, including when a new member is appended.
    #[test]
    fn edit_combinations_preserve_other_members() {
        let keys = ["first", "second", "third", "last"];
        let before: serde_json::Map<_, _> = keys
            .map(|k| (k.to_owned(), Value::from("original")))
            .into_iter()
            .collect();
        let input = serde_json::to_string_pretty(&before).unwrap();
        for mut pattern in 0..3_usize.pow(keys.len() as u32) {
            let mut expected = before.clone();
            let mut doc = Editor::parse("tokens.json", &input).unwrap();
            for key in keys {
                let pointer = format!("/{key}");
                match pattern % 3 {
                    1 => {
                        doc.change(&pointer, None).unwrap();
                        expected.remove(key);
                    }
                    2 => {
                        doc.change(&pointer, Some("null".into())).unwrap();
                        expected[key] = Value::Null;
                    }
                    _ => {}
                }
                pattern /= 3;
            }
            doc.change("/added", Some(r#""new""#.into())).unwrap();
            expected.insert("added".to_owned(), Value::from("new"));
            assert_eq!(
                serde_json::from_str::<Value>(&doc.render().unwrap()).unwrap(),
                Value::Object(expected)
            );
        }
    }

    #[test]
    fn inserting_then_removing_restores_bom_trivia_and_numeric_spelling() {
        for original in ["{}", "{ }", "{\r\n    }", "{\n  \"value\" : 1e+07\n}"] {
            let before = format!(
                "\u{feff}{{\r\n  \"outer\": {original},\r\n  \"untouched\":\"\\u0041\"\r\n}}\r\n"
            );
            let mut doc = Editor::parse("tokens.json", &before).unwrap();
            for (p, value) in [
                ("/outer/a", "true"),
                ("/outer/b", "false"),
                ("/extra", r#""hello""#),
            ] {
                doc.change(p, Some(value.to_string())).unwrap();
            }
            let added = doc.render().unwrap();
            assert!(added.contains(r#""untouched":"\u0041""#));
            let mut doc = Editor::parse("tokens.json", &added).unwrap();
            for p in ["/outer/b", "/extra", "/outer/a"] {
                doc.change(p, None).unwrap();
            }
            assert_eq!(doc.render().unwrap(), before);
        }
    }
}
