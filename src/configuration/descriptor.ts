// Callable JS values never enter the transport. Rust validates the
// complete method set, metadata, versions and reserved identifiers.
export function describe(plugin: unknown, slot: number) {
  const methods: string[] = [];
  const metadata: Record<string, unknown> = Object.create(null);
  if (plugin && typeof plugin === "object" && !Array.isArray(plugin)) {
    for (const [key, value] of Object.entries(plugin)) {
      if (typeof value === "function") methods.push(key);
      else metadata[key] = typeof value === "string" || typeof value === "number" ? value : null;
    }
  }
  return { slot, metadata, methods };
}

// Copy JSON values without invoking toJSON or silently turning a non-finite
// number into null. Shared subobjects are fine. Cyclic output is invalid.
export function data(value: unknown, depth = 0, active = new WeakSet<object>()): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return value;
  if (!value || typeof value !== "object" || active.has(value) || depth > 100)
    throw new TypeError("Expected serializable data.");
  active.add(value);
  let result;
  if (Array.isArray(value)) {
    result = Array.from(value, (child: unknown) => data(child, depth + 1, active));
  } else {
    result = Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, data(child, depth + 1, active)]),
    );
  }
  active.delete(value);
  return result;
}

export function sourceText(value: unknown, name: string): string {
  const prefix = "Source plugin " + name;
  if (typeof value === "string") return value;
  if (!(value instanceof Uint8Array)) throw new Error(prefix + " must return text or bytes.");
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value);
  } catch {
    throw new Error(prefix + " must return a valid UTF-8 JSON manifest.");
  }
}
