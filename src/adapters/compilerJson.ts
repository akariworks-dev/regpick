import type { Node } from "jsonc-parser";

export function uniqueKeys(node: Node) {
  const keys = new Set<string>();
  for (const child of node.children ?? []) {
    if (child.type === "property") {
      const key = child.children![0].value;
      if (keys.has(key) || key === "__proto__") throw new Error();
      keys.add(key);
    }
    uniqueKeys(child);
  }
}
