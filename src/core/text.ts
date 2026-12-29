// Reject malformed compiler inputs and result data without lossy replacement.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function decodeUtf8(data: string | Uint8Array) {
  if (typeof data === "string") return data;
  try {
    return decoder.decode(data);
  } catch (cause) {
    throw new Error("Expected valid UTF-8 text.", { cause });
  }
}
