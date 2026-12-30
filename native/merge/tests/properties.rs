//! Properties of the public merge API, including its UTF-8/line boundary.
use regpick_merge::{Conflict, MAX_BYTES, analyze};

fn merge(base: &str, a: &str, b: &str) -> Result<String, Conflict> {
    analyze(base, a, b, false).unwrap().result
}

#[test]
fn replacing_two_lines_is_independent_of_repetition_and_side_order() {
    // Enumerate all five-line sequences of blank lines and closing braces.
    // The pair of replacement positions is the oracle, independent of diff.
    for mask in 0..32 {
        let lines: [&str; 5] =
            std::array::from_fn(|i| if mask & (1 << i) == 0 { "\n" } else { "}\n" });
        let base = lines.concat();
        for i in 0..lines.len() {
            for j in 0..lines.len() {
                let mut local = lines;
                let mut remote = lines;
                local[i] = "local\n";
                remote[j] = "registry\n";
                let mut both = local;
                both[j] = remote[j];
                let expected = if i == j {
                    Err(Conflict::Overlap)
                } else {
                    Ok(both.concat())
                };
                let (a, b) = (local.concat(), remote.concat());
                for (left, right) in [(&a, &b), (&b, &a)] {
                    assert_eq!(merge(&base, left, right), expected, "{mask} {i} {j}");
                }
            }
        }
    }
}

fn lines(s: &str) -> String {
    s.chars().flat_map(|c| [c, '\n']).collect()
}

#[test]
fn competing_histories_require_stable_anchors() {
    for case in [
        ["BABAA", "BXBAA", "AABABA"],
        ["AABAAA", "AXBAAA", "BAABA"],
        ["BA", "BBA", "BBAB"],
        ["BCBCCA", "CBBCCA", "BCBCAC"],
        ["AABBABB", "AABABB", "AABACB"],
    ] {
        let [base, left, right] = case.map(lines);
        assert_eq!(
            merge(&base, &left, &right),
            Err(Conflict::Overlap),
            "{case:?}"
        );
        assert_eq!(
            merge(&base, &right, &left),
            Err(Conflict::Overlap),
            "{case:?}"
        );
    }
    let [base, left, right, expected] =
        ["HLBABAART", "XLBABAARY", "HLAABABART", "XLAABABARY"].map(lines);
    assert_eq!(merge(&base, &left, &right).unwrap(), expected);
    assert_eq!(merge(&base, &right, &left).unwrap(), expected);
}

#[test]
fn limits_and_terminators_preserve_whole_unicode_lines() {
    let source: String = (0..16000).map(|i| format!("{i}\n")).collect();
    let edited = source.replacen("0\n", "Ż👋\r\n", 1);
    let tail = "extra\n".repeat(2048);
    let longer = format!("{source}{tail}");
    let expected = format!("{edited}{tail}");
    assert_eq!(merge(&source, &edited, &longer).unwrap(), expected);
    assert_eq!(merge(&longer, &expected, &source).unwrap(), edited);
    assert_eq!(
        merge(&source, &edited, &(longer + "\n")),
        Err(Conflict::TooComplex)
    );
    let at_limit = "Ż".repeat(MAX_BYTES / 2);
    assert_eq!(merge("a", "a", &at_limit).unwrap(), at_limit);
    assert_eq!(merge("a", "a", &(at_limit + "x")), Err(Conflict::TooLarge));
    assert_eq!(merge("a", "a", "\u{fffd}"), Err(Conflict::Unsupported));
    assert_eq!(
        merge(
            "\u{feff}👋\r\nb\r\nc",
            "\u{feff}Ż\r\nb\r\nc",
            "\u{feff}👋\r\nb\r\nC"
        )
        .unwrap(),
        "\u{feff}Ż\r\nb\r\nC"
    );
}
