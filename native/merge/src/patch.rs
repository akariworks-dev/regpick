use crate::budget::Budget;
use crate::myers::Line;
use std::fmt::Write as _;

/// Diff output is optional and has a separate, larger cap than merging.
pub const MAX_PATCH_BYTES: usize = 4 * 1024 * 1024;
const MAX_PATCH_LINES: usize = 100_000;

/// The v1 schema uses the jsdiff hunk format, including counts for one
/// line, original CRLF terminators, and an explicit marker for a missing LF.
pub fn patch(path: &str, exists: bool, old: &str, new: &str) -> Option<String> {
    if old.len().max(new.len()) > MAX_PATCH_BYTES {
        return None;
    }
    let from = if exists {
        format!("a/{path}")
    } else {
        "/dev/null".into()
    };
    let mut output = format!("{}\n--- {from}\n+++ b/{path}\n", "=".repeat(67));
    let before = old
        .split_inclusive('\n')
        .take(MAX_PATCH_LINES + 1)
        .collect::<Vec<_>>();
    let after = new
        .split_inclusive('\n')
        .take(MAX_PATCH_LINES + 1)
        .collect::<Vec<_>>();
    if before.len().max(after.len()) > MAX_PATCH_LINES {
        return None;
    }
    let lines = Budget::run(|budget| crate::myers::script(&before, &after, budget)).ok()??;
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
    fn display_limits_omit_the_patch() {
        assert!(patch("file", true, &"a".repeat(MAX_PATCH_BYTES + 1), "").is_none());
        assert!(patch("file", true, "", &"\n".repeat(MAX_PATCH_LINES + 1)).is_none());
    }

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
