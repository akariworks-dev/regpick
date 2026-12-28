use crate::myers::Line;
use std::fmt::Write as _;
use std::time::{Duration, Instant};

/// The v1 schema uses the jsdiff hunk format, including counts for one
/// line, original CRLF terminators, and an explicit marker for a missing LF.
pub fn patch(path: &str, exists: bool, old: &str, new: &str) -> Option<String> {
    let deadline = Instant::now() + Duration::from_secs(1);
    let from = if exists {
        format!("a/{path}")
    } else {
        "/dev/null".into()
    };
    let mut output = format!("{}\n--- {from}\n+++ b/{path}\n", "=".repeat(67));
    let before = old.split_inclusive('\n').collect::<Vec<_>>();
    let after = new.split_inclusive('\n').collect::<Vec<_>>();
    let lines = crate::myers::script(&before, &after, deadline)?;
    let (mut i, mut j, mut cursor) = (0, 0, 0);
    const CONTEXT: usize = 3;
    while let Some(first) = lines[cursor..].iter().position(|&line| line != Line::Keep) {
        let skip = first.saturating_sub(CONTEXT);
        i += skip;
        j += skip;
        let start = cursor + skip;
        let mut end = cursor + first + 1;
        for (index, &op) in lines.iter().enumerate().skip(end) {
            if index - end > CONTEXT * 2 {
                break;
            }
            if op != Line::Keep {
                end = index + 1;
            }
        }
        cursor = lines.len().min(end + CONTEXT);
        let hunk = &lines[start..cursor];
        let old = hunk.iter().filter(|&&line| line != Line::Insert).count();
        let new = hunk.iter().filter(|&&line| line != Line::Delete).count();
        writeln!(
            output,
            "@@ -{},{old} +{},{new} @@",
            i + usize::from(old != 0),
            j + usize::from(new != 0)
        )
        .ok()?;
        for &line in hunk {
            let (prefix, text) = match line {
                Line::Keep => (' ', before[i]),
                Line::Delete => ('-', before[i]),
                Line::Insert => ('+', after[j]),
            };
            i += usize::from(line != Line::Insert);
            j += usize::from(line != Line::Delete);
            output.push(prefix);
            output.push_str(text);
            if !text.ends_with('\n') {
                output.push_str("\n\\ No newline at end of file\n");
            }
        }
    }
    Some(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unified_diff_retains_missing_newline_markers() {
        let text = patch("file", false, "", "hello").unwrap();
        assert!(text.ends_with(
            "--- /dev/null\n+++ b/file\n@@ -0,0 +1,1 @@\n+hello\n\\ No newline at end of file\n"
        ));
        assert!(
            patch("file", true, "x\n", "")
                .unwrap()
                .contains("@@ -1,1 +0,0 @@\n-x\n")
        );
    }
}
