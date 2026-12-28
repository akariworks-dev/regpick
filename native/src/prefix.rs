//! Sparse byte trie for registry substitutions and TypeScript path rules.
//! Construction is linear in total prefix bytes. Each lookup visits at most
//! one edge per byte of the input, even with many nested wildcard mappings.
use std::collections::HashMap;

#[derive(Debug)]
pub struct Prefixes<T> {
    edges: HashMap<(usize, u8), usize>,
    values: HashMap<usize, T>,
}

impl<T> Default for Prefixes<T> {
    fn default() -> Self {
        Self {
            edges: HashMap::new(),
            values: HashMap::new(),
        }
    }
}

impl<T> Prefixes<T> {
    pub fn insert(&mut self, prefix: &str, value: T) {
        let mut node = 0;
        for byte in prefix.bytes() {
            let next = self.edges.len() + 1;
            node = *self.edges.entry((node, byte)).or_insert(next);
        }
        self.values.insert(node, value);
    }

    pub fn is_empty(&self) -> bool {
        self.values.is_empty()
    }

    pub fn longest<'a>(&self, input: &'a str) -> Option<(&T, &'a str)> {
        let mut node = 0;
        let mut found = self.values.get(&node).map(|v| (v, input));
        for (i, b) in input.bytes().enumerate() {
            let Some(&next) = self.edges.get(&(node, b)) else {
                break;
            };
            node = next;
            if let Some(value) = self.values.get(&node) {
                // Stored prefixes are complete UTF-8 strings.
                found = Some((value, &input[i + 1..]));
            }
        }
        found
    }
}
