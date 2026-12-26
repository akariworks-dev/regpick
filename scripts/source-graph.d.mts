export function sourceGraph(): {
  files: string[];
  entryPoints: string[];
  outsideEntries: string[];
  unreachable: string[];
  production: string[];
  graph: Map<string, Set<string>>;
  external: Map<string, Set<string>>;
  sources: Map<string, string>;
  reachable(roots: Iterable<string>): Set<string>;
};
